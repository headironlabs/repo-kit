import { readSync } from "node:fs";
import path from "node:path";
import { readRegularNoFollow } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import { baseNameOf, splitFlag } from "./executor-shell-unwrap.ts";
import type { ShellOperator, ShellToken } from "./executor-shell.ts";
import { verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

export interface DirectoryScope {
  currentDirectory: string;
  savedDirectoryStack: string[];
  lastOperator: ShellOperator | null;
  branchDepth: number;
}

const CD_FLAG_PATTERN = /^-[LP]+$/;
const SAFE_TRAILING_NPM_FLAGS = new Set(
  "--silent,-s,--quiet,-q,--if-present,--color,--no-color".split(","),
);
const DIRECTORY_SELECTOR_FLAGS = new Set(["--dir", "-C", "--prefix"]);
const RUN_SUBCOMMANDS = new Set(["run", "run-script", "rum", "urn"]);

export function hasForwardedArguments(tokens: readonly ShellToken[], isNode: boolean): boolean {
  if (isNode) {
    for (let index = 1; index < tokens.length; index += 1) {
      const value = tokens[index]!.value;
      if (value === "--") return true;
      if (value === "--run") return index + 2 < tokens.length;
      if (value.startsWith("--run=")) return index + 1 < tokens.length;
    }
    return false;
  }
  const isNpm = baseNameOf(tokens[0]!.value) === "npm";
  let cursor = 1;
  const skipFlags = (): void => {
    while (cursor < tokens.length && tokens[cursor]!.value.startsWith("-")) {
      const { name, inlineValue } = splitFlag(tokens[cursor]!.value);
      const takesNext =
        inlineValue === null &&
        (DIRECTORY_SELECTOR_FLAGS.has(name) ||
          (isNpm && (name === "--workspace" || name === "-w")));
      cursor += takesNext ? 2 : 1;
    }
  };
  skipFlags();
  if (cursor < tokens.length && RUN_SUBCOMMANDS.has(tokens[cursor]!.value)) {
    cursor += 1;
    skipFlags();
  }
  if (cursor + 1 >= tokens.length) return false;
  if (!isNpm) return true;
  return tokens.slice(cursor + 1).some((token) => !SAFE_TRAILING_NPM_FLAGS.has(token.value));
}
const POSIX_SHELL_NAMES = new Set(["sh", "bash", "dash", "ash", "ksh", "zsh"]);
const UNSUPPORTED_SOURCE_INTERPRETER_NAMES = new Set([
  "irb",
  "luajit",
  "tsx",
  "ts-node",
  "jiti",
  "esrun",
  "deno",
  "pwsh",
  "powershell",
  "fish",
  "csh",
  "tcsh",
  "rscript",
  "julia",
  "tclsh",
  "wish",
  "osascript",
  "expect",
  "awk",
  "gawk",
  "mawk",
  "nawk",
  "make",
  "gmake",
]);
const UNSUPPORTED_SOURCE_INTERPRETER_PATTERNS = [
  /^python(?:\d+(?:\.\d+)*)?$/,
  /^pypy(?:\d+(?:\.\d+)*)?$/,
  /^perl(?:\d+(?:\.\d+)*)?$/,
  /^ruby(?:\d+(?:\.\d+)*)?$/,
  /^php(?:\d+(?:\.\d+)*)?$/,
  /^lua(?:\d+(?:\.\d+)*)?$/,
];

export function isUnsupportedSourceInterpreter(executableBaseName: string): boolean {
  const normalized = executableBaseName.toLowerCase();
  return (
    UNSUPPORTED_SOURCE_INTERPRETER_NAMES.has(normalized) ||
    UNSUPPORTED_SOURCE_INTERPRETER_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
const ASSIGNMENT_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function splitShebangWords(text: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      else current += character;
    } else if (quote === '"') {
      if (character === '"') quote = null;
      else if (character === "\\" && index + 1 < text.length) current += text[(index += 1)]!;
      else if (character === "\\") return null;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      inWord = true;
    } else if (character === "\\") {
      if (index + 1 >= text.length) return null;
      current += text[(index += 1)]!;
      inWord = true;
    } else if (/\s/.test(character)) {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
    } else {
      current += character;
      inWord = true;
    }
  }
  if (quote !== null) return null;
  if (inWord) words.push(current);
  return words;
}

function parseEnvRemainder(tokens: readonly string[]): boolean {
  let afterSeparator = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterSeparator && token === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && ENV_VALUE_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (
      !afterSeparator &&
      (token === "-S" ||
        token === "--split-string" ||
        token.startsWith("--split-string=") ||
        (token.startsWith("-S") && token.length > 2))
    ) {
      return true;
    }
    if (!afterSeparator && (token.startsWith("-") || ASSIGNMENT_PREFIX_PATTERN.test(token))) {
      continue;
    }
    return POSIX_SHELL_NAMES.has(path.posix.basename(token));
  }
  return false;
}

export function isPosixShellShebangLine(firstLine: string): boolean {
  if (!firstLine.startsWith("#!") || firstLine.includes("\0")) return false;
  const trimmed = firstLine.slice(2).trim();
  const splitMatch = /\s(?:-S|--split-string=?)/.exec(trimmed);
  const firstSpace = trimmed.search(/\s/);
  const executable = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  if (!executable.startsWith("/")) return false;
  const executableName = path.posix.basename(executable);
  if (POSIX_SHELL_NAMES.has(executableName)) return true;
  if (executableName !== "env") return false;
  if (splitMatch && splitMatch.index >= firstSpace) {
    const rawSplitArgument = trimmed.slice(splitMatch.index + splitMatch[0].length).trim();
    if (!rawSplitArgument) return true;
    const outerWords = splitShebangWords(rawSplitArgument);
    if (!outerWords || outerWords.length === 0) return true;
    const effectiveWords =
      outerWords.length === 1 && /\s/.test(outerWords[0]!)
        ? splitShebangWords(outerWords[0]!)
        : outerWords;
    if (!effectiveWords || effectiveWords.length === 0) return true;
    return parseEnvRemainder(effectiveWords);
  }
  const tokens = splitShebangWords(trimmed);
  if (!tokens) return true;
  return parseEnvRemainder(tokens.slice(1));
}

export function hasPosixShellShebang(filePath: string): boolean {
  return (
    readRegularNoFollow(filePath, (descriptor) => {
      const buffer = Buffer.alloc(512);
      const header = buffer
        .subarray(0, readSync(descriptor, buffer, 0, buffer.length, 0))
        .toString("utf8");
      const newlineIndex = header.search(/[\r\n]/);
      return isPosixShellShebangLine(newlineIndex === -1 ? header : header.slice(0, newlineIndex));
    }) ?? false
  );
}

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

export const createScope = (workingDirectory: string, branchDepth = 0): DirectoryScope => ({
  currentDirectory: workingDirectory,
  savedDirectoryStack: [],
  lastOperator: null,
  branchDepth,
});

export const isConditionalScope = (scope: DirectoryScope): boolean =>
  scope.lastOperator === "&&" || scope.lastOperator === "||" || scope.branchDepth > 0;

function parseDirectoryTarget(
  tokens: readonly ShellToken[],
  builtinName: "cd" | "pushd",
  label: string,
  problems: string[],
): string | null {
  let parsingFlags = true;
  const targets: ShellToken[] = [];
  for (let cursor = 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]!;
    if (parsingFlags && token.value === "--" && !token.hadDynamicExpansion) parsingFlags = false;
    else if (parsingFlags && token.value.startsWith("-")) {
      if (builtinName === "cd" && !token.hadDynamicExpansion && CD_FLAG_PATTERN.test(token.value)) {
        continue;
      }
      addProblem(problems, label, `uses unsupported "${builtinName}" flag "${token.value}"`);
      return null;
    } else if (builtinName === "pushd" && parsingFlags && token.value.startsWith("+")) {
      addProblem(problems, label, `uses unsupported "pushd" selector "${token.value}"`);
      return null;
    } else targets.push(token);
  }
  if (targets.length !== 1) {
    addProblem(problems, label, `"${builtinName}" requires one static directory target`);
    return null;
  }
  const target = targets[0]!;
  const bad =
    !target.value ||
    target.value === "-" ||
    target.value.startsWith("~") ||
    target.hadDynamicExpansion;
  if (bad) {
    addProblem(problems, label, `uses unsupported "${builtinName}" target "${target.value}"`);
    return null;
  }
  return target.value;
}

export function handleDirectoryBuiltin(
  builtinName: "cd" | "pushd" | "popd",
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
): void {
  if (isConditionalScope(scope)) {
    return addProblem(state.problems, label, `uses conditional "${builtinName}"`);
  }
  if (builtinName === "popd") {
    if (tokens.length > 1) {
      return addProblem(state.problems, label, 'unsupported "popd" arguments');
    }
    const previous = scope.savedDirectoryStack.pop();
    if (!previous) return addProblem(state.problems, label, 'calls "popd" on empty stack');
    scope.currentDirectory = previous;
    return;
  }
  const target = parseDirectoryTarget(tokens, builtinName, label, state.problems);
  if (target === null) return;
  const resolved = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    scope.currentDirectory,
    target,
    label,
    state.problems,
  );
  if (!resolved) return;
  if (builtinName === "pushd") scope.savedDirectoryStack.push(scope.currentDirectory);
  scope.currentDirectory = resolved;
}
