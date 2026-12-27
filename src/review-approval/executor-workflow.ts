import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { isPlainRecord, parseYamlWithMetadata } from "../guardrails/openapi-yaml.ts";
import { checkManifestFile, validateShellCommand } from "./executor-commands.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";

export const DANGEROUS_WORKFLOW_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "PS4",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
]);

const MAX_YAML_WALK_DEPTH = 128;

interface WorkflowScanState {
  readonly canonicalRoot: string;
  readonly config: ExecutorFreezeConfig;
  readonly explicitEntrypoints: Set<string>;
  readonly visitedActions: Set<string>;
  readonly problems: string[];
}

function hasMergeKey(root: unknown): boolean {
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: root, depth: 0 },
  ];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > MAX_YAML_WALK_DEPTH || !value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
    } else {
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        if (key === "<<") return true;
        stack.push({ value: nested, depth: depth + 1 });
      }
    }
  }
  return false;
}

export function parseStrictWorkflowYaml(
  content: string,
  label: string,
  problems: string[],
): Record<string, unknown> | null {
  const parsed = parseYamlWithMetadata(content);
  if (parsed.error !== null || !parsed.doc) {
    problems.push(`${label} failed strict YAML validation: ${parsed.error ?? "must be a mapping"}`);
    return null;
  }
  if (hasMergeKey(parsed.doc)) {
    problems.push(`${label} uses forbidden YAML merge key "<<"`);
    return null;
  }
  return parsed.doc;
}

function checkEnvironmentMapping(rawEnvironment: unknown, label: string, problems: string[]): void {
  if (rawEnvironment === undefined) return;
  if (!isPlainRecord(rawEnvironment)) {
    problems.push(`${label} env field must be a mapping`);
    return;
  }
  for (const key of Object.keys(rawEnvironment)) {
    if (DANGEROUS_WORKFLOW_ENV_KEYS.has(key.toUpperCase())) {
      problems.push(`${label} sets forbidden environment variable "${key}"`);
    }
  }
}

function verifyFrozen(state: WorkflowScanState, base: string, target: string, label: string) {
  return verifyCanonicalFrozenFile(
    state.canonicalRoot,
    base,
    target,
    label,
    state.config,
    state.problems,
  );
}

function resolveDirectory(
  state: WorkflowScanState,
  rawDirectory: unknown,
  fallback: string,
  label: string,
): string | null {
  if (rawDirectory === undefined) return fallback;
  if (typeof rawDirectory !== "string" || !rawDirectory.trim() || rawDirectory.includes("${{")) {
    state.problems.push(`${label} uses invalid or dynamic working-directory`);
    return null;
  }
  return verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    state.canonicalRoot,
    rawDirectory,
    label,
    state.problems,
  );
}

function defaultDirectoryOf(node: Record<string, unknown>): unknown {
  return isPlainRecord(node.defaults) && isPlainRecord(node.defaults.run)
    ? node.defaults.run["working-directory"]
    : undefined;
}

function inspectLocalAction(
  state: WorkflowScanState,
  actionRelative: string,
  callerLabel: string,
): void {
  const label = `${callerLabel} local action`;
  const directory = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    state.canonicalRoot,
    actionRelative,
    label,
    state.problems,
  );
  if (!directory || state.visitedActions.has(directory)) return;
  state.visitedActions.add(directory);
  const manifestName = ["action.yml", "action.yaml"].find((name) =>
    existsSync(path.join(directory, name)),
  );
  if (!manifestName) {
    state.problems.push(`${label} "${actionRelative}" is missing action.yml`);
    return;
  }
  const manifestPath = verifyFrozen(state, directory, manifestName, label);
  if (!manifestPath) return;
  const action = parseStrictWorkflowYaml(
    readFileSync(manifestPath, "utf8"),
    `Local action "${actionRelative}/${manifestName}"`,
    state.problems,
  );
  if (!action || !isPlainRecord(action.runs)) return;
  const usingValue = action.runs.using;
  if (usingValue === "composite" && Array.isArray(action.runs.steps)) {
    validateStepList(
      state,
      action.runs.steps,
      state.canonicalRoot,
      `Local action "${actionRelative}"`,
    );
  } else if (typeof usingValue === "string" && usingValue.startsWith("node")) {
    for (const entrypointKey of ["pre", "main", "post"] as const) {
      const target = action.runs[entrypointKey];
      if (typeof target !== "string") continue;
      const verified = verifyFrozen(
        state,
        directory,
        target,
        `Local action "${actionRelative}" ${entrypointKey}`,
      );
      if (verified && !verified.toLowerCase().endsWith(".json")) {
        state.explicitEntrypoints.add(toPosixRelative(state.canonicalRoot, verified));
      }
    }
  }
}

function validateStepList(
  state: WorkflowScanState,
  steps: readonly unknown[],
  defaultDirectory: string,
  label: string,
): void {
  for (const rawStep of steps) {
    if (!isPlainRecord(rawStep)) continue;
    checkEnvironmentMapping(rawStep.env, label, state.problems);
    if (rawStep.uses !== undefined) {
      if (typeof rawStep.uses !== "string")
        state.problems.push(`${label} contains non-string step uses value`);
      else if (rawStep.uses.startsWith("./"))
        inspectLocalAction(state, rawStep.uses.slice(2), label);
    }
    if (rawStep.run === undefined) continue;
    if (typeof rawStep.run !== "string") {
      state.problems.push(`${label} contains non-string run command`);
      continue;
    }
    const stepDirectory = resolveDirectory(
      state,
      rawStep["working-directory"],
      defaultDirectory,
      label,
    );
    if (stepDirectory) {
      validateShellCommand(
        rawStep.run,
        state.canonicalRoot,
        stepDirectory,
        label,
        state.config,
        state.explicitEntrypoints,
        state.problems,
      );
    }
  }
}

function validateWorkflowJobs(
  state: WorkflowScanState,
  workflow: Record<string, unknown>,
  relativeWorkflow: string,
  workflowDirectory: string,
): void {
  if (workflow.jobs === undefined) return;
  if (!isPlainRecord(workflow.jobs)) {
    state.problems.push(`Workflow "${relativeWorkflow}" jobs field must be a mapping`);
    return;
  }
  for (const [jobName, rawJob] of Object.entries(workflow.jobs)) {
    const jobLabel = `Workflow "${relativeWorkflow}" job "${jobName}"`;
    if (!isPlainRecord(rawJob)) {
      state.problems.push(`${jobLabel} must be a mapping`);
      continue;
    }
    checkEnvironmentMapping(rawJob.env, jobLabel, state.problems);
    if (rawJob.uses !== undefined) {
      if (typeof rawJob.uses !== "string")
        state.problems.push(`${jobLabel} contains non-string uses value`);
      else if (rawJob.uses.startsWith("./"))
        verifyFrozen(state, state.canonicalRoot, rawJob.uses.slice(2), jobLabel);
    }
    const jobDirectory = resolveDirectory(
      state,
      defaultDirectoryOf(rawJob),
      workflowDirectory,
      jobLabel,
    );
    if (!jobDirectory || rawJob.steps === undefined) continue;
    if (!Array.isArray(rawJob.steps)) state.problems.push(`${jobLabel} steps must be a list`);
    else validateStepList(state, rawJob.steps, jobDirectory, jobLabel);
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
    visitedActions: new Set<string>(),
    problems,
  };
  for (const entry of readdirSync(workflowsDirectory, { withFileTypes: true })) {
    if (!/\.ya?ml$/.test(entry.name)) continue;
    const relativeWorkflow = `.github/workflows/${entry.name}`;
    const workflowLabel = `Workflow "${relativeWorkflow}"`;
    const workflowFile = verifyFrozen(state, canonicalRoot, relativeWorkflow, workflowLabel);
    if (!workflowFile) continue;
    const workflow = parseStrictWorkflowYaml(
      readFileSync(workflowFile, "utf8"),
      workflowLabel,
      problems,
    );
    if (!workflow) continue;
    checkEnvironmentMapping(workflow.env, workflowLabel, problems);
    const workflowDirectory = resolveDirectory(
      state,
      defaultDirectoryOf(workflow),
      canonicalRoot,
      workflowLabel,
    );
    if (workflowDirectory)
      validateWorkflowJobs(state, workflow, relativeWorkflow, workflowDirectory);
  }
}

export function validateExecutorFreeze(
  repositoryRoot: string,
  config: ExecutorFreezeConfig,
): string[] {
  const canonicalRoot = realpathSync(repositoryRoot);
  const problems: string[] = [];
  const explicitEntrypoints = new Set<string>();
  checkManifestFile(canonicalRoot, "package.json", config, true, explicitEntrypoints, problems);
  for (const manifestPath of config.frozenWorkspaceManifests ?? []) {
    checkManifestFile(canonicalRoot, manifestPath, config, false, explicitEntrypoints, problems);
  }
  checkWorkflowFiles(canonicalRoot, config, explicitEntrypoints, problems);
  const closureRoots = collectFrozenClosureRoots(canonicalRoot, config, problems, [
    ...explicitEntrypoints,
  ]);
  checkTransitiveClosure(canonicalRoot, config, closureRoots, problems);
  return problems;
}
