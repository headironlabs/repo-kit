import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, dirname, join, posix, resolve } from "node:path";
import type { RepoKitConfig } from "../config.ts";
import { assertExistingAncestorDirectories } from "../deps/fs-guards.ts";
import {
  checkClippyThreshold,
  checkFileLineLimits,
  checkFunctionLineLimits,
  type LimitCheckOptions,
} from "./limits.ts";
import { checkForbiddenRepoTerms, checkIdentifierNaming, type TrackedRawFile } from "./naming.ts";
import { checkRustCrateGraph } from "./rust-crates.ts";
import { checkRustModuleLayout, checkRustTooManyLinesAllow } from "./rust.ts";
import { compareViolations, type GuardrailViolation, type TrackedTextFile } from "./scanners.ts";

export interface TrackedRepositoryFiles {
  readonly repoRoot: string;
  readonly rawFiles: TrackedRawFile[];
  readonly textFiles: TrackedTextFile[];
}

export interface CoreGuardrailRunOptions extends LimitCheckOptions {
  readonly config: Readonly<RepoKitConfig>;
  readonly repoRoot: string;
}

const CHECKABLE_TEXT_BASENAMES = new Set([
  ".editorconfig",
  ".gitattributes",
  ".gitignore",
  ".npmrc",
  ".prettierignore",
  ".prettierrc",
  ".tool-versions",
  "cargo.lock",
  "cargo.toml",
  "clippy.toml",
  "codeowners",
  "dockerfile",
  "license",
  "makefile",
  "package.json",
]);

const CHECKABLE_TEXT_EXTENSIONS = new Set([
  ".adoc",
  ".bash",
  ".cfg",
  ".cjs",
  ".conf",
  ".css",
  ".csv",
  ".cts",
  ".diff",
  ".htm",
  ".html",
  ".ini",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".lock",
  ".markdown",
  ".md",
  ".mdx",
  ".mjs",
  ".mts",
  ".patch",
  ".rs",
  ".rst",
  ".scss",
  ".sh",
  ".sql",
  ".svg",
  ".toml",
  ".ts",
  ".tsv",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
  ".zsh",
]);

function isCheckableTextPath(relPath: string): boolean {
  const base = posix.basename(relPath).toLowerCase();
  if (CHECKABLE_TEXT_BASENAMES.has(base)) return true;
  const ext = posix.extname(base);
  return ext.length > 0 && CHECKABLE_TEXT_EXTENSIONS.has(ext);
}

const cmpAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function isSafeTrackedRelativePath(relPath: string): boolean {
  if (!relPath || isAbsolute(relPath) || relPath.includes("\\") || relPath.includes("\0")) {
    return false;
  }
  const normalized = posix.normalize(relPath);
  return normalized === relPath && normalized !== ".." && !normalized.startsWith("../");
}

function readRegularBufferNoFollow(fullPath: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(
      fullPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (
      code === "ENOENT" ||
      code === "ELOOP" ||
      code === "EMLINK" ||
      code === "EFTYPE" ||
      code === "ENXIO" ||
      code === "EISDIR"
    ) {
      return null;
    }
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function collectTrackedRepositoryFiles(repoRoot: string): TrackedRepositoryFiles {
  const resolvedRoot = realpathSync(resolve(repoRoot));
  if (!lstatSync(resolvedRoot).isDirectory()) {
    throw new Error(`Repository root is not a directory: ${repoRoot}`);
  }
  const output = execFileSync("git", ["ls-files", "-z", "--cached"], {
    cwd: resolvedRoot,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const trackedPaths: string[] = [];
  let start = 0;
  while (start < output.length) {
    const nulIndex = output.indexOf(0, start);
    const end = nulIndex === -1 ? output.length : nulIndex;
    if (end > start) {
      trackedPaths.push(strictUtf8.decode(output.subarray(start, end)));
    }
    if (nulIndex === -1) break;
    start = nulIndex + 1;
  }
  trackedPaths.sort(cmpAscii);
  const rawFiles: TrackedRawFile[] = [];
  const textFiles: TrackedTextFile[] = [];
  for (const relPath of trackedPaths) {
    if (!isSafeTrackedRelativePath(relPath)) {
      throw new Error(`Unsafe tracked repository path: ${JSON.stringify(relPath)}`);
    }
    const fullPath = join(resolvedRoot, relPath);
    try {
      assertExistingAncestorDirectories(dirname(fullPath), resolvedRoot);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      const message = error instanceof Error ? error.message : "";
      if (
        code === "ENOENT" ||
        code === "ELOOP" ||
        code === "ENOTDIR" ||
        /symlink|regular directory/i.test(message)
      ) {
        continue;
      }
      throw error;
    }
    let info;
    try {
      info = lstatSync(fullPath);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") continue;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    const raw = readRegularBufferNoFollow(fullPath);
    if (raw === null) continue;
    rawFiles.push({ path: relPath, raw });
    if (!raw.includes(0)) {
      textFiles.push({ path: relPath, content: raw.toString("utf8") });
    }
  }
  return { repoRoot: resolvedRoot, rawFiles, textFiles };
}

export function evaluateCoreGuardrails(
  files: TrackedRepositoryFiles,
  config: Readonly<RepoKitConfig>,
  options: LimitCheckOptions = {},
): GuardrailViolation[] {
  const effectiveOptions: LimitCheckOptions = {
    ...options,
    repoRoot: options.repoRoot ?? files.repoRoot,
  };
  const { guardrails } = config;
  const violations: GuardrailViolation[] = [];
  for (const file of files.rawFiles) {
    if (file.raw.includes(0) && isCheckableTextPath(file.path)) {
      violations.push({
        file: file.path,
        line: 1,
        rule: "nul-byte-in-source",
        message: "Source or manifest file contains a NUL byte and cannot be safely skipped.",
      });
    }
  }
  violations.push(
    ...checkFileLineLimits(files.textFiles, guardrails.limits, effectiveOptions),
    ...checkFunctionLineLimits(files.textFiles, guardrails.limits, effectiveOptions),
    ...checkClippyThreshold(files.textFiles, guardrails.limits.maxFunctionLines),
    ...checkIdentifierNaming(files.textFiles, guardrails.naming),
  );
  if (guardrails.naming?.forbiddenRepoTerms && guardrails.naming.forbiddenRepoTerms.length > 0) {
    violations.push(
      ...checkForbiddenRepoTerms(files.rawFiles, guardrails.naming.forbiddenRepoTerms),
    );
  }
  if (guardrails.rust !== undefined) {
    if (guardrails.rust.enforceModuleLayout) {
      violations.push(...checkRustModuleLayout(files.textFiles));
    }
    violations.push(...checkRustTooManyLinesAllow(files.textFiles));
    violations.push(...checkRustCrateGraph(files.textFiles, guardrails.rust));
  }
  return violations.sort(compareViolations);
}

export function runCoreGuardrails(options: CoreGuardrailRunOptions): GuardrailViolation[] {
  const files = collectTrackedRepositoryFiles(options.repoRoot);
  return evaluateCoreGuardrails(files, options.config, options);
}
