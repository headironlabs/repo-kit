import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { defineRepoKitConfig, type RepoKitConfig } from "./config.ts";
import { isPlainObject } from "./config-validators.ts";

export { defineRepoKitConfig, type RepoKitConfig } from "./config.ts";

const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;

function assertValidConfigRelativePath(configRelativePath: string): readonly string[] {
  const invalidPrefix =
    typeof configRelativePath !== "string" ||
    configRelativePath.trim().length === 0 ||
    configRelativePath !== configRelativePath.trim() ||
    ASCII_CONTROL_PATTERN.test(configRelativePath) ||
    configRelativePath.includes("\\") ||
    isAbsolute(configRelativePath) ||
    posix.isAbsolute(configRelativePath) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(configRelativePath) ||
    configRelativePath.endsWith("/");
  if (invalidPrefix)
    throw new Error(`Invalid config relative path: ${JSON.stringify(configRelativePath)}`);
  const segments = configRelativePath.split("/");
  const hasBadSegment = segments.some(
    (segment) => segment.length === 0 || segment === "." || segment === "..",
  );
  if (hasBadSegment || posix.normalize(configRelativePath) !== configRelativePath) {
    throw new Error(`Invalid normalized config relative path: ${configRelativePath}`);
  }
  return segments;
}

function resolveCanonicalWorkspaceRoot(workspaceRoot: string): string {
  if (
    typeof workspaceRoot !== "string" ||
    !workspaceRoot.trim() ||
    ASCII_CONTROL_PATTERN.test(workspaceRoot)
  ) {
    throw new Error(`Invalid workspace root: ${JSON.stringify(workspaceRoot)}`);
  }
  const resolvedRoot = resolve(workspaceRoot);
  // Reject a symlinked workspaceRoot leaf while allowing OS prefixes (e.g. /var -> /private/var).
  const rootStatus = lstatSync(resolvedRoot);
  if (rootStatus.isSymbolicLink() || !rootStatus.isDirectory()) {
    throw new Error(`Workspace root must be a regular directory: ${workspaceRoot}`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const canonicalStatus = lstatSync(canonicalRoot);
  if (canonicalStatus.isSymbolicLink() || !canonicalStatus.isDirectory()) {
    throw new Error(`Canonical workspace root must be a regular directory: ${canonicalRoot}`);
  }
  return canonicalRoot;
}

function assertRegularFileUnchanged(filePath: string, expectedStatus: Stats): void {
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const descriptor = openSync(filePath, openFlags);
  try {
    const openedStatus = fstatSync(descriptor);
    const unchanged =
      openedStatus.isFile() &&
      openedStatus.dev === expectedStatus.dev &&
      openedStatus.ino === expectedStatus.ino;
    if (!unchanged) throw new Error(`Config file changed or is not a regular file: ${filePath}`);
  } finally {
    closeSync(descriptor);
  }
}

function resolveSafeConfigFilePath(
  canonicalRoot: string,
  segments: readonly string[],
  configRelativePath: string,
): string {
  let cursor = canonicalRoot;
  let leafStatus: Stats | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index]!);
    const entryStatus = lstatSync(cursor);
    if (entryStatus.isSymbolicLink()) {
      throw new Error(`Config path must not traverse symlinks: ${configRelativePath}`);
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf && !entryStatus.isFile()) {
      throw new Error(`Config path must point to a regular file: ${configRelativePath}`);
    }
    if (!isLeaf && !entryStatus.isDirectory()) {
      throw new Error(`Config parent path must be a regular directory: ${configRelativePath}`);
    }
    if (isLeaf) leafStatus = entryStatus;
  }
  const realCandidate = realpathSync(cursor);
  const relativePath = relative(canonicalRoot, realCandidate);
  const escapesRoot =
    realCandidate !== cursor ||
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath);
  if (leafStatus === undefined || escapesRoot) {
    throw new Error(`Config path escapes workspace root: ${configRelativePath}`);
  }
  assertRegularFileUnchanged(realCandidate, leafStatus);
  return realCandidate;
}

function validateLoadedConfigExport(
  defaultExport: unknown,
  configRelativePath: string,
): Readonly<RepoKitConfig> {
  if (!isPlainObject(defaultExport)) {
    throw new Error(`Config file "${configRelativePath}" must export a plain RepoKitConfig object`);
  }
  const hasSections =
    isPlainObject(defaultExport.identity) &&
    isPlainObject(defaultExport.guardrails) &&
    isPlainObject(defaultExport.guardrails.limits);
  if (!hasSections) {
    throw new Error(
      `Config file "${configRelativePath}" must include identity, guardrails, and limits objects`,
    );
  }
  return defineRepoKitConfig(defaultExport as unknown as RepoKitConfig);
}

export async function loadRepoKitConfig(
  workspaceRoot: string,
  configRelativePath = "repo-kit.config.ts",
): Promise<Readonly<RepoKitConfig>> {
  const segments = assertValidConfigRelativePath(configRelativePath);
  const canonicalRoot = resolveCanonicalWorkspaceRoot(workspaceRoot);
  const configFilePath = resolveSafeConfigFilePath(canonicalRoot, segments, configRelativePath);
  const moduleNamespace = (await import(pathToFileURL(configFilePath).href)) as Record<
    string,
    unknown
  >;
  return validateLoadedConfigExport(moduleNamespace.default, configRelativePath);
}
