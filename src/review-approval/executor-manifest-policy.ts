import { lstatSync, realpathSync, type Stats } from "node:fs";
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
  hasNodeShebang,
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
} from "./executor-validator.ts";

export interface LoadedManifestResult {
  readonly manifestDirectory: string;
  readonly scripts: Readonly<Record<string, string>>;
  readonly binaryEntrypoints: readonly string[];
}

const BUILD_OUTPUT_DIRECTORIES = new Set(["dist", "build"]);
const UNSAFE_TARGET_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const UNSAFE_BINARY_NAME_PATTERN = /[\x00-\x1f\x7f\\/]/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasErrorCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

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
  const invalid = segments.some(
    (segment) => !segment || segment !== segment.trim() || segment === "." || segment === "..",
  );
  return invalid ? null : segments;
}

function inspectBuildOutputPath(
  canonicalRoot: string,
  manifestDirectory: string,
  segments: readonly string[],
): string | null {
  for (let index = 0; index < segments.length; index += 1) {
    const candidate = path.join(manifestDirectory, ...segments.slice(0, index + 1));
    if (!isInsideCanonicalRoot(canonicalRoot, candidate)) return "escapes repository root";
    const relativeEntry = toPosixRelative(canonicalRoot, candidate);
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

function validateBinaryTarget(
  canonicalRoot: string,
  manifestDirectory: string,
  config: ExecutorFreezeConfig,
  nonScriptKeysLocked: boolean,
  target: unknown,
  label: string,
  binaryEntrypoints: string[],
  problems: string[],
): void {
  if (typeof target !== "string") {
    problems.push(`${label} must be a string`);
    return;
  }
  const segments = splitSafeRelativeSegments(target, true);
  if (!segments) {
    problems.push(`${label} uses invalid or unsafe path "${target}"`);
    return;
  }
  const candidate = path.resolve(manifestDirectory, target);
  if (!isInsideCanonicalRoot(canonicalRoot, candidate)) {
    problems.push(`${label} escapes repository root`);
    return;
  }
  const isBuildOutput =
    segments.length >= 2 && BUILD_OUTPUT_DIRECTORIES.has(segments[0]!.toLowerCase());
  if (isBuildOutput && !nonScriptKeysLocked) {
    problems.push(
      `${label} references build-output path "${target}" while manifest non-script keys are not locked`,
    );
    return;
  }
  if (isBuildOutput && config.mode === "directory-lock") {
    const buildProblem = inspectBuildOutputPath(canonicalRoot, manifestDirectory, segments);
    if (buildProblem) problems.push(`${label} ${buildProblem}`);
    return;
  }
  const verified = verifyCanonicalFrozenFile(
    canonicalRoot,
    manifestDirectory,
    target,
    label,
    config,
    problems,
  );
  if (verified && (SOURCE_FILE_PATTERN.test(verified) || hasNodeShebang(verified))) {
    binaryEntrypoints.push(verified);
  }
}

function validateBinaryField(
  canonicalRoot: string,
  manifestDirectory: string,
  relativePath: string,
  manifest: Record<string, unknown>,
  config: ExecutorFreezeConfig,
  nonScriptKeysLocked: boolean,
  binaryEntrypoints: string[],
  problems: string[],
): void {
  if (
    Object.hasOwn(manifest, "directories") &&
    isPlainRecord(manifest.directories) &&
    Object.hasOwn(manifest.directories, "bin") &&
    manifest.directories.bin !== undefined
  ) {
    problems.push(`Manifest "${relativePath}" directories.bin is not supported`);
  }
  if (!Object.hasOwn(manifest, "bin") || manifest.bin === undefined) return;
  const labelPrefix = `Manifest "${relativePath}" bin`;
  if (typeof manifest.bin === "string") {
    validateBinaryTarget(
      canonicalRoot,
      manifestDirectory,
      config,
      nonScriptKeysLocked,
      manifest.bin,
      labelPrefix,
      binaryEntrypoints,
      problems,
    );
    return;
  }
  if (!isPlainRecord(manifest.bin)) {
    problems.push(`Manifest "${relativePath}" bin field must be a string or object`);
    return;
  }
  for (const [entryName, entryValue] of Object.entries(manifest.bin)) {
    const invalidName =
      !entryName ||
      entryName !== entryName.trim() ||
      entryName === "." ||
      entryName === ".." ||
      UNSAFE_BINARY_NAME_PATTERN.test(entryName);
    if (invalidName) {
      problems.push(`${labelPrefix} entry name "${entryName}" is invalid`);
      continue;
    }
    validateBinaryTarget(
      canonicalRoot,
      manifestDirectory,
      config,
      nonScriptKeysLocked,
      entryValue,
      `${labelPrefix} "${entryName}"`,
      binaryEntrypoints,
      problems,
    );
  }
}

export function readAndValidateManifest(
  canonicalRoot: string,
  manifestRelativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
  problems: string[],
): LoadedManifestResult | null {
  const verified = isRootManifest
    ? verifyCanonicalRegularFile(
        canonicalRoot,
        canonicalRoot,
        manifestRelativePath,
        `Manifest "${manifestRelativePath}"`,
        problems,
      )
    : verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        manifestRelativePath,
        `Manifest "${manifestRelativePath}"`,
        config,
        problems,
      );
  if (!verified) return null;
  let content: string;
  try {
    const raw = readRegularFileBytesNoFollow(verified, {
      maxBytes: 2 * 1024 * 1024,
      disallowHardLinks: true,
      label: manifestRelativePath,
    });
    if (raw.includes(0)) {
      problems.push(`Manifest "${manifestRelativePath}" contains binary NUL byte`);
      return null;
    }
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    problems.push(`Manifest "${manifestRelativePath}" cannot be read: ${detail}`);
    return null;
  }
  const parsed = parseStrictJsonObject(manifestRelativePath, content);
  if (typeof parsed === "string") {
    problems.push(`Manifest "${manifestRelativePath}" failed strict JSON validation: ${parsed}`);
    return null;
  }
  if (isRootManifest) {
    for (const field of getEffectiveFrozenPackageJsonFields(config)) {
      if (!Object.hasOwn(parsed, field)) {
        problems.push(`Manifest "${manifestRelativePath}" is missing frozen field "${field}"`);
      }
    }
  }
  const manifestDirectory = path.dirname(verified);
  const nonScriptKeysLocked =
    !isRootManifest ||
    isFrozenExecutorPath(manifestRelativePath, config) ||
    config.mode === "directory-lock";
  const binaryEntrypoints: string[] = [];
  validateBinaryField(
    canonicalRoot,
    manifestDirectory,
    manifestRelativePath,
    parsed,
    config,
    nonScriptKeysLocked,
    binaryEntrypoints,
    problems,
  );
  const scriptsRaw = parsed.scripts;
  if (scriptsRaw === undefined) {
    if (isRootManifest && config.frozenPackageJsonScripts.length > 0) {
      problems.push(`Manifest "${manifestRelativePath}" is missing required "scripts" object`);
    }
    return { manifestDirectory, scripts: {}, binaryEntrypoints };
  }
  if (!isPlainRecord(scriptsRaw)) {
    problems.push(`Manifest "${manifestRelativePath}" field "scripts" must be an object`);
    return { manifestDirectory, scripts: {}, binaryEntrypoints };
  }
  const scripts: Record<string, string> = {};
  for (const [name, value] of Object.entries(scriptsRaw)) {
    if (typeof value !== "string") {
      problems.push(`Manifest "${manifestRelativePath}" script "${name}" must be a string`);
      continue;
    }
    scripts[name] = value;
  }
  for (const hook of getEffectiveForbiddenLifecycleScripts(config)) {
    if (Object.hasOwn(scripts, hook)) {
      problems.push(`Manifest "${manifestRelativePath}" forbids lifecycle script "${hook}"`);
    }
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    for (const prefix of ["pre", "post"] as const) {
      const hookName = `${prefix}${scriptName}`;
      if (Object.hasOwn(scripts, hookName)) {
        problems.push(`Manifest "${manifestRelativePath}" forbids lifecycle hook "${hookName}"`);
      }
    }
    if (isRootManifest && (!Object.hasOwn(scripts, scriptName) || !scripts[scriptName]!.trim())) {
      problems.push(
        `Manifest "${manifestRelativePath}" is missing required frozen script "${scriptName}"`,
      );
    }
  }
  return { manifestDirectory, scripts, binaryEntrypoints };
}
