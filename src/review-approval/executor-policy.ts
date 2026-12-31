import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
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
  "pnpm:devPreinstall",
] as const;

export const DEFAULT_ALLOWED_ROOT_FILES = [
  "README.md",
  "AGENTS.md",
  "LICENSE",
  "package.json",
] as const;
export const DEFAULT_ALLOWED_SUBDIRECTORY_ROOTS = ["docs", "packages", "apps", "src"] as const;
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
  "package.yaml",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "action.yml",
  "action.yaml",
  "gitleaks.toml",
  "cargo.toml",
  "cargo.lock",
  "build.rs",
  "rust-toolchain.toml",
  "rust-toolchain",
  "clippy.toml",
  "rustfmt.toml",
  "shellcheckrc",
  ".npmrc",
  ".shellcheckrc",
]);
const FORBIDDEN_SUBDIR_PREFIXES = [
  "tsconfig.",
  "prettier.config.",
  "markdownlint",
  "eslint.config.",
  "zizmor.",
  "lychee.",
  "pnpmfile.",
  ".prettierrc",
  ".markdownlint",
  ".eslintrc",
  ".pnpmfile",
  ".gitleaks",
  ".zizmor",
  ".lychee",
] as const;
const MAX_JSON_AST_DEPTH = 128;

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
  const loweredBasename = segments[segments.length - 1]!.toLowerCase();
  const isRootPackageJson = segments.length === 1 && loweredBasename === "package.json";
  if (
    !isRootPackageJson &&
    (FORBIDDEN_SUBDIR_BASENAMES.has(loweredBasename) ||
      FORBIDDEN_SUBDIR_PREFIXES.some((prefix) => loweredBasename.startsWith(prefix)))
  ) {
    return true;
  }
  if (segments.length === 1) {
    if (config.protectedRootExact?.includes(filePath)) return true;
    if (config.protectedRootPrefixes?.some((prefix) => filePath.startsWith(prefix))) return true;
  }
  if (config.mode !== "directory-lock") return false;

  if (segments.length === 1) {
    const allowedRootFiles = new Set(config.allowedRootFiles ?? DEFAULT_ALLOWED_ROOT_FILES);
    return !allowedRootFiles.has(filePath);
  }
  const allowedSubdirectoryRoots = new Set(
    config.allowedSubdirectoryRoots ?? DEFAULT_ALLOWED_SUBDIRECTORY_ROOTS,
  );
  if (!allowedSubdirectoryRoots.has(segments[0]!)) return true;
  if (
    segments.some(
      (segment) => segment.startsWith(".") || FORBIDDEN_SEGMENTS.has(segment.toLowerCase()),
    )
  ) {
    return true;
  }
  if (segments[0] === "docs") {
    const allowedExtensions = new Set(
      (config.allowedDocsExtensions ?? DEFAULT_ALLOWED_DOCS_EXTENSIONS).map((extension) =>
        extension.toLowerCase(),
      ),
    );
    const dotIndex = loweredBasename.lastIndexOf(".");
    return dotIndex <= 0 || !allowedExtensions.has(loweredBasename.slice(dotIndex));
  }
  return false;
}

export function parseStrictJsonObject(
  label: string,
  content: string | null,
): Record<string, unknown> | string {
  if (content === null) return `${label} JSON content is missing`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return `${label} is not valid JSON`;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `${label} must be a JSON object`;
  }
  const sourceFile = ts.parseJsonText(`${label}.json`, content);
  const stack: Array<{ readonly node: ts.Node; readonly depth: number }> = [];
  if (sourceFile.statements.length !== 1) return `${label} must contain a single JSON object`;
  stack.push({ node: sourceFile.statements[0]!.expression, depth: 0 });
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_JSON_AST_DEPTH) {
      return `${label} exceeds maximum JSON nesting depth (${MAX_JSON_AST_DEPTH})`;
    }
    if (ts.isObjectLiteralExpression(node)) {
      const seenKeys = new Set<string>();
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property)) {
          return `${label} contains unsupported JSON object syntax`;
        }
        const key = ts.isStringLiteral(property.name)
          ? property.name.text
          : property.name.getText(sourceFile);
        if (seenKeys.has(key)) {
          return `${label} contains duplicate JSON key "${key}"`;
        }
        seenKeys.add(key);
        stack.push({ node: property.initializer, depth: depth + 1 });
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        stack.push({ node: element, depth: depth + 1 });
      }
    }
  }
  return parsed as Record<string, unknown>;
}

export function getEffectiveForbiddenLifecycleScripts(config: ExecutorFreezeConfig): string[] {
  return [
    ...new Set([
      ...DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS,
      ...(config.forbiddenLifecycleScripts ?? []),
    ]),
  ];
}

export function getEffectiveFrozenPackageJsonFields(config: ExecutorFreezeConfig): string[] {
  return [
    ...new Set([...DEFAULT_FROZEN_PACKAGE_JSON_FIELDS, ...(config.frozenPackageJsonFields ?? [])]),
  ];
}

export function evaluatePackageJsonPolicy(
  diff: PackageJsonDiffInput,
  config: ExecutorFreezeConfig,
): string[] {
  if (!diff.changed) return [];
  if (!diff.baseIsRegularBlob || !diff.headIsRegularBlob) {
    return ["package.json must remain a regular non-symlink blob on base and head"];
  }
  const baseObject = parseStrictJsonObject("base package.json", diff.baseContent);
  if (typeof baseObject === "string") return [baseObject];
  const headObject = parseStrictJsonObject("head package.json", diff.headContent);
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
  for (const hook of getEffectiveForbiddenLifecycleScripts(config)) {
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
  const touchesRootPackageJson = input.changedPaths.some(
    (filePath) => filePath.toLowerCase() === "package.json",
  );
  if (touchesRootPackageJson && !input.packageJson.changed) {
    reasons.push("package.json is listed in changedPaths without packageJson diff content");
  } else if (input.packageJson.changed) {
    reasons.push(...evaluatePackageJsonPolicy(input.packageJson, input.policy));
  }
  return reasons;
}

export function hasZeroMutableCodeDirectories(config: ExecutorFreezeConfig): boolean {
  if (config.mode !== "directory-lock") return false;
  const subdirectoryRoots = config.allowedSubdirectoryRoots ?? DEFAULT_ALLOWED_SUBDIRECTORY_ROOTS;
  const covered = subdirectoryRoots.every((entry) => {
    const normalizedEntry = entry.endsWith("/") ? entry : `${entry}/`;
    return config.prefixes.some((prefix) => {
      const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
      return normalizedEntry === normalizedPrefix || normalizedEntry.startsWith(normalizedPrefix);
    });
  });
  if (!covered) return false;
  const rootFiles = config.allowedRootFiles ?? DEFAULT_ALLOWED_ROOT_FILES;
  return rootFiles.every((fileName) => {
    const lower = fileName.toLowerCase();
    return (
      fileName === "LICENSE" ||
      fileName === "NOTICE" ||
      lower.endsWith(".md") ||
      lower.endsWith(".txt") ||
      isFrozenExecutorPath(fileName, config)
    );
  });
}
