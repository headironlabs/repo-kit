import type { RepoKitConfig } from "../config.ts";
import {
  assertApprovalIntentMatches,
  dismissBotReview,
  dismissStaleBotReviews,
  readApprovalIntentFile,
  withInstallationToken,
  writeApprovalIntentFile,
  type ApprovalIntentReceipt,
} from "./approval-intent.ts";
import {
  findFreshBotApproval,
  findStaleBotApprovals,
  parsePullRequestNumber,
  submitAndRevalidateApproval,
  validateWorkflowContext,
  type ApprovalMode,
  type LiveBotApproval,
  type LivePullRequestState,
} from "./eligibility.ts";
import { asObject, githubJson, type GitHubRequestOptions } from "./github-client.ts";
import { fetchLatestBaseChangeAt } from "./github-snapshot.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";
import {
  deriveAppDisplayName,
  evaluateLivePullRequest,
  fetchPullRequestReviews,
  fetchPullRequestState,
  validateCorrelationId,
  type EvaluationHooks,
  type PullRequestStateWithMergeable,
} from "./pull-request-evaluator.ts";
import { toSafeErrorMessage } from "./secret-redaction.ts";

export {
  deriveAppDisplayName,
  fetchPullRequestReviews,
  fetchPullRequestState,
  findFreshBotApproval,
  validateCorrelationId,
  validateWorkflowContext,
  type LiveBotApproval,
  type PullRequestStateWithMergeable,
};

export interface WorkflowRunnerOptions {
  readonly config: Readonly<RepoKitConfig>;
  readonly mode: ApprovalMode;
  readonly pullRequestNumber: number;
  readonly confirmedHead?: string;
  readonly correlationId?: string;
  readonly admitExecutor?: boolean;
  readonly actorId?: number | string;
  readonly repositoryRoot?: string;
  readonly intentFilePath?: string;
  readonly withdrawBotApprovals?: boolean;
  readonly hooks?: EvaluationHooks;
  readonly clientId?: string;
  readonly privateKey?: string;
  readonly readToken?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetchImplementation?: typeof fetch;
  readonly apiBaseUrl?: string;
  readonly now?: () => number;
}

export interface WorkflowRunnerResult {
  readonly mode: ApprovalMode;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly selectedProvider: "codex" | "cubic" | null;
  readonly reviewId?: number;
  readonly verifiedExistingApproval: boolean;
  readonly intent?: ApprovalIntentReceipt;
  readonly dismissedReviewIds?: readonly number[];
}

const VALID_APPROVAL_MODES = new Set<ApprovalMode>(["verify", "intent", "approve", "invalidate"]);

function resolveRepositoryRoot(
  explicitRoot: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return (
    explicitRoot?.trim() ||
    env.REPO_KIT_WORKSPACE_ROOT?.trim() ||
    env.GITHUB_WORKSPACE?.trim() ||
    undefined
  );
}

function installationContext(
  options: WorkflowRunnerOptions,
  environment: Readonly<Record<string, string | undefined>>,
  readToken: string | undefined,
) {
  return {
    identity: options.config.identity,
    environment,
    readToken,
    clientId: options.clientId,
    privateKey: options.privateKey,
    fetchImplementation: options.fetchImplementation,
    apiBaseUrl: options.apiBaseUrl,
    now: options.now,
  };
}

async function approveAndRevalidate(
  options: WorkflowRunnerOptions,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  provider: "codex" | "cubic" | null,
  correlationId: string | undefined,
  admitExecutor: boolean,
  repositoryRoot: string | undefined,
  readOptions: GitHubRequestOptions,
  writeOptions: GitHubRequestOptions,
  secrets: readonly (string | undefined)[],
): Promise<number> {
  const repository = options.config.identity.repository;
  const botLogin = options.config.identity.app!.botLogin;
  const displayName = deriveAppDisplayName(options.config);
  const correlationTag = correlationId ? ` [${correlationId}]` : "";
  const reviewBody = `${displayName} approved PR #${pullRequestNumber} at ${pullRequest.headSha} (${provider ?? "verified"})${correlationTag}.`;
  const dismissApproval = (reviewId: number, message: string) =>
    dismissBotReview(repository, pullRequestNumber, reviewId, message, writeOptions, secrets);

  const { reviewId } = await submitAndRevalidateApproval(
    {
      pullRequestNumber,
      headSha: pullRequest.headSha,
      baseRef: pullRequest.baseRef,
      headRefName: pullRequest.headRefName,
      headRepositoryFullName: repository,
    },
    {
      createApproval: async () => {
        const response = asObject(
          await githubJson(`/repos/${repository}/pulls/${pullRequestNumber}/reviews`, {
            ...writeOptions,
            method: "POST",
            body: { commit_id: pullRequest.headSha, event: "APPROVE", body: reviewBody },
          }),
        );
        return {
          id: typeof response?.id === "number" ? response.id : 0,
          commitId: typeof response?.commit_id === "string" ? response.commit_id : null,
        };
      },
      fetchLivePullRequest: () =>
        fetchPullRequestState(repository, pullRequestNumber, writeOptions, options.config.identity),
      dismissApproval,
    },
    displayName,
  );

  try {
    const live = await fetchPullRequestState(
      repository,
      pullRequestNumber,
      readOptions,
      options.config.identity,
    );
    if (
      live.headSha !== pullRequest.headSha ||
      live.baseRef !== pullRequest.baseRef ||
      live.headRefName !== pullRequest.headRefName ||
      live.headRepositoryFullName !== repository ||
      live.draft
    ) {
      throw new Error(`pull request state drifted after approval on ${pullRequest.headSha}`);
    }
    let latestBaseChangeAt: string | null;
    if (live.state === "OPEN") {
      const post = await evaluateLivePullRequest(
        options.config,
        "verify",
        pullRequestNumber,
        live,
        pullRequest.headSha,
        admitExecutor,
        readOptions,
        repositoryRoot,
        options.hooks,
      );
      if (!post.outcome.eligible) {
        throw new Error(`post-approval snapshot ineligible: ${post.outcome.reasons.join("; ")}`);
      }
      latestBaseChangeAt = post.latestBaseChangeAt;
    } else if (live.state === "CLOSED" && live.merged === true) {
      latestBaseChangeAt = await fetchLatestBaseChangeAt(
        repository,
        pullRequestNumber,
        readOptions,
      );
    } else {
      throw new Error(`unexpected post-approval state "${live.state}" (merged=${live.merged})`);
    }
    const reviews = await fetchPullRequestReviews(repository, pullRequestNumber, readOptions);
    const liveApproval = findFreshBotApproval(
      reviews,
      botLogin,
      pullRequest.headSha,
      latestBaseChangeAt,
    );
    if (liveApproval?.id !== reviewId) {
      throw new Error(
        `live approving review from ${botLogin} does not match submitted review ${reviewId}`,
      );
    }
  } catch (error) {
    const detail = toSafeErrorMessage(error, "post-approval validation failed", secrets);
    try {
      const dismissed = await dismissApproval(
        reviewId,
        `Post-approval revalidation failed: ${detail}`,
      );
      if (dismissed.state?.toUpperCase() !== "DISMISSED") {
        throw new Error(`unexpected dismissal state "${dismissed.state ?? "null"}"`);
      }
    } catch (dismissError) {
      const dismissDetail = toSafeErrorMessage(dismissError, "unknown", secrets);
      throw new Error(`${detail}; dismiss failed: ${dismissDetail}`);
    }
    throw new Error(`${detail}; dismissed review ${reviewId}`);
  }
  return reviewId;
}

async function executeInvalidateWorkflow(
  options: WorkflowRunnerOptions,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  correlationId: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  readOptions: GitHubRequestOptions,
): Promise<WorkflowRunnerResult> {
  const baseResult = {
    mode: "invalidate" as const,
    pullRequestNumber,
    headSha: pullRequest.headSha,
    selectedProvider: null,
    verifiedExistingApproval: false,
  };
  if (options.withdrawBotApprovals === false) return { ...baseResult, dismissedReviewIds: [] };
  const repository = options.config.identity.repository;
  const botLogin = options.config.identity.app!.botLogin;
  const [reviews, latestBaseChangeAt] = await Promise.all([
    fetchPullRequestReviews(repository, pullRequestNumber, readOptions),
    fetchLatestBaseChangeAt(repository, pullRequestNumber, readOptions),
  ]);
  const stale = findStaleBotApprovals(reviews, botLogin, pullRequest.headSha, latestBaseChangeAt);
  if (stale.length === 0) return { ...baseResult, dismissedReviewIds: [] };
  const assertHeadStable = async (requestOptions: GitHubRequestOptions): Promise<void> => {
    const live = await fetchPullRequestState(
      repository,
      pullRequestNumber,
      requestOptions,
      options.config.identity,
    );
    if (live.headSha !== pullRequest.headSha || live.baseRef !== pullRequest.baseRef) {
      throw new Error(
        `PR #${pullRequestNumber} changed during invalidation (expected ${pullRequest.headSha} on ${pullRequest.baseRef}, found ${live.headSha} on ${live.baseRef})`,
      );
    }
  };
  await assertHeadStable(readOptions);
  const displayName = deriveAppDisplayName(options.config);
  const correlationTag = correlationId ? ` [${correlationId}]` : "";
  const dismissedReviewIds = await withInstallationToken(
    installationContext(options, environment, readOptions.token),
    "invalidation workflow failed",
    async (writeOptions, secrets) => {
      await assertHeadStable(writeOptions);
      return {
        value: await dismissStaleBotReviews(
          repository,
          pullRequestNumber,
          pullRequest.headSha,
          displayName,
          correlationTag,
          stale,
          writeOptions,
          secrets,
        ),
      };
    },
  );
  return { ...baseResult, dismissedReviewIds };
}

async function completeEligibleWorkflow(
  options: WorkflowRunnerOptions,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  selectedProvider: "codex" | "cubic" | null,
  latestBaseChangeAt: string | null,
  correlationId: string | undefined,
  admitExecutor: boolean,
  repositoryRoot: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  readOptions: GitHubRequestOptions,
): Promise<WorkflowRunnerResult> {
  if (options.mode === "intent") {
    const intent: ApprovalIntentReceipt = {
      prNumber: pullRequestNumber,
      headSha: pullRequest.headSha,
      evaluatedAt: new Date((options.now ?? Date.now)()).toISOString(),
      admitExecutor,
    };
    if (options.intentFilePath !== undefined)
      writeApprovalIntentFile(options.intentFilePath, intent);
    return {
      mode: "intent",
      pullRequestNumber,
      headSha: pullRequest.headSha,
      selectedProvider,
      verifiedExistingApproval: false,
      intent,
    };
  }
  const repository = options.config.identity.repository;
  const botLogin = options.config.identity.app!.botLogin;
  if (options.mode === "verify") {
    const reviews = await fetchPullRequestReviews(repository, pullRequestNumber, readOptions);
    const existing = findFreshBotApproval(
      reviews,
      botLogin,
      pullRequest.headSha,
      latestBaseChangeAt,
    );
    if (!existing) {
      throw new Error(`Missing fresh approving review from ${botLogin} on ${pullRequest.headSha}`);
    }
    return {
      mode: "verify",
      pullRequestNumber,
      headSha: pullRequest.headSha,
      selectedProvider,
      reviewId: existing.id,
      verifiedExistingApproval: true,
    };
  }
  const reviewId = await withInstallationToken(
    installationContext(options, environment, readOptions.token),
    "approval workflow failed",
    async (writeOptions, secrets) => {
      const id = await approveAndRevalidate(
        options,
        pullRequestNumber,
        pullRequest,
        selectedProvider,
        correlationId,
        admitExecutor,
        repositoryRoot,
        readOptions,
        writeOptions,
        secrets,
      );
      return { value: id, submittedReviewId: id };
    },
  );
  return {
    mode: "approve",
    pullRequestNumber,
    headSha: pullRequest.headSha,
    selectedProvider,
    reviewId,
    verifiedExistingApproval: false,
  };
}

export async function runReviewApprovalWorkflow(
  options: WorkflowRunnerOptions,
): Promise<WorkflowRunnerResult> {
  if (!VALID_APPROVAL_MODES.has(options.mode)) {
    throw new Error(`Unsupported review-approval mode: ${String(options.mode)}`);
  }
  const pullRequestNumber = parsePullRequestNumber(String(options.pullRequestNumber));
  const correlationId =
    options.correlationId !== undefined ? validateCorrelationId(options.correlationId) : undefined;
  const appConfig = options.config.identity.app;
  if (!appConfig || !options.config.reviewApproval) {
    throw new Error("Configuration requires identity.app and reviewApproval policy");
  }
  if (options.mode === "approve" && !options.confirmedHead) {
    throw new Error("Approve mode requires an explicit confirmedHead SHA");
  }
  const environment = options.environment ?? process.env;
  validateWorkflowContext(options.config, environment, options.actorId);
  const repositoryRoot = resolveRepositoryRoot(options.repositoryRoot, environment);
  const admitExecutor = options.admitExecutor === true;
  if (
    options.mode !== "invalidate" &&
    !admitExecutor &&
    !options.hooks?.replaceBuiltInExecutorFreeze &&
    options.config.reviewApproval.executorFreeze.mode === "entrypoint-closure" &&
    !repositoryRoot
  ) {
    throw new Error(
      'executorFreeze.mode "entrypoint-closure" requires an explicit repositoryRoot (REPO_KIT_WORKSPACE_ROOT or GITHUB_WORKSPACE)',
    );
  }
  const readToken =
    options.readToken !== undefined
      ? options.readToken.trim()
      : environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || "";
  if (!readToken)
    throw new Error("Read-capable GitHub token is required for eligibility snapshots");
  const readOptions: GitHubRequestOptions = {
    token: readToken,
    fetchImpl: options.fetchImplementation,
    apiBaseUrl: options.apiBaseUrl,
  };
  const readSecrets = [
    readToken,
    options.clientId ?? (appConfig.clientIdEnv ? environment[appConfig.clientIdEnv] : undefined),
    options.privateKey ??
      (appConfig.privateKeyEnv ? environment[appConfig.privateKeyEnv] : undefined),
  ];
  try {
    if (options.mode === "approve" && options.intentFilePath !== undefined) {
      assertApprovalIntentMatches(readApprovalIntentFile(options.intentFilePath), {
        pullRequestNumber,
        headSha: options.confirmedHead!,
        admitExecutor,
        now: options.now,
      });
    }
    const pullRequest = await fetchPullRequestState(
      options.config.identity.repository,
      pullRequestNumber,
      readOptions,
      options.config.identity,
    );
    if (!HEX_COMMIT_SHA_PATTERN.test(pullRequest.headSha)) {
      throw new Error(`Invalid pull request head SHA: ${pullRequest.headSha}`);
    }
    if (options.mode === "invalidate") {
      return await executeInvalidateWorkflow(
        options,
        pullRequestNumber,
        pullRequest,
        correlationId,
        environment,
        readOptions,
      );
    }
    const confirmedHead =
      options.mode === "approve"
        ? options.confirmedHead
        : (options.confirmedHead ?? pullRequest.headSha);
    const evaluation = await evaluateLivePullRequest(
      options.config,
      options.mode,
      pullRequestNumber,
      pullRequest,
      confirmedHead,
      admitExecutor,
      readOptions,
      repositoryRoot,
      options.hooks,
    );
    if (!evaluation.outcome.eligible) {
      throw new Error(
        `PR #${pullRequestNumber} is ineligible: ${evaluation.outcome.reasons.join("; ")}`,
      );
    }
    return await completeEligibleWorkflow(
      options,
      pullRequestNumber,
      pullRequest,
      evaluation.outcome.selectedProvider,
      evaluation.latestBaseChangeAt,
      correlationId,
      admitExecutor,
      repositoryRoot,
      environment,
      readOptions,
    );
  } catch (error) {
    throw new Error(toSafeErrorMessage(error, "review-approval workflow failed", readSecrets));
  }
}
