import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { RepoKitConfig } from "../config.ts";
import {
  evaluateRequiredChecks,
  parsePullRequestNumber,
  type ApprovalMode,
} from "./eligibility.ts";
import {
  asObject,
  fetchBranchPolicy,
  githubJson,
  githubRequest,
  type GitHubRequestOptions,
} from "./github-client.ts";
import { fetchAllCheckRuns, fetchAllWorkflowRuns, fetchReviewThreads } from "./github-snapshot.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";
import {
  deriveAppDisplayName,
  fetchPullRequestReviews,
  fetchPullRequestState,
  findFreshBotApproval,
  validateCorrelationId,
  type PullRequestStateWithMergeable,
} from "./workflow-runner.ts";

export interface ApprovePullRequestArgs {
  readonly pullRequestNumber: number;
  readonly correlationId?: string;
  readonly timeoutSeconds: number;
  readonly intervalSeconds: number;
}
export interface ApprovePullRequestOptions {
  readonly pullRequestNumber: number;
  readonly correlationId?: string;
  readonly timeoutSeconds?: number;
  readonly intervalSeconds?: number;
  readonly token?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetchImplementation?: typeof fetch;
  readonly apiBaseUrl?: string;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly generateCorrelationId?: () => string;
}
export interface ApprovePullRequestResult {
  readonly mode: ApprovalMode;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly correlationId: string;
  readonly workflowRunId: number;
  readonly reviewId: number;
}
interface PollSchedule {
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly deadline: number;
  readonly interval: number;
}

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_INTERVAL_SECONDS = 5;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parsePositiveInteger(raw: string, label: string): number {
  const trimmed = raw.trim();
  const parsed = /^[1-9][0-9]*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${label} value: "${raw}"`);
  }
  return parsed;
}

export function parseApprovePullRequestArgs(argv: readonly string[]): ApprovePullRequestArgs {
  let pullRequestNumber: number | undefined;
  let correlationId: string | undefined;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`Unexpected positional argument: "${flag}"`);
    if (seen.has(flag)) throw new Error(`Duplicate flag: "${flag}"`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--"))
      throw new Error(`Missing value for "${flag}"`);
    index += 1;
    seen.add(flag);
    if (flag === "--pr") pullRequestNumber = parsePullRequestNumber(value);
    else if (flag === "--correlation-id") correlationId = validateCorrelationId(value);
    else if (flag === "--timeout-seconds") timeoutSeconds = parsePositiveInteger(value, flag);
    else if (flag === "--interval-seconds") intervalSeconds = parsePositiveInteger(value, flag);
    else throw new Error(`Unknown flag: "${flag}"`);
  }
  if (pullRequestNumber === undefined) throw new Error("Missing required flag --pr <number>");
  if (intervalSeconds > timeoutSeconds)
    throw new Error("--interval-seconds exceeds --timeout-seconds");
  return {
    pullRequestNumber,
    ...(correlationId !== undefined ? { correlationId } : {}),
    timeoutSeconds,
    intervalSeconds,
  };
}

export function resolveWorkflowIdentifier(workflowFile: string): string {
  const trimmed = workflowFile.trim();
  if (/^[1-9][0-9]*$/.test(trimmed)) return trimmed;
  const candidate = trimmed.startsWith(".github/workflows/")
    ? trimmed.slice(".github/workflows/".length)
    : trimmed;
  if (
    !candidate ||
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate === "." ||
    candidate === ".." ||
    !/\.ya?ml$/i.test(candidate)
  ) {
    throw new Error(`Invalid workflow identifier: "${workflowFile}"`);
  }
  return candidate;
}

export function resolveGitHubCliToken(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const fromEnv = environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  let output: string;
  try {
    output = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error("Failed to resolve GitHub CLI token via environment or gh command");
  }
  if (!output) throw new Error("Resolved GitHub CLI token is empty");
  return output;
}

async function waitForMergeable(
  repo: string,
  prNumber: number,
  opts: GitHubRequestOptions,
  schedule: PollSchedule,
): Promise<PullRequestStateWithMergeable> {
  while (true) {
    const pr = await fetchPullRequestState(repo, prNumber, opts);
    if (pr.state !== "OPEN" || pr.merged) throw new Error(`PR #${prNumber} must be open`);
    if (pr.draft) throw new Error(`PR #${prNumber} must not be a draft`);
    if (pr.mergeable === false) throw new Error(`PR #${prNumber} is conflicting`);
    if (pr.mergeable === true) return pr;
    if (schedule.now() + schedule.interval > schedule.deadline) {
      throw new Error(`Timed out waiting for mergeable status on PR #${prNumber}`);
    }
    await schedule.sleep(schedule.interval);
  }
}

async function verifyReadyAndLoadReviews(
  config: Readonly<RepoKitConfig>,
  prNumber: number,
  pr: PullRequestStateWithMergeable,
  opts: GitHubRequestOptions,
): Promise<unknown[]> {
  const repo = config.identity.repository;
  const [branch, threads, checkRuns, workflowRuns, reviews] = await Promise.all([
    fetchBranchPolicy(repo, pr.baseRef, opts),
    fetchReviewThreads(repo, prNumber, opts),
    fetchAllCheckRuns(repo, pr.headSha, opts),
    fetchAllWorkflowRuns(repo, pr.headSha, opts),
    fetchPullRequestReviews(repo, prNumber, opts),
  ]);
  if (threads.unresolvedCount > 0) {
    throw new Error(`PR #${prNumber} has ${threads.unresolvedCount} unresolved review thread(s)`);
  }
  const checkReasons = evaluateRequiredChecks(config, {
    mode: "verify",
    pullRequestNumber: prNumber,
    state: pr.state,
    draft: pr.draft,
    baseRef: pr.baseRef,
    headRefName: pr.headRefName,
    headRepositoryFullName: pr.headRepositoryFullName,
    headSha: pr.headSha,
    requiredChecks: branch.requiredChecks,
    dismissStaleReviewsOnPush: branch.dismissStaleReviewsOnPush,
    executorChange: {
      policy: config.reviewApproval!.executorFreeze,
      admitExecutor: false,
      baseRef: pr.baseRef,
      changedPaths: [],
      changedPathsTruncated: false,
      packageJson: {
        changed: false,
        baseContent: null,
        headContent: null,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
    },
    checkRuns,
    workflowRuns,
    providerEvidence: {},
    latestBaseChangeAt: null,
    unresolvedThreads: threads.unresolvedCount,
    reviewThreads: threads.threads,
  });
  if (checkReasons.length > 0)
    throw new Error(`Required checks failed: ${checkReasons.join("; ")}`);
  return reviews;
}

async function pollDispatchedRun(
  repo: string,
  workflowIdentifier: string,
  expectedTitle: string,
  correlationId: string,
  headSha: string,
  startedAt: number,
  opts: GitHubRequestOptions,
  schedule: PollSchedule,
): Promise<number> {
  const path = `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowIdentifier)}/runs?event=workflow_dispatch&per_page=50`;
  const marker = `[${correlationId}]`;
  while (true) {
    const payload = asObject(await githubJson(path, opts));
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : null;
    if (!runs) throw new Error(`Malformed workflow runs response for ${workflowIdentifier}`);
    const matches = runs.map(asObject).filter((run): run is Record<string, unknown> => {
      if (!run || typeof run.display_title !== "string") return false;
      const createdAt = typeof run.created_at === "string" ? Date.parse(run.created_at) : NaN;
      const recent = !Number.isFinite(createdAt) || createdAt >= startedAt - 60_000;
      const titleOk =
        run.display_title === expectedTitle ||
        (run.display_title.includes(marker) && run.head_sha === headSha);
      return recent && titleOk;
    });
    if (matches.length > 1) throw new Error(`Ambiguous workflow runs matched ${marker}`);
    if (matches.length === 1) {
      const matched = matches[0]!;
      const runId = typeof matched.id === "number" ? matched.id : 0;
      const status = typeof matched.status === "string" ? matched.status.toLowerCase() : "";
      const conclusion =
        typeof matched.conclusion === "string" ? matched.conclusion.toLowerCase() : null;
      if (!Number.isSafeInteger(runId) || runId <= 0)
        throw new Error(`Malformed run ID for ${marker}`);
      if (status === "completed") {
        if (conclusion !== "success")
          throw new Error(`Workflow run ${runId} failed (${conclusion ?? "null"})`);
        return runId;
      }
    }
    if (schedule.now() + schedule.interval > schedule.deadline) {
      throw new Error(`Timed out waiting for workflow run ${marker}`);
    }
    await schedule.sleep(schedule.interval);
  }
}

export async function runApprovePullRequest(
  config: Readonly<RepoKitConfig>,
  options: ApprovePullRequestOptions,
): Promise<ApprovePullRequestResult> {
  const appConfig = config.identity.app;
  const reviewConfig = config.reviewApproval;
  const workflowFile = reviewConfig?.workflowFile;
  if (!appConfig || !reviewConfig || !workflowFile) {
    throw new Error("Configuration requires identity.app, reviewApproval, and workflowFile");
  }
  if (reviewConfig.executorFreeze.mode === "entrypoint-closure") {
    throw new Error(
      'executorFreeze.mode "entrypoint-closure" requires transitive closure validation',
    );
  }
  const prNumber = parsePullRequestNumber(String(options.pullRequestNumber));
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const intervalSeconds = options.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS;
  if (
    !Number.isSafeInteger(timeoutSeconds) ||
    timeoutSeconds <= 0 ||
    !Number.isSafeInteger(intervalSeconds) ||
    intervalSeconds <= 0 ||
    intervalSeconds > timeoutSeconds
  ) {
    throw new Error("Invalid timeoutSeconds or intervalSeconds configuration");
  }
  const correlationId = validateCorrelationId(
    options.correlationId ?? options.generateCorrelationId?.() ?? randomBytes(6).toString("hex"),
  );
  const token =
    options.token !== undefined ? options.token.trim() : resolveGitHubCliToken(options.environment);
  if (!token) throw new Error("GitHub API token must be non-empty");
  const now = options.now ?? Date.now;
  const schedule: PollSchedule = {
    now,
    sleep: options.sleep ?? defaultSleep,
    deadline: now() + timeoutSeconds * 1000,
    interval: intervalSeconds * 1000,
  };
  const repo = config.identity.repository;
  const opts: GitHubRequestOptions = {
    token,
    fetchImpl: options.fetchImplementation,
    apiBaseUrl: options.apiBaseUrl,
  };
  const pr = await waitForMergeable(repo, prNumber, opts, schedule);
  if (!HEX_COMMIT_SHA_PATTERN.test(pr.headSha)) throw new Error(`Invalid head SHA: ${pr.headSha}`);
  const initialReviews = await verifyReadyAndLoadReviews(config, prNumber, pr, opts);
  const mode: ApprovalMode = findFreshBotApproval(initialReviews, appConfig.botLogin, pr.headSha)
    ? "verify"
    : "approve";
  const workflowIdentifier = resolveWorkflowIdentifier(workflowFile);
  const startedAt = now();
  await githubRequest(
    `/repos/${repo}/actions/workflows/${encodeURIComponent(workflowIdentifier)}/dispatches`,
    {
      ...opts,
      method: "POST",
      body: {
        ref: reviewConfig.controlBranch ?? pr.baseRef,
        inputs: {
          mode,
          pull_request: String(prNumber),
          confirmed_head: pr.headSha,
          correlation_id: correlationId,
        },
      },
    },
  );
  const title = `${deriveAppDisplayName(config)} ${mode} PR #${prNumber} [${correlationId}]`;
  const workflowRunId = await pollDispatchedRun(
    repo,
    workflowIdentifier,
    title,
    correlationId,
    pr.headSha,
    startedAt,
    opts,
    schedule,
  );
  const [finalPr, finalReviews] = await Promise.all([
    fetchPullRequestState(repo, prNumber, opts),
    fetchPullRequestReviews(repo, prNumber, opts),
  ]);
  if (finalPr.headSha !== pr.headSha) {
    throw new Error(`PR #${prNumber} head drifted from ${pr.headSha} to ${finalPr.headSha}`);
  }
  const approval = findFreshBotApproval(finalReviews, appConfig.botLogin, pr.headSha);
  if (!approval) {
    throw new Error(`Missing live APPROVED review from ${appConfig.botLogin} on ${pr.headSha}`);
  }
  return {
    mode,
    pullRequestNumber: prNumber,
    headSha: pr.headSha,
    correlationId,
    workflowRunId,
    reviewId: approval.id,
  };
}
