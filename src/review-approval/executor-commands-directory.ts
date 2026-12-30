import { lstatSync, readSync } from "node:fs";
import path from "node:path";
import {
  validateMarkdownlintConfigDiscovery,
  validatePrettierConfigDiscovery,
} from "./executor-linter-configs.ts";
import { readRegularNoFollow } from "./executor-manifest.ts";
import type { CommandValidationState } from "./executor-node-commands.ts";
import { validateRedirection, validateRmCommand } from "./executor-shell-guards.ts";
import { baseNameOf, splitFlag } from "./executor-shell-unwrap.ts";
import type { ShellOperator, ShellToken } from "./executor-shell.ts";
import {
  isInsideCanonicalRoot,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";

export { validateRedirection };
export type { CommandValidationState };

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
const NPM_RUN_SUBCOMMANDS = new Set(["run", "run-script", "rum", "urn"]);
const PNPM_RUN_SUBCOMMANDS = new Set(["run", "run-script"]);

export const ALLOWED_EXTERNAL_SYSTEM_PATHS = new Set(
  "/usr/bin/env,/bin/env,/bin/sh,/usr/bin/sh,/bin/bash,/usr/bin/bash,/bin/dash,/usr/bin/dash,/bin/zsh,/usr/bin/zsh,/bin/ash,/bin/ksh,/usr/bin/time".split(
    ",",
  ),
);

export const DEFAULT_ALLOWED_BARE_COMMANDS = new Set(
  "true,false,:,exit,return,break,continue,shift,pwd,echo,[,test,printf,set,rm,cat,head,tail,wc,uniq,tr,cut,uname,date,shasum,sha256sum,tsc,prettier,markdownlint-cli2,cargo,rustc,rustfmt,rustup".split(
    ",",
  ),
);
const ALLOWED_CARGO_SUBCOMMANDS = new Set(["fmt", "clippy", "test", "check", "build", "fetch"]);
const OPTION_PARSING_COMMANDS = new Set(
  "prettier,markdownlint-cli2,tsc,cargo,rustc,rustfmt,set,rm,cat,head,tail,wc,uniq,tr,cut,uname,date,shasum,sha256sum".split(
    ",",
  ),
);
const CARGO_FORBIDDEN_TRAILING_FLAGS = new Set([
  "-C",
  "--codegen",
  "-Z",
  "--config",
  "--config-path",
  "--emit",
  "-o",
  "--logfile",
]);
const CARGO_FORBIDDEN_PRE_FLAGS = new Set([
  "--config",
  "--manifest-path",
  "--out-dir",
  "--artifact-dir",
  "--target-dir",
  "--lockfile-path",
  "-C",
]);
const CARGO_CLUSTERED_PRE_SHORT_PATTERN = /^-[a-zA-Z]*[CZ]/;
const CARGO_CLUSTERED_TRAILING_SHORT_PATTERN = /^-(?![WDAF])[a-zA-Z]*[CZo]/;

const CANONICAL_NODE_SHEBANG_PATTERN =
  /^#!\s*(?:\/usr\/local\/bin\/node|\/usr\/bin\/node|\/bin\/node|(?:\/usr\/bin\/env|\/bin\/env)\s+(?:-i\s+)?(?:--?\s+)?node)(?:\s*)$/;
const CANONICAL_POSIX_SHELL_SHEBANG_PATTERN =
  /^#!\s*(?:\/(?:usr\/)?bin\/(?:sh|bash|dash|zsh|ash|ksh)|(?:\/usr\/bin\/env|\/bin\/env)\s+(?:-i\s+)?(?:sh|bash|dash|zsh|ash|ksh))(?:\s+-[efux]+)*(?:\s*)$/;
const SAFE_SET_FLAGS_PATTERN = /^[-+][efuoxvCBHPT]+$/;
const SAFE_SET_NAMED_OPTION_FLAG_PATTERN = /^[-+][efuoxvCBHPT]*o$/;
const LOWERCASE_OPTION_NAME_PATTERN = /^[a-z]+$/;

export type LocalExecutableKind = "node" | "shell" | "unsupported-shebang" | "unsupported-file";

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
    while (
      cursor < tokens.length &&
      tokens[cursor]!.value.startsWith("-") &&
      tokens[cursor]!.value !== "--"
    ) {
      const { name, inlineValue } = splitFlag(tokens[cursor]!.value);
      const takesNext =
        inlineValue === null &&
        (DIRECTORY_SELECTOR_FLAGS.has(name) ||
          (isNpm ? name === "--workspace" || name === "-w" : name === "--filter" || name === "-F"));
      cursor += takesNext ? 2 : 1;
    }
  };
  skipFlags();
  if (
    cursor < tokens.length &&
    (isNpm ? NPM_RUN_SUBCOMMANDS : PNPM_RUN_SUBCOMMANDS).has(tokens[cursor]!.value)
  ) {
    cursor += 1;
    skipFlags();
  }
  if (cursor + 1 >= tokens.length) return false;
  if (!isNpm) return true;
  return tokens.slice(cursor + 1).some((token) => !SAFE_TRAILING_NPM_FLAGS.has(token.value));
}

export function classifyLocalExecutableLine(
  firstLine: string,
  filePath: string,
  isSourceFile: boolean,
): LocalExecutableKind {
  if (firstLine.includes("\0")) return "unsupported-shebang";
  if (firstLine.startsWith("#!")) {
    if (CANONICAL_NODE_SHEBANG_PATTERN.test(firstLine)) return "node";
    if (CANONICAL_POSIX_SHELL_SHEBANG_PATTERN.test(firstLine)) return "shell";
    return "unsupported-shebang";
  }
  if (filePath.toLowerCase().endsWith(".sh")) return "shell";
  if (isSourceFile) return "node";
  return "unsupported-file";
}

export function classifyLocalExecutable(
  filePath: string,
  isSourceFile: boolean,
): LocalExecutableKind {
  return (
    readRegularNoFollow(filePath, (descriptor) => {
      const buffer = Buffer.alloc(512);
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, 0);
      const header = buffer.subarray(0, bytesRead).toString("utf8");
      const newlineIndex = header.search(/[\r\n]/);
      if (header.startsWith("#!") && bytesRead === buffer.length && newlineIndex === -1) {
        return "unsupported-shebang";
      }
      const firstLine = newlineIndex === -1 ? header : header.slice(0, newlineIndex);
      return classifyLocalExecutableLine(firstLine, filePath, isSourceFile);
    }) ?? "unsupported-file"
  );
}

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

function validateSetBuiltin(
  tokens: readonly ShellToken[],
  externalExecution: boolean,
  label: string,
  problems: string[],
): void {
  if (externalExecution || tokens.length < 2) {
    return addProblem(problems, label, 'uses unsupported "set" invocation');
  }
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.hadDynamicExpansion || !SAFE_SET_FLAGS_PATTERN.test(token.value)) {
      return addProblem(problems, label, `uses unsupported "set" argument "${token.value}"`);
    }
    if (SAFE_SET_NAMED_OPTION_FLAG_PATTERN.test(token.value)) {
      const option = tokens[(index += 1)];
      if (
        !option ||
        option.hadDynamicExpansion ||
        !LOWERCASE_OPTION_NAME_PATTERN.test(option.value)
      ) {
        return addProblem(problems, label, 'uses unsupported "set -o" option');
      }
    }
  }
}

const isStaticToken = (token: ShellToken | undefined, expected: string): boolean =>
  token?.value === expected && !token.hadDynamicExpansion;

function validateTscProjectFlag(
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
): void {
  const { canonicalRoot, config, problems } = state;
  const verify = (base: string, file: string) =>
    verifyCanonicalFrozenFile(canonicalRoot, base, file, label, config, problems);
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.hadDynamicExpansion) {
      return addProblem(problems, label, `uses dynamic "tsc" argument "${token.value}"`);
    }
    if (token.value.startsWith("-")) {
      if (token.value === "-b" || token.value === "--build" || token.value === "--init") {
        return addProblem(problems, label, `uses unsupported "tsc" flag "${token.value}"`);
      }
    }
    const target =
      token.value === "-p" || token.value === "--project"
        ? tokens[(index += 1)]
        : token.value.startsWith("--project=")
          ? { value: token.value.slice(10), hadDynamicExpansion: token.hadDynamicExpansion }
          : token.value.startsWith("-p") && token.value.length > 2
            ? { value: token.value.slice(2), hadDynamicExpansion: token.hadDynamicExpansion }
            : undefined;
    if (target === undefined) {
      if (token.value === "-p" || token.value === "--project") {
        return addProblem(problems, label, 'missing "tsc" project target');
      }
      continue;
    }
    if (!target.value || target.hadDynamicExpansion) {
      return addProblem(problems, label, 'uses dynamic or empty "tsc" project target');
    }
    let isDirectory = false;
    try {
      isDirectory = lstatSync(path.resolve(scope.currentDirectory, target.value)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) verify(scope.currentDirectory, target.value);
    else {
      const directory = verifyCanonicalFrozenDirectory(
        canonicalRoot,
        scope.currentDirectory,
        target.value,
        label,
        problems,
      );
      if (directory) verify(directory, "tsconfig.json");
    }
  }
}

export function validateAllowlistedBareCommand(
  commandName: string,
  tokens: readonly ShellToken[],
  externalExecution: boolean,
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
): void {
  const { problems } = state;
  if (!DEFAULT_ALLOWED_BARE_COMMANDS.has(commandName)) {
    return addProblem(problems, label, `uses non-allowlisted command "${commandName}"`);
  }
  if (commandName === "set") return validateSetBuiltin(tokens, externalExecution, label, problems);
  if (commandName === "rm") return validateRmCommand(tokens, scope, state, label);
  if (commandName === "tsc") return validateTscProjectFlag(tokens, scope, state, label);
  if (commandName === "rustc" || commandName === "rustfmt") {
    if (tokens.length !== 2 || !isStaticToken(tokens[1], "--version")) {
      return addProblem(problems, label, `uses unsupported "${commandName}" invocation`);
    }
    return;
  }
  if (commandName === "rustup") {
    if (!isStaticToken(tokens[1], "toolchain") || !isStaticToken(tokens[2], "install")) {
      return addProblem(problems, label, 'uses unsupported "rustup" subcommand');
    }
    let separatorIndex = -1;
    for (let index = 3; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (isStaticToken(token, "--")) {
        separatorIndex = index;
        break;
      }
      if (token.hadDynamicExpansion) {
        return addProblem(problems, label, 'uses dynamic "rustup" argument before "--"');
      }
    }
    if (separatorIndex !== -1) {
      const channelTokens = tokens.slice(separatorIndex + 1);
      if (channelTokens.length !== 1 || channelTokens[0]!.value.startsWith("-")) {
        return addProblem(
          problems,
          label,
          'uses unsupported "rustup" toolchain channel after "--"',
        );
      }
    }
    return;
  }
  if (commandName === "printf") {
    const afterDoubleDash = isStaticToken(tokens[1], "--");
    const formatToken = tokens[afterDoubleDash ? 2 : 1];
    if (
      !formatToken ||
      formatToken.hadDynamicExpansion ||
      (!afterDoubleDash && formatToken.value.startsWith("-"))
    ) {
      return addProblem(problems, label, 'uses dynamic or option "printf" format string');
    }
    return;
  }
  if (commandName === "cargo") {
    if (tokens.length === 2 && isStaticToken(tokens[1], "--version")) return;
    if (
      !tokens[1] ||
      tokens[1].hadDynamicExpansion ||
      !ALLOWED_CARGO_SUBCOMMANDS.has(tokens[1].value)
    ) {
      return addProblem(problems, label, 'uses unsupported "cargo" subcommand');
    }
  }
  if (commandName === "prettier") {
    validatePrettierConfigDiscovery(tokens, scope.currentDirectory, state, label);
  } else if (commandName === "markdownlint-cli2") {
    validateMarkdownlintConfigDiscovery(tokens, scope.currentDirectory, state, label);
  }
  let afterDoubleDash = false;
  for (let index = commandName === "cargo" ? 2 : 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterDoubleDash && isStaticToken(token, "--")) {
      if (commandName !== "cargo") return;
      afterDoubleDash = true;
      continue;
    }
    if (token.hadDynamicExpansion && OPTION_PARSING_COMMANDS.has(commandName)) {
      return addProblem(problems, label, `uses dynamic "${commandName}" argument`);
    }
    if (commandName === "cargo" && afterDoubleDash) {
      if (token.value.startsWith("@")) {
        return addProblem(
          problems,
          label,
          `uses unsupported "cargo" response file "${token.value}"`,
        );
      }
      if (!token.value.startsWith("-")) continue;
      const { name } = splitFlag(token.value);
      const isForbiddenTrailing =
        CARGO_FORBIDDEN_TRAILING_FLAGS.has(name) ||
        (name.startsWith("-C") && name.length > 2) ||
        (name.startsWith("-o") && name.length > 2) ||
        CARGO_CLUSTERED_TRAILING_SHORT_PATTERN.test(name);
      if (isForbiddenTrailing) {
        return addProblem(problems, label, `uses unsupported "cargo" flag "${name}" after "--"`);
      }
      continue;
    }
    if (!token.value.startsWith("-")) continue;
    if (token.hadDynamicExpansion)
      return addProblem(problems, label, `uses dynamic "${commandName}" flag`);
    const { name } = splitFlag(token.value);
    const shortFlag = !name.startsWith("--");
    const forbidden =
      (commandName === "printf" && (name === "-v" || (shortFlag && name.includes("v")))) ||
      (commandName === "prettier" && (name === "--config" || name === "--plugin")) ||
      (commandName === "markdownlint-cli2" &&
        (name === "--config" || name.toLowerCase() === "--configpointer")) ||
      (commandName === "cargo" &&
        (CARGO_FORBIDDEN_PRE_FLAGS.has(name) ||
          (name.startsWith("-C") && name.length > 2) ||
          CARGO_CLUSTERED_PRE_SHORT_PATTERN.test(name)));
    if (forbidden)
      return addProblem(problems, label, `uses unsupported "${commandName}" flag "${name}"`);
  }
}

export function isLocalOrAbsoluteExecutablePath(canonicalRoot: string, value: string): boolean {
  if (!value.includes("/")) return false;
  return !value.startsWith("/") || isInsideCanonicalRoot(canonicalRoot, path.resolve(value));
}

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
  for (const token of tokens.slice(1)) {
    if (parsingFlags && isStaticToken(token, "--")) parsingFlags = false;
    else if (parsingFlags && token.value.startsWith("-")) {
      if (builtinName === "cd" && !token.hadDynamicExpansion && CD_FLAG_PATTERN.test(token.value)) {
        continue;
      }
      return (
        addProblem(problems, label, `uses unsupported "${builtinName}" flag "${token.value}"`),
        null
      );
    } else if (builtinName === "pushd" && parsingFlags && token.value.startsWith("+")) {
      return (
        addProblem(problems, label, `uses unsupported "pushd" selector "${token.value}"`),
        null
      );
    } else targets.push(token);
  }
  const target = targets.length === 1 ? targets[0]! : null;
  if (
    !target ||
    !target.value ||
    target.value === "-" ||
    target.value.startsWith("~") ||
    target.hadDynamicExpansion
  ) {
    return (addProblem(problems, label, `uses unsupported "${builtinName}" target`), null);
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
  if (isConditionalScope(scope))
    return addProblem(state.problems, label, `uses conditional "${builtinName}"`);
  if (builtinName === "popd") {
    if (tokens.length > 1) return addProblem(state.problems, label, 'unsupported "popd" arguments');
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
