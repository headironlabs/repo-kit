import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { assertRegularDirectory, pathEntryExists } from "./install-lock.ts";

const HASH_CHUNK_BYTES = 1024 * 1024;

export function assertRegularNonSymlinkFile(filePath: string): void {
  const info = lstatSync(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Expected regular non-symlink file: ${filePath}`);
  }
}

function assertExternalAncestorChain(resolvedDir: string): void {
  const fsRoot = parse(resolvedDir).root;
  const parts = resolvedDir.slice(fsRoot.length).split(sep).filter(Boolean);
  const existingChain: string[] = [fsRoot];
  let cursor = fsRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    if (!pathEntryExists(cursor)) break;
    existingChain.push(cursor);
  }
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (let index = 0; index < existingChain.length; index += 1) {
    const entry = existingChain[index]!;
    const info = assertRegularDirectory(entry);
    if (currentUid === undefined) continue;
    const isLeaf = index === existingChain.length - 1;
    const trustedOwner = info.uid === 0 || info.uid === currentUid;
    const hasGroupOrWorldWrite = (info.mode & 0o022) !== 0;
    const isStickyRootAncestor = !isLeaf && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if (!trustedOwner || (hasGroupOrWorldWrite && !isStickyRootAncestor)) {
      throw new Error(
        `External directory chain must be owned by root or current uid without group/world write: ${entry}`,
      );
    }
  }
}

export function assertExistingAncestorDirectories(dirPath: string, root: string): void {
  const resolvedRoot = resolve(root);
  const resolvedDir = resolve(dirPath);
  if (resolvedDir === resolvedRoot || resolvedDir.startsWith(resolvedRoot + sep)) {
    const parts = resolvedDir.slice(resolvedRoot.length).split(sep).filter(Boolean);
    let cursor = resolvedRoot;
    for (const part of parts) {
      cursor = join(cursor, part);
      if (!pathEntryExists(cursor)) break;
      assertRegularDirectory(cursor);
    }
    return;
  }
  assertExternalAncestorChain(resolvedDir);
}

export function ensureRegularDirectoryTree(dirPath: string, root: string): void {
  assertExistingAncestorDirectories(dirPath, root);
  mkdirSync(dirPath, { recursive: true });
  assertExistingAncestorDirectories(dirPath, root);
  assertRegularDirectory(dirPath);
}

function resolveExistingPrefix(targetPath: string): string {
  let cursor = resolve(targetPath);
  const trailing: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cursor = parent;
  }
  const canonicalBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return trailing.length > 0 ? join(canonicalBase, ...trailing) : canonicalBase;
}

export function assertOutsideForbiddenDirs(installDir: string, root: string, label: string): void {
  const canonicalInstall = resolveExistingPrefix(installDir);
  for (const forbidden of ["target", "node_modules"] as const) {
    const canonicalForbidden = resolveExistingPrefix(join(root, forbidden));
    const rel = relative(canonicalForbidden, canonicalInstall);
    if (rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))) {
      throw new Error(`Refusing to install ${label} inside ${forbidden}/ directory: ${installDir}`);
    }
  }
}

export function streamRegularFileSha256(
  sourcePath: string,
  expectedSha256: string,
  label: string,
  destinationPath?: string,
): void {
  const sourceFd = openSync(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(sourceFd).isFile()) throw new Error(`Expected regular file: ${sourcePath}`);
    const destinationFd =
      destinationPath !== undefined
        ? openSync(
            destinationPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
            0o755,
          )
        : undefined;
    try {
      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
      while (true) {
        const bytesRead = readSync(sourceFd, buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        if (destinationFd !== undefined) {
          let written = 0;
          while (written < chunk.length) {
            written += writeSync(destinationFd, chunk, written, chunk.length - written);
          }
        }
      }
      const actual = hash.digest("hex");
      if (actual !== expectedSha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedSha256}, got ${actual}`);
      }
    } finally {
      if (destinationFd !== undefined) closeSync(destinationFd);
    }
  } finally {
    closeSync(sourceFd);
  }
}

export function verifyFileSha256(filePath: string, expectedSha256: string, label: string): void {
  assertRegularNonSymlinkFile(filePath);
  streamRegularFileSha256(filePath, expectedSha256, label);
}

export function appendGithubPath(binDir: string, githubPath = process.env.GITHUB_PATH): void {
  if (!githubPath) return;
  if (/[\r\n]/.test(binDir)) throw new Error("GITHUB_PATH entry must not contain newlines");
  const fd = openSync(
    githubPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile())
      throw new Error(`Expected regular non-symlink file: ${githubPath}`);
    writeSync(fd, `${binDir}\n`, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function selectUniqueTarBinaryEntry(archivePath: string, binaryName: string): string {
  const listed = spawnSync("tar", ["--list", "--gzip", "--file", archivePath], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (listed.error) throw listed.error;
  if (listed.status !== 0)
    throw new Error(`tar list failed (${listed.status}): ${listed.stderr.trim()}`);
  const escaped = binaryName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const nestedPattern = new RegExp(`^(?:\\./)?[A-Za-z0-9._-]+/${escaped}$`);
  const candidates: string[] = [];
  for (const rawLine of listed.stdout.split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("-") || entry.split("/").includes("..")) {
      throw new Error(`Unsafe archive entry path: ${entry}`);
    }
    if (entry === binaryName || entry === `./${binaryName}` || nestedPattern.test(entry)) {
      candidates.push(entry);
    }
  }
  if (candidates.length !== 1 || candidates[0] === undefined) {
    throw new Error(
      `Expected exactly 1 safe "${binaryName}" entry in archive, found ${candidates.length}`,
    );
  }
  return candidates[0];
}

export function findExtractedBinary(unpackDir: string, binaryName: string): string {
  const matches: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`Extracted archive contains unexpected symlink: ${fullPath}`);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && entry.name === binaryName) matches.push(fullPath);
    }
  };
  walk(unpackDir);
  if (matches.length !== 1 || matches[0] === undefined) {
    throw new Error(
      `Expected exactly 1 extracted "${binaryName}" binary in ${unpackDir}, found ${matches.length}`,
    );
  }
  assertRegularNonSymlinkFile(matches[0]);
  return matches[0];
}
