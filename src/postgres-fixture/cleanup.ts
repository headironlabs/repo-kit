import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  openSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_FIXTURE_DIR_PREFIX,
  DEFAULT_FIXTURE_OWNER_MARKER,
  DEFAULT_STALE_AGE_MS,
  FIXTURE_OWNER_FILE,
  validateFixtureDirPrefix,
  validateOwnerMarker,
  type OwnerRecord,
  type StaleCleanupOptions,
  type StaleCleanupResult,
} from "./config.ts";

const MAX_OWNER_FILE_BYTES = 4096;
const MAX_POSIX_PID = 0x7fffffff;
const DIR_SUFFIX_PATTERN = /^[A-Za-z0-9_-]+$/;

export type RegularTextReadResult =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "untrusted" };

export type PostmasterPidState =
  | { readonly kind: "absent" }
  | { readonly kind: "pid"; readonly pid: number }
  | { readonly kind: "untrusted" };

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > MAX_POSIX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readOwnedRegularText(
  filePath: string,
  uid: number,
  maxBytes: number,
): RegularTextReadResult {
  let info;
  try {
    info = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid || info.size > maxBytes) {
    return { kind: "untrusted" };
  }
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    if (code === "ELOOP") return { kind: "untrusted" };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.size > maxBytes) return { kind: "untrusted" };
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const count = readSync(fd, buffer, offset, stat.size - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return { kind: "ok", text: buffer.subarray(0, offset).toString("utf8") };
  } finally {
    closeSync(fd);
  }
}

export function readPostmasterPidState(dataDir: string): PostmasterPidState {
  const uid = process.getuid?.();
  if (uid === undefined) return { kind: "untrusted" };
  const result = readOwnedRegularText(join(dataDir, "postmaster.pid"), uid, MAX_OWNER_FILE_BYTES);
  if (result.kind !== "ok") return result;
  const firstLine = result.text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!/^\d+$/.test(firstLine)) return { kind: "untrusted" };
  const pid = Number(firstLine);
  return Number.isSafeInteger(pid) && pid > 1 && pid <= MAX_POSIX_PID
    ? { kind: "pid", pid }
    : { kind: "untrusted" };
}

function isTrustedStaleOwner(
  rawText: string,
  candidate: string,
  ownerMarker: string,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const owner = parsed as Partial<OwnerRecord>;
  return (
    owner.marker === ownerMarker &&
    typeof owner.pid === "number" &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid > 1 &&
    owner.pid <= MAX_POSIX_PID &&
    typeof owner.createdAtMs === "number" &&
    Number.isFinite(owner.createdAtMs) &&
    nowMs - owner.createdAtMs >= maxAgeMs &&
    (owner.mode === "socket" || owner.mode === "loopback") &&
    typeof owner.port === "number" &&
    Number.isInteger(owner.port) &&
    owner.port >= 1 &&
    owner.port <= 65535 &&
    owner.dataDir === join(candidate, "data") &&
    owner.socketDir === join(candidate, "sock") &&
    !isProcessAlive(owner.pid)
  );
}

export function cleanupStaleFixtureDirs(
  baseDir = tmpdir(),
  options: StaleCleanupOptions = {},
): StaleCleanupResult {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Stale fixture cleanup requires POSIX uid");
  if (/[\r\n\0]/.test(baseDir)) {
    throw new Error(`Fixture baseDir must not contain control characters: "${baseDir}"`);
  }
  const dirPrefix = validateFixtureDirPrefix(options.dirPrefix ?? DEFAULT_FIXTURE_DIR_PREFIX);
  const ownerMarker = validateOwnerMarker(options.ownerMarker ?? DEFAULT_FIXTURE_OWNER_MARKER);
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_AGE_MS;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error(`maxAgeMs must be a non-negative finite number, got ${maxAgeMs}`);
  }
  const canonicalBase = realpathSync(resolve(baseDir));
  if (!statSync(canonicalBase).isDirectory()) {
    throw new Error(`Fixture baseDir is not a directory: "${canonicalBase}"`);
  }
  const nowMs = Date.now();
  const removed: string[] = [];
  const skipped: string[] = [];
  for (const name of readdirSync(canonicalBase)) {
    if (!name.startsWith(dirPrefix)) continue;
    const suffix = name.slice(dirPrefix.length);
    if (!suffix || !DIR_SUFFIX_PATTERN.test(suffix)) continue;
    const candidate = join(canonicalBase, name);
    let info;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      info.uid !== uid ||
      nowMs - info.mtimeMs < maxAgeMs
    ) {
      skipped.push(candidate);
      continue;
    }
    const ownerRead = readOwnedRegularText(
      join(candidate, FIXTURE_OWNER_FILE),
      uid,
      MAX_OWNER_FILE_BYTES,
    );
    if (
      ownerRead.kind !== "ok" ||
      !isTrustedStaleOwner(ownerRead.text, candidate, ownerMarker, nowMs, maxAgeMs)
    ) {
      skipped.push(candidate);
      continue;
    }
    const dataDir = join(candidate, "data");
    try {
      const dataInfo = lstatSync(dataDir);
      if (dataInfo.isSymbolicLink() || !dataInfo.isDirectory() || dataInfo.uid !== uid) {
        skipped.push(candidate);
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const postmasterState = readPostmasterPidState(dataDir);
    if (
      postmasterState.kind === "untrusted" ||
      (postmasterState.kind === "pid" && isProcessAlive(postmasterState.pid))
    ) {
      skipped.push(candidate);
      continue;
    }
    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (realCandidate !== join(canonicalBase, name)) {
      skipped.push(candidate);
      continue;
    }
    rmSync(candidate, { recursive: true, force: true });
    removed.push(candidate);
  }
  return { removed, skipped };
}
