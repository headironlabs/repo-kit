/**
 * Closed-world default-deny shell command validator for frozen CI/governance reachability.
 * Threat model: unprivileged `pull_request` workflows run under this policy while privileged
 * approval workflows execute solely from `refs/heads/<controlBranch>` without PR head secrets.
 * Only allowlisted bare commands, frozen repo-local paths, and canonical Node/POSIX shebangs pass.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  ALLOWED_EXTERNAL_SYSTEM_PATHS,
  classifyLocalExecutable,
  createScope,
  handleDirectoryBuiltin,
  isConditionalScope,
  isLocalOrAbsoluteExecutablePath,
  validateAllowlistedBareCommand,
  validateRedirection,
  type CommandValidationState,
  type DirectoryScope,
} from "./executor-commands-directory.ts";
import {
  DANGEROUS_WORKFLOW_ENV_KEYS,
  isDangerousWorkflowEnvironmentKey,
} from "./executor-environment.ts";
import {
  hasStrictNodeShebang,
  readManifestObject,
  readRegularNoFollow,
  registerFrozenNodeEntrypoint,
} from "./executor-manifest.ts";
import { hasZeroMutableCodeDirectories, isFrozenExecutorPath } from "./executor-policy.ts";
import { unwrapCommandSegment } from "./executor-shell-unwrap.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";
import {
  SOURCE_FILE_PATTERN,
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";

export { DANGEROUS_WORKFLOW_ENV_KEYS, isDangerousWorkflowEnvironmentKey };

const MAX_RECURSION_DEPTH = 16;

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

function readRegularTextNoFollow(filePath: string): string | null {
  return readRegularNoFollow(filePath, (descriptor) => {
    const content = readFileSync(descriptor);
    return content.includes(0) ? null : content.toString("utf8");
  });
}

function verifyFrozenReference(
  state: CommandValidationState,
  directory: string,
  target: string,
  label: string,
  registrationMode: "none" | "source-or-shebang",
): string | null {
  const resolvedCandidate = path.resolve(directory, target);
  const cacheKey = isInsideCanonicalRoot(state.canonicalRoot, resolvedCandidate)
    ? toPosixRelative(state.canonicalRoot, resolvedCandidate)
    : resolvedCandidate;
  let verified: string | null;
  if (state.verifiedByKey.has(cacheKey)) verified = state.verifiedByKey.get(cacheKey)!;
  else {
    verified = verifyCanonicalFrozenFile(
      state.canonicalRoot,
      directory,
      target,
      label,
      state.config,
      state.problems,
    );
    state.verifiedByKey.set(cacheKey, verified);
  }
  if (!verified || registrationMode === "none" || verified.toLowerCase().endsWith(".json")) {
    return verified;
  }
  if (SOURCE_FILE_PATTERN.test(verified) || hasStrictNodeShebang(verified, label)) {
    state.explicitEntrypoints.add(toPosixRelative(state.canonicalRoot, verified));
  }
  return verified;
}

const isTrustedPnpmWrapper = (relative: string, config: ExecutorFreezeConfig): boolean =>
  hasZeroMutableCodeDirectories(config) &&
  relative.endsWith("/pnpm.sh") &&
  config.prefixes.some((prefix) =>
    relative.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );

const isBracketTestCommand = (tokens: readonly ShellToken[]): boolean =>
  tokens.length >= 2 &&
  tokens[0]!.value === "[" &&
  tokens[0]!.quoted === "none" &&
  !tokens[0]!.hadDynamicExpansion &&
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
  const { canonicalRoot, config, problems } = state;
  if (hadDynamicExpansion || !scriptName || scriptName.includes("$")) {
    return addProblem(problems, label, "delegates to dynamic or empty script");
  }
  if (depth >= MAX_RECURSION_DEPTH) {
    return addProblem(problems, label, "exceeded maximum command recursion depth");
  }
  const relativeDirectory = toPosixRelative(canonicalRoot, directory);
  const manifestPath = relativeDirectory ? `${relativeDirectory}/package.json` : "package.json";
  const scriptKey = `${manifestPath}#${scriptName}`;
  if (manifestPath === "package.json" && !isFrozenExecutorPath("package.json", config)) {
    return addProblem(
      problems,
      label,
      `delegates to script "${scriptName}" without "package.json" in exactFiles`,
    );
  }
  if (state.activeScripts.has(scriptKey)) {
    return addProblem(problems, label, `contains cyclic script delegation "${scriptKey}"`);
  }
  if (state.validatedScripts.has(scriptKey)) return;
  const loaded = readManifestObject(
    canonicalRoot,
    manifestPath,
    config,
    manifestPath === "package.json",
    problems,
  );
  if (!loaded) return;
  const rawScripts = Object.hasOwn(loaded.manifest, "scripts")
    ? loaded.manifest.scripts
    : undefined;
  if (
    rawScripts !== undefined &&
    (rawScripts === null || typeof rawScripts !== "object" || Array.isArray(rawScripts))
  ) {
    return addProblem(problems, label, `${manifestPath} scripts field must be an object`);
  }
  const scripts = (rawScripts ?? {}) as Readonly<Record<string, unknown>>;
  for (const prefix of ["pre", "post"] as const) {
    if (Object.hasOwn(scripts, `${prefix}${scriptName}`)) {
      return addProblem(
        problems,
        label,
        `script "${scriptName}" has hook "${prefix}${scriptName}"`,
      );
    }
  }
  if (!config.frozenPackageJsonScripts.includes(scriptName)) {
    return addProblem(problems, label, `runs non-frozen script "${scriptName}"`);
  }
  const scriptBody = Object.hasOwn(scripts, scriptName) ? scripts[scriptName] : undefined;
  if (typeof scriptBody !== "string") {
    return addProblem(problems, label, `delegates to missing or non-string script "${scriptName}"`);
  }
  if (hasZeroMutableCodeDirectories(config)) {
    state.validatedScripts.add(scriptKey);
    return;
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
  try {
    validateShellFile(
      verified,
      sourceScope,
      state,
      `Sourced "${toPosixRelative(state.canonicalRoot, verified)}"`,
      depth,
    );
  } finally {
    if (!conditional) scope.lastOperator = savedOperator;
  }
}

function validateNodeCommand(
  tokens: readonly ShellToken[],
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
  depth: number,
): void {
  const argument = tokens[1];
  if (
    tokens.length === 2 &&
    argument &&
    !argument.hadDynamicExpansion &&
    !argument.value.startsWith("-")
  ) {
    registerFrozenNodeEntrypoint(
      state.canonicalRoot,
      scope.currentDirectory,
      argument.value,
      label,
      state.config,
      state.explicitEntrypoints,
      state.problems,
    );
    return;
  }
  if (tokens.length === 3 && argument?.value === "--run" && !argument.hadDynamicExpansion) {
    const script = tokens[2]!;
    return validateDelegatedScript(
      state,
      script.value,
      script.hadDynamicExpansion,
      scope.currentDirectory,
      label,
      depth,
    );
  }
  if (
    tokens.length === 2 &&
    argument &&
    !argument.hadDynamicExpansion &&
    argument.value.startsWith("--run=")
  ) {
    return validateDelegatedScript(
      state,
      argument.value.slice("--run=".length),
      argument.hadDynamicExpansion,
      scope.currentDirectory,
      label,
      depth,
    );
  }
  addProblem(state.problems, label, "unsupported Node invocation");
}

function validateLocalExecutable(
  token: ShellToken,
  scope: DirectoryScope,
  state: CommandValidationState,
  label: string,
  depth: number,
  options: { readonly allowBracket?: boolean; readonly allowSystemPath?: boolean } = {},
): boolean {
  if (token.hadDynamicExpansion && !options.allowBracket) {
    addProblem(state.problems, label, `uses dynamic executable "${token.value}"`);
    return true;
  }
  if (!token.value.includes("/")) return false;
  const isLocal = isLocalOrAbsoluteExecutablePath(state.canonicalRoot, token.value);
  if (options.allowSystemPath && ALLOWED_EXTERNAL_SYSTEM_PATHS.has(token.value)) return true;
  if (token.value.startsWith("/") && !isLocal) {
    return (
      addProblem(
        state.problems,
        label,
        `uses non-allowlisted external executable "${token.value}"`,
      ),
      true
    );
  }
  const verified = isLocal
    ? verifyFrozenReference(state, scope.currentDirectory, token.value, label, "none")
    : null;
  if (!verified) return true;
  const relative = toPosixRelative(state.canonicalRoot, verified);
  const kind = classifyLocalExecutable(verified, SOURCE_FILE_PATTERN.test(verified));
  if (kind === "node") state.explicitEntrypoints.add(relative);
  else if (kind === "shell") {
    if (!isTrustedPnpmWrapper(relative, state.config)) {
      validateShellFile(
        verified,
        createScope(scope.currentDirectory),
        state,
        `Shell "${relative}"`,
        depth,
      );
    }
  } else
    addProblem(
      state.problems,
      label,
      `uses ${kind === "unsupported-shebang" ? "unsupported shebang in local executable" : "local executable without supported shebang"} "${relative}"`,
    );
  return true;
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
  for (const assignment of unwrapped.assignments) {
    if (isDangerousWorkflowEnvironmentKey(assignment.name)) {
      addProblem(state.problems, label, `sets dangerous environment variable "${assignment.name}"`);
    }
  }
  for (const consumedToken of unwrapped.consumedExecutableTokens) {
    validateLocalExecutable(consumedToken, scope, state, label, depth, { allowSystemPath: true });
  }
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
    const needsShellScan =
      verified !== null &&
      (unwrapped.tokens.length === 0 || !unwrapped.tokens[0]!.value.includes("/"));
    if (needsShellScan && verified) {
      const relative = toPosixRelative(state.canonicalRoot, verified);
      if (!isTrustedPnpmWrapper(relative, state.config)) {
        validateShellFile(
          verified,
          createScope(scope.currentDirectory),
          state,
          `Shell "${relative}"`,
          depth,
        );
      }
    }
    if (unwrapped.tokens.length === 0) return;
  }
  if (unwrapped.tokens.length === 0) return;
  const firstToken = unwrapped.tokens[0]!;
  const allowBracket = isBracketTestCommand(unwrapped.tokens);
  if (firstToken.hadDynamicExpansion && !allowBracket) {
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
  if (validateLocalExecutable(firstToken, scope, state, label, depth, { allowBracket })) return;
  if (firstToken.value === "node") {
    return validateNodeCommand(unwrapped.tokens, scope, state, label, depth);
  }
  validateAllowlistedBareCommand(
    firstToken.value,
    unwrapped.tokens,
    unwrapped.externalExecution,
    scope,
    state,
    label,
  );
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
      if (scope.branchDepth !== 0)
        return addProblem(state.problems, label, "unbalanced branch inside subshell");
      const restored = scopeStack.pop();
      if (!restored) return addProblem(state.problems, label, "unbalanced subshell exit");
      Object.assign(scope, restored);
    } else if (event.kind === "branchEnter") {
      scope.branchDepth += 1;
      scope.lastOperator = null;
    } else if (event.kind === "branchExit") {
      if (scope.branchDepth <= (scopeStack.length > 0 ? 0 : initialBranchDepth)) {
        return addProblem(state.problems, label, "unbalanced branch exit");
      }
      scope.branchDepth -= 1;
      scope.lastOperator = null;
    } else if (event.kind === "operator") scope.lastOperator = event.operator;
    else if (event.kind === "redirect") {
      validateRedirection(event.operator, event.target, label, state.problems);
    } else {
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
    explicitEntrypoints,
    problems,
    verifiedByKey: new Map(),
    activeScripts: new Set(),
    validatedScripts: new Set(),
    visitedFiles: new Set(),
  };
  validateCommandWithState(command, createScope(workingDirectory), label, state, 0);
}
