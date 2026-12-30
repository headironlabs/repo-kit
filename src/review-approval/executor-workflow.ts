import { readdirSync, realpathSync } from "node:fs";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateShellCommand } from "./executor-commands.ts";
import { DANGEROUS_WORKFLOW_ENV_KEYS } from "./executor-environment.ts";
import { checkManifestFile } from "./executor-manifest.ts";
import { isPlainRecord, parseStrictYamlObject } from "./executor-markdownlint-config.ts";
import { tokenizeShellEvents } from "./executor-shell.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  verifyCanonicalFrozenDirectory,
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

export { DANGEROUS_WORKFLOW_ENV_KEYS, parseStrictYamlObject, type WorkflowScanState };

const WORKFLOW_FILE_PATTERN = /\.ya?ml$/i;
const ALLOWED_WORKFLOW_SHELLS = new Set(["bash", "sh"]);
const ALLOWED_CONTAINER_VALUE_FLAGS = new Set(
  "--cpus,--memory,--memory-swap,--memory-reservation,--shm-size,--pids-limit,--ulimit,--label".split(
    ",",
  ),
);
const ALLOWED_CONTAINER_BOOLEAN_FLAGS = new Set(["--read-only"]);

function checkContainerOptions(rawOptions: unknown, label: string, problems: string[]): void {
  if (rawOptions === undefined) return;
  if (typeof rawOptions !== "string") {
    problems.push(`${label} options must be a string`);
    return;
  }
  if (rawOptions.includes("${{")) {
    problems.push(`${label} options must not contain dynamic GitHub Actions expressions`);
    return;
  }
  if (!rawOptions.trim()) return;
  let segmentCount = 0;
  for (const event of tokenizeShellEvents(rawOptions)) {
    if (event.kind === "syntaxError") {
      problems.push(`${label} options contain invalid syntax: ${event.message}`);
      return;
    }
    if (event.kind !== "segment") {
      problems.push(`${label} options must not contain shell operators or subshells`);
      return;
    }
    segmentCount += 1;
    if (segmentCount > 1) {
      problems.push(`${label} options must not contain multiple shell commands`);
      return;
    }
    for (let index = 0; index < event.tokens.length; index += 1) {
      const token = event.tokens[index]!;
      if (token.hadDynamicExpansion) {
        problems.push(`${label} options must not contain dynamic shell expansions`);
        return;
      }
      if (ALLOWED_CONTAINER_BOOLEAN_FLAGS.has(token.value)) continue;
      const equalIndex = token.value.indexOf("=");
      if (equalIndex !== -1) {
        const flagName = token.value.slice(0, equalIndex);
        const flagValue = token.value.slice(equalIndex + 1);
        if (!ALLOWED_CONTAINER_VALUE_FLAGS.has(flagName) || !flagValue) {
          problems.push(`${label} options contain disallowed flag or argument "${token.value}"`);
        }
        continue;
      }
      if (!ALLOWED_CONTAINER_VALUE_FLAGS.has(token.value)) {
        problems.push(`${label} options contain disallowed flag or argument "${token.value}"`);
        continue;
      }
      const nextToken = event.tokens[index + 1];
      if (!nextToken || nextToken.hadDynamicExpansion || nextToken.value.startsWith("-")) {
        problems.push(`${label} options flag "${token.value}" requires a static non-flag value`);
        return;
      }
      index += 1;
    }
  }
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
  _defaultShell,
  label,
  actionContext,
  skipClosedWorldCommandCheck = false,
) => {
  validateStepList(
    state,
    steps,
    defaultDirectory,
    label,
    actionContext,
    skipClosedWorldCommandCheck,
  );
};

function validateStepList(
  state: WorkflowScanState,
  steps: readonly unknown[],
  defaultDirectory: string,
  label: string,
  actionContext?: LocalActionContext,
  skipClosedWorldCommandCheck = false,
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
            skipClosedWorldCommandCheck,
          );
        }
      }
    }
    validateActionInputs(rawStep.with, isRemoteStepUses, stepLabel, state.problems);
    if (rawStep.run === undefined) continue;
    if (actionContext !== undefined && rawStep.shell === undefined) {
      state.problems.push(`${stepLabel} composite run step must specify an explicit shell`);
    }
    if (typeof rawStep.run !== "string") {
      state.problems.push(`${stepLabel} contains non-string run command`);
      continue;
    }
    const hasDisallowed = hasDisallowedRunExpression(
      rawStep.run,
      actionContext !== undefined,
      stepLabel,
      state.problems,
    );
    if (hasDisallowed || skipClosedWorldCommandCheck) continue;
    const stepDirectory = resolveWorkingDirectory(
      rawStep["working-directory"],
      defaultDirectory,
      state.canonicalRoot,
      actionContext,
      stepLabel,
      state.problems,
    );
    if (!stepDirectory) continue;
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
  skipClosedWorldCommandCheck = false,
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
    const jobDirectory = skipClosedWorldCommandCheck
      ? workflowDirectory
      : resolveWorkingDirectory(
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
    validateStepList(
      state,
      rawJob.steps,
      jobDirectory ?? workflowDirectory,
      jobLabel,
      undefined,
      skipClosedWorldCommandCheck,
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
    const isNonPullRequestWorkflow = evaluateWorkflowSecurityPolicy(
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
    const workflowDirectory = isNonPullRequestWorkflow
      ? state.canonicalRoot
      : resolveWorkingDirectory(
          workflowDefaults?.["working-directory"],
          state.canonicalRoot,
          state.canonicalRoot,
          undefined,
          workflowLabel,
          state.problems,
        );
    validateWorkflowJobs(
      state,
      loaded.document,
      relativeWorkflow,
      workflowDirectory ?? state.canonicalRoot,
      isNonPullRequestWorkflow,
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
    const relativeWorkflow = `.github/workflows/${entry.name}`;
    discoveredWorkflowPaths.add(relativeWorkflow);
    inspectWorkflowFile(state, relativeWorkflow);
  }
  validateConfiguredWorkflowInventory(discoveredWorkflowPaths, config, problems);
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
