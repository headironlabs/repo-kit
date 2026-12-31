import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { RepoKitConfig } from "../config.ts";
import { assertExistingAncestorDirectories, readRegularFileBytesNoFollow } from "../fs-security.ts";
import {
  checkClippyThreshold,
  evaluateFileLineLimits,
  evaluateFunctionLineLimits,
  type LimitCheckOptions,
} from "./limits.ts";
import { checkForbiddenRepoTerms, checkIdentifierNaming, type TrackedRawFile } from "./naming.ts";
import { checkOpenApiGuardrails } from "./openapi.ts";
import { checkRustCrateGraph } from "./rust-crates.ts";
import { checkRustModuleLayout, checkRustTooManyLinesAllow } from "./rust.ts";
import { compareViolations, type GuardrailViolation, type TrackedTextFile } from "./scanners.ts";
import { checkSqlGuardrails } from "./sql.ts";

export interface TrackedRepositoryFiles {
  readonly repoRoot: string;
  readonly rawFiles: TrackedRawFile[];
  readonly textFiles: TrackedTextFile[];
}

export interface CoreGuardrailOptions extends LimitCheckOptions {
  readonly binaryAssetPaths?: readonly string[];
}

export interface CoreGuardrailRunOptions extends CoreGuardrailOptions {
  readonly config: Readonly<RepoKitConfig>;
  readonly repoRoot: string;
}

export interface GuardrailsRunResult {
  readonly violations: GuardrailViolation[];
  readonly warnings: GuardrailViolation[];
}

const NON_BINARY_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".cjs",
  ".css",
  ".cts",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".lock",
  ".md",
  ".mjs",
  ".mts",
  ".rs",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
]);

const NON_BINARY_SOURCE_BASENAMES: ReadonlySet<string> = new Set([
  ".clippy.toml",
  ".dockerignore",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".nvmrc",
  ".tool-versions",
  "agents.md",
  "cargo.lock",
  "cargo.toml",
  "clippy.toml",
  "dockerfile",
  "makefile",
  "procfile",
]);

const GIT_INDEX_HEADER_PATTERN = /^[0-7]{6} [0-9a-f]{40,64} [0-3]$/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;

const cmpAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function isSafeTrackedRelativePath(relPath: string): boolean {
  if (
    !relPath ||
    relPath === "." ||
    relPath.endsWith("/") ||
    isAbsolute(relPath) ||
    posix.isAbsolute(relPath) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(relPath) ||
    relPath.includes("\\") ||
    ASCII_CONTROL_PATTERN.test(relPath)
  ) {
    return false;
  }
  const segments = relPath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return false;
  }
  return posix.normalize(relPath) === relPath;
}

function isNonBinarySourceOrManifestPath(relPath: string): boolean {
  const base = posix.basename(relPath).toLowerCase();
  if (NON_BINARY_SOURCE_BASENAMES.has(base)) return true;
  const ext = posix.extname(base);
  return ext.length > 0 && NON_BINARY_SOURCE_EXTENSIONS.has(ext);
}

function buildBinaryAssetPathSet(paths?: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>();
  if (!paths || paths.length === 0) return allowed;
  for (const entry of paths) {
    if (!isSafeTrackedRelativePath(entry) || isNonBinarySourceOrManifestPath(entry)) {
      throw new Error(`Invalid binaryAssetPaths entry: ${JSON.stringify(entry)}`);
    }
    allowed.add(entry);
  }
  return allowed;
}

function stripSingleTrailingNewline(value: string): string {
  if (value.endsWith("\r\n")) return value.slice(0, -2);
  if (value.endsWith("\n")) return value.slice(0, -1);
  return value;
}

function assertGitWorktreeRoot(
  resolvedRoot: string,
  originalRoot: string,
  strictUtf8: TextDecoder,
): void {
  const topLevelBuffer = execFileSync(
    "git",
    ["--no-optional-locks", "rev-parse", "--show-toplevel"],
    {
      cwd: resolvedRoot,
      encoding: "buffer",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const topLevelText = stripSingleTrailingNewline(strictUtf8.decode(topLevelBuffer));
  const resolvedTopLevel = realpathSync(resolve(resolvedRoot, topLevelText));
  if (resolvedTopLevel !== resolvedRoot) {
    throw new Error(
      `Repository root must match Git worktree top-level (${resolvedTopLevel}): ${originalRoot}`,
    );
  }
}

function parseGitIndexPaths(output: Buffer, strictUtf8: TextDecoder): string[] {
  const trackedPaths: string[] = [];
  let start = 0;
  while (start < output.length) {
    const nulIndex = output.indexOf(0, start);
    const end = nulIndex === -1 ? output.length : nulIndex;
    if (end > start) {
      const record = strictUtf8.decode(output.subarray(start, end));
      const tabIndex = record.indexOf("\t");
      if (tabIndex === -1) {
        throw new Error(`Malformed git ls-files stage entry: ${JSON.stringify(record)}`);
      }
      const header = record.slice(0, tabIndex);
      if (!GIT_INDEX_HEADER_PATTERN.test(header)) {
        throw new Error(`Malformed git ls-files stage header: ${JSON.stringify(header)}`);
      }
      const [mode, , stage] = header.split(" ");
      const relPath = record.slice(tabIndex + 1);
      if (stage !== "0") {
        throw new Error(`Unmerged git index entry (stage ${stage}): ${JSON.stringify(relPath)}`);
      }
      if (mode !== "100644" && mode !== "100755") {
        throw new Error(
          `Unsupported git index entry mode ${mode} for ${JSON.stringify(relPath)} (tracked symlinks and submodules are forbidden)`,
        );
      }
      if (!isSafeTrackedRelativePath(relPath)) {
        throw new Error(`Unsafe tracked repository path: ${JSON.stringify(relPath)}`);
      }
      trackedPaths.push(relPath);
    }
    if (nulIndex === -1) break;
    start = nulIndex + 1;
  }
  trackedPaths.sort(cmpAscii);
  const canonicalPaths = new Map<string, string>();
  for (const relPath of trackedPaths) {
    const foldKey = relPath.normalize("NFC").toLowerCase();
    const existing = canonicalPaths.get(foldKey);
    if (existing !== undefined) {
      throw new Error(
        `Colliding tracked repository paths under Unicode NFC / case folding: ${JSON.stringify(existing)} vs ${JSON.stringify(relPath)}`,
      );
    }
    canonicalPaths.set(foldKey, relPath);
  }
  return trackedPaths;
}

function readRegularTrackedFileNoFollow(fullPath: string, relPath: string): Buffer {
  try {
    return readRegularFileBytesNoFollow(fullPath, { label: JSON.stringify(relPath) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (detail.startsWith("Expected regular non-symlink file:")) {
      throw new Error(
        `Tracked repository path is not a regular file on disk: ${JSON.stringify(relPath)}`,
      );
    }
    throw new Error(`Tracked repository path changed or is not a regular file: ${detail}`);
  }
}

export function collectTrackedRepositoryFiles(repoRoot: string): TrackedRepositoryFiles {
  const resolvedRoot = realpathSync(resolve(repoRoot));
  if (!lstatSync(resolvedRoot).isDirectory()) {
    throw new Error(`Repository root is not a directory: ${repoRoot}`);
  }
  const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  assertGitWorktreeRoot(resolvedRoot, repoRoot, strictUtf8);
  const output = execFileSync("git", ["--no-optional-locks", "ls-files", "-z", "-s", "--cached"], {
    cwd: resolvedRoot,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const trackedPaths = parseGitIndexPaths(output, strictUtf8);
  const rawFiles: TrackedRawFile[] = [];
  const textFiles: TrackedTextFile[] = [];
  for (const relPath of trackedPaths) {
    const fullPath = join(resolvedRoot, relPath);
    assertExistingAncestorDirectories(dirname(fullPath), resolvedRoot);
    const raw = readRegularTrackedFileNoFollow(fullPath, relPath);
    rawFiles.push({ path: relPath, raw });
    if (!raw.includes(0)) {
      try {
        textFiles.push({ path: relPath, content: strictUtf8.decode(raw) });
      } catch {
        // Leave invalid UTF-8 entries in rawFiles so evaluateCoreGuardrails reports them.
      }
    }
  }
  return { repoRoot: resolvedRoot, rawFiles, textFiles };
}

export function matchesAnyScopePrefix(relPath: string, prefixes: readonly string[]): boolean {
  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.endsWith("/") ? rawPrefix.slice(0, -1) : rawPrefix;
    if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

export function evaluateCoreGuardrailsReport(
  files: TrackedRepositoryFiles,
  config: Readonly<RepoKitConfig>,
  options: CoreGuardrailOptions = {},
): GuardrailsRunResult {
  const effectiveOptions: LimitCheckOptions = {
    ...options,
    repoRoot: options.repoRoot ?? files.repoRoot,
  };
  const combinedBinaryAssets = [
    ...new Set([
      ...(config.guardrails.binaryAssetPaths ?? []),
      ...(options.binaryAssetPaths ?? []),
    ]),
  ];
  const allowedBinaryPaths = buildBinaryAssetPathSet(combinedBinaryAssets);
  const excludePaths = config.guardrails.excludePaths ?? [];
  const scanRoots = config.guardrails.scanRoots;
  const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reportedEncodingPaths = new Set<string>();
  const { guardrails } = config;
  const violations: GuardrailViolation[] = [];
  for (const file of files.rawFiles) {
    if (!isSafeTrackedRelativePath(file.path)) {
      throw new Error(`Unsafe tracked repository path: ${JSON.stringify(file.path)}`);
    }
    if (excludePaths.length > 0 && matchesAnyScopePrefix(file.path, excludePaths)) continue;
    if (allowedBinaryPaths.has(file.path)) continue;
    if (file.raw.includes(0)) {
      violations.push({
        file: file.path,
        line: 1,
        rule: "nul-byte-in-source",
        message: "Source or manifest file contains a NUL byte and cannot be safely skipped.",
      });
      reportedEncodingPaths.add(file.path);
    } else {
      try {
        strictUtf8.decode(file.raw);
      } catch {
        violations.push({
          file: file.path,
          line: 1,
          rule: "invalid-utf8-in-source",
          message:
            "Source or manifest file contains invalid UTF-8 bytes and cannot be safely skipped.",
        });
        reportedEncodingPaths.add(file.path);
      }
    }
  }
  for (const file of files.textFiles) {
    if (!isSafeTrackedRelativePath(file.path)) {
      throw new Error(`Unsafe tracked repository path: ${JSON.stringify(file.path)}`);
    }
    if (excludePaths.length > 0 && matchesAnyScopePrefix(file.path, excludePaths)) continue;
    if (
      !allowedBinaryPaths.has(file.path) &&
      file.content.includes("\0") &&
      !reportedEncodingPaths.has(file.path)
    ) {
      violations.push({
        file: file.path,
        line: 1,
        rule: "nul-byte-in-source",
        message: "Source or manifest file contains a NUL byte and cannot be safely skipped.",
      });
      reportedEncodingPaths.add(file.path);
    }
  }
  const scannedTextFiles = files.textFiles.filter(
    (file) =>
      !(excludePaths.length > 0 && matchesAnyScopePrefix(file.path, excludePaths)) &&
      !allowedBinaryPaths.has(file.path) &&
      !file.content.includes("\0"),
  );
  const scannedRawFiles = files.rawFiles.filter(
    (file) =>
      !(excludePaths.length > 0 && matchesAnyScopePrefix(file.path, excludePaths)) &&
      !allowedBinaryPaths.has(file.path),
  );
  const codeTextFiles =
    scanRoots !== undefined
      ? scannedTextFiles.filter((file) => matchesAnyScopePrefix(file.path, scanRoots))
      : scannedTextFiles;
  const clippyTextFiles =
    scanRoots !== undefined
      ? scannedTextFiles.filter(
          (file) => matchesAnyScopePrefix(file.path, scanRoots) || file.path === "clippy.toml",
        )
      : scannedTextFiles;
  const fileLimitResult = evaluateFileLineLimits(
    codeTextFiles,
    guardrails.limits,
    effectiveOptions,
  );
  const functionLimitResult = evaluateFunctionLineLimits(
    codeTextFiles,
    guardrails.limits,
    effectiveOptions,
  );
  const warnings = [...fileLimitResult.warnings, ...functionLimitResult.warnings].sort(
    compareViolations,
  );
  violations.push(
    ...fileLimitResult.violations,
    ...functionLimitResult.violations,
    ...checkClippyThreshold(clippyTextFiles, guardrails.limits.maxFunctionLines),
    ...checkIdentifierNaming(codeTextFiles, guardrails.naming),
  );
  if (guardrails.naming?.forbiddenRepoTerms && guardrails.naming.forbiddenRepoTerms.length > 0) {
    violations.push(
      ...checkForbiddenRepoTerms(scannedRawFiles, guardrails.naming.forbiddenRepoTerms),
    );
  }
  if (guardrails.rust !== undefined) {
    if (guardrails.rust.enforceModuleLayout) {
      violations.push(...checkRustModuleLayout(codeTextFiles));
    }
    violations.push(...checkRustTooManyLinesAllow(codeTextFiles));
    violations.push(...checkRustCrateGraph(scannedTextFiles, guardrails.rust));
  }
  if (guardrails.sql !== undefined) {
    violations.push(...checkSqlGuardrails(scannedTextFiles, guardrails.sql));
  }
  if (guardrails.openapi !== undefined) {
    for (const hit of checkOpenApiGuardrails(scannedTextFiles, guardrails.openapi)) {
      violations.push(hit);
    }
  }
  return { violations: violations.sort(compareViolations), warnings };
}

export function evaluateCoreGuardrails(
  files: TrackedRepositoryFiles,
  config: Readonly<RepoKitConfig>,
  options: CoreGuardrailOptions = {},
): GuardrailViolation[] {
  return evaluateCoreGuardrailsReport(files, config, options).violations;
}

export function runCoreGuardrailsReport(options: CoreGuardrailRunOptions): GuardrailsRunResult {
  const files = collectTrackedRepositoryFiles(options.repoRoot);
  return evaluateCoreGuardrailsReport(files, options.config, {
    ...options,
    repoRoot: files.repoRoot,
  });
}

export function runCoreGuardrails(options: CoreGuardrailRunOptions): GuardrailViolation[] {
  return runCoreGuardrailsReport(options).violations;
}
