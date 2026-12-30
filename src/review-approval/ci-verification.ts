import type { RepoKitConfig } from "../config.ts";

export const GITHUB_ACTIONS_APP_ID = 15368;

export interface RequiredCheck {
  readonly context: string;
  readonly integrationId: number | null;
}

export interface CheckRunSummary {
  readonly id?: number;
  readonly name: string;
  readonly appId: number | null;
  readonly checkSuiteId: number | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
}

export interface WorkflowRunSummary {
  readonly id: number;
  readonly workflowId: number | null;
  readonly path: string | null;
  readonly checkSuiteId: number | null;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headSha: string;
  readonly pullRequestNumbers: readonly number[];
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

export interface RequiredChecksInput {
  readonly pullRequestNumber: number;
  readonly baseRef: string;
  readonly headSha: string;
  readonly requiredChecks: readonly RequiredCheck[];
  readonly checkRuns: readonly CheckRunSummary[];
  readonly workflowRuns: readonly WorkflowRunSummary[];
  readonly latestBaseChangeAt: string | null;
}

function isTrustedWorkflow(
  workflowRun: WorkflowRunSummary,
  trustedWorkflows: ReadonlyArray<{ readonly path: string; readonly workflowId?: number }>,
): boolean {
  return trustedWorkflows.some(
    (entry) =>
      workflowRun.path === entry.path &&
      (entry.workflowId === undefined || workflowRun.workflowId === entry.workflowId),
  );
}

function evaluateAttemptFreshness(
  run: CheckRunSummary,
  workflow: WorkflowRunSummary | undefined,
  baseChangeMs: number,
): boolean {
  const attemptTimestamp =
    run.startedAt !== undefined && run.startedAt !== null
      ? run.startedAt
      : workflow?.createdAt !== undefined && workflow.createdAt !== null
        ? workflow.createdAt
        : null;
  if (attemptTimestamp === null) return false;
  const parsed = Date.parse(attemptTimestamp);
  return Number.isFinite(parsed) && parsed > baseChangeMs;
}

function selectLatestAuthoritativeRun(
  matchingRuns: readonly CheckRunSummary[],
): CheckRunSummary | null {
  if (matchingRuns.length === 1) return matchingRuns[0]!;
  if (
    !matchingRuns.every(
      (run) => typeof run.id === "number" && Number.isSafeInteger(run.id) && run.id > 0,
    )
  ) {
    return null;
  }
  const uniqueIds = new Set(matchingRuns.map((run) => run.id!));
  if (uniqueIds.size !== matchingRuns.length) return null;
  return matchingRuns.reduce((latest, current) => (current.id! > latest.id! ? current : latest));
}

function evaluateTrailingSuccessOrSkippedRuns(
  required: RequiredCheck,
  appSuffix: string,
  matchingRuns: readonly CheckRunSummary[],
  matchedWorkflows: ReadonlyMap<CheckRunSummary, WorkflowRunSummary>,
  baseChangeMs: number | null,
  reasons: string[],
): void {
  if (
    !matchingRuns.every(
      (run) => typeof run.id === "number" && Number.isSafeInteger(run.id) && run.id > 0,
    )
  ) {
    reasons.push(
      `Required check "${required.context}"${appSuffix} has non-passing runs without monotonic IDs`,
    );
    return;
  }
  const uniqueIds = new Set(matchingRuns.map((run) => run.id!));
  if (uniqueIds.size !== matchingRuns.length) {
    reasons.push(`Required check "${required.context}"${appSuffix} has duplicate run IDs`);
    return;
  }
  const sortedRuns = [...matchingRuns].sort((left, right) => left.id! - right.id!);
  const latestRun = sortedRuns[sortedRuns.length - 1]!;
  if (latestRun.conclusion !== "SUCCESS" && latestRun.conclusion !== "SKIPPED") {
    reasons.push(
      `Required check "${required.context}"${appSuffix} latest run ${latestRun.id} is not passing`,
    );
    return;
  }
  let latestSuccessIndex = -1;
  for (let index = sortedRuns.length - 1; index >= 0; index -= 1) {
    if (sortedRuns[index]!.conclusion === "SUCCESS") {
      latestSuccessIndex = index;
      break;
    }
  }
  if (latestSuccessIndex === -1) {
    reasons.push(
      `Required check "${required.context}"${appSuffix} latest run ${latestRun.id} is not passing`,
    );
    return;
  }
  const latestSuccessRun = sortedRuns[latestSuccessIndex]!;
  const trailingRuns = sortedRuns.slice(latestSuccessIndex + 1);
  if (trailingRuns.some((run) => run.conclusion !== "SKIPPED")) {
    reasons.push(
      `Required check "${required.context}"${appSuffix} has non-skipped run after success ${latestSuccessRun.id}`,
    );
    return;
  }
  const latestSuccessWorkflow = matchedWorkflows.get(latestSuccessRun);
  if (matchedWorkflows.size > 0) {
    const allWorkflowIdsValid = [...matchedWorkflows.values()].every(
      (run) => Number.isSafeInteger(run.id) && run.id > 0,
    );
    if (!allWorkflowIdsValid) {
      reasons.push(`Required Actions check "${required.context}" has invalid workflow run IDs`);
      return;
    }
    const uniqueWorkflowDefinitions = new Set(
      [...matchedWorkflows.values()].map((run) => `${run.workflowId ?? "null"}:${run.path ?? ""}`),
    );
    if (uniqueWorkflowDefinitions.size !== 1) {
      reasons.push(
        `Required Actions check "${required.context}" matched multiple workflow definitions (${[...uniqueWorkflowDefinitions].join(", ")})`,
      );
      return;
    }
    if (!latestSuccessWorkflow || latestSuccessWorkflow.conclusion !== "SUCCESS") {
      reasons.push(
        `Required Actions check "${required.context}" latest passing workflow run is missing or not passing`,
      );
      return;
    }
    for (let index = 1; index < sortedRuns.length; index += 1) {
      const previousWorkflow = matchedWorkflows.get(sortedRuns[index - 1]!);
      const currentWorkflow = matchedWorkflows.get(sortedRuns[index]!);
      if (previousWorkflow && currentWorkflow && currentWorkflow.id < previousWorkflow.id) {
        reasons.push(
          `Required Actions check "${required.context}" latest workflow run ${previousWorkflow.id} does not match check run ordering`,
        );
        return;
      }
    }
    for (const trailingRun of trailingRuns) {
      const trailingWorkflow = matchedWorkflows.get(trailingRun);
      if (
        !trailingWorkflow ||
        trailingWorkflow.conclusion !== "SKIPPED" ||
        trailingWorkflow.id <= latestSuccessWorkflow.id
      ) {
        reasons.push(
          `Required Actions check "${required.context}" has invalid trailing skipped workflow run after ${latestSuccessWorkflow.id}`,
        );
        return;
      }
    }
    for (const workflowRun of matchedWorkflows.values()) {
      if (workflowRun.id > latestSuccessWorkflow.id && workflowRun.conclusion !== "SKIPPED") {
        reasons.push(
          `Required Actions check "${required.context}" latest workflow run ${workflowRun.id} is not passing`,
        );
        return;
      }
    }
  }
  if (
    baseChangeMs !== null &&
    !evaluateAttemptFreshness(latestSuccessRun, latestSuccessWorkflow, baseChangeMs)
  ) {
    reasons.push(
      `Required check "${required.context}"${appSuffix} predates latest pull request base-branch change`,
    );
  }
}

function evaluateSingleRequiredCheck(
  required: RequiredCheck,
  input: RequiredChecksInput,
  trustedWorkflows: ReadonlyArray<{ readonly path: string; readonly workflowId?: number }>,
  baseChangeMs: number | null,
  reasons: string[],
): void {
  const appSuffix =
    required.integrationId !== null ? ` (integration ${required.integrationId})` : "";
  const matchingRuns = input.checkRuns.filter(
    (run) =>
      run.name === required.context &&
      (required.integrationId === null || run.appId === required.integrationId),
  );
  if (matchingRuns.length === 0) {
    reasons.push(`Required check "${required.context}"${appSuffix} is missing on ${input.headSha}`);
    return;
  }
  const matchedWorkflows = new Map<CheckRunSummary, WorkflowRunSummary>();
  let hasWorkflowFailure = false;
  for (const run of matchingRuns) {
    if (run.status !== "COMPLETED") {
      reasons.push(
        `Required check "${required.context}"${appSuffix} has non-completed run (status=${run.status}, conclusion=${run.conclusion ?? "null"}) on ${input.headSha}`,
      );
    }
    if (required.integrationId !== GITHUB_ACTIONS_APP_ID && run.appId !== GITHUB_ACTIONS_APP_ID) {
      continue;
    }
    if (run.checkSuiteId === null) {
      reasons.push(`Required Actions check "${required.context}" is missing check_suite.id`);
      hasWorkflowFailure = true;
      continue;
    }
    const suiteRuns = input.workflowRuns.filter(
      (workflowRun) =>
        workflowRun.checkSuiteId === run.checkSuiteId && workflowRun.headSha === input.headSha,
    );
    if (suiteRuns.length !== 1) {
      reasons.push(
        `Required Actions check "${required.context}" (suite ${run.checkSuiteId}) matched ${suiteRuns.length} workflow run(s)`,
      );
      hasWorkflowFailure = true;
      continue;
    }
    const workflowRun = suiteRuns[0]!;
    matchedWorkflows.set(run, workflowRun);
    if (!isTrustedWorkflow(workflowRun, trustedWorkflows)) {
      reasons.push(
        `Required Actions check "${required.context}" came from untrusted workflow (${workflowRun.workflowId ?? "null"} / ${workflowRun.path ?? "null"})`,
      );
      hasWorkflowFailure = true;
    }
    if (workflowRun.event !== "pull_request") {
      reasons.push(
        `Required Actions check "${required.context}" workflow event is "${workflowRun.event}" (expected "pull_request")`,
      );
      hasWorkflowFailure = true;
    }
    if (workflowRun.status !== "COMPLETED") {
      reasons.push(
        `Required Actions check "${required.context}" workflow run ${workflowRun.id} is not completed`,
      );
      hasWorkflowFailure = true;
    }
    if (!workflowRun.pullRequestNumbers.includes(input.pullRequestNumber)) {
      reasons.push(
        `Required Actions check "${required.context}" workflow run ${workflowRun.id} is not associated with pull request #${input.pullRequestNumber}`,
      );
      hasWorkflowFailure = true;
    }
  }
  if (hasWorkflowFailure || matchingRuns.some((run) => run.status !== "COMPLETED")) return;
  if (matchedWorkflows.size > 0 && matchedWorkflows.size !== matchingRuns.length) {
    reasons.push(
      `Required check "${required.context}"${appSuffix} mixes GitHub Actions and non-Actions runs`,
    );
    return;
  }
  const allSucceeded = matchingRuns.every(
    (run) =>
      run.conclusion === "SUCCESS" &&
      (!matchedWorkflows.has(run) || matchedWorkflows.get(run)!.conclusion === "SUCCESS"),
  );
  if (allSucceeded) {
    if (baseChangeMs !== null) {
      const latestPassing = selectLatestAuthoritativeRun(matchingRuns);
      const isFresh = latestPassing
        ? evaluateAttemptFreshness(latestPassing, matchedWorkflows.get(latestPassing), baseChangeMs)
        : matchingRuns.every((run) =>
            evaluateAttemptFreshness(run, matchedWorkflows.get(run), baseChangeMs),
          );
      if (!isFresh) {
        reasons.push(
          `Required check "${required.context}"${appSuffix} predates latest pull request base-branch change`,
        );
      }
    }
    return;
  }
  if (matchingRuns.length === 1) {
    const onlyRun = matchingRuns[0]!;
    const onlyWorkflow = matchedWorkflows.get(onlyRun);
    reasons.push(
      onlyRun.conclusion !== "SUCCESS"
        ? `Required check "${required.context}"${appSuffix} has non-passing run (conclusion=${onlyRun.conclusion ?? "null"})`
        : `Required Actions check "${required.context}" workflow run ${onlyWorkflow!.id} is not passing`,
    );
    return;
  }
  evaluateTrailingSuccessOrSkippedRuns(
    required,
    appSuffix,
    matchingRuns,
    matchedWorkflows,
    baseChangeMs,
    reasons,
  );
}

export function evaluateRequiredChecks(
  config: Readonly<RepoKitConfig>,
  input: RequiredChecksInput,
): string[] {
  const reviewApproval = config.reviewApproval;
  if (!reviewApproval || reviewApproval.ciVerification.kind !== "ruleset-workflow") {
    return ["Repository configuration does not use ruleset-workflow CI verification"];
  }
  if (input.requiredChecks.length === 0) {
    return [`No required status checks configured for branch ${input.baseRef}`];
  }
  let baseChangeMs: number | null = null;
  if (input.latestBaseChangeAt !== null) {
    const parsed = Date.parse(input.latestBaseChangeAt);
    if (!Number.isFinite(parsed)) {
      return [`Invalid base-branch change timestamp on pull request: ${input.latestBaseChangeAt}`];
    }
    baseChangeMs = parsed;
  }
  const reasons: string[] = [];
  for (const required of input.requiredChecks) {
    evaluateSingleRequiredCheck(
      required,
      input,
      reviewApproval.ciVerification.trustedWorkflows,
      baseChangeMs,
      reasons,
    );
  }
  return reasons;
}
