import { realpathSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { assertNormalizedRelativeFilePath } from "../config-validators.ts";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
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
  /\.(?:json|jsonc|ya?ml|toml|lock|md|txt|sh|bash|zsh|sql|css|html|svg|png|jpe?g|webp|otf|woff2?)$/i;
const STRICT_NODE_SHEBANG_PATTERN =
  /^#!\s*(?:\/usr\/bin\/env\s+node|\/(?:usr\/)?(?:local\/)?bin\/node)\s*$/;
const ROOT_METADATA_BASENAMES = new Set([
  "LICENSE",
  "NOTICE",
  "CODEOWNERS",
  "Makefile",
  "Dockerfile",
  "Procfile",
]);
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const DISCOVERY_FREEZE_CONFIG: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: [],
  prefixes: [],
  allowedBareImports: [],
  frozenPackageJsonScripts: [],
  allowedRootFiles: [],
  allowedSubdirectoryRoots: [],
};

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasInertExtensionOrMetadata(canonicalRoot: string, filePath: string): boolean {
  if (INERT_EXTENSION_PATTERN.test(filePath)) return true;
  const baseName = path.basename(filePath);
  if (baseName.startsWith(".")) return true;
  return path.dirname(filePath) === canonicalRoot && ROOT_METADATA_BASENAMES.has(baseName);
}

function readAndExtractSpecifiers(
  filePath: string,
  relativePath: string,
):
  | { readonly ok: true; readonly extracted: ExtractedModuleSpecifiers }
  | { readonly ok: false; readonly reason: string } {
  let rawBuffer: Buffer;
  try {
    rawBuffer = readRegularFileBytesNoFollow(filePath, {
      maxBytes: MAX_SOURCE_BYTES,
      disallowHardLinks: true,
      label: relativePath,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `cannot be read: ${detail}` };
  }
  if (rawBuffer.includes(0)) {
    return { ok: false, reason: "contains binary NUL byte" };
  }
  const sourceText = rawBuffer.toString("utf8");
  if (sourceText.startsWith("#!")) {
    const newlineIndex = sourceText.search(/[\r\n]/);
    const firstLine = newlineIndex === -1 ? sourceText : sourceText.slice(0, newlineIndex);
    if (!STRICT_NODE_SHEBANG_PATTERN.test(firstLine)) {
      return { ok: false, reason: "has unsupported or parameterized shebang" };
    }
  }
  return { ok: true, extracted: extractModuleSpecifiers(filePath, sourceText) };
}

function collectReviewedCheckPaths(config: ExecutorFreezeConfig): Set<string> {
  const reviewed = new Set<string>();
  for (const [entryPath, rule] of Object.entries(config.entrypointPolicy ?? {})) {
    if (rule.kind === "reviewed-check") reviewed.add(entryPath.toLowerCase());
  }
  return reviewed;
}

export function deriveExecutorFreezePaths(
  repositoryRoot: string,
  seeds: readonly string[],
): string[] {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(repositoryRoot);
  } catch {
    throw new Error(`Cannot resolve repository root "${repositoryRoot}"`);
  }
  const problems: string[] = [];
  const rootFiles: string[] = [];
  const discovered = new Set<string>();
  for (const seed of seeds) {
    if (
      typeof seed !== "string" ||
      seed.trim().length === 0 ||
      seed !== seed.trim() ||
      /[\x00-\x1f\x7f]/.test(seed)
    ) {
      throw new Error(`Invalid executor freeze seed path "${String(seed)}"`);
    }
    try {
      assertNormalizedRelativeFilePath(seed, "executor freeze seed");
    } catch {
      throw new Error(`Invalid executor freeze seed path "${seed}"`);
    }
    const candidate = path.resolve(canonicalRoot, seed);
    const check = hasCanonicalRegularStat(canonicalRoot, candidate, "file");
    if (!check.ok) {
      throw new Error(`Executor freeze seed "${seed}" is invalid (${check.reason})`);
    }
    if (BINARY_EXTENSION_PATTERN.test(candidate)) {
      throw new Error(
        `Executor freeze seed is uninspectable binary module "${check.relativePath}"`,
      );
    }
    discovered.add(check.relativePath);
    rootFiles.push(candidate);
  }
  walkTransitiveClosure(canonicalRoot, DISCOVERY_FREEZE_CONFIG, rootFiles, problems, {
    checkBareImports: false,
    requireExactLocalSpecifiers: true,
    discoveredPaths: discovered,
  });
  if (problems.length > 0) throw new Error(problems.join("; "));
  return [...discovered].sort(compareCodePoints);
}

interface TransitiveClosureOptions {
  readonly checkBareImports: boolean;
  readonly requireExactLocalSpecifiers: boolean;
  readonly discoveredPaths?: Set<string>;
}

export function checkTransitiveClosure(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  initialRoots: readonly string[],
  problems: string[],
): void {
  walkTransitiveClosure(canonicalRoot, config, initialRoots, problems, {
    checkBareImports: true,
    requireExactLocalSpecifiers: false,
  });
}

export function inspectTransitiveClosure(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  initialRoots: readonly string[],
  problems: string[],
): string[] {
  const discoveredPaths = new Set<string>();
  walkTransitiveClosure(canonicalRoot, config, initialRoots, problems, {
    checkBareImports: true,
    requireExactLocalSpecifiers: false,
    discoveredPaths,
  });
  return [...discoveredPaths].sort(compareCodePoints);
}

function walkTransitiveClosure(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  initialRoots: readonly string[],
  problems: string[],
  options: TransitiveClosureOptions,
): void {
  if (!verifyCanonicalRoot(canonicalRoot, problems)) return;
  const { checkBareImports, requireExactLocalSpecifiers, discoveredPaths } = options;
  const allowedBareImports = new Set(config.allowedBareImports);
  const reviewedCheckPaths = collectReviewedCheckPaths(config);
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
    if (!verified) continue;
    const relativePath = toPosixRelative(canonicalRoot, verified);
    if (BINARY_EXTENSION_PATTERN.test(verified)) {
      problems.push(`Frozen closure root is uninspectable binary module "${relativePath}"`);
      continue;
    }
    discoveredPaths?.add(relativePath);
    if (!verified.toLowerCase().endsWith(".json")) queue.push(verified);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile)) continue;
    const check = hasCanonicalRegularStat(canonicalRoot, currentFile, "file");
    if (!check.ok) continue;
    visited.add(currentFile);
    const inspected = readAndExtractSpecifiers(currentFile, check.relativePath);
    if (!inspected.ok) {
      problems.push(`Frozen module "${check.relativePath}" ${inspected.reason}`);
      continue;
    }
    const { extracted } = inspected;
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
    if (checkBareImports) {
      for (const specifier of extracted.bareSpecifiers) {
        const packageName = extractBarePackageName(specifier)!;
        if (!allowedBareImports.has(packageName)) {
          problems.push(
            `Frozen module "${check.relativePath}" imports unallowlisted package "${packageName}"`,
          );
        }
      }
    }
    for (const specifier of extracted.localSpecifiers) {
      const { existing, absent, exactMatch, absentSubstitutionShadows, unresolvedPackageMain } =
        resolveAllLocalCandidates(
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
      const shadowCandidates = exactMatch ? absentSubstitutionShadows : absent;
      if (!exactMatch || shadowCandidates.length > 0) {
        if (requireExactLocalSpecifiers) {
          problems.push(
            `Frozen module "${check.relativePath}" uses non-exact local import "${specifier}"; use an explicit existing file path or freeze the enclosing directory via prefixes`,
          );
        } else {
          for (const candidate of shadowCandidates) {
            if (!isInsideCanonicalRoot(canonicalRoot, candidate)) {
              problems.push(
                `Frozen module "${check.relativePath}" has local resolution candidate escaping repository root for "${specifier}"`,
              );
              continue;
            }
            const candidateRelative = toPosixRelative(canonicalRoot, candidate);
            if (!isFrozenExecutorPath(candidateRelative, config)) {
              problems.push(
                `Frozen module "${check.relativePath}" has unfrozen local resolution candidate "${candidateRelative}"`,
              );
            }
          }
        }
      }
      for (const candidate of existing) {
        const candidateRelative = toPosixRelative(canonicalRoot, candidate);
        if (reviewedCheckPaths.has(candidateRelative.toLowerCase())) {
          verifyCanonicalRegularFile(
            canonicalRoot,
            canonicalRoot,
            candidateRelative,
            `Frozen module "${check.relativePath}"`,
            problems,
          );
          problems.push(
            `Frozen module "${check.relativePath}" must not import reviewed-check path "${candidateRelative}"`,
          );
          continue;
        }
        const verified = verifyCanonicalFrozenFile(
          canonicalRoot,
          canonicalRoot,
          candidateRelative,
          `Frozen module "${check.relativePath}"`,
          config,
          problems,
        );
        if (!verified) continue;
        const verifiedRelative = toPosixRelative(canonicalRoot, verified);
        if (BINARY_EXTENSION_PATTERN.test(verified)) {
          problems.push(
            `Frozen module "${check.relativePath}" imports uninspectable binary module "${verifiedRelative}"`,
          );
          continue;
        }
        discoveredPaths?.add(verifiedRelative);
        if (verified.toLowerCase().endsWith(".json")) continue;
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

function classifyFrozenEntry(
  canonicalRoot: string,
  verified: string,
  relativePath: string,
  sourceLabel: string,
  handledExplicit: ReadonlySet<string>,
  closureRoots: string[],
  problems: string[],
): void {
  if (SOURCE_FILE_PATTERN.test(verified)) {
    if (!closureRoots.includes(verified)) closureRoots.push(verified);
  } else if (
    handledExplicit.has(verified) ||
    hasInertExtensionOrMetadata(canonicalRoot, verified)
  ) {
    return;
  } else {
    problems.push(
      `Frozen ${sourceLabel} entry "${relativePath}" cannot be classified as an inspectable JavaScript/TypeScript entrypoint or known inert file`,
    );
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
  const reviewedCheckPaths = collectReviewedCheckPaths(config);
  const configuredRoots = new Set<string>(explicitEntrypoints);
  for (const seedPath of config.entrypointSeeds ?? []) configuredRoots.add(seedPath);
  for (const [entryPath, rule] of Object.entries(config.entrypointPolicy ?? {})) {
    if (rule.kind === "frozen-executor") configuredRoots.add(entryPath);
  }
  for (const relativePath of configuredRoots) {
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
    classifyFrozenEntry(
      canonicalRoot,
      verified,
      relativePath,
      "exactFiles",
      handledExplicit,
      closureRoots,
      problems,
    );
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
      const relativePath = toPosixRelative(canonicalRoot, filePath);
      if (TEST_FILE_PATTERN.test(filePath) || reviewedCheckPaths.has(relativePath.toLowerCase())) {
        continue;
      }
      classifyFrozenEntry(
        canonicalRoot,
        filePath,
        relativePath,
        "prefix",
        handledExplicit,
        closureRoots,
        problems,
      );
    }
  }
  return closureRoots;
}
