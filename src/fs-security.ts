import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";

export interface ReadRegularFileOptions {
  readonly maxBytes?: number;
  readonly disallowHardLinks?: boolean;
  readonly label?: string;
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

export function assertRegularDirectory(dirPath: string): Stats {
  const info = lstatSync(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory: ${dirPath}`);
  }
  return info;
}

export function assertRegularNonSymlinkFile(filePath: string): Stats {
  const info = lstatSync(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Expected regular non-symlink file: ${filePath}`);
  }
  return info;
}

export function readRegularFileBytesNoFollow(
  filePath: string,
  options: ReadRegularFileOptions = {},
): Buffer {
  const label = options.label ?? filePath;
  const linkStat = lstatSync(filePath);
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new Error(`Expected regular non-symlink file: ${label}`);
  }
  if (options.disallowHardLinks && linkStat.nlink > 1) {
    throw new Error(`Expected unlinked regular file (nlink=1): ${label}`);
  }
  if (options.maxBytes !== undefined && linkStat.size > options.maxBytes) {
    throw new Error(`File exceeds maximum size (${options.maxBytes} bytes): ${label}`);
  }
  const descriptor = openSync(
    filePath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const openedStat = fstatSync(descriptor);
    if (
      !openedStat.isFile() ||
      openedStat.dev !== linkStat.dev ||
      openedStat.ino !== linkStat.ino
    ) {
      throw new Error(`File changed or is not a regular file: ${label}`);
    }
    if (options.disallowHardLinks && openedStat.nlink > 1) {
      throw new Error(`Expected unlinked regular file (nlink=1): ${label}`);
    }
    if (options.maxBytes !== undefined && openedStat.size > options.maxBytes) {
      throw new Error(`File exceeds maximum size (${options.maxBytes} bytes): ${label}`);
    }
    const content = readFileSync(descriptor);
    if (options.maxBytes !== undefined && content.length > options.maxBytes) {
      throw new Error(`File exceeds maximum size (${options.maxBytes} bytes): ${label}`);
    }
    return content;
  } finally {
    closeSync(descriptor);
  }
}

export function isTrustedPosixOwnershipAndMode(
  stat: { readonly uid: number; readonly mode: number },
  currentUid: number,
  allowStickyRootAncestor = false,
): boolean {
  const trustedOwner = stat.uid === 0 || stat.uid === currentUid;
  if (!trustedOwner) return false;
  if ((stat.mode & 0o022) === 0) return true;
  return allowStickyRootAncestor && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
}

export function assertTrustedDirectoryChain(
  canonicalDir: string,
  currentUid: number,
  label: string,
  allowStickyRootLeaf = false,
): void {
  let cursor = canonicalDir;
  while (true) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${label} chain contains non-directory or symlink: "${cursor}"`);
    }
    const allowStickyRoot = allowStickyRootLeaf || cursor !== canonicalDir;
    if (!isTrustedPosixOwnershipAndMode(info, currentUid, allowStickyRoot)) {
      throw new Error(
        `${label} must be owned by root or current uid without group/world write: "${cursor}"`,
      );
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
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
  for (const entry of existingChain) {
    const info = assertRegularDirectory(entry);
    if (currentUid === undefined) continue;
    const isLeaf = entry === resolvedDir;
    if (!isTrustedPosixOwnershipAndMode(info, currentUid, !isLeaf)) {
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
