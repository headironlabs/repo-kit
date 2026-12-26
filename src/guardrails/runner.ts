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

export interface CoreGuardrailOptions extends LimitCheckOptions {
  readonly binaryAssetExtensions?: readonly string[];
}

export interface CoreGuardrailRunOptions extends CoreGuardrailOptions {
  readonly config: Readonly<RepoKitConfig>;
  readonly repoRoot: string;
}

export const DEFAULT_BINARY_ASSET_EXTENSIONS: readonly string[] = Object.freeze([
  ".7z",
  ".a",
  ".aac",
  ".avif",
  ".bin",
  ".bmp",
  ".br",
  ".bz2",
  ".class",
  ".dat",
  ".db",
  ".der",
  ".dll",
  ".doc",
  ".docx",
  ".dylib",
  ".eot",
  ".exe",
  ".flac",
  ".gif",
  ".gz",
  ".heic",
  ".heif",
  ".ico",
  ".jar",
  ".jpeg",
  ".jpg",
  ".lib",
  ".lz4",
  ".m4a",
  ".mkv",
  ".mov",
  ".mp3",
  ".mp4",
  ".o",
  ".ogg",
  ".onnx",
  ".opus",
  ".otf",
  ".p12",
  ".parquet",
  ".pb",
  ".pdf",
  ".pfx",
  ".png",
  ".ppt",
  ".pptx",
  ".psd",
  ".pyc",
  ".rar",
  ".rlib",
  ".so",
  ".sqlite",
  ".sqlite3",
  ".tar",
  ".tgz",
  ".tif",
  ".tiff",
  ".ttf",
  ".wasm",
  ".wav",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".xls",
  ".xlsx",
  ".xz",
  ".zip",
  ".zst",
]);

const DEFAULT_BINARY_EXTENSION_SET: ReadonlySet<string> = new Set(DEFAULT_BINARY_ASSET_EXTENSIONS);

function buildBinaryExtensionSet(extra?: readonly string[]): ReadonlySet<string> {
  if (!extra || extra.length === 0) return DEFAULT_BINARY_EXTENSION_SET;
  const merged = new Set(DEFAULT_BINARY_EXTENSION_SET);
  for (const raw of extra) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized || normalized === ".") continue;
    merged.add(normalized.startsWith(".") ? normalized : `.${normalized}`);
  }
  return merged;
}

function isBinaryAssetPath(relPath: string, binaryExtensions: ReadonlySet<string>): boolean {
  const ext = posix.extname(posix.basename(relPath).toLowerCase());
  return ext.length > 0 && binaryExtensions.has(ext);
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
  options: CoreGuardrailOptions = {},
): GuardrailViolation[] {
  const effectiveOptions: LimitCheckOptions = {
    ...options,
    repoRoot: options.repoRoot ?? files.repoRoot,
  };
  const binaryExtensions = buildBinaryExtensionSet(options.binaryAssetExtensions);
  const { guardrails } = config;
  const violations: GuardrailViolation[] = [];
  for (const file of files.rawFiles) {
    if (file.raw.includes(0) && !isBinaryAssetPath(file.path, binaryExtensions)) {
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
