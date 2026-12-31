import { lstatSync, readdirSync, type Stats } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import type { WorkflowRunBlock } from "./executor-entrypoints.ts";
import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";
import { isPlainRecord, parseStrictYamlObject } from "./executor-yaml.ts";
import {
  SOURCE_FILE_PATTERN,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";
import {
  foldGitHubExpressions,
  isLocalWorkflowUsesPath,
  isUnsafeRelativePath,
  resolveWorkingDirectory,
  validateRemoteUsesPin,
  validateUsesValue,
  type LocalActionContext,
} from "./executor-workflow-expressions.ts";

export {
  foldGitHubExpressions,
  isLocalWorkflowUsesPath,
  resolveWorkingDirectory,
  validateUsesValue,
  type LocalActionContext,
};

export interface WorkflowScanState {
  readonly canonicalRoot: string;
  readonly config: ExecutorFreezeConfig;
  readonly explicitEntrypoints: Set<string>;
  readonly runBlocks?: WorkflowRunBlock[];
  readonly activeActions: Set<string>;
  readonly visitedActions: Set<string>;
  readonly activeWorkflows: Set<string>;
  readonly visitedWorkflows: Set<string>;
  readonly problems: string[];
}

export type CompositeStepValidator = (
  state: WorkflowScanState,
  steps: readonly unknown[],
  defaultDirectory: string,
  defaultShell: string | undefined,
  label: string,
  actionContext: LocalActionContext,
) => void;

const ACTION_MANIFEST_NAMES = ["action.yml", "action.yaml"] as const;
const ACTION_MANIFEST_NAME_SET = new Set<string>(ACTION_MANIFEST_NAMES);
const ALLOWED_NODE_ACTION_RUNTIMES = new Set(["node12", "node16", "node20", "node24"]);
const DOCKER_ENTRYPOINT_KEYS = ["entrypoint", "pre-entrypoint", "post-entrypoint"] as const;

const failNull = (problems: string[], message: string): null => (problems.push(message), null);

export function compareDeterministicNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function checkEnvironmentMapping(
  rawEnvironment: unknown,
  label: string,
  problems: string[],
): void {
  if (rawEnvironment === undefined) return;
  if (!isPlainRecord(rawEnvironment)) {
    problems.push(`${label} env field must be a mapping`);
    return;
  }
  for (const key of Object.keys(rawEnvironment)) {
    if (isDangerousWorkflowEnvironmentKey(key)) {
      problems.push(`${label} sets dangerous environment variable "${key}"`);
    }
  }
}

export function readStrictYamlFile(
  canonicalRoot: string,
  relativePath: string,
  label: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): { readonly fullPath: string; readonly document: Record<string, unknown> } | null {
  const fullPath = verifyCanonicalFrozenFile(
    canonicalRoot,
    canonicalRoot,
    relativePath,
    label,
    config,
    problems,
  );
  if (!fullPath) return null;
  let rawContent: string;
  try {
    const raw = readRegularFileBytesNoFollow(fullPath, {
      maxBytes: 2 * 1024 * 1024,
      disallowHardLinks: true,
      label: relativePath,
    });
    if (raw.includes(0)) {
      return failNull(problems, `${label} contains binary NUL byte`);
    }
    rawContent = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return failNull(problems, `${label} cannot be read as a regular non-symlink UTF-8 file`);
  }
  const parsed = parseStrictYamlObject(relativePath, rawContent);
  return typeof parsed === "string"
    ? failNull(problems, `${label} failed strict YAML validation: ${parsed}`)
    : { fullPath, document: parsed };
}

function findActionManifestName(
  directory: string,
  actionRelative: string,
  label: string,
  problems: string[],
): string | null {
  let directoryEntries: string[];
  try {
    directoryEntries = readdirSync(directory).sort(compareDeterministicNames);
  } catch {
    return failNull(problems, `${label} "${actionRelative}" cannot be listed`);
  }
  const caseVariants = directoryEntries.filter((name) =>
    ACTION_MANIFEST_NAME_SET.has(name.toLowerCase()),
  );
  for (const name of caseVariants) {
    if (!ACTION_MANIFEST_NAME_SET.has(name)) {
      return failNull(
        problems,
        `${label} "${actionRelative}/${name}" must use exact lowercase manifest name`,
      );
    }
  }
  if (caseVariants.length === 0) {
    return failNull(problems, `${label} "${actionRelative}" is missing action.yml`);
  }
  if (caseVariants.length > 1) {
    return failNull(
      problems,
      `${label} "${actionRelative}" contains both action.yml and action.yaml`,
    );
  }
  const manifestName = caseVariants[0]!;
  let metadata: Stats;
  try {
    metadata = lstatSync(path.join(directory, manifestName));
  } catch {
    return failNull(problems, `${label} "${actionRelative}/${manifestName}" cannot be inspected`);
  }
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink > 1) {
    return failNull(
      problems,
      `${label} "${actionRelative}/${manifestName}" must be a regular non-symlink file`,
    );
  }
  return manifestName;
}

function verifyActionEntryFile(
  state: WorkflowScanState,
  actionDirectory: string,
  rawTarget: unknown,
  label: string,
  requireNodeEntrypoint: boolean,
): void {
  if (typeof rawTarget !== "string" || !rawTarget.trim()) {
    state.problems.push(`${label} must be a non-empty string`);
    return;
  }
  if (isUnsafeRelativePath(rawTarget, true)) {
    state.problems.push(`${label} uses invalid or dynamic path "${rawTarget}"`);
    return;
  }
  const verified = verifyCanonicalFrozenFile(
    state.canonicalRoot,
    actionDirectory,
    rawTarget,
    label,
    state.config,
    state.problems,
  );
  if (!verified || !requireNodeEntrypoint) return;
  if (!SOURCE_FILE_PATTERN.test(verified)) {
    state.problems.push(
      `${label} must reference a JavaScript or TypeScript entrypoint file, got "${rawTarget}"`,
    );
    return;
  }
  state.explicitEntrypoints.add(toPosixRelative(state.canonicalRoot, verified));
}

function validateDockerActionRuns(
  state: WorkflowScanState,
  directory: string,
  runs: Record<string, unknown>,
  actionLabel: string,
): void {
  checkEnvironmentMapping(runs.env, actionLabel, state.problems);
  if (typeof runs.image !== "string" || !runs.image.trim() || runs.image.includes("${{")) {
    state.problems.push(`${actionLabel} docker image must be a static string`);
  } else if (runs.image.toLowerCase().startsWith("docker://")) {
    validateRemoteUsesPin(runs.image, actionLabel, state.problems);
  } else {
    state.problems.push(
      `${actionLabel} local Dockerfile-backed Docker actions are not supported; use a digest-pinned docker://...@sha256:<digest> image`,
    );
  }
  if (runs.args !== undefined) {
    if (!Array.isArray(runs.args)) {
      state.problems.push(`${actionLabel} docker args must be a list of static strings`);
    } else {
      for (let index = 0; index < runs.args.length; index += 1) {
        const argument = runs.args[index];
        if (typeof argument !== "string" || argument.includes("${{")) {
          state.problems.push(`${actionLabel} docker args #${index + 1} must be a static string`);
        }
      }
    }
  }
  for (const key of DOCKER_ENTRYPOINT_KEYS) {
    const entry = runs[key];
    if (entry === undefined) continue;
    if (typeof entry !== "string" || !entry.trim() || entry.includes("${{")) {
      state.problems.push(`${actionLabel} docker ${key} must be a static string`);
    } else if (!entry.startsWith("/")) {
      verifyActionEntryFile(state, directory, entry, `${actionLabel} ${key}`, false);
    }
  }
}

export function inspectLocalAction(
  state: WorkflowScanState,
  actionRelative: string,
  callerLabel: string,
  validateCompositeSteps: CompositeStepValidator,
): void {
  const label = `${callerLabel} local action`;
  const directory = verifyCanonicalFrozenDirectory(
    state.canonicalRoot,
    state.canonicalRoot,
    actionRelative,
    label,
    state.problems,
  );
  if (!directory) return;
  if (state.activeActions.has(directory)) {
    state.problems.push(`${label} "${actionRelative}" contains a cyclic reference`);
    return;
  }
  if (state.visitedActions.has(directory)) return;
  const manifestName = findActionManifestName(directory, actionRelative, label, state.problems);
  if (!manifestName) return;
  const actionLabel = `Local action "${actionRelative}/${manifestName}"`;
  const loaded = readStrictYamlFile(
    state.canonicalRoot,
    `${actionRelative}/${manifestName}`,
    actionLabel,
    state.config,
    state.problems,
  );
  if (!loaded) return;
  if (!isPlainRecord(loaded.document.runs)) {
    state.problems.push(`${actionLabel} runs field must be a mapping`);
    return;
  }
  const runs = loaded.document.runs;
  const usingValue = runs.using;
  state.activeActions.add(directory);
  try {
    if (usingValue === "composite") {
      if (!Array.isArray(runs.steps)) {
        state.problems.push(`${actionLabel} composite action steps must be a list`);
        return;
      }
      validateCompositeSteps(state, runs.steps, state.canonicalRoot, undefined, actionLabel, {
        actionRelative,
        actionDirectory: directory,
      });
    } else if (typeof usingValue === "string" && ALLOWED_NODE_ACTION_RUNTIMES.has(usingValue)) {
      verifyActionEntryFile(state, directory, runs.main, `${actionLabel} main`, true);
      for (const key of ["pre", "post"] as const) {
        if (runs[key] !== undefined) {
          verifyActionEntryFile(state, directory, runs[key], `${actionLabel} ${key}`, true);
        }
      }
    } else if (usingValue === "docker") {
      validateDockerActionRuns(state, directory, runs, actionLabel);
    } else {
      state.problems.push(
        `${actionLabel} uses unsupported runs.using value "${String(usingValue)}"`,
      );
      return;
    }
    state.visitedActions.add(directory);
  } finally {
    state.activeActions.delete(directory);
  }
}
