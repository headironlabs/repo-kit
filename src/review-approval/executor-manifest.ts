import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import {
  getEffectiveForbiddenLifecycleScripts,
  getEffectiveFrozenPackageJsonFields,
  isFrozenExecutorPath,
  parseStrictJsonObject,
} from "./executor-policy.ts";
import {
  SOURCE_FILE_PATTERN,
  STRICT_NODE_SHEBANG_PATTERN,
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
} from "./executor-validator.ts";

export type ShellCommandValidator = (
  command: string,
  canonicalRoot: string,
  workingDirectory: string,
  label: string,
  config: ExecutorFreezeConfig,
  explicitEntrypoints: Set<string>,
  problems: string[],
) => void;

export interface CheckManifestOptions {
  readonly validateCommand?: ShellCommandValidator;
  readonly nonScriptKeysLocked?: boolean;
}

export interface LoadedManifest {
  readonly fullPath: string;
  readonly manifest: Record<string, unknown>;
}

export interface LoadedManifestScripts {
  readonly fullPath: string;
  readonly scripts: Readonly<Record<string, unknown>>;
}

interface ManifestContext {
  readonly canonicalRoot: string;
  readonly manifestDirectory: string;
  readonly relativePath: string;
  readonly config: ExecutorFreezeConfig;
  readonly nonScriptKeysLocked: boolean;
  readonly explicitEntrypoints: Set<string>;
  readonly problems: string[];
}

const BUILD_OUTPUT_DIRECTORIES = new Set(["dist", "build"]);
const UNSAFE_TARGET_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const UNSAFE_BINARY_NAME_PATTERN = /[\x00-\x1f\x7f\\/]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const MAX_BINARY_SOURCE_BYTES = 2 * 1024 * 1024;
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
const ASSIGNMENT_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const OPEN_NO_FOLLOW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasErrorCode = (error: unknown, expectedCode: string): boolean =>
  error instanceof Error && "code" in error && error.code === expectedCode;
const failNull = (problems: string[], message: string): null => {
  problems.push(message);
  return null;
};

export function readRegularNoFollow<Result>(
  filePath: string,
  reader: (descriptor: number) => Result,
): Result | null {
  let descriptor: number | null = null;
  try {
    const expectedMetadata = lstatSync(filePath);
    if (
      expectedMetadata.isSymbolicLink() ||
      !expectedMetadata.isFile() ||
      expectedMetadata.nlink > 1
    ) {
      return null;
    }
    descriptor = openSync(filePath, OPEN_NO_FOLLOW_FLAGS);
    const openedMetadata = fstatSync(descriptor);
    const unchanged =
      openedMetadata.isFile() &&
      openedMetadata.nlink === 1 &&
      openedMetadata.dev === expectedMetadata.dev &&
      openedMetadata.ino === expectedMetadata.ino;
    return unchanged ? reader(descriptor) : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function isNodeShebangLine(firstLine: string): boolean {
  if (!firstLine.startsWith("#!") || firstLine.includes("\0")) return false;
  const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
  const executable = tokens[0];
  if (!executable?.startsWith("/")) return false;
  const executableName = path.posix.basename(executable);
  if (executableName === "node") return true;
  if (executableName !== "env") return false;
  let afterSeparator = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterSeparator && token === "--") afterSeparator = true;
    else if (!afterSeparator && ENV_VALUE_OPTIONS.has(token)) index += 1;
    else if (!afterSeparator && (token.startsWith("-") || ASSIGNMENT_PREFIX_PATTERN.test(token))) {
      continue;
    } else return path.posix.basename(token) === "node";
  }
  return false;
}

export function hasNodeShebang(filePath: string): boolean {
  return (
    readRegularNoFollow(filePath, (descriptor) => {
      const buffer = Buffer.alloc(512);
      const header = buffer
        .subarray(0, readSync(descriptor, buffer, 0, buffer.length, 0))
        .toString("utf8");
      const newlineIndex = header.search(/[\r\n]/);
      return isNodeShebangLine(newlineIndex === -1 ? header : header.slice(0, newlineIndex));
    }) ?? false
  );
}

function splitSafeRelativeSegments(target: string, allowLeadingDotSlash: boolean): string[] | null {
  if (
    !target.trim() ||
    target !== target.trim() ||
    path.isAbsolute(target) ||
    WINDOWS_DRIVE_PATTERN.test(target) ||
    UNSAFE_TARGET_PATTERN.test(target)
  ) {
    return null;
  }
  const trimmed = allowLeadingDotSlash && target.startsWith("./") ? target.slice(2) : target;
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  const invalidSegment = segments.some(
    (segment) => !segment || segment !== segment.trim() || segment === "." || segment === "..",
  );
  return invalidSegment ? null : segments;
}

function inspectBuildOutputPath(
  context: ManifestContext,
  segments: readonly string[],
): string | null {
  for (let index = 0; index < segments.length; index += 1) {
    const candidate = path.join(context.manifestDirectory, ...segments.slice(0, index + 1));
    if (!isInsideCanonicalRoot(context.canonicalRoot, candidate)) return "escapes repository root";
    const relativeEntry = toPosixRelative(context.canonicalRoot, candidate);
    let metadata: Stats;
    try {
      metadata = lstatSync(candidate);
    } catch (error: unknown) {
      return hasErrorCode(error, "ENOENT") ? null : `cannot inspect "${relativeEntry}"`;
    }
    if (metadata.isSymbolicLink()) return `traverses symbolic link "${relativeEntry}"`;
    const isLeaf = index === segments.length - 1;
    if (!isLeaf && !metadata.isDirectory()) return `has non-directory ancestor "${relativeEntry}"`;
    if (isLeaf && !metadata.isFile()) return `references non-regular file "${relativeEntry}"`;
    if (isLeaf && metadata.nlink > 1) return `references hardlinked file "${relativeEntry}"`;
    try {
      if (realpathSync.native(candidate) !== candidate) {
        return `uses non-canonical or symlinked path "${relativeEntry}"`;
      }
    } catch {
      return `cannot resolve canonical path "${relativeEntry}"`;
    }
  }
  return null;
}

function hasStrictNodeShebang(filePath: string, label: string): boolean {
  try {
    const rawBuffer = readRegularFileBytesNoFollow(filePath, {
      maxBytes: MAX_BINARY_SOURCE_BYTES,
      disallowHardLinks: true,
      label,
    });
    if (rawBuffer.includes(0)) return false;
    const content = rawBuffer.toString("utf8");
    const newlineIndex = content.search(/[\r\n]/);
    const firstLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);
    return STRICT_NODE_SHEBANG_PATTERN.test(firstLine);
  } catch {
    return false;
  }
}

export function registerFrozenNodeEntrypoint(
  canonicalRoot: string,
  baseDirectory: string,
  rawTarget: string,
  label: string,
  config: ExecutorFreezeConfig,
  explicitEntrypoints: Set<string>,
  problems: string[],
): boolean {
  const verified = verifyCanonicalFrozenFile(
    canonicalRoot,
    baseDirectory,
    rawTarget,
    label,
    config,
    problems,
  );
  if (!verified) return false;
  const relativeTarget = toPosixRelative(canonicalRoot, verified);
  if (SOURCE_FILE_PATTERN.test(verified)) {
    explicitEntrypoints.add(relativeTarget);
    return true;
  }
  if (verified.toLowerCase().endsWith(".json")) {
    problems.push(`${label} must not reference a JSON file "${rawTarget}"`);
    return false;
  }
  const entrypointPolicy = config.entrypointPolicy;
  const isExplicitFrozenEntrypoint =
    (config.entrypointSeeds ?? []).includes(relativeTarget) ||
    (entrypointPolicy !== undefined &&
      Object.hasOwn(entrypointPolicy, relativeTarget) &&
      entrypointPolicy[relativeTarget]?.kind === "frozen-executor");
  if (!isExplicitFrozenEntrypoint) {
    problems.push(
      `${label} must reference a JavaScript/TypeScript entrypoint or a configured frozen-executor entrypoint`,
    );
    return false;
  }
  if (!hasStrictNodeShebang(verified, label)) {
    problems.push(
      `${label} must start with a strict argument-free Node shebang for "${rawTarget}"`,
    );
    return false;
  }
  explicitEntrypoints.add(relativeTarget);
  return true;
}

function validateBinaryTarget(context: ManifestContext, target: unknown, label: string): void {
  if (typeof target !== "string") return void context.problems.push(`${label} must be a string`);
  const segments = splitSafeRelativeSegments(target, true);
  if (!segments) {
    return void context.problems.push(`${label} uses invalid or unsafe path "${target}"`);
  }
  const candidate = path.resolve(context.manifestDirectory, target);
  if (!isInsideCanonicalRoot(context.canonicalRoot, candidate)) {
    return void context.problems.push(`${label} escapes repository root`);
  }
  const isBuildOutput =
    segments.length >= 2 && BUILD_OUTPUT_DIRECTORIES.has(segments[0]!.toLowerCase());
  if (isBuildOutput && !context.nonScriptKeysLocked) {
    return void context.problems.push(
      `${label} references build-output path "${target}" while manifest non-script keys are not locked`,
    );
  }
  if (isBuildOutput && context.config.mode === "directory-lock") {
    const buildProblem = inspectBuildOutputPath(context, segments);
    if (buildProblem) context.problems.push(`${label} ${buildProblem}`);
    return;
  }
  const verified = verifyCanonicalFrozenFile(
    context.canonicalRoot,
    context.manifestDirectory,
    target,
    label,
    context.config,
    context.problems,
  );
  if (verified && (SOURCE_FILE_PATTERN.test(verified) || hasNodeShebang(verified))) {
    context.explicitEntrypoints.add(toPosixRelative(context.canonicalRoot, verified));
  }
}

function validateBinaryField(context: ManifestContext, manifest: Record<string, unknown>): void {
  if (
    Object.hasOwn(manifest, "directories") &&
    isPlainRecord(manifest.directories) &&
    Object.hasOwn(manifest.directories, "bin") &&
    manifest.directories.bin !== undefined
  ) {
    context.problems.push(`${context.relativePath} directories.bin is not supported`);
  }
  if (!Object.hasOwn(manifest, "bin") || manifest.bin === undefined) return;
  const labelPrefix = `Manifest "${context.relativePath}" bin`;
  if (typeof manifest.bin === "string") {
    return void validateBinaryTarget(context, manifest.bin, labelPrefix);
  }
  if (!isPlainRecord(manifest.bin)) {
    return void context.problems.push(
      `${context.relativePath} bin field must be a string or object`,
    );
  }
  for (const [entryName, entryValue] of Object.entries(manifest.bin)) {
    const invalidName =
      !entryName ||
      entryName !== entryName.trim() ||
      entryName === "." ||
      entryName === ".." ||
      UNSAFE_BINARY_NAME_PATTERN.test(entryName);
    if (invalidName) {
      context.problems.push(`${labelPrefix} entry name "${entryName}" is invalid`);
      continue;
    }
    validateBinaryTarget(context, entryValue, `${labelPrefix} "${entryName}"`);
  }
}

function readScriptsRecord(
  manifest: Record<string, unknown>,
  relativePath: string,
  problems: string[],
): Record<string, unknown> | null {
  if (!Object.hasOwn(manifest, "scripts") || manifest.scripts === undefined) return {};
  return isPlainRecord(manifest.scripts)
    ? manifest.scripts
    : failNull(problems, `${relativePath} scripts field must be an object`);
}

export function readManifestObject(
  canonicalRoot: string,
  relativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
  problems: string[],
): LoadedManifest | null {
  const label = `Manifest "${relativePath}"`;
  if (!splitSafeRelativeSegments(relativePath, false)) {
    return failNull(problems, `${label} uses invalid or unsafe relative path`);
  }
  if (isRootManifest && relativePath !== "package.json") {
    return failNull(problems, `${label} root manifest must be "package.json"`);
  }
  const fullPath = isRootManifest
    ? verifyCanonicalRegularFile(canonicalRoot, canonicalRoot, relativePath, label, problems)
    : verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relativePath,
        label,
        config,
        problems,
      );
  if (!fullPath) return null;
  const rawContent = readRegularNoFollow(fullPath, (descriptor) =>
    readFileSync(descriptor, "utf8"),
  );
  if (rawContent === null) {
    return failNull(problems, `${label} cannot be read as a regular non-symlink file`);
  }
  const parsed = parseStrictJsonObject(relativePath, rawContent);
  return typeof parsed === "string" ? failNull(problems, parsed) : { fullPath, manifest: parsed };
}

export function readManifestScripts(
  canonicalRoot: string,
  relativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
  problems: string[],
): LoadedManifestScripts | null {
  const loaded = readManifestObject(canonicalRoot, relativePath, config, isRootManifest, problems);
  if (!loaded) return null;
  const scripts = readScriptsRecord(loaded.manifest, relativePath, problems);
  return scripts ? { fullPath: loaded.fullPath, scripts } : null;
}

export function checkManifestFile(
  canonicalRoot: string,
  relativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
  explicitEntrypoints: Set<string>,
  problems: string[],
  options?: CheckManifestOptions,
): void {
  const loaded = readManifestObject(canonicalRoot, relativePath, config, isRootManifest, problems);
  if (!loaded) return;
  const { fullPath, manifest } = loaded;
  // In directory-lock mode, evaluatePackageJsonPolicy locks all non-scripts keys during PR gating.
  const context: ManifestContext = {
    canonicalRoot,
    manifestDirectory: path.dirname(fullPath),
    relativePath,
    config,
    nonScriptKeysLocked:
      options?.nonScriptKeysLocked ??
      (!isRootManifest ||
        isFrozenExecutorPath(relativePath, config) ||
        config.mode === "directory-lock"),
    explicitEntrypoints,
    problems,
  };
  if (isRootManifest) {
    for (const field of getEffectiveFrozenPackageJsonFields(config)) {
      if (!Object.hasOwn(manifest, field)) {
        problems.push(`package.json missing frozen field "${field}"`);
      }
    }
  }
  validateBinaryField(context, manifest);
  const scripts = readScriptsRecord(manifest, relativePath, problems);
  if (!scripts) return;
  for (const hook of getEffectiveForbiddenLifecycleScripts(config)) {
    if (Object.hasOwn(scripts, hook)) {
      problems.push(`${relativePath} contains forbidden lifecycle script "${hook}"`);
    }
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    for (const prefix of ["pre", "post"] as const) {
      if (Object.hasOwn(scripts, `${prefix}${scriptName}`)) {
        problems.push(`${relativePath} contains forbidden hook "${prefix}${scriptName}"`);
      }
    }
    if (!Object.hasOwn(scripts, scriptName)) {
      if (isRootManifest) problems.push(`package.json missing frozen script "${scriptName}"`);
      continue;
    }
    const scriptValue = scripts[scriptName];
    if (typeof scriptValue !== "string") {
      problems.push(`${relativePath} frozen script "${scriptName}" must be a string`);
      continue;
    }
    options?.validateCommand?.(
      scriptValue,
      canonicalRoot,
      context.manifestDirectory,
      `Frozen script "${scriptName}" in "${relativePath}"`,
      config,
      explicitEntrypoints,
      problems,
    );
  }
}
