import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { hasNodeShebang } from "./executor-manifest.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";
import {
  collectRegularDirectoryFiles,
  extractBarePackageName,
  hasCanonicalRegularStat,
  isInsideCanonicalRoot,
  resolveAllLocalCandidates,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
  verifyCanonicalRoot,
} from "./executor-resolver.ts";
import { extractModuleSpecifiers, type ExtractedModuleSpecifiers } from "./executor-specifiers.ts";

export {
  collectRegularDirectoryFiles,
  extractBarePackageName,
  extractModuleSpecifiers,
  hasCanonicalRegularStat,
  isInsideCanonicalRoot,
  resolveAllLocalCandidates,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
  verifyCanonicalRoot,
  type ExtractedModuleSpecifiers,
};

export const SOURCE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
export const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/i;

const BINARY_EXTENSION_PATTERN = /\.(?:node|wasm)$/i;
const INERT_EXTENSION_PATTERN =
  /\.(?:json|jsonc|ya?ml|toml|lock|md|txt|sh|bash|zsh|sql|css|html|svg)$/i;
const ROOT_METADATA_BASENAMES = new Set([
  "LICENSE",
  "NOTICE",
  "CODEOWNERS",
  "Makefile",
  "Dockerfile",
  "Procfile",
]);
const POSIX_SHELL_SHEBANG_PATTERN =
  /^#!(?:\s*\/usr\/bin\/env(?:\s+-S)?\s+|\s*\/(?:[^/\s]+\/)*)(?:sh|bash|zsh|dash)(?:\s|$)/;

function readFileHeader(filePath: string): string {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(filePath, "r");
    const buffer = Buffer.alloc(128);
    const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function readFirstHeaderLine(filePath: string): string {
  const header = readFileHeader(filePath);
  if (!header || header.includes("\0")) return "";
  const newlineIndex = header.search(/[\r\n]/);
  return newlineIndex === -1 ? header : header.slice(0, newlineIndex);
}

function hasPosixShellShebang(filePath: string): boolean {
  return POSIX_SHELL_SHEBANG_PATTERN.test(readFirstHeaderLine(filePath));
}

function isInertFrozenFile(canonicalRoot: string, filePath: string): boolean {
  if (INERT_EXTENSION_PATTERN.test(filePath)) return true;
  const baseName = path.basename(filePath);
  if (baseName.startsWith(".")) return true;
  if (path.dirname(filePath) === canonicalRoot && ROOT_METADATA_BASENAMES.has(baseName)) {
    return true;
  }
  return hasPosixShellShebang(filePath);
}

export function checkTransitiveClosure(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  initialRoots: readonly string[],
  problems: string[],
): void {
  if (!verifyCanonicalRoot(canonicalRoot, problems)) return;
  const allowedBareImports = new Set(config.allowedBareImports);
  const allowedDynamicImportFiles = new Set<string>();
  for (const allowedFile of config.allowedDynamicImportFiles ?? []) {
    if (!isFrozenExecutorPath(allowedFile, config)) {
      problems.push(
        `allowedDynamicImportFiles entry "${allowedFile}" must reference a frozen executor path`,
      );
      continue;
    }
    allowedDynamicImportFiles.add(allowedFile);
  }
  const queue: string[] = [];
  for (const rootFile of initialRoots) {
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      toPosixRelative(canonicalRoot, rootFile),
      "Frozen closure root",
      config,
      problems,
    );
    if (!verified || verified.toLowerCase().endsWith(".json")) continue;
    if (BINARY_EXTENSION_PATTERN.test(verified)) {
      problems.push(
        `Frozen closure root is uninspectable binary module "${toPosixRelative(canonicalRoot, verified)}"`,
      );
    } else queue.push(verified);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile)) continue;
    const check = hasCanonicalRegularStat(canonicalRoot, currentFile, "file");
    if (!check.ok) continue;
    visited.add(currentFile);
    const rawBuffer = readFileSync(currentFile);
    if (rawBuffer.includes(0)) {
      problems.push(`Frozen module "${check.relativePath}" contains binary NUL byte`);
      continue;
    }
    const extracted = extractModuleSpecifiers(currentFile, rawBuffer.toString("utf8"));
    const dynamicImportAllowed =
      allowedDynamicImportFiles.has(check.relativePath) && !extracted.hasUnsafeLoaderReference;
    if (
      extracted.hasUnsafeLoaderReference ||
      (extracted.hasDynamicNonLiteralSpecifier && !dynamicImportAllowed)
    ) {
      problems.push(
        `Frozen module "${check.relativePath}" contains a dynamic or non-literal loader reference`,
      );
    }
    for (const invalid of extracted.invalidSpecifiers) {
      problems.push(`Frozen module "${check.relativePath}" uses invalid specifier "${invalid}"`);
    }
    for (const specifier of extracted.bareSpecifiers) {
      const packageName = extractBarePackageName(specifier)!;
      if (!allowedBareImports.has(packageName)) {
        problems.push(
          `Frozen module "${check.relativePath}" imports unallowlisted package "${packageName}"`,
        );
      }
    }
    for (const specifier of extracted.localSpecifiers) {
      const { existing, unresolvedPackageMain } = resolveAllLocalCandidates(
        canonicalRoot,
        currentFile,
        check.relativePath,
        specifier,
        config,
        problems,
      );
      if (existing.length === 0) {
        problems.push(
          `Frozen module "${check.relativePath}" has unresolved local import "${specifier}"`,
        );
        continue;
      }
      for (const candidate of existing) {
        const verified = verifyCanonicalFrozenFile(
          canonicalRoot,
          canonicalRoot,
          toPosixRelative(canonicalRoot, candidate),
          `Frozen module "${check.relativePath}"`,
          config,
          problems,
        );
        if (!verified || verified.toLowerCase().endsWith(".json")) continue;
        if (BINARY_EXTENSION_PATTERN.test(verified)) {
          problems.push(
            `Frozen module "${check.relativePath}" imports uninspectable binary module "${toPosixRelative(canonicalRoot, verified)}"`,
          );
          continue;
        }
        if (!visited.has(verified)) queue.push(verified);
      }
      if (unresolvedPackageMain) {
        problems.push(
          `Frozen module "${check.relativePath}" has unresolved local import "${specifier}"`,
        );
      }
    }
  }
}

export function collectFrozenClosureRoots(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  problems: string[],
  explicitEntrypoints: readonly string[] = [],
): string[] {
  if (!verifyCanonicalRoot(canonicalRoot, problems)) return [];
  const closureRoots: string[] = [];
  const handledExplicit = new Set<string>();
  const addClosureRoot = (filePath: string): void => {
    if (!closureRoots.includes(filePath)) closureRoots.push(filePath);
  };
  for (const relativePath of explicitEntrypoints) {
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      relativePath,
      "Frozen explicit entrypoint",
      config,
      problems,
    );
    if (!verified || verified.toLowerCase().endsWith(".json")) continue;
    handledExplicit.add(verified);
    if (BINARY_EXTENSION_PATTERN.test(verified)) {
      problems.push(
        `Frozen explicit entrypoint is uninspectable binary module "${toPosixRelative(canonicalRoot, verified)}"`,
      );
      continue;
    }
    addClosureRoot(verified);
  }
  for (const relativePath of config.exactFiles) {
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      relativePath,
      "Frozen exactFiles entry",
      config,
      problems,
    );
    if (!verified) continue;
    if (SOURCE_FILE_PATTERN.test(verified) || hasNodeShebang(verified)) {
      addClosureRoot(verified);
    } else if (handledExplicit.has(verified) || isInertFrozenFile(canonicalRoot, verified)) {
      continue;
    } else {
      problems.push(
        `Frozen exactFiles entry "${relativePath}" cannot be classified as an inspectable JavaScript/TypeScript entrypoint or known inert file`,
      );
    }
  }
  for (const prefix of config.prefixes) {
    const directoryPath = verifyCanonicalFrozenDirectory(
      canonicalRoot,
      canonicalRoot,
      prefix,
      "Frozen prefix",
      problems,
    );
    if (!directoryPath) continue;
    for (const filePath of collectRegularDirectoryFiles(canonicalRoot, directoryPath, problems)) {
      if (
        (SOURCE_FILE_PATTERN.test(filePath) && !TEST_FILE_PATTERN.test(filePath)) ||
        hasNodeShebang(filePath)
      ) {
        addClosureRoot(filePath);
      }
    }
  }
  return closureRoots;
}
