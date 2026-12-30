import {
  asObject,
  githubJson,
  paginateRestArray,
  type GitHubRequestOptions,
} from "./github-client.ts";

export interface PollSchedule {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly deadline: number;
  readonly interval: number;
}

export interface DispatchedRunCriteria {
  readonly expectedTitle: string;
  readonly dispatchReference: string;
  readonly operatorActorIds: ReadonlySet<number>;
  readonly existingRunIds: ReadonlySet<number>;
  readonly startedAt: number;
  readonly expectedRepositoryFullName?: string;
  readonly expectedWorkflowIdentifier?: string;
}

export interface PollDispatchedRunOptions {
  readonly repository: string;
  readonly workflowIdentifier: string;
  readonly criteria: DispatchedRunCriteria;
  readonly requestOptions: GitHubRequestOptions;
  readonly schedule: PollSchedule;
}

const CREATED_AT_SKEW_MILLISECONDS = 5_000;
const MAX_PAGINATION_PAGES = 50;
const NUMERIC_IDENTIFIER_PATTERN = /^[1-9][0-9]*$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\x00-\x1f\x7f]/;
const WORKFLOW_EXTENSION_PATTERN = /\.ya?ml$/i;
const WORKFLOW_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const ALLOWED_COMPLETED_JOB_CONCLUSIONS = new Set(["success", "skipped"]);

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function waitForNextPoll(
  intervalMilliseconds: number,
  remainingMilliseconds: number,
  sleep: (milliseconds: number) => Promise<void> = defaultSleep,
): Promise<void> {
  if (!Number.isFinite(intervalMilliseconds) || intervalMilliseconds <= 0) {
    throw new Error("Poll interval must be a finite positive number of milliseconds");
  }
  if (!Number.isFinite(remainingMilliseconds) || remainingMilliseconds <= 0) {
    throw new Error("Polling timed out before next attempt");
  }
  await sleep(Math.min(intervalMilliseconds, remainingMilliseconds));
}

export function resolveWorkflowIdentifier(workflowFile: string): string {
  if (!workflowFile || CONTROL_OR_WHITESPACE_PATTERN.test(workflowFile)) {
    throw new Error(`Invalid workflow identifier: "${workflowFile}"`);
  }
  const trimmed = workflowFile;
  if (NUMERIC_IDENTIFIER_PATTERN.test(trimmed)) return trimmed;
  const candidate = trimmed.startsWith(".github/workflows/")
    ? trimmed.slice(".github/workflows/".length)
    : trimmed;
  if (
    !candidate ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate === "." ||
    candidate === ".." ||
    !WORKFLOW_EXTENSION_PATTERN.test(candidate)
  ) {
    throw new Error(`Invalid workflow identifier: "${workflowFile}"`);
  }
  const stem = candidate.replace(WORKFLOW_EXTENSION_PATTERN, "");
  if (!stem || stem === "." || stem === "..") {
    throw new Error(`Invalid workflow identifier: "${workflowFile}"`);
  }
  return candidate;
}

function buildWorkflowRunsPath(
  repository: string,
  workflowIdentifier: string,
  dispatchReference: string,
): string {
  const encodedWorkflow = encodeURIComponent(workflowIdentifier);
  const encodedReference = encodeURIComponent(dispatchReference);
  return `/repos/${repository}/actions/workflows/${encodedWorkflow}/runs?event=workflow_dispatch&branch=${encodedReference}&per_page=100`;
}

function parsePositiveRunId(rawValue: unknown, label: string): number {
  if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue) || rawValue <= 0) {
    throw new Error(`Malformed ${label}: "${String(rawValue)}"`);
  }
  return rawValue;
}

function parseWorkflowTimestamp(rawValue: unknown): number | null {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  const match = WORKFLOW_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const offsetHours = match[7] ? Number(match[8]) : 0;
  const offsetMinutes = match[7] ? Number(match[9]) : 0;
  const utcDate = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month! - 1 ||
    utcDate.getUTCDate() !== day ||
    utcDate.getUTCHours() !== hour ||
    utcDate.getUTCMinutes() !== minute ||
    utcDate.getUTCSeconds() !== second ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function hasMatchingActorId(
  run: Record<string, unknown>,
  operatorActorIds: ReadonlySet<number>,
): boolean {
  const actor = asObject(run.actor);
  const actorId = actor?.id;
  return (
    typeof actorId === "number" &&
    Number.isSafeInteger(actorId) &&
    actorId > 0 &&
    operatorActorIds.has(actorId)
  );
}

function hasMatchingOptionalMetadata(
  run: Record<string, unknown>,
  criteria: DispatchedRunCriteria,
): boolean {
  if (criteria.expectedRepositoryFullName !== undefined && run.repository !== undefined) {
    const runRepository = asObject(run.repository);
    if (runRepository?.full_name !== criteria.expectedRepositoryFullName) return false;
  }
  if (criteria.expectedWorkflowIdentifier !== undefined) {
    const identifier = criteria.expectedWorkflowIdentifier;
    if (NUMERIC_IDENTIFIER_PATTERN.test(identifier)) {
      if (
        run.workflow_id !== undefined &&
        (typeof run.workflow_id !== "number" ||
          !Number.isSafeInteger(run.workflow_id) ||
          String(run.workflow_id) !== identifier)
      ) {
        return false;
      }
    } else if (
      run.path !== undefined &&
      run.path !== `.github/workflows/${identifier}` &&
      run.path !== identifier
    ) {
      return false;
    }
  }
  return true;
}

function matchesDispatchedRun(
  run: Record<string, unknown>,
  criteria: DispatchedRunCriteria,
  includeExistingFilter: boolean,
): boolean {
  const runId = run.id;
  if (typeof runId !== "number" || !Number.isSafeInteger(runId) || runId <= 0) return false;
  if (includeExistingFilter && criteria.existingRunIds.has(runId)) return false;
  if (run.display_title !== criteria.expectedTitle) return false;
  if (run.event !== "workflow_dispatch") return false;
  if (run.head_branch !== criteria.dispatchReference) return false;
  if (!hasMatchingActorId(run, criteria.operatorActorIds)) return false;
  if (!hasMatchingOptionalMetadata(run, criteria)) return false;
  const createdAt = parseWorkflowTimestamp(run.created_at);
  return createdAt !== null && createdAt >= criteria.startedAt - CREATED_AT_SKEW_MILLISECONDS;
}

export async function snapshotExistingWorkflowRunIds(
  repository: string,
  workflowIdentifier: string,
  dispatchReference: string,
  requestOptions: GitHubRequestOptions,
): Promise<Set<number>> {
  const path = buildWorkflowRunsPath(repository, workflowIdentifier, dispatchReference);
  const result = await paginateRestArray<unknown>(path, {
    ...requestOptions,
    arrayKey: "workflow_runs",
    maxPages: MAX_PAGINATION_PAGES,
  });
  if (result.truncated) {
    throw new Error(
      `Existing workflow runs snapshot for ${workflowIdentifier} exceeded pagination limit`,
    );
  }
  const existingRunIds = new Set<number>();
  for (const rawRun of result.items) {
    const run = asObject(rawRun);
    if (!run) {
      throw new Error(`Malformed workflow run entry while snapshotting ${workflowIdentifier}`);
    }
    existingRunIds.add(parsePositiveRunId(run.id, "workflow run ID"));
  }
  return existingRunIds;
}

export async function verifyCompletedRunJobs(
  repository: string,
  runId: number,
  requestOptions: GitHubRequestOptions,
): Promise<void> {
  const result = await paginateRestArray<unknown>(
    `/repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
    { ...requestOptions, arrayKey: "jobs", maxPages: MAX_PAGINATION_PAGES },
  );
  if (result.truncated) throw new Error(`Workflow run ${runId} jobs exceeded pagination limit`);
  if (result.items.length === 0)
    throw new Error(`Workflow run ${runId} completed without any jobs`);
  let succeededJobCount = 0;
  for (const rawJob of result.items) {
    const job = asObject(rawJob);
    if (!job) throw new Error(`Malformed job entry for workflow run ${runId}`);
    const jobName = typeof job.name === "string" && job.name.trim() ? job.name.trim() : "unknown";
    const status = typeof job.status === "string" ? job.status.trim().toLowerCase() : "";
    if (status !== "completed") {
      throw new Error(
        `Workflow run ${runId} job "${jobName}" is incomplete (${status || "missing"})`,
      );
    }
    const conclusion =
      typeof job.conclusion === "string" ? job.conclusion.trim().toLowerCase() : "";
    if (!ALLOWED_COMPLETED_JOB_CONCLUSIONS.has(conclusion)) {
      throw new Error(
        `Workflow run ${runId} job "${jobName}" did not succeed (${conclusion || "null"})`,
      );
    }
    if (conclusion === "success") succeededJobCount += 1;
  }
  if (succeededJobCount === 0) {
    throw new Error(`Workflow run ${runId} completed without any succeeded job`);
  }
}

async function sleepOrTimeout(schedule: PollSchedule, timeoutMessage: string): Promise<void> {
  if (!Number.isFinite(schedule.interval) || schedule.interval <= 0) {
    throw new Error("Poll interval must be a finite positive number of milliseconds");
  }
  const remainingMilliseconds = schedule.deadline - schedule.now();
  if (!Number.isFinite(remainingMilliseconds) || remainingMilliseconds <= 0) {
    throw new Error(timeoutMessage);
  }
  await waitForNextPoll(schedule.interval, remainingMilliseconds, schedule.sleep);
}

async function fetchLockedRun(
  repository: string,
  lockedRunId: number,
  criteria: DispatchedRunCriteria,
  requestOptions: GitHubRequestOptions,
): Promise<Record<string, unknown>> {
  const run = asObject(
    await githubJson(`/repos/${repository}/actions/runs/${lockedRunId}`, requestOptions),
  );
  if (!run || run.id !== lockedRunId) {
    throw new Error(`Malformed locked workflow run payload for run ${lockedRunId}`);
  }
  if (!matchesDispatchedRun(run, criteria, false)) {
    throw new Error(`Locked workflow run ${lockedRunId} no longer matches dispatch criteria`);
  }
  return run;
}

export async function pollDispatchedRun(options: PollDispatchedRunOptions): Promise<number> {
  const { repository, workflowIdentifier, criteria, requestOptions, schedule } = options;
  const effectiveCriteria: DispatchedRunCriteria = {
    ...criteria,
    expectedRepositoryFullName: criteria.expectedRepositoryFullName ?? repository,
    expectedWorkflowIdentifier: criteria.expectedWorkflowIdentifier ?? workflowIdentifier,
  };
  const listPath = buildWorkflowRunsPath(
    repository,
    workflowIdentifier,
    effectiveCriteria.dispatchReference,
  );
  let lockedRunId: number | null = null;
  while (true) {
    let activeRun: Record<string, unknown> | null = null;
    if (lockedRunId === null) {
      const result = await paginateRestArray<unknown>(listPath, {
        ...requestOptions,
        arrayKey: "workflow_runs",
        maxPages: MAX_PAGINATION_PAGES,
      });
      if (result.truncated) {
        throw new Error(
          `Workflow runs listing for ${workflowIdentifier} exceeded pagination limit`,
        );
      }
      const matches = result.items
        .map(asObject)
        .filter(
          (run): run is Record<string, unknown> =>
            run !== null && matchesDispatchedRun(run, effectiveCriteria, true),
        );
      if (matches.length > 1) {
        throw new Error(`Ambiguous workflow runs matched "${effectiveCriteria.expectedTitle}"`);
      }
      if (matches.length === 1) {
        activeRun = matches[0]!;
        lockedRunId = parsePositiveRunId(activeRun.id, "matched workflow run ID");
      }
    } else {
      activeRun = await fetchLockedRun(repository, lockedRunId, effectiveCriteria, requestOptions);
    }

    if (activeRun !== null && lockedRunId !== null) {
      const status =
        typeof activeRun.status === "string" ? activeRun.status.trim().toLowerCase() : "";
      const conclusion =
        typeof activeRun.conclusion === "string" ? activeRun.conclusion.trim().toLowerCase() : null;
      if (status === "completed") {
        if (conclusion !== "success") {
          throw new Error(`Workflow run ${lockedRunId} failed (${conclusion ?? "null"})`);
        }
        await verifyCompletedRunJobs(repository, lockedRunId, requestOptions);
        return lockedRunId;
      }
    }

    await sleepOrTimeout(
      schedule,
      `Timed out waiting for workflow run "${effectiveCriteria.expectedTitle}"`,
    );
  }
}
