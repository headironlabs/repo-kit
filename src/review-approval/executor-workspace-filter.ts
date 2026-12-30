import path from "node:path";
import type { ParsedPackageManagerInvocation } from "./executor-cli-parser.ts";
import { readManifestObject } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import { toPosixRelative, verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

const STATIC_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const DISALLOWED_FILTER_CHARACTER_PATTERN = /[\0${}*?]/;

export type WorkspaceFilterResult =
  { readonly ok: true; readonly targetDirectory: string } | { readonly ok: false };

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
  const hasClosureSuffix = selector.endsWith("...");
  if (isDelegating && hasClosureSuffix) {
    problems.push(`${label} unsupported workspace filter "${selector}"`);
    return { ok: false };
  }
  const packageName = hasClosureSuffix ? selector.slice(0, -3) : selector;
  if (!STATIC_PACKAGE_NAME_PATTERN.test(packageName) || packageName.includes("..")) {
    problems.push(`${label} unsupported workspace filter "${selector}"`);
    return { ok: false };
  }
  const resolvedPackage = resolvePackageNameSelector(packageName, state, label);
  if (!resolvedPackage.ok) return { ok: false };
  return isDelegating ? resolvedPackage : { ok: true, targetDirectory: currentDirectory };
}
