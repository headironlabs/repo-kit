import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  isPackageManagerBinary,
  parseNodeInvocation,
  parsePackageManagerInvocation,
  type ParsedPackageManagerInvocation,
} from "./executor-cli-parser.ts";
import {
  createScope,
  handleDirectoryBuiltin,
  hasPosixShellShebang,
  isConditionalScope,
  type DirectoryScope,
} from "./executor-commands-directory.ts";
import {
  DANGEROUS_WORKFLOW_ENV_KEYS,
  isDangerousWorkflowEnvironmentKey,
  validateEnvironmentAssignments,
} from "./executor-environment.ts";
import { readManifestScripts } from "./executor-manifest.ts";
import {
  isUnderFrozenPrefix,
  readRegularTextNoFollow,
  validateNodeInvocation,
  verifyFrozenReference,
  type CommandValidationState,
} from "./executor-node-commands.ts";
import { baseNameOf, splitFlag, unwrapCommandSegment } from "./executor-shell-unwrap.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";
import {
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
} from "./executor-validator.ts";

export { DANGEROUS_WORKFLOW_ENV_KEYS, isDangerousWorkflowEnvironmentKey, isUnderFrozenPrefix };

const MAX_RECURSION_DEPTH = 16;
const SAFE_TRAILING_NPM_FLAGS = new Set(
  "--silent,-s,--quiet,-q,--if-present,--color,--no-color".split(","),
);
const DIRECTORY_SELECTOR_FLAGS = new Set(["--dir", "-C", "--prefix"]);
const RUN_SUBCOMMANDS = new Set(["run", "run-script", "rum", "urn"]);

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

const isBracketTestCommand = (tokens: readonly ShellToken[]): boolean =>
  tokens.length >= 2 &&
  tokens[0]!.value === "[" &&
  tokens[0]!.quoted === "none" &&
  tokens[tokens.length - 1]!.value === "]" &&
  !tokens[tokens.length - 1]!.hadDynamicExpansion;

function validateDelegatedScript(
  state: CommandValidationState,
  scriptName: string,
  hadDynamicExpansion: boolean,
  directory: string,
  label: string,
  depth: number,
): void {
  if (hadDynamicExpansion || !scriptName || scriptName.includes("$")) {
    return addProblem(state.problems, label, "delegates to dynamic or empty script");
  }
  if (depth >= MAX_RECURSION_DEPTH) {
    return addProblem(state.problems, label, "exceeded maximum command recursion depth");
  }
  const relativeDirectory = toPosixRelative(state.canonicalRoot, directory);
  const manifestPath = relativeDirectory ? `${relativeDirectory}/package.json` : "package.json";
  const scriptKey = `${manifestPath}#${scriptName}`;
  if (state.activeScripts.has(scriptKey)) {
    return addProblem(state.problems, label, `contains cyclic script delegation "${scriptKey}"`);
  }
  if (state.validatedScripts.has(scriptKey)) return;
  const loaded = readManifestScripts(
    state.canonicalRoot,
    manifestPath,
    state.config,
    manifestPath === "package.json",
    state.problems,
  );
  if (!loaded) return;
  for (const prefix of ["pre", "post"] as const) {
    if (Object.hasOwn(loaded.scripts, `${prefix}${scriptName}`)) {
      return addProblem(
        state.problems,
        label,
        `script "${scriptName}" has hook "${prefix}${scriptName}"`,
      );
    }
  }
  if (!state.config.frozenPackageJsonScripts.includes(scriptName)) {
    return addProblem(state.problems, label, `runs non-frozen script "${scriptName}"`);
  }
  if (!Object.hasOwn(loaded.scripts, scriptName)) {
    return addProblem(state.problems, label, `delegates to missing script "${scriptName}"`);
  }
  const scriptBody = loaded.scripts[scriptName];
  if (typeof scriptBody !== "string") {
    return addProblem(state.problems, label, `delegates to non-string script "${scriptName}"`);
  }
  state.activeScripts.add(scriptKey);
  try {
    validateCommandWithState(
      scriptBody,
      createScope(directory),
      `Script "${scriptKey}"`,
      state,
      depth + 1,
    );
    state.validatedScripts.add(scriptKey);
  } finally {
    state.activeScripts.delete(scriptKey);
  }
}

function validateShellFile(
  verifiedPath: string,
  targetScope: DirectoryScope,
  state: CommandValidationState,
  description: string,
  depth: number,
): void {
  if (state.visitedFiles.has(verifiedPath)) return;
  const content = readRegularTextNoFollow(verifiedPath);
  if (content === null) {
    return addProblem(state.problems, description, `cannot read shell file "${verifiedPath}"`);
  }
  state.visitedFiles.add(verifiedPath);
  try {
    validateCommandWithState(content, targetScope, description, state, depth + 1);
  } finally {
    state.visitedFiles.delete(verifiedPath);
  }
}

function handleSourceBuiltin(
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
  depth: number,
): void {
  if (tokens.length > 2) return addProblem(state.problems, label, "unexpected source arguments");
  const target = tokens[1];
  if (!target?.value || target.hadDynamicExpansion) {
    return addProblem(state.problems, label, "missing or dynamic sourced script");
  }
  if (!target.value.includes("/")) {
    return addProblem(state.problems, label, `bare sourced script "${target.value}"`);
  }
  if (depth >= MAX_RECURSION_DEPTH) {
    return addProblem(state.problems, label, "exceeded maximum command recursion depth");
  }
  const verified = verifyFrozenReference(
    state,
    scope.currentDirectory,
    target.value,
    label,
    "source-or-shebang",
  );
  if (!verified) return;
  const conditional = isConditionalScope(scope);
  const sourceScope = conditional ? createScope(scope.currentDirectory, 1) : scope;
  const savedOperator = scope.lastOperator;
  if (!conditional) scope.lastOperator = null;
  const relative = toPosixRelative(state.canonicalRoot, verified);
  try {
    validateShellFile(verified, sourceScope, state, `Sourced "${relative}"`, depth);
  } finally {
    if (!conditional) scope.lastOperator = savedOperator;
  }
}

function verifyExecutablePathIfLocal(
  token: ShellToken,
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
): string | null {
  const absoluteInRoot =
    token.value.startsWith("/") &&
    isInsideCanonicalRoot(state.canonicalRoot, path.resolve(token.value));
  if (absoluteInRoot || (!token.value.startsWith("/") && token.value.includes("/"))) {
    return verifyFrozenReference(
      state,
      scope.currentDirectory,
      token.value,
      label,
      "source-or-shebang",
    );
  }
  return null;
}

function hasForwardedArguments(tokens: readonly ShellToken[], isNode: boolean): boolean {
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

function handlePackageManager(
  manager: ParsedPackageManagerInvocation,
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
  depth: number,
): void {
  verifyExecutablePathIfLocal(tokens[0]!, scope, state, label);
  if (manager.unsupportedReason !== null) {
    return addProblem(
      state.problems,
      label,
      `unsupported package manager (${manager.unsupportedReason})`,
    );
  }
  if (manager.directoryOverrideHadDynamicExpansion) {
    return addProblem(state.problems, label, "dynamic package-manager directory override");
  }
  let targetDirectory = scope.currentDirectory;
  if (manager.directoryOverride !== null) {
    const override = manager.directoryOverride;
    if (!override || override.startsWith("~") || override.includes("$")) {
      return addProblem(
        state.problems,
        label,
        `unsupported package-manager directory "${override}"`,
      );
    }
    const resolved = verifyCanonicalFrozenDirectory(
      state.canonicalRoot,
      scope.currentDirectory,
      override,
      label,
      state.problems,
    );
    if (!resolved) return;
    targetDirectory = resolved;
  }
  if (manager.workspaceSelector !== null) {
    return addProblem(
      state.problems,
      label,
      `unsupported workspace "${manager.workspaceSelector}"`,
    );
  }
  if (manager.unwrappedExecTokens !== null) {
    return validateSegmentTokens(
      manager.unwrappedExecTokens,
      createScope(targetDirectory),
      state,
      label,
      depth + 1,
    );
  }
  if (manager.delegatedScript === null) return;
  if (hasForwardedArguments(tokens, false)) {
    return addProblem(
      state.problems,
      label,
      `forwards extra arguments to script "${manager.delegatedScript}"`,
    );
  }
  validateDelegatedScript(
    state,
    manager.delegatedScript,
    manager.delegatedScriptHadDynamicExpansion,
    targetDirectory,
    label,
    depth,
  );
}

function validateSegmentTokens(
  rawTokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
  depth: number,
): void {
  if (depth >= MAX_RECURSION_DEPTH) {
    return addProblem(state.problems, label, "exceeded maximum command recursion depth");
  }
  const unwrapped = unwrapCommandSegment(rawTokens);
  validateEnvironmentAssignments(unwrapped.assignments, state.canonicalRoot, label, state.problems);
  if (unwrapped.unsupportedReason !== null) {
    return addProblem(
      state.problems,
      label,
      `unsupported shell command (${unwrapped.unsupportedReason})`,
    );
  }
  if (unwrapped.inertLookup) return;
  if (unwrapped.shellInvocation !== null) {
    const invocation = unwrapped.shellInvocation;
    if (invocation.hadDynamicExpansion) {
      return addProblem(state.problems, label, "invokes shell with dynamic target");
    }
    if (invocation.kind === "inline") {
      return validateCommandWithState(
        invocation.command,
        createScope(scope.currentDirectory),
        label,
        state,
        depth + 1,
      );
    }
    const verified = verifyFrozenReference(
      state,
      scope.currentDirectory,
      invocation.path,
      label,
      "source-or-shebang",
    );
    if (unwrapped.tokens.length === 0) {
      if (verified) {
        const relative = toPosixRelative(state.canonicalRoot, verified);
        validateShellFile(
          verified,
          createScope(scope.currentDirectory),
          state,
          `Shell "${relative}"`,
          depth,
        );
      }
      return;
    }
  }
  if (unwrapped.tokens.length === 0) return;
  const firstToken = unwrapped.tokens[0]!;
  if (firstToken.hadDynamicExpansion && !isBracketTestCommand(unwrapped.tokens)) {
    return addProblem(state.problems, label, `uses dynamic command "${firstToken.value}"`);
  }
  if (!unwrapped.externalExecution) {
    if (firstToken.value === "cd" || firstToken.value === "pushd" || firstToken.value === "popd") {
      return handleDirectoryBuiltin(firstToken.value, unwrapped.tokens, scope, state, label);
    }
    if (firstToken.value === "source" || firstToken.value === ".") {
      return handleSourceBuiltin(unwrapped.tokens, scope, state, label, depth);
    }
  }
  if (isPackageManagerBinary(firstToken.value)) {
    const manager = parsePackageManagerInvocation(unwrapped.tokens);
    if (manager) return handlePackageManager(manager, unwrapped.tokens, scope, state, label, depth);
  }
  const parsedNode = parseNodeInvocation(unwrapped.tokens);
  if (parsedNode !== null) {
    verifyExecutablePathIfLocal(firstToken, scope, state, label);
    return validateNodeInvocation(
      state,
      scope.currentDirectory,
      label,
      parsedNode,
      (name, dynamic, directory, note) => {
        if (hasForwardedArguments(unwrapped.tokens, true)) {
          return addProblem(state.problems, note, `forwards extra arguments to script "${name}"`);
        }
        validateDelegatedScript(state, name, dynamic, directory, note, depth);
      },
    );
  }
  const verified = verifyExecutablePathIfLocal(firstToken, scope, state, label);
  if (
    verified &&
    path.basename(verified) !== "pnpm.sh" &&
    (hasPosixShellShebang(verified) || verified.toLowerCase().endsWith(".sh"))
  ) {
    const relative = toPosixRelative(state.canonicalRoot, verified);
    validateShellFile(
      verified,
      createScope(scope.currentDirectory),
      state,
      `Shell "${relative}"`,
      depth,
    );
  }
}

function validateCommandWithState(
  command: string,
  scope: DirectoryScope,
  label: string,
  state: CommandValidationState,
  depth: number,
): void {
  if (depth >= MAX_RECURSION_DEPTH) {
    return addProblem(state.problems, label, "exceeded maximum command recursion depth");
  }
  const initialBranchDepth = scope.branchDepth;
  const scopeStack: DirectoryScope[] = [];
  for (const event of tokenizeShellEvents(command)) {
    if (event.kind === "syntaxError") {
      return addProblem(state.problems, label, `shell syntax error: ${event.message}`);
    }
    if (event.kind === "subshellEnter") {
      scopeStack.push({ ...scope, savedDirectoryStack: [...scope.savedDirectoryStack] });
      scope.lastOperator = null;
      scope.branchDepth = 0;
    } else if (event.kind === "subshellExit") {
      if (scope.branchDepth !== 0) {
        return addProblem(state.problems, label, "unbalanced branch inside subshell");
      }
      const restored = scopeStack.pop();
      if (!restored) return addProblem(state.problems, label, "unbalanced subshell exit");
      Object.assign(scope, restored);
    } else if (event.kind === "branchEnter") {
      scope.branchDepth += 1;
      scope.lastOperator = null;
    } else if (event.kind === "branchExit") {
      const minimumBranchDepth = scopeStack.length > 0 ? 0 : initialBranchDepth;
      if (scope.branchDepth <= minimumBranchDepth) {
        return addProblem(state.problems, label, "unbalanced branch exit");
      }
      scope.branchDepth -= 1;
      scope.lastOperator = null;
    } else if (event.kind === "operator") scope.lastOperator = event.operator;
    else {
      if (event.tokens.length > 0) validateSegmentTokens(event.tokens, scope, state, label, depth);
      scope.lastOperator = null;
    }
  }
  if (scopeStack.length !== 0 || scope.branchDepth !== initialBranchDepth) {
    addProblem(state.problems, label, "unbalanced subshell or branch markers");
  }
}

export function validateShellCommand(
  command: string,
  canonicalRoot: string,
  workingDirectory: string,
  label: string,
  config: ExecutorFreezeConfig,
  explicitEntrypoints: Set<string>,
  problems: string[],
): void {
  const state: CommandValidationState = {
    canonicalRoot,
    config,
    allowedBareImports: new Set(config.allowedBareImports),
    explicitEntrypoints,
    problems,
    verifiedByKey: new Map(),
    activeScripts: new Set(),
    validatedScripts: new Set(),
    visitedFiles: new Set(),
  };
  validateCommandWithState(command, createScope(workingDirectory), label, state, 0);
}
