import { baseNameOf, readFlagValue, splitFlag } from "./executor-shell-unwrap.ts";
import type { ShellToken } from "./executor-shell.ts";

export interface ParsedPackageManagerInvocation {
  readonly packageManager: string;
  readonly directoryOverride: string | null;
  readonly directoryOverrideHadDynamicExpansion: boolean;
  readonly workspaceSelector: string | null;
  readonly workspaceSelectorHadDynamicExpansion: boolean;
  readonly delegatedScript: string | null;
  readonly delegatedScriptHadDynamicExpansion: boolean;
  readonly isShorthandInvocation: boolean;
  readonly unwrappedExecTokens: readonly ShellToken[] | null;
  readonly unsupportedReason: string | null;
}

type MutableInvocation = {
  -readonly [Key in keyof ParsedPackageManagerInvocation]: ParsedPackageManagerInvocation[Key];
};

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/));
const SUPPORTED_MANAGERS = words("npm pnpm pnpm.sh");
const UNSUPPORTED_MANAGERS = words("yarn bun corepack");
const PACKAGE_RUNNERS = words("npx pnpx bunx");
const INERT_BOOLEAN_FLAGS = words("--silent -s --quiet -q --if-present --color --no-color");
const NPM_DIRECTORY_FLAGS = words("--prefix -C");
const PNPM_DIRECTORY_FLAGS = words("--dir -C --prefix");
const NPM_WORKSPACE_FLAGS = words("--workspace -w");
const PNPM_WORKSPACE_FLAGS = words("--filter -F");
const NPM_RUN_SUBCOMMANDS = words("run run-script rum urn");
const PNPM_RUN_SUBCOMMANDS = words("run run-script");
const REJECTED_INTERCEPTED_FLAGS = words(
  "--workspaces -ws --workspace-root --filter-prod -r --recursive " +
    "--script-shell --shell-mode -c --userconfig --globalconfig --pnpmfile " +
    "--npmrc-auth-file --env-file --no-ignore-scripts --allow-build " +
    "--include-workspace-root --workspace-packages --lockfile-dir --ignore-workspace",
);
const NPM_SAFE_NON_DELEGATING_SUBCOMMANDS = words(
  "ci clean-install install i pack publish audit ls list outdated why explain fund cache prefix root whoami ping",
);
const PNPM_FORBIDDEN_SUBCOMMANDS = words(
  "recursive multi m pipeline tasks workspaces with " +
    "add remove rm uninstall un uni unlink dislink link ln update up upgrade rebuild rb " +
    "patch patch-commit patch-remove install-test it ci clean-install ic install-clean ci-clean " +
    "init import deploy edit set-script ss pkg restart stop change version lane stage peers " +
    "config c set env runtime rt shim setup server self-update approve-builds ignored-builds " +
    "approve permissions login adduser logout token team owner owners access deprecate " +
    "undeprecate unpublish star unstar dist-tag dist-tags completion",
);
const PNPM_SAFE_NON_DELEGATING_SUBCOMMANDS = words(
  "install i pack publish fetch prune store cache list ls ll la outdated audit licenses licences " +
    "why root prefix bin doctor dedupe get cat-index cat-file find-hash sbom whoami ping fund view info show v",
);

const isDoubleDash = (token: ShellToken): boolean =>
  token.value === "--" && !token.hadDynamicExpansion;
const isFlag = (token: ShellToken): boolean => token.value.startsWith("-") && token.value !== "-";
const fail = (result: MutableInvocation, reason: string): ParsedPackageManagerInvocation =>
  Object.assign(result, { unsupportedReason: reason });
const rejectFlag = (result: MutableInvocation, reason: string): number => {
  fail(result, reason);
  return -1;
};

export function isPackageManagerBinary(commandToken: string): boolean {
  const name = baseNameOf(commandToken);
  return (
    SUPPORTED_MANAGERS.has(name) || UNSUPPORTED_MANAGERS.has(name) || PACKAGE_RUNNERS.has(name)
  );
}

function readUniqueSelector(
  tokens: readonly ShellToken[],
  index: number,
  flagName: string,
  field: "directoryOverride" | "workspaceSelector",
  result: MutableInvocation,
): number {
  if (result[field] !== null) {
    return rejectFlag(
      result,
      field === "directoryOverride"
        ? "Repeated package-manager directory selector is not supported"
        : "Multiple package-manager workspace selectors are not supported",
    );
  }
  const parsed = readFlagValue(tokens, index, flagName);
  if ("error" in parsed) return rejectFlag(result, parsed.error);
  result[field] = parsed.token.value;
  if (field === "directoryOverride") {
    result.directoryOverrideHadDynamicExpansion = parsed.token.hadDynamicExpansion;
  } else {
    result.workspaceSelectorHadDynamicExpansion = parsed.token.hadDynamicExpansion;
  }
  return parsed.nextIndex;
}

function resolveFlagName(tokenValue: string, isNpm: boolean): string {
  const { name } = splitFlag(tokenValue);
  if (REJECTED_INTERCEPTED_FLAGS.has(name)) return name;
  if (!tokenValue.startsWith("--") && tokenValue.length > 2) {
    const prefix = tokenValue.slice(0, 2);
    if (prefix === "-C" || (!isNpm && prefix === "-F") || (isNpm && prefix === "-w")) return prefix;
  }
  return name;
}

function consumeFlag(
  tokens: readonly ShellToken[],
  index: number,
  result: MutableInvocation,
  isNpm: boolean,
  strictAllowlist: boolean,
): number {
  const token = tokens[index]!;
  if (!isFlag(token)) return -1;
  if (token.hadDynamicExpansion) {
    return rejectFlag(result, `Unsupported dynamic package manager flag "${token.value}"`);
  }
  const { inlineValue } = splitFlag(token.value);
  const flagName = resolveFlagName(token.value, isNpm);
  const isSingleDashCluster =
    token.value.startsWith("-") && !token.value.startsWith("--") && token.value.length > 2;
  if (isSingleDashCluster && (isNpm || (flagName !== "-C" && flagName !== "-F"))) {
    return rejectFlag(result, `Unsupported package manager flag "${token.value}"`);
  }
  if (
    REJECTED_INTERCEPTED_FLAGS.has(flagName) ||
    flagName === "--config" ||
    flagName.startsWith("--config.") ||
    (!isNpm && flagName === "-w")
  ) {
    return rejectFlag(result, `Unsupported package manager flag "${flagName}"`);
  }
  const directoryFlags = isNpm ? NPM_DIRECTORY_FLAGS : PNPM_DIRECTORY_FLAGS;
  if (directoryFlags.has(flagName)) {
    return readUniqueSelector(tokens, index, flagName, "directoryOverride", result);
  }
  if (
    (isNpm && NPM_WORKSPACE_FLAGS.has(flagName)) ||
    (!isNpm && PNPM_WORKSPACE_FLAGS.has(flagName))
  ) {
    return readUniqueSelector(tokens, index, flagName, "workspaceSelector", result);
  }
  if (INERT_BOOLEAN_FLAGS.has(flagName)) {
    return inlineValue !== null
      ? rejectFlag(result, `Flag "${flagName}" does not accept a value`)
      : index + 1;
  }
  if (strictAllowlist) {
    return rejectFlag(result, `Unsupported package manager flag "${flagName}"`);
  }
  return index + 1;
}

function scanTrailingInterceptedFlags(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: MutableInvocation,
  isNpm: boolean,
): ParsedPackageManagerInvocation {
  let afterSeparator = false;
  for (let index = startIndex; index < tokens.length;) {
    const token = tokens[index]!;
    if (token.hadDynamicExpansion) {
      return fail(result, `Unsupported dynamic package manager argument "${token.value}"`);
    }
    if (!afterSeparator && isDoubleDash(token)) {
      afterSeparator = true;
      index += 1;
      continue;
    }
    index =
      !afterSeparator && isFlag(token)
        ? consumeFlag(tokens, index, result, isNpm, false)
        : index + 1;
    if (result.unsupportedReason) return result;
  }
  return result;
}

function parseRunSubcommand(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: MutableInvocation,
  isNpm: boolean,
): ParsedPackageManagerInvocation {
  for (let index = startIndex; index < tokens.length;) {
    const token = tokens[index]!;
    if (isDoubleDash(token)) {
      return fail(result, "Option separator '--' before script name is not supported");
    }
    if (isFlag(token)) {
      index = consumeFlag(tokens, index, result, isNpm, true);
      if (result.unsupportedReason) return result;
      continue;
    }
    if (!token.value) {
      return fail(
        Object.assign(result, { delegatedScript: "" }),
        'Package manager "run" subcommand is missing a script name',
      );
    }
    if (!isNpm && (token.value.startsWith("/") || token.value.includes("\\"))) {
      return fail(result, `Unsupported pnpm script selector '${token.value}'`);
    }
    Object.assign(result, {
      delegatedScript: token.value,
      delegatedScriptHadDynamicExpansion: token.hadDynamicExpansion,
    });
    return isNpm ? scanTrailingInterceptedFlags(tokens, index + 1, result, true) : result;
  }
  return fail(
    Object.assign(result, { delegatedScript: "" }),
    'Package manager "run" subcommand is missing a script name',
  );
}

function parsePnpmExec(
  tokens: readonly ShellToken[],
  subcommandIndex: number,
  result: MutableInvocation,
): ParsedPackageManagerInvocation {
  const nextToken = tokens[subcommandIndex + 1];
  if (!nextToken) return fail(result, "Missing command after exec subcommand");
  if (!isDoubleDash(nextToken) && isFlag(nextToken)) {
    return fail(result, `Unsupported pnpm exec flag "${nextToken.value}"`);
  }
  const execTokens = tokens.slice(
    isDoubleDash(nextToken) ? subcommandIndex + 2 : subcommandIndex + 1,
  );
  if (execTokens.length === 0) return fail(result, "Missing command after exec subcommand");
  return Object.assign(result, { unwrappedExecTokens: execTokens });
}

export function parsePackageManagerInvocation(
  tokens: readonly ShellToken[],
): ParsedPackageManagerInvocation | null {
  const firstToken = tokens[0];
  if (!firstToken || firstToken.hadDynamicExpansion) return null;
  const packageManager = baseNameOf(firstToken.value);
  const result: MutableInvocation = {
    packageManager,
    directoryOverride: null,
    directoryOverrideHadDynamicExpansion: false,
    workspaceSelector: null,
    workspaceSelectorHadDynamicExpansion: false,
    delegatedScript: null,
    delegatedScriptHadDynamicExpansion: false,
    isShorthandInvocation: false,
    unwrappedExecTokens: null,
    unsupportedReason: null,
  };
  if (PACKAGE_RUNNERS.has(packageManager)) {
    return fail(result, "Package runner execution is not supported");
  }
  if (UNSUPPORTED_MANAGERS.has(packageManager)) {
    return fail(result, `Package manager '${packageManager}' is not supported; use pnpm or npm`);
  }
  if (!SUPPORTED_MANAGERS.has(packageManager)) return null;
  const isNpm = packageManager === "npm";
  let cursor = 1;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (isDoubleDash(token)) {
      return fail(
        result,
        "Option separator '--' before package-manager subcommand is not supported",
      );
    }
    const nextIndex = consumeFlag(tokens, cursor, result, isNpm, true);
    if (result.unsupportedReason) return result;
    if (nextIndex === -1) break;
    cursor = nextIndex;
  }
  if (cursor >= tokens.length) return result;
  const subcommandToken = tokens[cursor]!;
  if (subcommandToken.hadDynamicExpansion) {
    return fail(
      result,
      `Unsupported dynamic package manager subcommand "${subcommandToken.value}"`,
    );
  }
  const subcommand = subcommandToken.value;
  if (isNpm) {
    if (NPM_RUN_SUBCOMMANDS.has(subcommand)) {
      return parseRunSubcommand(tokens, cursor + 1, result, true);
    }
    if (subcommand === "exec" || subcommand === "x") {
      return fail(result, "Package runner execution is not supported");
    }
    if (
      subcommand === "test" ||
      subcommand === "t" ||
      subcommand === "tst" ||
      subcommand === "start" ||
      subcommand === "stop"
    ) {
      const delegatedScript = subcommand === "t" || subcommand === "tst" ? "test" : subcommand;
      Object.assign(result, {
        delegatedScript,
        delegatedScriptHadDynamicExpansion: subcommandToken.hadDynamicExpansion,
        isShorthandInvocation: true,
      });
      return scanTrailingInterceptedFlags(tokens, cursor + 1, result, true);
    }
    if (NPM_SAFE_NON_DELEGATING_SUBCOMMANDS.has(subcommand)) {
      return scanTrailingInterceptedFlags(tokens, cursor + 1, result, true);
    }
    return fail(result, `Unsupported npm subcommand '${subcommand}'`);
  }
  if (PNPM_RUN_SUBCOMMANDS.has(subcommand)) {
    return parseRunSubcommand(tokens, cursor + 1, result, false);
  }
  if (subcommand === "exec") return parsePnpmExec(tokens, cursor, result);
  if (subcommand === "dlx" || subcommand === "create") {
    return fail(result, "Package runner execution is not supported");
  }
  if (PNPM_FORBIDDEN_SUBCOMMANDS.has(subcommand)) {
    return fail(result, `Unsupported pnpm subcommand '${subcommand}'`);
  }
  if (PNPM_SAFE_NON_DELEGATING_SUBCOMMANDS.has(subcommand)) {
    return scanTrailingInterceptedFlags(tokens, cursor + 1, result, false);
  }
  if (subcommand.startsWith("/") || subcommand.includes("/") || subcommand.includes("\\")) {
    return fail(result, `Unsupported pnpm subcommand '${subcommand}'`);
  }
  const delegatedScript = subcommand === "t" || subcommand === "tst" ? "test" : subcommand;
  Object.assign(result, {
    delegatedScript,
    delegatedScriptHadDynamicExpansion: subcommandToken.hadDynamicExpansion,
    isShorthandInvocation: true,
  });
  return result;
}
