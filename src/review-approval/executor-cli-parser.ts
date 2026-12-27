import path from "node:path";
import * as nodeFlags from "./executor-node-flags.ts";
import {
  baseNameOf,
  readFlagValue,
  splitFlag,
  unwrapCommandSegment,
} from "./executor-shell-unwrap.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

export interface InlineEvaluationEntry {
  readonly code: string;
  readonly hadDynamicExpansion: boolean;
}
export interface ParsedNodeCommand {
  readonly delegatedScript: string | null;
  readonly delegatedScriptHadDynamicExpansion: boolean;
  readonly preloadSpecifiers: readonly string[];
  readonly preloadTokenIndices: readonly number[];
  readonly localEntrypoints: readonly string[];
  readonly requiredFrozenFiles: readonly string[];
  readonly requiredFrozenPaths: readonly string[];
  readonly inlineEvaluationEntries: readonly InlineEvaluationEntry[];
  readonly testTargets: readonly string[];
  readonly entrypoint: string | null;
  readonly entrypointTokenIndex: number | null;
  readonly isTestMode: boolean;
  readonly isBenchMode: boolean;
  readonly isTestOrBenchMode: boolean;
  readonly isInfoOnly: boolean;
  readonly unrecognizedFlag: string | null;
  readonly unsupportedReason: string | null;
}
export interface ParsedPackageManagerCommand {
  readonly packageManager: string;
  readonly targetDirectory: string | null;
  readonly workspaceSelector: string | null;
  readonly delegatedScript: string | null;
  readonly delegatedScriptHadDynamicExpansion: boolean;
  readonly isShorthandInvocation: boolean;
  readonly unwrappedExecTokens: readonly ShellToken[] | null;
  readonly unsupportedReason: string | null;
}

type Mutable<Target> = {
  -readonly [Key in keyof Target]: Target[Key] extends readonly (infer Item)[]
    ? Item[]
    : Target[Key];
};

const toWordSet = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/));
const SCRIPT_FILE_PATTERN =
  /^(?:\.\.?\/)?[A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|bash|zsh|py|rb)$/;
const MODULE_EXTENSION_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const PACKAGE_MANAGERS = toWordSet("npm pnpm pnpm.sh yarn bun");
const PACKAGE_RUNNERS = toWordSet("npx pnpx bunx");
const NPM_SHORTHAND_SCRIPTS = toWordSet("test t tst start stop restart");
const BUN_NATIVE_BUILTINS = toWordSet("test build repl");
const PACKAGE_MANAGER_VALUE_FLAGS = toWordSet("--config --loglevel --script-shell --mode");
const PACKAGE_MANAGER_TARGET_FLAGS = toWordSet("--dir -C --prefix --cwd --workspace -w");
const PACKAGE_MANAGER_REJECTED_FLAGS = toWordSet("--workspaces -r --recursive --filter -F");
const PACKAGE_MANAGER_SHORT_VALUE_FLAGS = toWordSet("-C -w -F");
const PACKAGE_MANAGER_BUILTINS = toWordSet(
  "install i add remove rm uninstall update up upgrade outdated list ls why info view show " +
    "pack publish login logout whoami config set get cache store link unlink rebuild prune " +
    "dedupe audit fund init create patch patch-commit patch-remove import fetch deploy setup " +
    "version help completion bin root exec dlx run run-script x bunx ci clean-install it " +
    "install-test ic install-clean ci-clean docs home repo bugs search explore token team " +
    "owner org access deprecate dist-tag ping profile stars unpublish workspaces pm " +
    "self-update approve-builds ignored-builds licenses sbom catalogs",
);
const MAX_INLINE_SHELL_DEPTH = 16;

const isRelativeLocalPath = (value: string): boolean =>
  value.startsWith("./") || value.startsWith("../");
const isNodeLocalTarget = (target: string, allowBare: boolean): boolean =>
  Boolean(target) &&
  !/^(?:\/|node:)/.test(target) &&
  !target.includes("://") &&
  !/[$*?[\]]/.test(target) &&
  (allowBare ||
    (!target.startsWith("@") &&
      (isRelativeLocalPath(target) ||
        target.includes("/") ||
        MODULE_EXTENSION_PATTERN.test(target))));

function recordNodeValueFlag(
  result: Mutable<ParsedNodeCommand>,
  flagName: string,
  parsedToken: ShellToken,
  valueTokenIndex: number,
): void {
  if (nodeFlags.NODE_INLINE_EVAL_FLAGS.has(flagName))
    result.inlineEvaluationEntries.push({
      code: parsedToken.value,
      hadDynamicExpansion: parsedToken.hadDynamicExpansion,
    });
  else if (
    nodeFlags.NODE_PRELOAD_FLAGS.has(flagName) ||
    (flagName === "--test-reporter" &&
      !nodeFlags.NODE_BUILTIN_TEST_REPORTERS.has(parsedToken.value)) ||
    (flagName === "--bench-reporter" &&
      !nodeFlags.NODE_BUILTIN_BENCH_REPORTERS.has(parsedToken.value))
  ) {
    result.preloadSpecifiers.push(parsedToken.value);
    result.preloadTokenIndices.push(valueTokenIndex);
  } else if (flagName === "--test-global-setup") result.localEntrypoints.push(parsedToken.value);
  else if (flagName === "--env-file" || flagName === "--openssl-config")
    result.requiredFrozenFiles.push(parsedToken.value);
  else if (flagName === "--env-file-if-exists") result.requiredFrozenPaths.push(parsedToken.value);
}

function consumeNodeFlag(
  tokens: readonly ShellToken[],
  index: number,
  result: Mutable<ParsedNodeCommand>,
): number | null {
  const token = tokens[index]!;
  const stop = (reason: string): null => {
    result.unsupportedReason = reason;
    return null;
  };
  if (token.hadDynamicExpansion) return stop(`Unsupported dynamic Node flag "${token.value}"`);
  const { name: flagName, inlineValue } = splitFlag(token.value);
  if (flagName === "--run") {
    const parsed = readFlagValue(tokens, index, "--run");
    if ("error" in parsed) return stop(parsed.error);
    result.delegatedScript = parsed.token.value;
    result.delegatedScriptHadDynamicExpansion = parsed.token.hadDynamicExpansion;
    return parsed.token.value ? null : stop('Node "--run" flag is missing a script name');
  }
  if (
    nodeFlags.NODE_UNSUPPORTED_BOOLEAN_FLAGS.has(flagName) ||
    nodeFlags.NODE_UNSUPPORTED_VALUE_FLAGS.has(flagName)
  )
    return stop(`Unsupported Node flag "${flagName}"`);
  if (nodeFlags.NODE_OPTIONAL_EQUALS_FLAGS.has(flagName)) return index + 1;
  if (nodeFlags.NODE_BOOLEAN_FLAGS.has(flagName)) {
    if (inlineValue !== null)
      return stop(`Node boolean flag "${flagName}" does not accept a value`);
    if (flagName === "--test") result.isTestMode = result.isTestOrBenchMode = true;
    else if (flagName === "--bench") result.isBenchMode = result.isTestOrBenchMode = true;
    if (nodeFlags.NODE_INFO_ONLY_FLAGS.has(flagName)) result.isInfoOnly = true;
    return index + 1;
  }
  const takesValue =
    nodeFlags.NODE_INLINE_EVAL_FLAGS.has(flagName) ||
    nodeFlags.NODE_PRELOAD_FLAGS.has(flagName) ||
    nodeFlags.NODE_VALUE_FLAGS.has(flagName);
  if (!takesValue) {
    if (inlineValue !== null && flagName.startsWith("--")) return index + 1;
    result.unrecognizedFlag = flagName;
    return null;
  }
  const parsed = readFlagValue(tokens, index, flagName);
  if ("error" in parsed) return stop(parsed.error);
  recordNodeValueFlag(
    result,
    flagName,
    parsed.token,
    inlineValue === null ? parsed.nextIndex - 1 : index,
  );
  return parsed.nextIndex;
}

export function parseNodeCommand(tokens: readonly ShellToken[]): ParsedNodeCommand | null {
  const firstToken = tokens[0];
  if (!firstToken || firstToken.hadDynamicExpansion || baseNameOf(firstToken.value) !== "node")
    return null;
  const result: Mutable<ParsedNodeCommand> = {
    delegatedScript: null,
    delegatedScriptHadDynamicExpansion: false,
    preloadSpecifiers: [],
    preloadTokenIndices: [],
    localEntrypoints: [],
    requiredFrozenFiles: [],
    requiredFrozenPaths: [],
    inlineEvaluationEntries: [],
    testTargets: [],
    entrypoint: null,
    entrypointTokenIndex: null,
    isTestMode: false,
    isBenchMode: false,
    isTestOrBenchMode: false,
    isInfoOnly: false,
    unrecognizedFlag: null,
    unsupportedReason: null,
  };
  const fail = (reason: string): ParsedNodeCommand => {
    result.unsupportedReason = reason;
    return result;
  };
  if (tokens[1] && !tokens[1].hadDynamicExpansion && tokens[1].value === "inspect")
    return fail('Node debugger subcommand "inspect" is not supported');
  let afterDoubleDash = false;
  for (let index = 1; index < tokens.length;) {
    const token = tokens[index]!;
    if (result.isTestOrBenchMode && result.testTargets.length > 0)
      result.testTargets.push(token.value);
    else if (!afterDoubleDash && token.value === "--" && !token.hadDynamicExpansion)
      afterDoubleDash = true;
    else if (!afterDoubleDash && token.value === "-" && !token.hadDynamicExpansion)
      return fail('Reading script from stdin ("-") is not supported');
    else if (!afterDoubleDash && token.value.startsWith("-")) {
      const nextIndex = consumeNodeFlag(tokens, index, result);
      if (nextIndex === null) return result;
      index = nextIndex;
      continue;
    } else if (result.isTestOrBenchMode) result.testTargets.push(token.value);
    else {
      if (result.inlineEvaluationEntries.length === 0) {
        result.entrypoint = token.value;
        result.entrypointTokenIndex = index;
      }
      break;
    }
    index += 1;
  }
  const hasEntry =
    result.delegatedScript !== null ||
    result.entrypoint !== null ||
    result.testTargets.length > 0 ||
    result.inlineEvaluationEntries.length > 0 ||
    result.isInfoOnly ||
    result.isTestOrBenchMode;
  return hasEntry ? result : fail("Node invocation has no script entrypoint");
}

function consumePackageManagerFlag(
  tokens: readonly ShellToken[],
  index: number,
  result: Mutable<ParsedPackageManagerCommand>,
): number {
  const token = tokens[index]!;
  if (!token.value.startsWith("-") || token.value === "-") return -1;
  const stop = (reason: string): number => {
    result.unsupportedReason = reason;
    return -1;
  };
  if (token.hadDynamicExpansion)
    return stop(`Unsupported dynamic package manager flag "${token.value}"`);
  const isPnpm = result.packageManager === "pnpm" || result.packageManager === "pnpm.sh";
  const { name, inlineValue } = splitFlag(token.value);
  const shortPrefix = token.value.slice(0, 2);
  if (name === "--workspace-root" || (isPnpm && name === "-w")) {
    if (inlineValue !== null) return stop(`Flag "${name}" does not accept a value`);
    result.targetDirectory = ".";
    return index + 1;
  }
  const useShort =
    inlineValue === null &&
    !token.value.startsWith("--") &&
    PACKAGE_MANAGER_SHORT_VALUE_FLAGS.has(shortPrefix) &&
    !(isPnpm && shortPrefix === "-w");
  const flagName = useShort ? shortPrefix : name;
  if (PACKAGE_MANAGER_REJECTED_FLAGS.has(flagName))
    return stop(`Unsupported workspace flag "${flagName}"`);
  const isTargetFlag = PACKAGE_MANAGER_TARGET_FLAGS.has(flagName);
  if (!isTargetFlag && !PACKAGE_MANAGER_VALUE_FLAGS.has(flagName)) return index + 1;
  const parsed = readFlagValue(tokens, index, flagName);
  if ("error" in parsed) return stop(parsed.error);
  if (flagName === "--workspace" || flagName === "-w")
    result.workspaceSelector = parsed.token.value;
  else if (isTargetFlag) result.targetDirectory = parsed.token.value;
  return parsed.nextIndex;
}

function scanTrailingNpmFlags(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: Mutable<ParsedPackageManagerCommand>,
): ParsedPackageManagerCommand {
  if (result.packageManager !== "npm") return result;
  for (let index = startIndex; index < tokens.length;) {
    const token = tokens[index]!;
    if (token.value === "--" && !token.hadDynamicExpansion) break;
    if (!token.value.startsWith("-") || token.value === "-") index += 1;
    else {
      index = consumePackageManagerFlag(tokens, index, result);
      if (result.unsupportedReason) return result;
    }
  }
  return result;
}

function parseRunSubcommand(
  tokens: readonly ShellToken[],
  startIndex: number,
  result: Mutable<ParsedPackageManagerCommand>,
): ParsedPackageManagerCommand {
  let afterDoubleDash = false;
  for (let index = startIndex; index < tokens.length;) {
    const token = tokens[index]!;
    if (!afterDoubleDash && token.value === "--" && !token.hadDynamicExpansion) {
      afterDoubleDash = true;
      index += 1;
    } else if (!afterDoubleDash && token.value.startsWith("-") && token.value !== "-") {
      index = consumePackageManagerFlag(tokens, index, result);
      if (result.unsupportedReason) return result;
    } else {
      result.delegatedScript = token.value;
      result.delegatedScriptHadDynamicExpansion = token.hadDynamicExpansion;
      return scanTrailingNpmFlags(tokens, index + 1, result);
    }
  }
  result.delegatedScript = "";
  result.unsupportedReason = 'Package manager "run" subcommand is missing a script name';
  return result;
}

export function parsePackageManagerCommand(
  tokens: readonly ShellToken[],
): ParsedPackageManagerCommand | null {
  const firstToken = tokens[0];
  if (!firstToken || firstToken.hadDynamicExpansion) return null;
  const packageManager = baseNameOf(firstToken.value);
  const result: Mutable<ParsedPackageManagerCommand> = {
    packageManager,
    targetDirectory: null,
    workspaceSelector: null,
    delegatedScript: null,
    delegatedScriptHadDynamicExpansion: false,
    isShorthandInvocation: false,
    unwrappedExecTokens: null,
    unsupportedReason: null,
  };
  const fail = (reason: string): ParsedPackageManagerCommand => {
    result.unsupportedReason = reason;
    return result;
  };
  if (PACKAGE_RUNNERS.has(packageManager))
    return fail(`Package runner "${packageManager}" is not supported`);
  if (!PACKAGE_MANAGERS.has(packageManager)) return null;
  let subcommandIndex = -1;
  for (let index = 1; index < tokens.length;) {
    if (tokens[index]!.value === "--" && !tokens[index]!.hadDynamicExpansion) break;
    const nextIndex = consumePackageManagerFlag(tokens, index, result);
    if (result.unsupportedReason) return result;
    if (nextIndex === -1) {
      subcommandIndex = index;
      break;
    }
    index = nextIndex;
  }
  if (subcommandIndex === -1) return result;
  const subcommandToken = tokens[subcommandIndex]!;
  const subcommand = subcommandToken.value;
  if (subcommand === "dlx" || (packageManager === "bun" && subcommand === "x"))
    return fail(`Package manager subcommand "${subcommand}" is not supported`);
  if (subcommand === "exec") {
    if (packageManager === "npm")
      return fail('Package manager subcommand "npm exec" is not supported');
    let execIndex = subcommandIndex + 1;
    while (execIndex < tokens.length) {
      const execToken = tokens[execIndex]!;
      if (execToken.value === "--" && !execToken.hadDynamicExpansion) {
        execIndex += 1;
        break;
      }
      if (!execToken.value.startsWith("-") || execToken.value === "-") break;
      execIndex = consumePackageManagerFlag(tokens, execIndex, result);
      if (result.unsupportedReason) return result;
    }
    const execTokens = tokens.slice(execIndex);
    if (execTokens.length === 0) return fail("Missing command after exec subcommand");
    result.unwrappedExecTokens = execTokens;
    return result;
  }
  if (subcommand === "run" || subcommand === "run-script")
    return parseRunSubcommand(tokens, subcommandIndex + 1, result);
  const isBuiltin =
    !subcommandToken.hadDynamicExpansion &&
    (PACKAGE_MANAGER_BUILTINS.has(subcommand) ||
      (packageManager === "bun" && BUN_NATIVE_BUILTINS.has(subcommand)));
  if (packageManager === "npm" ? !NPM_SHORTHAND_SCRIPTS.has(subcommand) : isBuiltin) return result;
  result.delegatedScript = subcommand === "t" || subcommand === "tst" ? "test" : subcommand;
  result.delegatedScriptHadDynamicExpansion = subcommandToken.hadDynamicExpansion;
  result.isShorthandInvocation = true;
  return scanTrailingNpmFlags(tokens, subcommandIndex + 1, result);
}

function walkSegments(
  command: string,
  visitor: (tokens: readonly ShellToken[], rawTokens: readonly ShellToken[]) => void,
  depth = 0,
): void {
  if (depth > MAX_INLINE_SHELL_DEPTH) return;
  const visit = (tokens: readonly ShellToken[], rawTokens: readonly ShellToken[]): void => {
    const unwrapped = unwrapCommandSegment(tokens);
    if (unwrapped.inertLookup) return;
    if (unwrapped.shellInvocation?.kind === "inline")
      return walkSegments(unwrapped.shellInvocation.command, visitor, depth + 1);
    const effective = unwrapped.tokens.length > 0 ? unwrapped.tokens : rawTokens;
    const manager =
      unwrapped.tokens.length > 0 ? parsePackageManagerCommand(unwrapped.tokens) : null;
    if (manager?.unwrappedExecTokens)
      visit(manager.unwrappedExecTokens, manager.unwrappedExecTokens);
    else visitor(effective, rawTokens);
  };
  for (const event of tokenizeShellEvents(command))
    if (event.kind === "segment") visit(event.tokens, event.tokens);
}

export function extractScriptDelegations(command: string): string[] {
  const scripts: string[] = [];
  walkSegments(command, (tokens) => {
    const delegated =
      parseNodeCommand(tokens)?.delegatedScript ??
      parsePackageManagerCommand(tokens)?.delegatedScript;
    if (delegated !== null && delegated !== undefined) scripts.push(delegated);
  });
  return scripts;
}

export function extractNodeScriptInvocations(command: string): string[] {
  const invocations: string[] = [];
  const pushTarget = (target: string, allowBare: boolean): void => {
    if (isNodeLocalTarget(target, allowBare)) invocations.push(path.posix.normalize(target));
  };
  walkSegments(command, (tokens) => {
    const parsedNode = parseNodeCommand(tokens);
    if (!parsedNode) return;
    parsedNode.preloadSpecifiers.forEach(
      (specifier) => isRelativeLocalPath(specifier) && pushTarget(specifier, false),
    );
    parsedNode.localEntrypoints.forEach((entry) => pushTarget(entry, false));
    if (parsedNode.entrypoint) pushTarget(parsedNode.entrypoint, true);
    parsedNode.testTargets.forEach((target) => pushTarget(target, true));
  });
  return invocations;
}

export function extractScriptFileReferences(
  command: string,
  excludedTokens?: ReadonlySet<string>,
): string[] {
  const references: string[] = [];
  walkSegments(command, (tokens) => {
    const preloadIndices = new Set(parseNodeCommand(tokens)?.preloadTokenIndices ?? []);
    tokens.forEach((token, index) => {
      const candidate = token.value.includes("=")
        ? (splitFlag(token.value).inlineValue ?? "")
        : token.value;
      if (
        !candidate ||
        excludedTokens?.has(candidate) ||
        (preloadIndices.has(index) && !isRelativeLocalPath(candidate)) ||
        candidate.includes("://") ||
        candidate.startsWith("/") ||
        candidate.includes("$") ||
        !SCRIPT_FILE_PATTERN.test(candidate)
      )
        return;
      references.push(path.posix.normalize(candidate));
    });
  });
  return references;
}
