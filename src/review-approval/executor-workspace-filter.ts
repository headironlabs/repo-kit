import type { ParsedPackageManagerInvocation } from "./executor-cli-parser.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import { toPosixRelative, verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

const STATIC_PACKAGE_FILTER_PATTERN =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:\.\.\.)?$/;
const DISALLOWED_FILTER_CHARACTER_PATTERN = /[\0${}*?]/;

export type WorkspaceFilterResult =
  { readonly ok: true; readonly targetDirectory: string } | { readonly ok: false };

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
  const stripped = selector.startsWith("./") ? selector.slice(2) : selector;
  if (
    !stripped ||
    stripped.startsWith("/") ||
    stripped.includes("\\") ||
    stripped.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    problems.push(`${label} unsupported workspace filter "${selector}"`);
    return { ok: false };
  }
  const isDelegating = manager.delegatedScript !== null || manager.unwrappedExecTokens !== null;
  if (!isDelegating && STATIC_PACKAGE_FILTER_PATTERN.test(stripped)) {
    return { ok: true, targetDirectory: currentDirectory };
  }
  const resolved = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    currentDirectory,
    stripped,
    label,
    problems,
  );
  if (!resolved) {
    return { ok: false };
  }
  const relativeDirectory = toPosixRelative(state.canonicalRoot, resolved);
  const manifestPath = relativeDirectory ? `${relativeDirectory}/package.json` : "package.json";
  if (!(state.config.frozenWorkspaceManifests ?? []).includes(manifestPath)) {
    problems.push(`${label} unsupported or unfrozen workspace "${selector}"`);
    return { ok: false };
  }
  return { ok: true, targetDirectory: resolved };
}
