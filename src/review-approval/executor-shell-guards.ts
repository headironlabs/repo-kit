import { realpathSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import type { CommandValidationState, DirectoryScope } from "./executor-commands-directory.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";
import type { ShellToken } from "./executor-shell.ts";
import { isInsideCanonicalRoot, toPosixRelative } from "./executor-validator.ts";

const SAFE_RM_FLAGS = new Set(["--recursive", "--force", "--verbose", "--dir", "--preserve-root"]);
const SAFE_RM_SHORT_FLAG_PATTERN = /^-[rRfvdIi]+$/;
const INPUT_ONLY_REDIRECT_OPERATORS = new Set(["<", "<<<", "<<", "<<-"]);
const DESCRIPTOR_REDIRECT_OPERATORS = new Set([">&", "<&"]);
const OUTPUT_NULL_REDIRECT_OPERATORS = new Set([">", ">>", ">|", "&>", "&>>"]);
const DESCRIPTOR_TARGET_PATTERN = /^(?:[0-9]+|-)$/;

export function validateRedirection(
  operator: string,
  target: ShellToken,
  label: string,
  problems: string[],
): void {
  if (INPUT_ONLY_REDIRECT_OPERATORS.has(operator)) return;
  if (
    DESCRIPTOR_REDIRECT_OPERATORS.has(operator) &&
    !target.hadDynamicExpansion &&
    DESCRIPTOR_TARGET_PATTERN.test(target.value)
  ) {
    return;
  }
  if (
    OUTPUT_NULL_REDIRECT_OPERATORS.has(operator) &&
    !target.hadDynamicExpansion &&
    target.value === "/dev/null"
  ) {
    return;
  }
  const displayTarget = target.value || (target.hadDynamicExpansion ? "<dynamic>" : "");
  problems.push(`${label} uses disallowed redirection "${operator} ${displayTarget}"`);
}

function lowercaseFreezeConfig(config: ExecutorFreezeConfig): ExecutorFreezeConfig {
  const lower = (items?: readonly string[]) => items?.map((item) => item.toLowerCase());
  return {
    ...config,
    exactFiles: lower(config.exactFiles) ?? [],
    prefixes: lower(config.prefixes) ?? [],
    ...(config.frozenWorkspaceManifests !== undefined
      ? { frozenWorkspaceManifests: lower(config.frozenWorkspaceManifests) }
      : {}),
    ...(config.protectedRootExact !== undefined
      ? { protectedRootExact: lower(config.protectedRootExact) }
      : {}),
    ...(config.protectedRootPrefixes !== undefined
      ? { protectedRootPrefixes: lower(config.protectedRootPrefixes) }
      : {}),
    ...(config.allowedRootFiles !== undefined
      ? { allowedRootFiles: lower(config.allowedRootFiles) }
      : {}),
    ...(config.allowedSubdirectoryRoots !== undefined
      ? { allowedSubdirectoryRoots: lower(config.allowedSubdirectoryRoots) }
      : {}),
  };
}

function isProtectedRmTarget(relativePath: string, config: ExecutorFreezeConfig): boolean {
  if (!relativePath || relativePath === ".") return true;
  const loweredPath = relativePath.toLowerCase();
  const loweredConfig = lowercaseFreezeConfig(config);
  const entries = [
    ...loweredConfig.exactFiles,
    ...(loweredConfig.frozenWorkspaceManifests ?? []),
    ...loweredConfig.prefixes,
  ];
  for (const entry of entries) {
    const normalized = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (!normalized) continue;
    if (
      loweredPath === normalized ||
      loweredPath.startsWith(`${normalized}/`) ||
      normalized.startsWith(`${loweredPath}/`)
    ) {
      return true;
    }
  }
  if (!loweredPath.includes("/")) {
    if (loweredConfig.protectedRootExact?.includes(loweredPath)) return true;
    if (loweredConfig.protectedRootPrefixes?.some((prefix) => loweredPath.startsWith(prefix))) {
      return true;
    }
  }
  if (loweredPath === "package.json") return true;
  if (loweredPath === "dist") return relativePath !== "dist";
  return isFrozenExecutorPath(loweredPath, loweredConfig);
}

function resolveNearestRealPath(targetPath: string): string | null {
  let probe = targetPath;
  const trailing: string[] = [];
  while (true) {
    try {
      const realProbe = realpathSync(probe);
      return trailing.length === 0 ? realProbe : path.join(realProbe, ...trailing.reverse());
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      trailing.push(path.basename(probe));
      probe = parent;
    }
  }
}

export function validateRmCommand(
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
): void {
  const { canonicalRoot, config, problems } = state;
  let afterDoubleDash = false;
  let targetCount = 0;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.hadDynamicExpansion) {
      problems.push(`${label} uses dynamic "rm" argument "${token.value}"`);
      return;
    }
    if (!afterDoubleDash && token.value === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && token.value.startsWith("-")) {
      if (!SAFE_RM_FLAGS.has(token.value) && !SAFE_RM_SHORT_FLAG_PATTERN.test(token.value)) {
        problems.push(`${label} uses unsupported "rm" flag "${token.value}"`);
        return;
      }
      continue;
    }
    targetCount += 1;
    const operand = token.value;
    if (
      !operand ||
      operand.startsWith("~") ||
      operand.includes("\0") ||
      operand.split(/[\\/]/).includes("..")
    ) {
      problems.push(`${label} uses invalid "rm" target "${operand}"`);
      return;
    }
    const resolved = path.resolve(scope.currentDirectory, operand);
    if (!isInsideCanonicalRoot(canonicalRoot, resolved)) {
      problems.push(`${label} uses "rm" target "${operand}" escaping repository root`);
      return;
    }
    if (isProtectedRmTarget(toPosixRelative(canonicalRoot, resolved), config)) {
      problems.push(`${label} uses "rm" on protected target "${operand}"`);
      return;
    }
    const followsSymlink = operand.endsWith("/");
    const realProbe = resolveNearestRealPath(followsSymlink ? resolved : path.dirname(resolved));
    if (realProbe !== null) {
      const realTarget = followsSymlink ? realProbe : path.join(realProbe, path.basename(resolved));
      if (!isInsideCanonicalRoot(canonicalRoot, realTarget)) {
        problems.push(`${label} uses "rm" target "${operand}" escaping repository root`);
        return;
      }
      if (isProtectedRmTarget(toPosixRelative(canonicalRoot, realTarget), config)) {
        problems.push(`${label} uses "rm" on protected target "${operand}"`);
        return;
      }
    }
  }
  if (targetCount === 0) problems.push(`${label} uses "rm" without a target path`);
}
