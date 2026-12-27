import { isDeepStrictEqual } from "node:util";
import type { ExecutorFreezeConfig } from "../config.ts";

export interface PackageJsonDiffInput {
  readonly changed: boolean;
  readonly baseContent: string | null;
  readonly headContent: string | null;
  readonly baseIsRegularBlob: boolean;
  readonly headIsRegularBlob: boolean;
}

export interface ExecutorChangeInput {
  readonly policy: ExecutorFreezeConfig;
  readonly admitExecutor: boolean;
  readonly baseRef: string;
  readonly changedPaths: readonly string[];
  readonly nonRegularChangedPaths?: readonly string[];
  readonly changedPathsTruncated: boolean;
  readonly packageJson: PackageJsonDiffInput;
}

export const DEFAULT_FROZEN_PACKAGE_JSON_FIELDS = ["packageManager", "engines"] as const;
export const DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
  "prepare",
  "prepublish",
  "prepublishOnly",
  "prepack",
  "postpack",
  "dependencies",
] as const;

const DEFAULT_ALLOWED_ROOT_FILES = ["README.md", "AGENTS.md", "package.json"] as const;
const DEFAULT_ALLOWED_DOCS_EXTENSIONS = [
  ".md",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".txt",
] as const;
const FORBIDDEN_SEGMENTS = new Set(["node_modules", "target", "dist", "build"]);
const FORBIDDEN_SUBDIR_BASENAMES = new Set([
  "package.json",
  "Cargo.toml",
  "Cargo.lock",
  "shellcheckrc",
]);
const FORBIDDEN_SUBDIR_PREFIXES = [
  "prettier.config.",
  "markdownlint",
  "zizmor.",
  "lychee.",
  "pnpmfile.",
] as const;

function isNormalizedRelativePath(filePath: string): boolean {
  return (
    filePath.length > 0 &&
    !filePath.startsWith("/") &&
    !filePath.includes("\\") &&
    !filePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  );
}

export function isFrozenExecutorPath(filePath: string, config: ExecutorFreezeConfig): boolean {
  if (!isNormalizedRelativePath(filePath)) return true;
  if (config.exactFiles.includes(filePath)) return true;
  if (config.frozenWorkspaceManifests?.includes(filePath)) return true;
  for (const prefix of config.prefixes) {
    const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
    const directoryPath = normalizedPrefix.slice(0, -1);
    if (filePath === directoryPath || filePath.startsWith(normalizedPrefix)) {
      return true;
    }
  }
  const segments = filePath.split("/");
  if (segments.length === 1) {
    if (config.protectedRootExact?.includes(filePath)) return true;
    if (config.protectedRootPrefixes?.some((prefix) => filePath.startsWith(prefix))) return true;
  }
  const enforceDirectoryAllowlist =
    config.mode === "directory-lock" &&
    (config.allowedSubdirectoryRoots !== undefined || config.allowedRootFiles !== undefined);
  if (!enforceDirectoryAllowlist) return false;

  if (segments.length === 1) {
    const allowedRootFiles = new Set(config.allowedRootFiles ?? DEFAULT_ALLOWED_ROOT_FILES);
    return !allowedRootFiles.has(filePath);
  }
  const allowedSubdirectoryRoots = new Set(config.allowedSubdirectoryRoots ?? []);
  if (!allowedSubdirectoryRoots.has(segments[0]!)) return true;
  if (segments.some((segment) => segment.startsWith(".") || FORBIDDEN_SEGMENTS.has(segment))) {
    return true;
  }
  const basename = segments[segments.length - 1]!;
  if (
    FORBIDDEN_SUBDIR_BASENAMES.has(basename) ||
    FORBIDDEN_SUBDIR_PREFIXES.some((prefix) => basename.startsWith(prefix))
  ) {
    return true;
  }
  if (segments[0] === "docs") {
    const allowedExtensions = new Set(
      (config.allowedDocsExtensions ?? DEFAULT_ALLOWED_DOCS_EXTENSIONS).map((extension) =>
        extension.toLowerCase(),
      ),
    );
    const dotIndex = basename.lastIndexOf(".");
    return dotIndex <= 0 || !allowedExtensions.has(basename.slice(dotIndex).toLowerCase());
  }
  return false;
}

function parseJsonObject(label: string, content: string | null): Record<string, unknown> | string {
  if (content === null) return `${label} package.json content is missing`;
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : `${label} package.json must be a JSON object`;
  } catch {
    return `${label} package.json is not valid JSON`;
  }
}

export function evaluatePackageJsonPolicy(
  diff: PackageJsonDiffInput,
  config: ExecutorFreezeConfig,
): string[] {
  if (!diff.changed) return [];
  if (!diff.baseIsRegularBlob || !diff.headIsRegularBlob) {
    return ["package.json must remain a regular non-symlink blob on base and head"];
  }
  const baseObject = parseJsonObject("base", diff.baseContent);
  if (typeof baseObject === "string") return [baseObject];
  const headObject = parseJsonObject("head", diff.headContent);
  if (typeof headObject === "string") return [headObject];

  const reasons: string[] = [];
  const nonScriptKeys = new Set([...Object.keys(baseObject), ...Object.keys(headObject)]);
  nonScriptKeys.delete("scripts");
  for (const key of nonScriptKeys) {
    if (
      Object.hasOwn(baseObject, key) !== Object.hasOwn(headObject, key) ||
      !isDeepStrictEqual(baseObject[key], headObject[key])
    ) {
      reasons.push(
        `package.json top-level key "${key}" differs from base; requires admit_executor=true`,
      );
    }
  }
  const baseScriptsRaw = baseObject.scripts;
  if (
    baseScriptsRaw !== undefined &&
    (baseScriptsRaw === null || typeof baseScriptsRaw !== "object" || Array.isArray(baseScriptsRaw))
  ) {
    return [...reasons, "base package.json scripts must be an object"];
  }
  const headScriptsRaw = headObject.scripts;
  if (
    headScriptsRaw !== undefined &&
    (headScriptsRaw === null || typeof headScriptsRaw !== "object" || Array.isArray(headScriptsRaw))
  ) {
    return [...reasons, "head package.json scripts must be an object"];
  }
  const baseScripts = (baseScriptsRaw ?? {}) as Record<string, unknown>;
  const headScripts = (headScriptsRaw ?? {}) as Record<string, unknown>;
  const forbiddenHooks = config.forbiddenLifecycleScripts ?? DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS;
  for (const hook of forbiddenHooks) {
    if (Object.hasOwn(headScripts, hook)) {
      reasons.push(`package.json forbids lifecycle script "${hook}" unless admit_executor=true`);
    }
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    if (
      !Object.hasOwn(headScripts, scriptName) ||
      headScripts[scriptName] !== baseScripts[scriptName]
    ) {
      reasons.push(
        `package.json frozen script "${scriptName}" differs from base; requires admit_executor=true`,
      );
    }
    for (const prefix of ["pre", "post"] as const) {
      const hookName = `${prefix}${scriptName}`;
      if (Object.hasOwn(headScripts, hookName)) {
        reasons.push(`package.json forbids hook "${hookName}" unless admit_executor=true`);
      }
    }
  }
  return reasons;
}

export function evaluateExecutorChanges(input: ExecutorChangeInput): string[] {
  if (input.changedPathsTruncated) {
    return ["Pull request changed file list was truncated; executor-freeze check failed closed"];
  }
  if (input.admitExecutor) return [];

  const reasons: string[] = [];
  if (input.nonRegularChangedPaths?.length) {
    const uniqueNonRegular = [...new Set(input.nonRegularChangedPaths)].sort().join(", ");
    reasons.push(
      `Non-regular or executable changed path(s) require admit_executor=true: ${uniqueNonRegular}`,
    );
  }
  const frozenChanged = input.changedPaths.filter((filePath) =>
    isFrozenExecutorPath(filePath, input.policy),
  );
  if (frozenChanged.length > 0) {
    const uniqueFrozen = [...new Set(frozenChanged)].sort().join(", ");
    reasons.push(
      `Frozen executor path(s) differ from protected ${input.baseRef}: ${uniqueFrozen}; requires admit_executor=true`,
    );
  }
  if (input.packageJson.changed || input.changedPaths.includes("package.json")) {
    reasons.push(...evaluatePackageJsonPolicy(input.packageJson, input.policy));
  }
  return reasons;
}
