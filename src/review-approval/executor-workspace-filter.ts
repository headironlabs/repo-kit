import path from "node:path";
import type { ParsedPackageManagerInvocation } from "./executor-cli-parser.ts";
import { readManifestObject } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import { splitFlag } from "./executor-shell-unwrap.ts";
import type { ShellToken } from "./executor-shell.ts";
import { toPosixRelative, verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

const STATIC_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const DISALLOWED_FILTER_CHARACTER_PATTERN = /[\0${}*?]/;
const READ_ONLY_PNPM_SUBCOMMANDS = new Set([
  "list",
  "ls",
  "ll",
  "la",
  "why",
  "outdated",
  "audit",
  "licenses",
  "licences",
]);
const VALUE_BEARING_PNPM_FLAGS = new Set(["--dir", "-C", "--prefix", "--filter", "-F"]);

export type WorkspaceFilterResult =
  { readonly ok: true; readonly targetDirectory: string } | { readonly ok: false };

function isSafeBareFilterNonDelegatingInvocation(tokens: readonly ShellToken[]): boolean {
  let subcommand: string | null = null;
  const staticFlags = new Set<string>();
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value === "--" && !token.hadDynamicExpansion) break;
    if (token.value.startsWith("-") && token.value !== "-") {
      if (token.hadDynamicExpansion) return false;
      const { name, inlineValue } = splitFlag(token.value);
      staticFlags.add(token.value);
      staticFlags.add(name);
      if (inlineValue === null && VALUE_BEARING_PNPM_FLAGS.has(name)) {
        index += 1;
      }
      continue;
    }
    if (subcommand === null) {
      if (token.hadDynamicExpansion) return false;
      subcommand = token.value;
    }
  }
  if (subcommand === null) return false;
  if (READ_ONLY_PNPM_SUBCOMMANDS.has(subcommand)) return true;
  if (subcommand === "fetch") return staticFlags.has("--frozen-lockfile");
  if (subcommand === "install" || subcommand === "i") {
    return staticFlags.has("--frozen-lockfile") && staticFlags.has("--ignore-scripts");
  }
  return false;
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
  if (!isSafeBareFilterNonDelegatingInvocation(tokens)) {
    problems.push(
      `${label} bare workspace filter "${selector}" requires a read-only subcommand or install with --frozen-lockfile and --ignore-scripts`,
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
