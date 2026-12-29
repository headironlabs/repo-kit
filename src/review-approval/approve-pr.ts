import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { RepoKitConfig } from "../config.ts";
import { parsePullRequestNumber, type ApprovalMode } from "./eligibility.ts";
import { githubRequest, type GitHubRequestOptions } from "./github-client.ts";
import { fetchLatestBaseChangeAt } from "./github-snapshot.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";
import {
  deriveAppDisplayName,
  evaluateLivePullRequest,
  fetchPullRequestReviews,
  fetchPullRequestState,
  findFreshBotApproval,
  validateCorrelationId,
  type PullRequestStateWithMergeable,
} from "./pull-request-evaluator.ts";
import { toSafeErrorMessage } from "./secret-redaction.ts";
import {
  pollDispatchedRun,
  resolveWorkflowIdentifier,
  snapshotExistingWorkflowRunIds,
  waitForNextPoll,
  type PollSchedule,
} from "./workflow-dispatch.ts";

export { resolveWorkflowIdentifier, waitForNextPoll };

export interface ApprovePullRequestArgs {
  readonly pullRequestNumber: number;
  readonly correlationId?: string;
  readonly head?: string;
  readonly admitExecutor: boolean;
  readonly timeoutSeconds: number;
  readonly intervalSeconds: number;
}

export interface ApprovePullRequestOptions {
  readonly pullRequestNumber: number;
  readonly correlationId?: string;
  readonly head?: string;
  readonly admitExecutor?: boolean;
  readonly repositoryRoot?: string;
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

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_INTERVAL_SECONDS = 5;
const TOKEN_CONTROL_OR_WHITESPACE_PATTERN = /[\s\x00-\x1f\x7f]/;
const TOKEN_COMMAND_TIMEOUT_MILLISECONDS = 10_000;

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

function parsePositiveInteger(rawValue: string, label: string): number {
  const trimmed = rawValue.trim();
  const parsed = /^[1-9][0-9]*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${label} value: "${rawValue}"`);
  }
  return parsed;
}

function validateHeadSha(rawHead: string): string {
  const trimmed = rawHead.trim();
  if (!HEX_COMMIT_SHA_PATTERN.test(trimmed)) {
    throw new Error(`Invalid --head commit SHA: "${rawHead}"`);
  }
  return trimmed;
}

export function parseApprovePullRequestArgs(argv: readonly string[]): ApprovePullRequestArgs {
  let pullRequestNumber: number | undefined;
  let correlationId: string | undefined;
  let head: string | undefined;
  let admitExecutor = false;
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  const seenFlags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (!flag.startsWith("--")) throw new Error(`Unexpected positional argument: "${flag}"`);
    if (seenFlags.has(flag)) throw new Error(`Duplicate flag: "${flag}"`);
    seenFlags.add(flag);
    if (flag === "--admit-executor") {
      admitExecutor = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for "${flag}"`);
    }
    index += 1;
    if (flag === "--pr") pullRequestNumber = parsePullRequestNumber(value);
    else if (flag === "--correlation-id") correlationId = validateCorrelationId(value);
    else if (flag === "--head") head = validateHeadSha(value);
    else if (flag === "--timeout-seconds") timeoutSeconds = parsePositiveInteger(value, flag);
    else if (flag === "--interval-seconds") intervalSeconds = parsePositiveInteger(value, flag);
    else throw new Error(`Unknown flag: "${flag}"`);
  }
  if (pullRequestNumber === undefined) throw new Error("Missing required flag --pr <number>");
  if (intervalSeconds > timeoutSeconds) {
    throw new Error("--interval-seconds exceeds --timeout-seconds");
  }
  return {
    pullRequestNumber,
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(head !== undefined ? { head } : {}),
    admitExecutor,
    timeoutSeconds,
    intervalSeconds,
  };
}

function validateToken(
  rawToken: string,
  source: string,
  allowSingleTrailingNewline: boolean,
): string {
  const normalized = allowSingleTrailingNewline ? rawToken.replace(/\r?\n$/, "") : rawToken;
  if (!normalized) throw new Error(`Resolved GitHub token from ${source} is empty`);
  if (TOKEN_CONTROL_OR_WHITESPACE_PATTERN.test(normalized)) {
    throw new Error(
      `Resolved GitHub token from ${source} contains invalid whitespace or control characters`,
    );
  }
  return normalized;
}

export function resolveGitHubCliToken(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (environment.GH_TOKEN !== undefined && environment.GH_TOKEN !== "") {
    return validateToken(environment.GH_TOKEN, "GH_TOKEN", false);
  }
  if (environment.GITHUB_TOKEN !== undefined && environment.GITHUB_TOKEN !== "") {
    return validateToken(environment.GITHUB_TOKEN, "GITHUB_TOKEN", false);
  }
  let output: string;
  try {
    output = execFileSync("gh", ["auth", "token"], {
      env: environment,
      timeout: TOKEN_COMMAND_TIMEOUT_MILLISECONDS,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error("Failed to resolve GitHub CLI token via gh auth token");
  }
  return validateToken(output, "gh auth token", true);
}

function resolveRepositoryRoot(
  explicitRoot: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return (
    explicitRoot?.trim() ||
    environment.REPO_KIT_WORKSPACE_ROOT?.trim() ||
    environment.GITHUB_WORKSPACE?.trim() ||
    undefined
  );
}

function assertRemainingBudget(schedule: PollSchedule, timeoutMessage: string): number {
  const remainingMilliseconds = schedule.deadline - schedule.now();
  if (!Number.isFinite(remainingMilliseconds) || remainingMilliseconds <= 0) {
    throw new Error(timeoutMessage);
  }
  return remainingMilliseconds;
}

async function waitForMergeable(
  config: Readonly<RepoKitConfig>,
  pullRequestNumber: number,
  expectedHead: string | undefined,
  requestOptions: GitHubRequestOptions,
  schedule: PollSchedule,
): Promise<PullRequestStateWithMergeable> {
  const repository = config.identity.repository;
  while (true) {
    const pullRequest = await fetchPullRequestState(
      repository,
      pullRequestNumber,
      requestOptions,
      config.identity,
    );
    if (pullRequest.state !== "OPEN" || pullRequest.merged) {
      throw new Error(`PR #${pullRequestNumber} must be open`);
    }
    if (pullRequest.draft) throw new Error(`PR #${pullRequestNumber} must not be a draft`);
    if (pullRequest.headRepositoryFullName !== repository) {
      throw new Error(
        `PR #${pullRequestNumber} head repository "${pullRequest.headRepositoryFullName ?? "unknown"}" does not match "${repository}"`,
      );
    }
    if (!HEX_COMMIT_SHA_PATTERN.test(pullRequest.headSha)) {
      throw new Error(`Invalid head SHA: ${pullRequest.headSha}`);
    }
    if (expectedHead !== undefined && pullRequest.headSha !== expectedHead) {
      throw new Error(
        `PR #${pullRequestNumber} head SHA ${pullRequest.headSha} does not match expected --head ${expectedHead}`,
      );
    }
    if (pullRequest.mergeable === false) throw new Error(`PR #${pullRequestNumber} is conflicting`);
    if (pullRequest.mergeable === true) return pullRequest;
    const remainingMilliseconds = assertRemainingBudget(
      schedule,
      `Timed out waiting for mergeable status on PR #${pullRequestNumber}`,
    );
    await waitForNextPoll(schedule.interval, remainingMilliseconds, schedule.sleep);
  }
}

async function verifyTerminalPullRequest(
  config: Readonly<RepoKitConfig>,
  pullRequestNumber: number,
  initialPullRequest: PullRequestStateWithMergeable,
  admitExecutor: boolean,
  repositoryRoot: string | undefined,
  requestOptions: GitHubRequestOptions,
): Promise<number> {
  const repository = config.identity.repository;
  const botLogin = config.identity.app!.botLogin;
  const [finalPullRequest, finalReviews] = await Promise.all([
    fetchPullRequestState(repository, pullRequestNumber, requestOptions, config.identity),
    fetchPullRequestReviews(repository, pullRequestNumber, requestOptions),
  ]);
  if (finalPullRequest.headSha !== initialPullRequest.headSha) {
    throw new Error(
      `PR #${pullRequestNumber} head drifted from ${initialPullRequest.headSha} to ${finalPullRequest.headSha}`,
    );
  }
  if (
    finalPullRequest.baseRef !== initialPullRequest.baseRef ||
    finalPullRequest.headRefName !== initialPullRequest.headRefName ||
    finalPullRequest.headRepositoryFullName !== initialPullRequest.headRepositoryFullName
  ) {
    throw new Error(`PR #${pullRequestNumber} branch or repository metadata drifted`);
  }
  if (finalPullRequest.draft) {
    throw new Error(`PR #${pullRequestNumber} became a draft before completion`);
  }
  const isOpen = finalPullRequest.state === "OPEN";
  const isClosedMerged = finalPullRequest.state === "CLOSED" && finalPullRequest.merged === true;
  if (!isOpen && !isClosedMerged) {
    throw new Error(
      `PR #${pullRequestNumber} ended in invalid state "${finalPullRequest.state}" (merged=${String(finalPullRequest.merged)})`,
    );
  }
  if (isOpen && finalPullRequest.mergeable === false) {
    throw new Error(`PR #${pullRequestNumber} became conflicting before completion`);
  }
  let latestBaseChangeAt: string | null;
  if (isOpen) {
    const terminalEvaluation = await evaluateLivePullRequest(
      config,
      "verify",
      pullRequestNumber,
      finalPullRequest,
      initialPullRequest.headSha,
      admitExecutor,
      requestOptions,
      repositoryRoot,
    );
    if (!terminalEvaluation.outcome.eligible) {
      throw new Error(
        `PR #${pullRequestNumber} terminal state is ineligible: ${terminalEvaluation.outcome.reasons.join("; ")}`,
      );
    }
    latestBaseChangeAt = terminalEvaluation.latestBaseChangeAt;
  } else {
    latestBaseChangeAt = await fetchLatestBaseChangeAt(
      repository,
      pullRequestNumber,
      requestOptions,
    );
  }
  const approval = findFreshBotApproval(
    finalReviews,
    botLogin,
    initialPullRequest.headSha,
    latestBaseChangeAt,
  );
  if (!approval) {
    throw new Error(
      `Missing live APPROVED review from ${botLogin} on ${initialPullRequest.headSha}`,
    );
  }
  return approval.id;
}

async function dispatchAndPollWorkflow(
  config: Readonly<RepoKitConfig>,
  pullRequestNumber: number,
  pullRequest: PullRequestStateWithMergeable,
  mode: ApprovalMode,
  correlationId: string,
  admitExecutor: boolean,
  requestOptions: GitHubRequestOptions,
  schedule: PollSchedule,
  now: () => number,
): Promise<number> {
  const repository = config.identity.repository;
  const workflowIdentifier = resolveWorkflowIdentifier(config.reviewApproval!.workflowFile!);
  const dispatchReference = config.reviewApproval!.controlBranch ?? pullRequest.baseRef;
  assertRemainingBudget(
    schedule,
    `Timed out before dispatching workflow for PR #${pullRequestNumber}`,
  );
  const existingRunIds = await snapshotExistingWorkflowRunIds(
    repository,
    workflowIdentifier,
    dispatchReference,
    requestOptions,
  );
  assertRemainingBudget(
    schedule,
    `Timed out before dispatching workflow for PR #${pullRequestNumber}`,
  );
  const startedAt = now();
  await githubRequest(
    `/repos/${repository}/actions/workflows/${encodeURIComponent(workflowIdentifier)}/dispatches`,
    {
      ...requestOptions,
      method: "POST",
      body: {
        ref: dispatchReference,
        inputs: {
          mode,
          pull_request: String(pullRequestNumber),
          confirmed_head: pullRequest.headSha,
          correlation_id: correlationId,
          ...(admitExecutor ? { admit_executor: "true" } : {}),
        },
      },
    },
  );
  const expectedTitle = `${deriveAppDisplayName(config)} ${mode} PR #${pullRequestNumber} [${correlationId}]`;
  return pollDispatchedRun({
    repository,
    workflowIdentifier,
    criteria: {
      expectedTitle,
      dispatchReference,
      operatorActorIds: new Set(config.identity.operatorActorIds),
      existingRunIds,
      startedAt,
      expectedRepositoryFullName: repository,
      expectedWorkflowIdentifier: workflowIdentifier,
    },
    requestOptions,
    schedule,
  });
}

export async function runApprovePullRequest(
  config: Readonly<RepoKitConfig>,
  options: ApprovePullRequestOptions,
): Promise<ApprovePullRequestResult> {
  const appConfig = config.identity.app;
  const reviewConfig = config.reviewApproval;
  if (!appConfig || !reviewConfig?.workflowFile) {
    throw new Error("Configuration requires identity.app, reviewApproval, and workflowFile");
  }
  const pullRequestNumber = parsePullRequestNumber(String(options.pullRequestNumber));
  const expectedHead = options.head !== undefined ? validateHeadSha(options.head) : undefined;
  const admitExecutor = options.admitExecutor === true;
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
  const environment = options.environment ?? process.env;
  const token =
    options.token !== undefined
      ? validateToken(options.token, "options.token", false)
      : resolveGitHubCliToken(environment);
  const secrets = [token, options.token, environment.GH_TOKEN, environment.GITHUB_TOKEN];
  const repositoryRoot = resolveRepositoryRoot(options.repositoryRoot, environment);
  const now = options.now ?? Date.now;
  const schedule: PollSchedule = {
    now,
    sleep: options.sleep ?? defaultSleep,
    deadline: now() + timeoutSeconds * 1000,
    interval: intervalSeconds * 1000,
  };
  const repository = config.identity.repository;
  const requestOptions: GitHubRequestOptions = {
    token,
    fetchImpl: options.fetchImplementation,
    apiBaseUrl: options.apiBaseUrl,
  };
  try {
    const pullRequest = await waitForMergeable(
      config,
      pullRequestNumber,
      expectedHead,
      requestOptions,
      schedule,
    );
    assertRemainingBudget(
      schedule,
      `Timed out before evaluating eligibility for PR #${pullRequestNumber}`,
    );
    const [precheckEvaluation, initialReviews] = await Promise.all([
      evaluateLivePullRequest(
        config,
        "approve",
        pullRequestNumber,
        pullRequest,
        pullRequest.headSha,
        admitExecutor,
        requestOptions,
        repositoryRoot,
      ),
      fetchPullRequestReviews(repository, pullRequestNumber, requestOptions),
    ]);
    if (!precheckEvaluation.outcome.eligible) {
      throw new Error(
        `PR #${pullRequestNumber} is ineligible: ${precheckEvaluation.outcome.reasons.join("; ")}`,
      );
    }
    const mode: ApprovalMode = findFreshBotApproval(
      initialReviews,
      appConfig.botLogin,
      pullRequest.headSha,
      precheckEvaluation.latestBaseChangeAt,
    )
      ? "verify"
      : "approve";
    const workflowRunId = await dispatchAndPollWorkflow(
      config,
      pullRequestNumber,
      pullRequest,
      mode,
      correlationId,
      admitExecutor,
      requestOptions,
      schedule,
      now,
    );
    const reviewId = await verifyTerminalPullRequest(
      config,
      pullRequestNumber,
      pullRequest,
      admitExecutor,
      repositoryRoot,
      requestOptions,
    );
    return {
      mode,
      pullRequestNumber,
      headSha: pullRequest.headSha,
      correlationId,
      workflowRunId,
      reviewId,
    };
  } catch (error) {
    throw new Error(toSafeErrorMessage(error, "Approve pull request failed", secrets));
  }
}
