import { baseNameOf, readFlagValue, splitFlag } from "./executor-shell-unwrap.ts";
import type { ShellToken } from "./executor-shell.ts";

export interface ParsedPackageManagerInvocation {
  readonly packageManager: string;
  readonly directoryOverride: string | null;
  readonly workspaceSelector: string | null;
  readonly delegatedScript: string | null;
  readonly delegatedScriptHadDynamicExpansion: boolean;
  readonly isShorthandInvocation: boolean;
  readonly unwrappedExecTokens: readonly ShellToken[] | null;
  readonly unsupportedReason: string | null;
}

type MutableInvocation = {
  -readonly [Key in keyof ParsedPackageManagerInvocation]: ParsedPackageManagerInvocation[Key];
};
type ManagerProfile = {
  readonly workspaceValue: boolean;
  readonly workspaceRootBoolean: boolean;
  readonly testAliases: boolean;
  readonly inertFlags: ReadonlySet<string>;
};

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/));
const MANAGERS = words("npm pnpm pnpm.sh yarn bun");
const RUNNERS = words("npx pnpx bunx");
const NPM_SHORTHAND = words("test t tst start stop restart");
const DIRECTORY_FLAGS = words("--dir -C --prefix --cwd");
const WORKSPACE_FLAGS = words("--workspace -w");
const REJECTED_FLAGS = words("--workspaces -r --recursive --filter -F");
const BUN_BLOCKED = words("test repl upgrade");
const SCRIPT_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const DEFAULT_INERT = words("--silent -s --quiet -q --if-present --color --no-color");
const NPM_INERT = words(
  "--silent -s --quiet -q --if-present --color --no-color --ignore-scripts --foreground-scripts --no-audit --no-fund --no-progress --prefer-offline --offline",
);
const BUILTINS = words(
  "install i add remove rm uninstall un uni update up upgrade outdated list ls ll la why info view show v pack publish stage login logout whoami config c set get cache store link unlink rebuild rb prune dedupe audit fund init create patch patch-commit patch-remove import fetch deploy setup version change lane help completion bin root prefix exec dlx run run-script set-script ss tasks pipeline ci clean-install it install-test ic install-clean ci-clean docs home repo bugs issues search s se find explore token team owner org access deprecate undeprecate dist-tag dist-tags ping profile star unstar stars unpublish workspaces pm self-update approve-builds ignored-builds licenses licences sbom catalogs peers doctor server env runtime rt shim clean purge cat-index cat-file find-hash recursive multi m edit",
);
const PNPM: ManagerProfile = {
  workspaceValue: false,
  workspaceRootBoolean: true,
  testAliases: true,
  inertFlags: DEFAULT_INERT,
};
const BASIC: ManagerProfile = {
  workspaceValue: false,
  workspaceRootBoolean: false,
  testAliases: false,
  inertFlags: DEFAULT_INERT,
};
const PROFILES: Readonly<Record<string, ManagerProfile>> = {
  npm: {
    workspaceValue: true,
    workspaceRootBoolean: false,
    testAliases: true,
    inertFlags: NPM_INERT,
  },
  pnpm: PNPM,
  "pnpm.sh": PNPM,
  yarn: BASIC,
  bun: BASIC,
};

const isDoubleDash = (token: ShellToken): boolean =>
  token.value === "--" && !token.hadDynamicExpansion;
const isFlag = (token: ShellToken): boolean => token.value.startsWith("-") && token.value !== "-";
const fail = (result: MutableInvocation, reason: string): ParsedPackageManagerInvocation =>
  Object.assign(result, { unsupportedReason: reason });
const rejectFlag = (result: MutableInvocation, reason: string): number => (
  fail(result, reason),
  -1
);

function readSelector(
  tokens: readonly ShellToken[],
  index: number,
  flag: string,
  field: "directoryOverride" | "workspaceSelector",
  result: MutableInvocation,
): number {
  if (result[field] !== null)
    return rejectFlag(
      result,
      field === "directoryOverride"
        ? "Repeated package-manager directory selector is not supported"
        : "Multiple package-manager workspace selectors are not supported",
    );
  const parsed = readFlagValue(tokens, index, flag);
  if ("error" in parsed) return rejectFlag(result, parsed.error);
  result[field] = parsed.token.value;
  return parsed.nextIndex;
}

function consumeFlag(
  tokens: readonly ShellToken[],
  index: number,
  result: MutableInvocation,
  profile: ManagerProfile,
): number {
  const token = tokens[index]!;
  if (!isFlag(token)) return -1;
  if (token.hadDynamicExpansion)
    return rejectFlag(result, `Unsupported dynamic package manager flag "${token.value}"`);
  const { name, inlineValue } = splitFlag(token.value);
  const prefix = token.value.slice(0, 2);
  const flag =
    inlineValue === null &&
    !token.value.startsWith("--") &&
    token.value.length > 2 &&
    (prefix === "-C" || prefix === "-F" || (prefix === "-w" && profile.workspaceValue))
      ? prefix
      : name;
  if (profile.workspaceRootBoolean && (flag === "--workspace-root" || flag === "-w")) {
    if (inlineValue !== null) return rejectFlag(result, `Flag "${flag}" does not accept a value`);
    if (result.directoryOverride !== null)
      return rejectFlag(result, "Repeated package-manager directory selector is not supported");
    result.directoryOverride = ".";
    return index + 1;
  }
  if (REJECTED_FLAGS.has(flag)) return rejectFlag(result, `Unsupported workspace flag "${flag}"`);
  if (DIRECTORY_FLAGS.has(flag))
    return readSelector(tokens, index, flag, "directoryOverride", result);
  if (profile.workspaceValue && WORKSPACE_FLAGS.has(flag))
    return readSelector(tokens, index, flag, "workspaceSelector", result);
  if (profile.inertFlags.has(flag))
    return inlineValue !== null
      ? rejectFlag(result, `Flag "${flag}" does not accept a value`)
      : index + 1;
  return rejectFlag(result, `Unsupported package manager flag "${flag}"`);
}

function scanTrailingNpm(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: MutableInvocation,
  profile: ManagerProfile,
): ParsedPackageManagerInvocation {
  if (result.packageManager !== "npm") return result;
  for (let index = startIndex; index < tokens.length && !isDoubleDash(tokens[index]!);) {
    index = isFlag(tokens[index]!) ? consumeFlag(tokens, index, result, profile) : index + 1;
    if (result.unsupportedReason) return result;
  }
  return result;
}

function parseExec(
  tokens: readonly ShellToken[],
  cursor: number,
  result: MutableInvocation,
): ParsedPackageManagerInvocation {
  if (result.packageManager === "npm")
    return fail(result, "Package runner execution is not supported");
  if (result.packageManager === "bun")
    return fail(result, "bun exec executes a shell script string and is not supported");
  if (result.packageManager === "yarn") return fail(result, "yarn exec is not supported");
  const nextToken = tokens[cursor + 1];
  if (!nextToken) return fail(result, "Missing command after exec subcommand");
  if (!isDoubleDash(nextToken) && isFlag(nextToken))
    return fail(result, `Unsupported pnpm exec flag "${nextToken.value}"`);
  const execTokens = tokens.slice(isDoubleDash(nextToken) ? cursor + 2 : cursor + 1);
  return execTokens.length === 0
    ? fail(result, "Missing command after exec subcommand")
    : Object.assign(result, { unwrappedExecTokens: execTokens });
}

function parseRun(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: MutableInvocation,
  profile: ManagerProfile,
): ParsedPackageManagerInvocation {
  let afterSeparator = false;
  for (let index = startIndex; index < tokens.length;) {
    const token = tokens[index]!;
    if (!afterSeparator && isDoubleDash(token)) {
      afterSeparator = true;
      index += 1;
    } else if (!afterSeparator && isFlag(token)) {
      index = consumeFlag(tokens, index, result, profile);
      if (result.unsupportedReason) return result;
    } else {
      Object.assign(result, {
        delegatedScript: token.value,
        delegatedScriptHadDynamicExpansion: token.hadDynamicExpansion,
      });
      return scanTrailingNpm(tokens, index + 1, result, profile);
    }
  }
  return fail(
    Object.assign(result, { delegatedScript: "" }),
    'Package manager "run" subcommand is missing a script name',
  );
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
    workspaceSelector: null,
    delegatedScript: null,
    delegatedScriptHadDynamicExpansion: false,
    isShorthandInvocation: false,
    unwrappedExecTokens: null,
    unsupportedReason: null,
  };
  if (RUNNERS.has(packageManager)) return fail(result, "Package runner execution is not supported");
  if (!MANAGERS.has(packageManager)) return null;
  const profile = PROFILES[packageManager]!;
  let cursor = 1;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (isDoubleDash(token)) return result;
    const nextIndex = consumeFlag(tokens, cursor, result, profile);
    if (result.unsupportedReason) return result;
    if (nextIndex !== -1) {
      cursor = nextIndex;
      continue;
    }
    if (packageManager === "yarn" && token.value === "workspace" && !token.hadDynamicExpansion) {
      if (result.workspaceSelector !== null)
        return fail(result, "Multiple package-manager workspace selectors are not supported");
      const selectorToken = tokens[cursor + 1];
      if (!selectorToken || selectorToken.hadDynamicExpansion || isFlag(selectorToken))
        return fail(result, "Missing or invalid yarn workspace selector");
      result.workspaceSelector = selectorToken.value;
      cursor += 2;
      continue;
    }
    break;
  }
  if (cursor >= tokens.length) return result;
  const subcommandToken = tokens[cursor]!;
  const subcommand = subcommandToken.value;
  if (subcommand === "dlx" || (packageManager === "bun" && subcommand === "x"))
    return fail(result, "Package runner execution is not supported");
  if (subcommand === "exec") return parseExec(tokens, cursor, result);
  if (subcommand === "run" || subcommand === "run-script")
    return parseRun(tokens, cursor + 1, result, profile);
  if (packageManager === "yarn" && subcommand === "node" && !subcommandToken.hadDynamicExpansion)
    return Object.assign(result, { unwrappedExecTokens: tokens.slice(cursor) });
  if (packageManager === "bun" && !subcommandToken.hadDynamicExpansion) {
    if (BUN_BLOCKED.has(subcommand))
      return fail(result, `Bun subcommand "${subcommand}" is not supported`);
    if (subcommand.includes("/") || SCRIPT_EXT.test(subcommand))
      return fail(result, "Direct Bun script execution is not supported");
  }
  const ignored =
    packageManager === "npm"
      ? !NPM_SHORTHAND.has(subcommand)
      : !subcommandToken.hadDynamicExpansion && BUILTINS.has(subcommand);
  if (ignored) return result;
  Object.assign(result, {
    delegatedScript:
      profile.testAliases && (subcommand === "t" || subcommand === "tst") ? "test" : subcommand,
    delegatedScriptHadDynamicExpansion: subcommandToken.hadDynamicExpansion,
    isShorthandInvocation: true,
  });
  return scanTrailingNpm(tokens, cursor + 1, result, profile);
}
