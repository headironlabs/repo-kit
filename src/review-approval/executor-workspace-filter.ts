import path from "node:path";
import type { ParsedPackageManagerInvocation } from "./executor-cli-parser.ts";
import { readManifestObject } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import type { ShellToken } from "./executor-shell.ts";
import { toPosixRelative, verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

const STATIC_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const DISALLOWED_FILTER_CHARACTER_PATTERN = /[\0${}*?]/;
const SAFE_BARE_FILTER_INSTALL_BOOLEAN_FLAGS = new Set([
  "--frozen-lockfile",
  "--ignore-scripts",
  "--ignore-pnpmfile",
  "--silent",
  "-s",
  "--quiet",
  "-q",
  "--offline",
  "--prefer-offline",
  "--prod",
  "-P",
  "--dev",
  "-D",
  "--no-optional",
  "--color",
  "--no-color",
]);

export type WorkspaceFilterResult =
  { readonly ok: true; readonly targetDirectory: string } | { readonly ok: false };

function isSafeBareFilterInstallInvocation(tokens: readonly ShellToken[]): boolean {
  let sawSubcommand = false;
  let sawFrozenLockfile = false;
  let sawIgnoreScripts = false;
  let sawFilterFlag = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.hadDynamicExpansion) return false;
    const value = token.value;
    if (!value.startsWith("-")) {
      if (sawSubcommand) return false;
      if (value !== "install" && value !== "i") return false;
      sawSubcommand = true;
      continue;
    }
    if (value === "--filter" || value === "-F") {
      if (sawFilterFlag) return false;
      const selectorToken = tokens[index + 1];
      if (!selectorToken || selectorToken.hadDynamicExpansion || !selectorToken.value) {
        return false;
      }
      sawFilterFlag = true;
      index += 1;
      continue;
    }
    if (value.startsWith("--filter=") || (value.startsWith("-F") && value.length > 2)) {
      if (sawFilterFlag) return false;
      sawFilterFlag = true;
      continue;
    }
    if (!SAFE_BARE_FILTER_INSTALL_BOOLEAN_FLAGS.has(value)) {
      return false;
    }
    if (value === "--frozen-lockfile") sawFrozenLockfile = true;
    if (value === "--ignore-scripts") sawIgnoreScripts = true;
  }
  return sawSubcommand && sawFilterFlag && sawFrozenLockfile && sawIgnoreScripts;
}

function resolveFrozenDirectorySelector(
  directorySelector: string,
  originalSelector: string,
  currentDirectory: string,
  state: CommandValidationState,
  label: string,
): WorkspaceFilterResult {
  const { problems } = state;
  if (
    !directorySelector ||
    directorySelector.startsWith("/") ||
    directorySelector.includes("\\") ||
    directorySelector
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    problems.push(`${label} unsupported workspace filter "${originalSelector}"`);
    return { ok: false };
  }
  const resolved = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    currentDirectory,
    directorySelector,
    label,
    problems,
  );
  if (!resolved) return { ok: false };
  const relativeDirectory = toPosixRelative(state.canonicalRoot, resolved);
  const manifestPath = relativeDirectory ? `${relativeDirectory}/package.json` : "package.json";
  if (!(state.config.frozenWorkspaceManifests ?? []).includes(manifestPath)) {
    problems.push(`${label} unsupported or unfrozen workspace "${originalSelector}"`);
    return { ok: false };
  }
  return { ok: true, targetDirectory: resolved };
}

function resolvePackageNameSelector(
  packageName: string,
  state: CommandValidationState,
  label: string,
): WorkspaceFilterResult {
  const { problems } = state;
  const manifests = state.config.frozenWorkspaceManifests ?? [];
  const matches: string[] = [];
  for (const manifestPath of manifests) {
    const loaded = readManifestObject(
      state.canonicalRoot,
      manifestPath,
      state.config,
      manifestPath === "package.json",
      problems,
    );
    if (!loaded) return { ok: false };
    if (loaded.manifest.name === packageName) {
      matches.push(path.dirname(loaded.fullPath));
    }
  }
  if (matches.length !== 1) {
    problems.push(
      `${label} workspace filter "${packageName}" matched ${matches.length} frozen workspace manifest(s)`,
    );
    return { ok: false };
  }
  const relativeDirectory = toPosixRelative(state.canonicalRoot, matches[0]!);
  if (!relativeDirectory) return { ok: true, targetDirectory: state.canonicalRoot };
  const resolved = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    state.canonicalRoot,
    relativeDirectory,
    label,
    problems,
  );
  return resolved ? { ok: true, targetDirectory: resolved } : { ok: false };
}

export function resolveWorkspaceFilterDirectory(
  manager: ParsedPackageManagerInvocation,
  tokens: readonly ShellToken[],
  currentDirectory: string,
  state: CommandValidationState,
  label: string,
): WorkspaceFilterResult {
  const selector = manager.workspaceSelector;
  if (selector === null) {
    return { ok: true, targetDirectory: currentDirectory };
  }
  const { problems } = state;
  if (manager.packageManager === "npm") {
    problems.push(`${label} unsupported workspace "${selector}"`);
    return { ok: false };
  }
  if (manager.directoryOverride !== null) {
    problems.push(`${label} cannot combine directory override with workspace filter`);
    return { ok: false };
  }
  if (
    manager.workspaceSelectorHadDynamicExpansion ||
    !selector ||
    DISALLOWED_FILTER_CHARACTER_PATTERN.test(selector) ||
    selector.startsWith("-") ||
    selector.startsWith("!") ||
    selector.startsWith("[")
  ) {
    problems.push(`${label} unsupported workspace filter "${selector}"`);
    return { ok: false };
  }
  if (selector.startsWith("./")) {
    return resolveFrozenDirectorySelector(
      selector.slice(2),
      selector,
      currentDirectory,
      state,
      label,
    );
  }
  const isDelegating = manager.delegatedScript !== null || manager.unwrappedExecTokens !== null;
  if (isDelegating) {
    problems.push(
      `${label} delegating workspace filter "${selector}" must use an explicit ./<directory> path`,
    );
    return { ok: false };
  }
  if (!isSafeBareFilterInstallInvocation(tokens)) {
    problems.push(
      `${label} bare workspace filter "${selector}" is only permitted on pnpm install with --frozen-lockfile and --ignore-scripts`,
    );
    return { ok: false };
  }
  const hasClosureSuffix = selector.endsWith("...");
  const packageName = hasClosureSuffix ? selector.slice(0, -3) : selector;
  if (!STATIC_PACKAGE_NAME_PATTERN.test(packageName) || packageName.includes("..")) {
    problems.push(`${label} unsupported workspace filter "${selector}"`);
    return { ok: false };
  }
  const resolvedPackage = resolvePackageNameSelector(packageName, state, label);
  return resolvedPackage.ok ? { ok: true, targetDirectory: currentDirectory } : { ok: false };
}
