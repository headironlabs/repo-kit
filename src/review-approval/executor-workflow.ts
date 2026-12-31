import { readdirSync, realpathSync } from "node:fs";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateShellCommand } from "./executor-commands.ts";
import { checkContainerOptions, DANGEROUS_WORKFLOW_ENV_KEYS } from "./executor-environment.ts";
import {
  checkManifestFile,
  readManifestObject,
  registerFrozenNodeEntrypoint,
} from "./executor-manifest.ts";
import {
  DEFAULT_ALLOWED_ROOT_FILES,
  DEFAULT_ALLOWED_SUBDIRECTORY_ROOTS,
  isFrozenExecutorPath,
} from "./executor-policy.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";
import {
  checkEnvironmentMapping,
  compareDeterministicNames,
  foldGitHubExpressions,
  inspectLocalAction,
  isLocalWorkflowUsesPath,
  readStrictYamlFile,
  resolveWorkingDirectory,
  validateUsesValue,
  type CompositeStepValidator,
  type LocalActionContext,
  type WorkflowScanState,
} from "./executor-workflow-actions.ts";
import {
  hasDisallowedRunExpression,
  validateContainerImage,
  validateRemoteUsesPin,
} from "./executor-workflow-expressions.ts";
import { isDisallowedRemoteAction, validateActionInputs } from "./executor-workflow-inputs.ts";
import {
  evaluateWorkflowSecurityPolicy,
  isConfiguredNonPullRequestWorkflow,
  validateConfiguredWorkflowInventory,
} from "./executor-workflow-secrets.ts";
import { isPlainRecord, parseStrictYamlObject } from "./executor-yaml.ts";

export { DANGEROUS_WORKFLOW_ENV_KEYS, parseStrictYamlObject, type WorkflowScanState };

const WORKFLOW_FILE_PATTERN = /\.ya?ml$/i;
const ALLOWED_WORKFLOW_SHELLS = new Set(["bash", "sh"]);
const DIRECT_NODE_COMMAND_PATTERN = /^node ([A-Za-z0-9_./][A-Za-z0-9_./-]*)$/;
const ACTION_PATH_NODE_COMMAND_PATTERN =
  /^node (?:"\$\{\{\s*github\.action_path\s*\}\}\/([A-Za-z0-9_./-]+)"|\$\{\{\s*github\.action_path\s*\}\}\/([A-Za-z0-9_./-]+))$/;
const NODE_RUN_SCRIPT_PATTERN = /^node --run(?:=| )([A-Za-z0-9:_-]+)$/;
const PNPM_WRAPPER_INSTALL_PATTERN =
  /^bash ([A-Za-z0-9_./-]+\/pnpm\.sh) install --frozen-lockfile --ignore-scripts --ignore-pnpmfile$/;
const PNPM_WRAPPER_RUN_PATTERN = /^bash ([A-Za-z0-9_./-]+\/pnpm\.sh) run ([A-Za-z0-9:_-]+)$/;
const UBUNTU_RUNNER_PATTERN = /^ubuntu-/i;
const CANONICAL_RUN_ERROR =
  'must use canonical "node <frozen-script>", "node --run=<frozen-package-script>", or (in directory-lock mode with zero mutable code directories) "bash <frozen-prefix>/pnpm.sh install|run ..."';

function isSafeRelativeEntrypoint(target: string): boolean {
  if (!target || target.startsWith("/") || target.endsWith("/")) return false;
  return !target.split("/").some((segment) => !segment || segment === "." || segment === "..");
}

function isFileUnderPrefixes(relativePath: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) =>
    relativePath.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
}

function hasZeroMutableCodeDirectories(config: ExecutorFreezeConfig): boolean {
  if (config.mode !== "directory-lock") return false;
  const subdirectoryRoots = config.allowedSubdirectoryRoots ?? DEFAULT_ALLOWED_SUBDIRECTORY_ROOTS;
  const covered = subdirectoryRoots.every((entry) => {
    const normalizedEntry = entry.endsWith("/") ? entry : `${entry}/`;
    return config.prefixes.some((prefix) => {
      const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
      return normalizedEntry === normalizedPrefix || normalizedEntry.startsWith(normalizedPrefix);
    });
  });
  if (!covered) return false;
  const rootFiles = config.allowedRootFiles ?? DEFAULT_ALLOWED_ROOT_FILES;
  return rootFiles.every((fileName) => {
    const lower = fileName.toLowerCase();
    return (
      fileName === "LICENSE" ||
      fileName === "NOTICE" ||
      lower.endsWith(".md") ||
      lower.endsWith(".txt") ||
      isFrozenExecutorPath(fileName, config)
    );
  });
}

function verifyFrozenWrapperScript(
  state: WorkflowScanState,
  stepDirectory: string,
  wrapperTarget: string,
  stepLabel: string,
): boolean {
  if (!isSafeRelativeEntrypoint(wrapperTarget)) {
    state.problems.push(`${stepLabel} uses invalid or unsafe wrapper path "${wrapperTarget}"`);
    return false;
  }
  const verified = verifyCanonicalFrozenFile(
    state.canonicalRoot,
    stepDirectory,
    wrapperTarget,
    stepLabel,
    state.config,
    state.problems,
  );
  if (!verified) return false;
  const relativeWrapper = toPosixRelative(state.canonicalRoot, verified);
  if (!isFileUnderPrefixes(relativeWrapper, state.config.prefixes)) {
    state.problems.push(
      `${stepLabel} wrapper "${relativeWrapper}" must reside under a configured frozen prefix`,
    );
    return false;
  }
  return true;
}

function validateManifestScriptDelegation(
  state: WorkflowScanState,
  scriptName: string,
  stepLabel: string,
  requiresRecursiveCheck: boolean,
  seenScripts: Set<string>,
): boolean {
  if (!isFrozenExecutorPath("package.json", state.config)) {
    state.problems.push(
      `${stepLabel} uses package.json script "${scriptName}" without "package.json" in exactFiles`,
    );
    return false;
  }
  if (!state.config.frozenPackageJsonScripts.includes(scriptName)) {
    state.problems.push(`${stepLabel} uses unfrozen package.json script "${scriptName}"`);
    return false;
  }
  if (seenScripts.has(scriptName)) {
    state.problems.push(`${stepLabel} has cyclic package.json script "${scriptName}"`);
    return false;
  }
  const loaded = readManifestObject(
    state.canonicalRoot,
    "package.json",
    state.config,
    true,
    state.problems,
  );
  if (!loaded) return false;
  if (!Object.hasOwn(loaded.manifest, "scripts") || !isPlainRecord(loaded.manifest.scripts)) {
    state.problems.push(`${stepLabel} requires package.json to define a scripts object`);
    return false;
  }
  const scripts = loaded.manifest.scripts;
  for (const prefix of ["pre", "post"] as const) {
    if (Object.hasOwn(scripts, `${prefix}${scriptName}`)) {
      state.problems.push(`${stepLabel} forbids hook "${prefix}${scriptName}" in package.json`);
      return false;
    }
  }
  if (!Object.hasOwn(scripts, scriptName) || typeof scripts[scriptName] !== "string") {
    state.problems.push(
      `${stepLabel} references missing or non-string package.json script "${scriptName}"`,
    );
    return false;
  }
  const scriptCommand = scripts[scriptName];
  if (!requiresRecursiveCheck) return true;
  seenScripts.add(scriptName);
  try {
    return validateCanonicalRunCommand(
      state,
      scriptCommand,
      state.canonicalRoot,
      `${stepLabel} (package.json script "${scriptName}")`,
      undefined,
      true,
      seenScripts,
    );
  } finally {
    seenScripts.delete(scriptName);
  }
}

function validateCanonicalRunCommand(
  state: WorkflowScanState,
  rawCommand: string,
  stepDirectory: string,
  stepLabel: string,
  actionContext: LocalActionContext | undefined,
  requiresRecursiveCheck: boolean,
  seenScripts: Set<string>,
): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.includes("\r") || trimmed.includes("\n")) {
    state.problems.push(`${stepLabel} ${CANONICAL_RUN_ERROR}`);
    return false;
  }
  const actionMatch = actionContext ? ACTION_PATH_NODE_COMMAND_PATTERN.exec(trimmed) : null;
  if (actionMatch && actionContext) {
    const target = actionMatch[1] ?? actionMatch[2]!;
    if (!isSafeRelativeEntrypoint(target)) {
      state.problems.push(`${stepLabel} uses invalid or unsafe entrypoint path "${target}"`);
      return false;
    }
    return registerFrozenNodeEntrypoint(
      state.canonicalRoot,
      actionContext.actionDirectory,
      target,
      stepLabel,
      state.config,
      state.explicitEntrypoints,
      state.problems,
    );
  }
  const directMatch = DIRECT_NODE_COMMAND_PATTERN.exec(trimmed);
  if (directMatch) {
    const target = directMatch[1]!;
    if (!isSafeRelativeEntrypoint(target)) {
      state.problems.push(`${stepLabel} uses invalid or unsafe entrypoint path "${target}"`);
      return false;
    }
    return registerFrozenNodeEntrypoint(
      state.canonicalRoot,
      stepDirectory,
      target,
      stepLabel,
      state.config,
      state.explicitEntrypoints,
      state.problems,
    );
  }
  const isRootWorkflowStep = actionContext === undefined && stepDirectory === state.canonicalRoot;
  if (isRootWorkflowStep) {
    const runScriptMatch = NODE_RUN_SCRIPT_PATTERN.exec(trimmed);
    if (runScriptMatch) {
      return validateManifestScriptDelegation(
        state,
        runScriptMatch[1]!,
        stepLabel,
        requiresRecursiveCheck,
        seenScripts,
      );
    }
    if (hasZeroMutableCodeDirectories(state.config)) {
      const installMatch = PNPM_WRAPPER_INSTALL_PATTERN.exec(trimmed);
      if (installMatch) {
        return verifyFrozenWrapperScript(state, stepDirectory, installMatch[1]!, stepLabel);
      }
      const wrapperRunMatch = PNPM_WRAPPER_RUN_PATTERN.exec(trimmed);
      if (wrapperRunMatch) {
        if (!verifyFrozenWrapperScript(state, stepDirectory, wrapperRunMatch[1]!, stepLabel)) {
          return false;
        }
        return validateManifestScriptDelegation(
          state,
          wrapperRunMatch[2]!,
          stepLabel,
          requiresRecursiveCheck,
          seenScripts,
        );
      }
    }
  }
  state.problems.push(`${stepLabel} ${CANONICAL_RUN_ERROR}`);
  return false;
}

function checkContainerSpecification(
  rawContainer: unknown,
  label: string,
  problems: string[],
): void {
  if (rawContainer === undefined) return;
  if (typeof rawContainer === "string") {
    validateContainerImage(rawContainer, label, problems);
    return;
  }
  if (!isPlainRecord(rawContainer)) {
    problems.push(`${label} must be a string or mapping`);
    return;
  }
  validateContainerImage(rawContainer.image, label, problems);
  if (rawContainer.volumes !== undefined) {
    problems.push(`${label} must not mount volumes`);
  }
  checkEnvironmentMapping(rawContainer.env, label, problems);
  checkContainerOptions(rawContainer.options, label, problems);
}

function validateShellSetting(rawShell: unknown, label: string, problems: string[]): void {
  if (rawShell === undefined) return;
  if (typeof rawShell !== "string") {
    problems.push(`${label} shell must be a string`);
    return;
  }
  const normalized = rawShell.trim();
  if (!normalized || normalized.includes("${{") || !ALLOWED_WORKFLOW_SHELLS.has(normalized)) {
    problems.push(`${label} uses unsupported shell "${rawShell}"`);
  }
}

function readDefaultsRun(
  node: Record<string, unknown>,
  label: string,
  problems: string[],
): Record<string, unknown> | undefined {
  if (node.defaults === undefined) return undefined;
  if (!isPlainRecord(node.defaults)) {
    problems.push(`${label} defaults field must be a mapping`);
    return undefined;
  }
  if (node.defaults.run === undefined) return undefined;
  if (!isPlainRecord(node.defaults.run)) {
    problems.push(`${label} defaults.run field must be a mapping`);
    return undefined;
  }
  return node.defaults.run;
}

const validateCompositeStepsAdapter: CompositeStepValidator = (
  state,
  steps,
  defaultDirectory,
  defaultShell,
  label,
  actionContext,
) => {
  validateStepList(
    state,
    steps,
    defaultDirectory,
    defaultShell,
    false,
    !hasZeroMutableCodeDirectories(state.config),
    label,
    actionContext,
  );
};

function validateStepList(
  state: WorkflowScanState,
  steps: readonly unknown[],
  defaultDirectory: string,
  defaultShell: unknown,
  isUbuntuRunner: boolean,
  requiresRecursiveCheck: boolean,
  label: string,
  actionContext?: LocalActionContext,
): void {
  for (let index = 0; index < steps.length; index += 1) {
    const rawStep = steps[index];
    const stepLabel = `${label} step #${index + 1}`;
    if (!isPlainRecord(rawStep)) {
      state.problems.push(`${stepLabel} must be a mapping`);
      continue;
    }
    checkEnvironmentMapping(rawStep.env, stepLabel, state.problems);
    validateShellSetting(rawStep.shell, stepLabel, state.problems);
    let isRemoteStepUses = false;
    if (rawStep.uses !== undefined) {
      const parsedUses = validateUsesValue(rawStep.uses, stepLabel, state.problems);
      if (parsedUses?.kind === "remote") {
        isRemoteStepUses = true;
        validateRemoteUsesPin(rawStep.uses as string, stepLabel, state.problems);
        if (isDisallowedRemoteAction(rawStep.uses as string)) {
          state.problems.push(
            `${stepLabel} uses disallowed code-interpreting action "${rawStep.uses as string}"`,
          );
        }
      } else if (parsedUses?.kind === "local") {
        if (isLocalWorkflowUsesPath(parsedUses.relativePath)) {
          state.problems.push(
            `${stepLabel} must not reference workflow file "${parsedUses.relativePath}" as a step action`,
          );
        } else {
          inspectLocalAction(
            state,
            parsedUses.relativePath,
            stepLabel,
            validateCompositeStepsAdapter,
          );
        }
      }
    }
    validateActionInputs(rawStep.with, isRemoteStepUses, stepLabel, state.problems);
    if (rawStep.run === undefined) continue;
    if (rawStep.uses !== undefined) {
      state.problems.push(`${stepLabel} must not combine uses with run`);
      continue;
    }
    if (actionContext !== undefined && rawStep.shell === undefined) {
      state.problems.push(`${stepLabel} composite run step must specify an explicit shell`);
      continue;
    }
    if (typeof rawStep.run !== "string") {
      state.problems.push(`${stepLabel} contains non-string run command`);
      continue;
    }
    if (
      hasDisallowedRunExpression(
        rawStep.run,
        actionContext !== undefined,
        stepLabel,
        state.problems,
      )
    ) {
      continue;
    }
    const stepDirectory = resolveWorkingDirectory(
      rawStep["working-directory"],
      defaultDirectory,
      state.canonicalRoot,
      actionContext,
      stepLabel,
      state.problems,
    );
    if (!stepDirectory) continue;
    const effectiveShell = rawStep.shell !== undefined ? rawStep.shell : defaultShell;
    if (effectiveShell === undefined) {
      if (actionContext === undefined && !isUbuntuRunner) {
        state.problems.push(`${stepLabel} must specify an explicit POSIX shell ("bash" or "sh")`);
        continue;
      }
    } else if (
      typeof effectiveShell !== "string" ||
      !ALLOWED_WORKFLOW_SHELLS.has(effectiveShell.trim()) ||
      effectiveShell.includes("${{")
    ) {
      continue;
    }
    if (
      !validateCanonicalRunCommand(
        state,
        rawStep.run,
        stepDirectory,
        stepLabel,
        actionContext,
        requiresRecursiveCheck,
        new Set(),
      )
    ) {
      continue;
    }
    const command = foldGitHubExpressions(
      rawStep.run,
      stepLabel,
      state.problems,
      actionContext
        ? {
            canonicalRoot: state.canonicalRoot,
            stepDirectory,
            actionContext,
            prefixDotSlash: true,
          }
        : undefined,
    );
    if (command === null) continue;
    validateShellCommand(
      command,
      state.canonicalRoot,
      stepDirectory,
      stepLabel,
      state.config,
      state.explicitEntrypoints,
      state.problems,
    );
  }
}

function validateWorkflowJobs(
  state: WorkflowScanState,
  workflow: Record<string, unknown>,
  relativeWorkflow: string,
  workflowDirectory: string,
  workflowDefaultShell: unknown,
  requiresRecursiveCheck: boolean,
): void {
  if (workflow.jobs === undefined) return;
  if (!isPlainRecord(workflow.jobs)) {
    state.problems.push(`Workflow "${relativeWorkflow}" jobs field must be a mapping`);
    return;
  }
  for (const jobName of Object.keys(workflow.jobs).sort(compareDeterministicNames)) {
    const rawJob = workflow.jobs[jobName];
    const jobLabel = `Workflow "${relativeWorkflow}" job "${jobName}"`;
    if (!isPlainRecord(rawJob)) {
      state.problems.push(`${jobLabel} must be a mapping`);
      continue;
    }
    checkEnvironmentMapping(rawJob.env, jobLabel, state.problems);
    checkContainerSpecification(rawJob.container, `${jobLabel} container`, state.problems);
    if (rawJob.services !== undefined) {
      if (!isPlainRecord(rawJob.services)) {
        state.problems.push(`${jobLabel} services field must be a mapping`);
      } else {
        for (const serviceName of Object.keys(rawJob.services).sort(compareDeterministicNames)) {
          checkContainerSpecification(
            rawJob.services[serviceName],
            `${jobLabel} service "${serviceName}"`,
            state.problems,
          );
        }
      }
    }
    let isRemoteJobUses = false;
    if (rawJob.uses !== undefined) {
      if (rawJob.steps !== undefined) {
        state.problems.push(`${jobLabel} must not combine uses with steps`);
      }
      const parsedUses = validateUsesValue(rawJob.uses, jobLabel, state.problems);
      if (parsedUses?.kind === "remote") {
        isRemoteJobUses = true;
        validateRemoteUsesPin(rawJob.uses as string, jobLabel, state.problems);
        if (isDisallowedRemoteAction(rawJob.uses as string)) {
          state.problems.push(
            `${jobLabel} uses disallowed code-interpreting action "${rawJob.uses as string}"`,
          );
        }
      } else if (parsedUses?.kind === "local") {
        if (!isLocalWorkflowUsesPath(parsedUses.relativePath)) {
          state.problems.push(
            `${jobLabel} local reusable workflow "${parsedUses.relativePath}" must reside under .github/workflows/`,
          );
        } else {
          inspectWorkflowFile(state, parsedUses.relativePath, jobLabel);
        }
      }
    }
    validateActionInputs(rawJob.with, isRemoteJobUses, jobLabel, state.problems);
    const jobDefaults = readDefaultsRun(rawJob, jobLabel, state.problems);
    validateShellSetting(jobDefaults?.shell, jobLabel, state.problems);
    const jobDirectory = resolveWorkingDirectory(
      jobDefaults?.["working-directory"],
      workflowDirectory,
      state.canonicalRoot,
      undefined,
      jobLabel,
      state.problems,
    );
    if (rawJob.steps === undefined) continue;
    if (!Array.isArray(rawJob.steps)) {
      state.problems.push(`${jobLabel} steps must be a list`);
      continue;
    }
    const jobDefaultShell =
      jobDefaults?.shell !== undefined ? jobDefaults.shell : workflowDefaultShell;
    const isUbuntuRunner =
      typeof rawJob["runs-on"] === "string" && UBUNTU_RUNNER_PATTERN.test(rawJob["runs-on"].trim());
    validateStepList(
      state,
      rawJob.steps,
      jobDirectory ?? workflowDirectory,
      jobDefaultShell,
      isUbuntuRunner,
      requiresRecursiveCheck,
      jobLabel,
    );
  }
}

function inspectWorkflowFile(
  state: WorkflowScanState,
  relativeWorkflow: string,
  callerLabel?: string,
): void {
  const workflowLabel = callerLabel
    ? `${callerLabel} reusable workflow "${relativeWorkflow}"`
    : `Workflow "${relativeWorkflow}"`;
  const loaded = readStrictYamlFile(
    state.canonicalRoot,
    relativeWorkflow,
    workflowLabel,
    state.config,
    state.problems,
  );
  if (!loaded) return;
  if (state.activeWorkflows.has(loaded.fullPath)) {
    state.problems.push(`${workflowLabel} contains a cyclic reference`);
    return;
  }
  if (
    callerLabel !== undefined &&
    isConfiguredNonPullRequestWorkflow(relativeWorkflow, state.config)
  ) {
    state.problems.push(`${workflowLabel} must not be invoked as a local reusable workflow`);
    return;
  }
  if (state.visitedWorkflows.has(loaded.fullPath)) return;
  state.activeWorkflows.add(loaded.fullPath);
  try {
    evaluateWorkflowSecurityPolicy(
      loaded.document,
      relativeWorkflow,
      callerLabel,
      state.config,
      workflowLabel,
      state.problems,
    );
    checkEnvironmentMapping(loaded.document.env, workflowLabel, state.problems);
    const workflowDefaults = readDefaultsRun(loaded.document, workflowLabel, state.problems);
    validateShellSetting(workflowDefaults?.shell, workflowLabel, state.problems);
    const workflowDirectory = resolveWorkingDirectory(
      workflowDefaults?.["working-directory"],
      state.canonicalRoot,
      state.canonicalRoot,
      undefined,
      workflowLabel,
      state.problems,
    );
    const requiresRecursiveCheck = !hasZeroMutableCodeDirectories(state.config);
    validateWorkflowJobs(
      state,
      loaded.document,
      relativeWorkflow,
      workflowDirectory ?? state.canonicalRoot,
      workflowDefaults?.shell,
      requiresRecursiveCheck,
    );
    state.visitedWorkflows.add(loaded.fullPath);
  } finally {
    state.activeWorkflows.delete(loaded.fullPath);
  }
}

export function checkWorkflowFiles(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  explicitEntrypoints: Set<string>,
  problems: string[],
): void {
  const workflowsDirectory = verifyCanonicalFrozenDirectory(
    canonicalRoot,
    canonicalRoot,
    ".github/workflows",
    "Workflows directory",
    problems,
  );
  if (!workflowsDirectory) return;
  const state: WorkflowScanState = {
    canonicalRoot,
    config,
    explicitEntrypoints,
    activeActions: new Set<string>(),
    visitedActions: new Set<string>(),
    activeWorkflows: new Set<string>(),
    visitedWorkflows: new Set<string>(),
    problems,
  };
  const entries = readdirSync(workflowsDirectory, { withFileTypes: true }).sort((left, right) =>
    compareDeterministicNames(left.name, right.name),
  );
  const discoveredWorkflowPaths = new Set<string>();
  for (const entry of entries) {
    if (!WORKFLOW_FILE_PATTERN.test(entry.name)) continue;
    discoveredWorkflowPaths.add(`.github/workflows/${entry.name}`);
  }
  validateConfiguredWorkflowInventory(discoveredWorkflowPaths, config, problems);
  for (const workflowPath of [...discoveredWorkflowPaths].sort(compareDeterministicNames)) {
    inspectWorkflowFile(state, workflowPath);
  }
}

export function validateExecutorFreeze(
  repositoryRoot: string,
  config: ExecutorFreezeConfig,
): string[] {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(repositoryRoot);
  } catch {
    return [`Cannot resolve repository root "${repositoryRoot}"`];
  }
  const problems: string[] = [];
  const explicitEntrypoints = new Set<string>();
  const manifestOptions = { validateCommand: validateShellCommand };
  checkManifestFile(
    canonicalRoot,
    "package.json",
    config,
    true,
    explicitEntrypoints,
    problems,
    manifestOptions,
  );
  for (const manifestPath of config.frozenWorkspaceManifests ?? []) {
    checkManifestFile(
      canonicalRoot,
      manifestPath,
      config,
      false,
      explicitEntrypoints,
      problems,
      manifestOptions,
    );
  }
  checkWorkflowFiles(canonicalRoot, config, explicitEntrypoints, problems);
  const closureRoots = collectFrozenClosureRoots(canonicalRoot, config, problems, [
    ...explicitEntrypoints,
  ]);
  checkTransitiveClosure(canonicalRoot, config, closureRoots, problems);
  return problems;
}
