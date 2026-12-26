import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_STALE_UNOWNED_MS = 15_000;
const OWNER_FILE_PATTERN = /^owner-([1-9][0-9]*)-([A-Za-z0-9-]+)\.json$/;

type LockOwner = { readonly pid: number; readonly token: string };

function ownerFileName(owner: LockOwner): string {
  return `owner-${owner.pid}-${owner.token}.json`;
}

export function pathEntryExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function assertRegularDirectory(dirPath: string) {
  const info = lstatSync(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory: ${dirPath}`);
  }
  return info;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function tryUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function tryRmdir(dirPath: string): boolean {
  try {
    rmdirSync(dirPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw error;
  }
}

function tryReclaimStaleLockEntries(
  lockDir: string,
  staleUnownedMs: number,
): "missing" | "active" | "reclaimed" {
  let dirMtimeMs: number;
  let entries: string[];
  try {
    dirMtimeMs = assertRegularDirectory(lockDir).mtimeMs;
    entries = readdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }

  if (entries.length === 0) {
    if (Date.now() - dirMtimeMs > staleUnownedMs) {
      return tryRmdir(lockDir) ? "reclaimed" : "active";
    }
    return "active";
  }

  let hasLiveOwner = false;
  let removedAny = false;
  for (const entry of entries) {
    const match = OWNER_FILE_PATTERN.exec(entry);
    const entryPath = join(lockDir, entry);
    if (match?.[1] !== undefined) {
      const pid = Number(match[1]);
      if (isProcessAlive(pid)) {
        hasLiveOwner = true;
      } else if (tryUnlink(entryPath)) {
        removedAny = true;
      }
      continue;
    }
    try {
      const info = lstatSync(entryPath);
      if (Date.now() - info.mtimeMs > staleUnownedMs) {
        if (info.isDirectory() && !info.isSymbolicLink()) {
          if (tryRmdir(entryPath)) removedAny = true;
        } else if (tryUnlink(entryPath)) {
          removedAny = true;
        }
      } else {
        hasLiveOwner = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  if (!hasLiveOwner) {
    return tryRmdir(lockDir) || removedAny ? "reclaimed" : "active";
  }
  return removedAny ? "reclaimed" : "active";
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function withInstallLock<T>(
  lockDir: string,
  fn: () => Exclude<T, PromiseLike<unknown>>,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    staleUnownedMs?: number;
  } = {},
): Exclude<T, PromiseLike<unknown>> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollMs = options.pollMs ?? 100;
  const staleUnownedMs = options.staleUnownedMs ?? DEFAULT_STALE_UNOWNED_MS;
  const deadline = Date.now() + timeoutMs;
  const owner: LockOwner = { pid: process.pid, token: randomUUID() };
  const ownerEntry = ownerFileName(owner);
  const candidateDir = `${lockDir}.candidate-${owner.pid}-${owner.token}`;

  mkdirSync(dirname(lockDir), { recursive: true });
  mkdirSync(candidateDir, { mode: 0o700 });
  writeFileSync(join(candidateDir, ownerEntry), JSON.stringify(owner), {
    encoding: "utf8",
    mode: 0o600,
  });

  let acquired = false;
  try {
    while (true) {
      try {
        renameSync(candidateDir, lockDir);
        acquired = true;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        const state = tryReclaimStaleLockEntries(lockDir, staleUnownedMs);
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for install lock: ${lockDir}`);
        }
        if (state === "missing" || state === "reclaimed") continue;
        Atomics.wait(SLEEP_BUFFER, 0, 0, pollMs);
      }
    }
    const result = fn();
    if (isPromiseLike(result)) {
      throw new TypeError("withInstallLock requires a synchronous callback");
    }
    return result;
  } finally {
    if (acquired) {
      tryUnlink(join(lockDir, ownerEntry));
      tryRmdir(lockDir);
    } else {
      tryUnlink(join(candidateDir, ownerEntry));
      tryRmdir(candidateDir);
    }
  }
}
