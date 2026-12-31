import { lstatSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { posix } from "node:path";
import {
  GLOB_META_PATTERN,
  SCRIPT_TOKEN_PATTERN,
  URL_SCHEME_PATTERN,
  recordDiscoveredToken,
  resolveTokenAgainstRoot,
  type CommandEntrypointContext,
} from "./executor-command-words.ts";
import { extractBarePackageName, isInsideCanonicalRoot } from "./executor-resolver.ts";
import { REPO_ROOT_ACTION_PREFIX } from "./executor-workflow-expressions.ts";

const BUILTIN_TEST_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);
const PRELOAD_FILE_SUFFIXES = [".js", ".cjs", ".mjs", ".ts", ".mts", ".cts"] as const;
const PRELOAD_INDEX_SUFFIXES = ["/index.js", "/index.ts"] as const;

type ResolvedPreload =
  | { readonly ok: true; readonly token: string; readonly fromRoot: boolean }
  | { readonly ok: false; readonly reason: string };

function probeRegularFile(
  candidatePath: string,
  canonicalRoot: string,
): "file" | "missing" | { readonly error: string } {
  if (!isInsideCanonicalRoot(canonicalRoot, candidatePath)) return { error: "escapes" };
  try {
    const entryMetadata = lstatSync(candidatePath);
    if (entryMetadata.isSymbolicLink()) return { error: "symlink" };
    return entryMetadata.isFile() ? "file" : "missing";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return { error: "unreadable" };
  }
}

function hasDirectoryPackageManifest(basePath: string, canonicalRoot: string): boolean | string {
  const manifestPath = path.join(basePath, "package.json");
  if (!isInsideCanonicalRoot(canonicalRoot, manifestPath)) return "escapes";
  try {
    lstatSync(manifestPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return "unreadable";
  }
}

export function resolveLocalPreloadToken(
  rawValue: string,
  workingDirectory: string,
  canonicalRoot: string,
): ResolvedPreload {
  const target = resolveTokenAgainstRoot(rawValue, workingDirectory, canonicalRoot);
  if (!target.ok) return { ok: false, reason: target.reason };
  const normalized = target.normalized;
  if (normalized.startsWith("node_modules/") || normalized.startsWith(".cache/")) {
    return { ok: true, token: rawValue, fromRoot: false };
  }
  const basePath = target.resolvedPath;
  if (!isInsideCanonicalRoot(canonicalRoot, basePath)) {
    return { ok: true, token: rawValue, fromRoot: false };
  }
  const direct = probeRegularFile(basePath, canonicalRoot);
  if (typeof direct === "object") return { ok: false, reason: direct.error };
  if (direct === "file") {
    return {
      ok: true,
      token: target.anchoredRoot ? normalized : rawValue,
      fromRoot: target.anchoredRoot,
    };
  }
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(normalized)) {
    return { ok: true, token: rawValue, fromRoot: false };
  }
  for (const suffix of PRELOAD_FILE_SUFFIXES) {
    const candidatePath = `${basePath}${suffix}`;
    const result = probeRegularFile(candidatePath, canonicalRoot);
    if (typeof result === "object") return { ok: false, reason: result.error };
    if (result === "file") {
      const relative = path.relative(canonicalRoot, candidatePath).split(path.sep).join("/");
      return { ok: true, token: relative, fromRoot: true };
    }
  }
  const manifestCheck = hasDirectoryPackageManifest(basePath, canonicalRoot);
  if (typeof manifestCheck === "string") return { ok: false, reason: manifestCheck };
  if (manifestCheck) return { ok: false, reason: "package.json directory entry" };
  for (const suffix of PRELOAD_INDEX_SUFFIXES) {
    const candidatePath = `${basePath}${suffix}`;
    const result = probeRegularFile(candidatePath, canonicalRoot);
    if (typeof result === "object") return { ok: false, reason: result.error };
    if (result === "file") {
      const relative = path.relative(canonicalRoot, candidatePath).split(path.sep).join("/");
      return { ok: true, token: relative, fromRoot: true };
    }
  }
  return { ok: true, token: rawValue, fromRoot: false };
}

export function recordNodeEntrypoint(
  target: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (GLOB_META_PATTERN.test(target)) {
    recordDiscoveredToken(target, label, workingDirectory, context, true);
    return;
  }
  const resolved = resolveLocalPreloadToken(target, workingDirectory, context.canonicalRoot);
  if (!resolved.ok) {
    context.problems.push(
      `${label} uses disallowed node script target "${target}" (${resolved.reason})`,
    );
    return;
  }
  const baseDirectory = resolved.fromRoot ? context.canonicalRoot : workingDirectory;
  recordDiscoveredToken(resolved.token, label, baseDirectory, context, true);
}

export function validateLoaderOperand(
  flagName: string,
  value: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (
    !value ||
    value.includes("$") ||
    GLOB_META_PATTERN.test(value) ||
    URL_SCHEME_PATTERN.test(value) ||
    value.split(/[\\/]/).includes("..")
  ) {
    context.problems.push(`${label} uses disallowed module loader target "${value}"`);
    return;
  }
  if (flagName === "--test-reporter" && BUILTIN_TEST_REPORTERS.has(value)) return;
  if (value.startsWith("node:")) {
    if (!isBuiltin(value)) {
      context.problems.push(`${label} uses unknown node builtin loader "${value}"`);
    }
    return;
  }
  const hasExplicitPathPrefix =
    value.startsWith(REPO_ROOT_ACTION_PREFIX) ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("/") ||
    value.includes("\\");
  const packageName = extractBarePackageName(value);
  if (!hasExplicitPathPrefix && packageName && context.allowedBareImports?.has(packageName)) {
    return;
  }
  const isPathLike =
    hasExplicitPathPrefix || (!value.startsWith("@") && SCRIPT_TOKEN_PATTERN.test(value));
  if (isPathLike) {
    const resolved = resolveLocalPreloadToken(value, workingDirectory, context.canonicalRoot);
    if (!resolved.ok) {
      context.problems.push(
        `${label} uses disallowed module loader target "${value}" (${resolved.reason})`,
      );
      return;
    }
    const baseDir = resolved.fromRoot ? context.canonicalRoot : workingDirectory;
    recordDiscoveredToken(resolved.token, label, baseDir, context, true);
    return;
  }
  if (!packageName || !context.allowedBareImports?.has(packageName)) {
    context.problems.push(`${label} uses disallowed bare preload module "${value}"`);
  }
}
