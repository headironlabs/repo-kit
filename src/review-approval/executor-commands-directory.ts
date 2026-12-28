import { readSync } from "node:fs";
import path from "node:path";
import { readRegularNoFollow } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import type { ShellOperator, ShellToken } from "./executor-shell.ts";
import { verifyCanonicalFrozenDirectory } from "./executor-validator.ts";

export interface DirectoryScope {
  currentDirectory: string;
  savedDirectoryStack: string[];
  lastOperator: ShellOperator | null;
  branchDepth: number;
}

const CD_FLAG_PATTERN = /^-[LP]+$/;
const POSIX_SHELL_NAMES = new Set(["sh", "bash", "dash", "ash", "ksh", "zsh"]);
const ENV_VALUE_OPTIONS = new Set(["-u", "--unset", "-C", "--chdir"]);
const ASSIGNMENT_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isPosixShellShebangLine(firstLine: string): boolean {
  if (!firstLine.startsWith("#!") || firstLine.includes("\0")) return false;
  const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
  const executable = tokens[0];
  if (!executable?.startsWith("/")) return false;
  const executableName = path.posix.basename(executable);
  if (POSIX_SHELL_NAMES.has(executableName)) return true;
  if (executableName !== "env") return false;
  let afterSeparator = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterSeparator && token === "--") afterSeparator = true;
    else if (!afterSeparator && ENV_VALUE_OPTIONS.has(token)) index += 1;
    else if (!afterSeparator && (token.startsWith("-") || ASSIGNMENT_PREFIX_PATTERN.test(token))) {
      continue;
    } else return POSIX_SHELL_NAMES.has(path.posix.basename(token));
  }
  return false;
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
