import path from "node:path";
import * as nodeFlags from "./executor-node-flags.ts";
import { parsePackageManagerInvocation } from "./executor-package-manager.ts";
import {
  baseNameOf,
  readFlagValue,
  splitFlag,
  unwrapCommandSegment,
} from "./executor-shell-unwrap.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

export {
  isPackageManagerBinary,
  parsePackageManagerInvocation,
  type ParsedPackageManagerInvocation,
} from "./executor-package-manager.ts";

export interface InlineEvaluationEntry {
  readonly code: string;
  readonly hadDynamicExpansion: boolean;
}

export interface ParsedNodeInvocation {
  readonly delegatedScript: string | null;
  readonly delegatedScriptHadDynamicExpansion: boolean;
  readonly preloadSpecifiers: readonly string[];
  readonly preloadTokenIndices: readonly number[];
  readonly skippedFileTokenIndices: readonly number[];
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
  readonly readsStdin: boolean;
  readonly unrecognizedFlag: string | null;
  readonly unsupportedReason: string | null;
}

type MutableNode = {
  -readonly [
    Key in keyof ParsedNodeInvocation
  ]: ParsedNodeInvocation[Key] extends readonly (infer Item)[] ? Item[] : ParsedNodeInvocation[Key];
};

const SCRIPT_FILE_PATTERN =
  /^(?:\.\.?\/)?[A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|bash|zsh|py|rb)$/;
const MODULE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const MAX_INLINE_SHELL_DEPTH = 16;
const ALLOWED_UNKNOWN_EQUALS_FLAGS = new Set(["--max-old-space-size"]);
const NON_EMPTY_VALUE_FLAGS = new Set([
  ...nodeFlags.NODE_PRELOAD_FLAGS,
  "--env-file",
  "--env-file-if-exists",
  "--test-reporter",
  "--test-reporter-destination",
  "--bench-reporter",
  "--bench-reporter-destination",
  "--test-global-setup",
  "--openssl-config",
]);

const isRelativeLocal = (value: string): boolean =>
  value.startsWith("./") || value.startsWith("../");
const isDoubleDash = (token: ShellToken): boolean =>
  token.value === "--" && !token.hadDynamicExpansion;
const isStdinToken = (token: ShellToken): boolean =>
  token.value === "-" && !token.hadDynamicExpansion;
const isLocalTarget = (target: string, allowBare: boolean): boolean =>
  Boolean(target) &&
  !target.startsWith("-") &&
  !/^(?:\/|node:)/.test(target) &&
  !target.includes("://") &&
  !/[$*?[\]]/.test(target) &&
  (allowBare ||
    (!target.startsWith("@") &&
      (isRelativeLocal(target) || target.includes("/") || MODULE_EXTENSION.test(target))));
const stopNode = (result: MutableNode, reason: string): null => {
  result.unsupportedReason = reason;
  return null;
};

function recordValueFlag(
  result: MutableNode,
  flagName: string,
  token: ShellToken,
  valueIndex: number,
): void {
  if (nodeFlags.NODE_INLINE_EVAL_FLAGS.has(flagName)) {
    result.inlineEvaluationEntries.push({
      code: token.value,
      hadDynamicExpansion: token.hadDynamicExpansion,
    });
    result.skippedFileTokenIndices.push(valueIndex);
  } else if (
    nodeFlags.NODE_PRELOAD_FLAGS.has(flagName) ||
    (flagName === "--test-reporter" && !nodeFlags.NODE_BUILTIN_TEST_REPORTERS.has(token.value)) ||
    (flagName === "--bench-reporter" && !nodeFlags.NODE_BUILTIN_BENCH_REPORTERS.has(token.value))
  ) {
    result.preloadSpecifiers.push(token.value);
    result.preloadTokenIndices.push(valueIndex);
  } else if (flagName === "--test-global-setup") result.localEntrypoints.push(token.value);
  else if (flagName === "--env-file" || flagName === "--openssl-config") {
    result.requiredFrozenFiles.push(token.value);
  } else if (flagName === "--env-file-if-exists") result.requiredFrozenPaths.push(token.value);
}

function consumeNodeFlag(
  tokens: readonly ShellToken[],
  index: number,
  result: MutableNode,
): number | null {
  const token = tokens[index]!;
  if (token.hadDynamicExpansion) {
    return stopNode(result, `Unsupported dynamic Node flag "${token.value}"`);
  }
  const { name: rawFlagName, inlineValue } = splitFlag(token.value);
  const flagName = rawFlagName.startsWith("--")
    ? `--${rawFlagName.slice(2).replaceAll("_", "-")}`
    : rawFlagName;
  if (flagName === "--run") {
    if (result.delegatedScript !== null) {
      return stopNode(result, 'Repeated Node "--run" flag is not supported');
    }
    const parsed = readFlagValue(tokens, index, rawFlagName);
    if ("error" in parsed) return stopNode(result, parsed.error);
    Object.assign(result, {
      delegatedScript: parsed.token.value,
      delegatedScriptHadDynamicExpansion: parsed.token.hadDynamicExpansion,
    });
    result.skippedFileTokenIndices.push(inlineValue === null ? parsed.nextIndex - 1 : index);
    return parsed.token.value
      ? parsed.nextIndex
      : stopNode(result, 'Node "--run" flag is missing a script name');
  }
  if (
    nodeFlags.NODE_UNSUPPORTED_BOOLEAN_FLAGS.has(flagName) ||
    nodeFlags.NODE_UNSUPPORTED_VALUE_FLAGS.has(flagName)
  ) {
    return stopNode(result, `Unsupported Node flag "${flagName}"`);
  }
  if (nodeFlags.NODE_OPTIONAL_EQUALS_FLAGS.has(flagName)) return index + 1;
  if (nodeFlags.NODE_BOOLEAN_FLAGS.has(flagName)) {
    if (inlineValue !== null) {
      return stopNode(result, `Node boolean flag "${flagName}" does not accept a value`);
    }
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
    if (inlineValue !== null && ALLOWED_UNKNOWN_EQUALS_FLAGS.has(flagName)) return index + 1;
    result.unrecognizedFlag = rawFlagName;
    return null;
  }
  const parsed = readFlagValue(tokens, index, rawFlagName);
  if ("error" in parsed) return stopNode(result, parsed.error);
  if (NON_EMPTY_VALUE_FLAGS.has(flagName) && !parsed.token.value) {
    return stopNode(result, `Node flag "${flagName}" requires a non-empty value`);
  }
  recordValueFlag(
    result,
    flagName,
    parsed.token,
    inlineValue === null ? parsed.nextIndex - 1 : index,
  );
  return parsed.nextIndex;
}

export function parseNodeInvocation(tokens: readonly ShellToken[]): ParsedNodeInvocation | null {
  const firstToken = tokens[0];
  if (!firstToken || firstToken.hadDynamicExpansion || baseNameOf(firstToken.value) !== "node") {
    return null;
  }
  const result: MutableNode = {
    delegatedScript: null,
    delegatedScriptHadDynamicExpansion: false,
    preloadSpecifiers: [],
    preloadTokenIndices: [],
    skippedFileTokenIndices: [],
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
    readsStdin: false,
    unrecognizedFlag: null,
    unsupportedReason: null,
  };
  let afterSeparator = false;
  for (let index = 1; index < tokens.length;) {
    const token = tokens[index]!;
    if (!afterSeparator && isDoubleDash(token)) {
      afterSeparator = true;
      index += 1;
      continue;
    }
    if (
      isStdinToken(token) &&
      result.inlineEvaluationEntries.length === 0 &&
      (result.isTestOrBenchMode || afterSeparator || !result.entrypoint)
    ) {
      result.readsStdin = true;
      stopNode(result, 'Reading script from stdin ("-") is not supported');
      return result;
    }
    if (
      !afterSeparator &&
      result.inlineEvaluationEntries.length === 0 &&
      (result.isTestOrBenchMode
        ? token.hadNonGlobDynamicExpansion === true
        : token.hadDynamicExpansion && result.entrypoint === null)
    ) {
      stopNode(result, `Unsupported dynamic Node argument "${token.value}"`);
      return result;
    }
    if (result.isTestOrBenchMode && result.testTargets.length > 0) {
      result.testTargets.push(token.value);
    } else if (!afterSeparator && token.value.startsWith("-") && token.value !== "-") {
      const nextIndex = consumeNodeFlag(tokens, index, result);
      if (nextIndex === null) return result;
      index = nextIndex;
      continue;
    } else if (result.isTestOrBenchMode) result.testTargets.push(token.value);
    else {
      if (result.inlineEvaluationEntries.length === 0 && result.delegatedScript === null) {
        if (!afterSeparator && !token.hadDynamicExpansion && token.value === "inspect") {
          stopNode(result, 'Node debugger subcommand "inspect" is not supported');
          return result;
        }
        Object.assign(result, { entrypoint: token.value, entrypointTokenIndex: index });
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
  if (!hasEntry) stopNode(result, "Node invocation has no script entrypoint");
  return result;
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
    if (unwrapped.shellInvocation?.kind === "inline") {
      walkSegments(unwrapped.shellInvocation.command, visitor, depth + 1);
      return;
    }
    const manager =
      unwrapped.tokens.length > 0 ? parsePackageManagerInvocation(unwrapped.tokens) : null;
    if (manager?.unwrappedExecTokens)
      visit(manager.unwrappedExecTokens, manager.unwrappedExecTokens);
    else visitor(unwrapped.tokens.length > 0 ? unwrapped.tokens : rawTokens, rawTokens);
  };
  for (const event of tokenizeShellEvents(command)) {
    if (event.kind === "segment") visit(event.tokens, event.tokens);
  }
}

export function extractScriptDelegations(command: string): string[] {
  const scripts: string[] = [];
  walkSegments(command, (tokens) => {
    const delegated =
      parseNodeInvocation(tokens)?.delegatedScript ??
      parsePackageManagerInvocation(tokens)?.delegatedScript;
    if (delegated !== null && delegated !== undefined) scripts.push(delegated);
  });
  return scripts;
}

export function extractNodeScriptInvocations(command: string): string[] {
  const invocations: string[] = [];
  const pushTarget = (target: string, allowBare: boolean): void => {
    if (isLocalTarget(target, allowBare)) invocations.push(path.posix.normalize(target));
  };
  walkSegments(command, (tokens) => {
    const parsedNode = parseNodeInvocation(tokens);
    if (!parsedNode) return;
    parsedNode.preloadSpecifiers.forEach(
      (specifier) => isRelativeLocal(specifier) && pushTarget(specifier, false),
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
    const parsedNode = parseNodeInvocation(tokens);
    const preloadIndices = new Set(parsedNode?.preloadTokenIndices ?? []);
    const skippedIndices = new Set(parsedNode?.skippedFileTokenIndices ?? []);
    tokens.forEach((token, index) => {
      if (skippedIndices.has(index)) return;
      const candidate = token.value.includes("=")
        ? (splitFlag(token.value).inlineValue ?? "")
        : token.value;
      if (
        !candidate ||
        excludedTokens?.has(candidate) ||
        (preloadIndices.has(index) && !isRelativeLocal(candidate)) ||
        candidate.includes("://") ||
        candidate.startsWith("/") ||
        candidate.includes("$") ||
        !SCRIPT_FILE_PATTERN.test(candidate)
      ) {
        return;
      }
      references.push(path.posix.normalize(candidate));
    });
  });
  return references;
}
