import type { RepoKitConfig } from "../config.ts";
import { mintInstallationToken } from "./credentials.ts";
import {
  evaluateEligibility,
  parsePullRequestNumber,
  submitAndRevalidateApproval,
  type ApprovalMode,
  type EligibilityOutcome,
  type LivePullRequestState,
} from "./eligibility.ts";
import { evaluatePackageJsonPolicy } from "./executor-policy.ts";
import {
  asObject,
  fetchBranchPolicy,
  githubJson,
  paginateRestArray,
  type GitHubRequestOptions,
} from "./github-client.ts";
import {
  fetchAllCheckRuns,
  fetchAllWorkflowRuns,
  fetchChangedFilesAndPackageJsonDiff,
  fetchLatestBaseChangeAt,
  fetchProviderEvidence,
  fetchReviewThreads,
} from "./github-snapshot.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";

export interface LiveBotApproval {
  readonly id: number;
  readonly commitId: string;
}
export interface WorkflowRunnerOptions {
  readonly config: Readonly<RepoKitConfig>;
  readonly mode: ApprovalMode;
  readonly pullRequestNumber: number;
  readonly confirmedHead?: string;
  readonly correlationId?: string;
  readonly admitExecutor?: boolean;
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
}
export type PullRequestStateWithMergeable = LivePullRequestState & {
  readonly mergeable: boolean | null;
};

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

export function deriveAppDisplayName(config: Readonly<RepoKitConfig>): string {
  const appConfig = config.identity.app;
  if (!appConfig) throw new Error("Repository identity is missing GitHub App configuration");
  const explicitName = appConfig.displayName?.trim();
  if (explicitName) return explicitName;
  return appConfig.slug
    .split("-")
    .filter(Boolean)
    .map((segment) => `${segment[0]!.toUpperCase()}${segment.slice(1)}`)
    .join(" ");
}

export function validateCorrelationId(correlationId: string): string {
  if (!CORRELATION_ID_PATTERN.test(correlationId)) {
    throw new Error("Correlation identifier must match ^[A-Za-z0-9._-]{1,64}$");
  }
  return correlationId;
}

export function findFreshBotApproval(
  reviews: readonly unknown[],
  botLogin: string,
  headSha: string,
): LiveBotApproval | null {
  const target = botLogin.trim().toLowerCase();
  const decisive: Array<{ order: number; id: number; state: string; commitId: string }> = [];
  for (const raw of reviews) {
    const review = asObject(raw);
    const user = asObject(review?.user);
    if (!review || !user || user.type !== "Bot") continue;
    const login = typeof user.login === "string" ? user.login.trim().toLowerCase() : "";
    const state = typeof review.state === "string" ? review.state.toUpperCase() : "";
    if (login !== target || state === "COMMENTED" || state === "PENDING") continue;
    const ts = typeof review.submitted_at === "string" ? Date.parse(review.submitted_at) : NaN;
    const id = typeof review.id === "number" && Number.isSafeInteger(review.id) ? review.id : 0;
    const commitId = typeof review.commit_id === "string" ? review.commit_id : "";
    decisive.push({ order: Number.isFinite(ts) ? ts : -Infinity, id, state, commitId });
  }
  decisive.sort((a, b) => a.order - b.order || a.id - b.id);
  const latest = decisive.at(-1);
  return latest && latest.state === "APPROVED" && latest.id > 0 && latest.commitId === headSha
    ? { id: latest.id, commitId: latest.commitId }
    : null;
}

export async function fetchPullRequestState(
  repo: string,
  prNumber: number,
  opts: GitHubRequestOptions,
): Promise<PullRequestStateWithMergeable> {
  const payload = asObject(await githubJson(`/repos/${repo}/pulls/${prNumber}`, opts));
  const base = asObject(payload?.base);
  const head = asObject(payload?.head);
  if (
    !payload ||
    typeof payload.state !== "string" ||
    typeof base?.ref !== "string" ||
    typeof head?.ref !== "string" ||
    typeof head?.sha !== "string"
  ) {
    throw new Error(`Malformed pull request payload for #${prNumber}`);
  }
  const headRepo = asObject(head.repo);
  return {
    state: payload.state.toUpperCase(),
    merged: payload.merged === true,
    draft: payload.draft === true,
    baseRef: base.ref,
    headRefName: head.ref,
    headSha: head.sha,
    headRepositoryFullName: typeof headRepo?.full_name === "string" ? headRepo.full_name : null,
    mergeable: typeof payload.mergeable === "boolean" ? payload.mergeable : null,
  };
}

export async function fetchPullRequestReviews(
  repo: string,
  prNumber: number,
  opts: GitHubRequestOptions,
): Promise<unknown[]> {
  const result = await paginateRestArray<unknown>(
    `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    opts,
  );
  if (result.truncated) throw new Error(`Pull request #${prNumber} reviews exceeded limit`);
  return result.items;
}

async function evaluateLivePullRequest(
  config: Readonly<RepoKitConfig>,
  mode: ApprovalMode,
  prNumber: number,
  pr: LivePullRequestState,
  confirmedHead: string | undefined,
  admitExecutor: boolean,
  opts: GitHubRequestOptions,
): Promise<EligibilityOutcome> {
  const repo = config.identity.repository;
  const policy = config.reviewApproval!.executorFreeze;
  if (!admitExecutor && policy.mode === "entrypoint-closure") {
    throw new Error(
      'executorFreeze.mode "entrypoint-closure" requires transitive closure validation',
    );
  }
  const [branch, threads, latestBaseChangeAt, checkRuns, workflowRuns, files] = await Promise.all([
    fetchBranchPolicy(repo, pr.baseRef, opts),
    fetchReviewThreads(repo, prNumber, opts),
    fetchLatestBaseChangeAt(repo, prNumber, opts),
    fetchAllCheckRuns(repo, pr.headSha, opts),
    fetchAllWorkflowRuns(repo, pr.headSha, opts),
    fetchChangedFilesAndPackageJsonDiff(repo, prNumber, pr.baseRef, pr.headSha, opts),
  ]);
  if (!admitExecutor && files.packageJson.changed) {
    const reasons = evaluatePackageJsonPolicy(files.packageJson, policy);
    if (reasons.length > 0) throw new Error(`package.json policy failed: ${reasons.join("; ")}`);
  }
  const providerEvidence = await fetchProviderEvidence(repo, prNumber, pr.headSha, opts, checkRuns);
  return evaluateEligibility(config, {
    mode,
    confirmedHead,
    pullRequestNumber: prNumber,
    state: pr.state,
    draft: pr.draft,
    baseRef: pr.baseRef,
    headRefName: pr.headRefName,
    headRepositoryFullName: pr.headRepositoryFullName,
    headSha: pr.headSha,
    requiredChecks: branch.requiredChecks,
    dismissStaleReviewsOnPush: branch.dismissStaleReviewsOnPush,
    executorChange: { policy, admitExecutor, baseRef: pr.baseRef, ...files },
    checkRuns,
    workflowRuns,
    providerEvidence,
    latestBaseChangeAt,
    unresolvedThreads: threads.unresolvedCount,
    reviewThreads: threads.threads,
  });
}

async function approveAndRevalidate(
  config: Readonly<RepoKitConfig>,
  prNumber: number,
  pr: LivePullRequestState,
  provider: "codex" | "cubic" | null,
  correlationId: string | undefined,
  admitExecutor: boolean,
  readOpts: GitHubRequestOptions,
  writeOpts: GitHubRequestOptions,
): Promise<number> {
  const repo = config.identity.repository;
  const botLogin = config.identity.app!.botLogin;
  const displayName = deriveAppDisplayName(config);
  const tag = correlationId ? ` [${correlationId}]` : "";
  const body = `${displayName} approved PR #${prNumber} at ${pr.headSha} (${provider ?? "verified"})${tag}.`;
  const dismiss = async (reviewId: number, message: string) => {
    const path = `/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/dismissals`;
    const res = asObject(
      await githubJson(path, { ...writeOpts, method: "PUT", body: { message } }),
    );
    return { state: typeof res?.state === "string" ? res.state : null };
  };
  const { reviewId } = await submitAndRevalidateApproval(
    {
      pullRequestNumber: prNumber,
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      headRefName: pr.headRefName,
      headRepositoryFullName: repo,
    },
    {
      createApproval: async () => {
        const res = asObject(
          await githubJson(`/repos/${repo}/pulls/${prNumber}/reviews`, {
            ...writeOpts,
            method: "POST",
            body: { commit_id: pr.headSha, event: "APPROVE", body },
          }),
        );
        return {
          id: typeof res?.id === "number" ? res.id : 0,
          commitId: typeof res?.commit_id === "string" ? res.commit_id : null,
        };
      },
      fetchLivePullRequest: () => fetchPullRequestState(repo, prNumber, writeOpts),
      dismissApproval: dismiss,
    },
    displayName,
  );
  try {
    const live = await fetchPullRequestState(repo, prNumber, readOpts);
    if (
      live.headSha !== pr.headSha ||
      live.baseRef !== pr.baseRef ||
      live.headRefName !== pr.headRefName ||
      live.headRepositoryFullName !== repo ||
      live.draft
    ) {
      throw new Error(`pull request state drifted after approval on ${pr.headSha}`);
    }
    if (live.state === "OPEN") {
      const post = await evaluateLivePullRequest(
        config,
        "verify",
        prNumber,
        live,
        pr.headSha,
        admitExecutor,
        readOpts,
      );
      if (!post.eligible) {
        throw new Error(`post-approval snapshot ineligible: ${post.reasons.join("; ")}`);
      }
    } else if (!(live.state === "CLOSED" && live.merged === true)) {
      throw new Error(`unexpected post-approval state "${live.state}" (merged=${live.merged})`);
    }
    const reviews = await fetchPullRequestReviews(repo, prNumber, readOpts);
    if (!findFreshBotApproval(reviews, botLogin, pr.headSha)) {
      throw new Error(`live approving review from ${botLogin} missing after submit`);
    }
  } catch (error) {
    const detail = errorMessage(error, "post-approval validation failed");
    try {
      await dismiss(reviewId, `Post-approval revalidation failed: ${detail}`);
    } catch (dismissError) {
      throw new Error(`${detail}; dismiss failed: ${errorMessage(dismissError, "unknown")}`);
    }
    throw new Error(`${detail}; dismissed review ${reviewId}`);
  }
  return reviewId;
}

export async function runReviewApprovalWorkflow(
  options: WorkflowRunnerOptions,
): Promise<WorkflowRunnerResult> {
  if (options.mode !== "verify" && options.mode !== "approve") {
    throw new Error(`Unsupported review-approval mode: ${String(options.mode)}`);
  }
  if (!Number.isSafeInteger(options.pullRequestNumber) || options.pullRequestNumber <= 0) {
    throw new Error(`Invalid pull request number: "${String(options.pullRequestNumber)}"`);
  }
  const prNumber = parsePullRequestNumber(String(options.pullRequestNumber));
  const correlationId =
    options.correlationId !== undefined ? validateCorrelationId(options.correlationId) : undefined;
  const appConfig = options.config.identity.app;
  if (!appConfig || !options.config.reviewApproval) {
    throw new Error("Configuration requires identity.app and reviewApproval policy");
  }
  const { clientIdEnv, privateKeyEnv } = appConfig;
  if (!clientIdEnv || !privateKeyEnv) {
    throw new Error("GitHub App credential environment variable names are not configured");
  }
  if (options.mode === "approve" && !options.confirmedHead) {
    throw new Error("Approve mode requires an explicit confirmedHead SHA");
  }
  if (
    options.admitExecutor !== true &&
    options.config.reviewApproval.executorFreeze.mode === "entrypoint-closure"
  ) {
    throw new Error(
      'executorFreeze.mode "entrypoint-closure" requires transitive closure validation',
    );
  }
  const source = options.environment ?? process.env;
  const readToken =
    options.readToken !== undefined
      ? options.readToken.trim()
      : source.GH_TOKEN?.trim() || source.GITHUB_TOKEN?.trim() || "";
  if (!readToken) {
    throw new Error("Read-capable GitHub token is required for eligibility snapshots");
  }
  const installation = await mintInstallationToken(options.config.identity, {
    environment: {
      [clientIdEnv]: options.clientId !== undefined ? options.clientId : source[clientIdEnv],
      [privateKeyEnv]:
        options.privateKey !== undefined ? options.privateKey : source[privateKeyEnv],
    },
    fetchImplementation: options.fetchImplementation,
    apiBaseUrl: options.apiBaseUrl,
    now: options.now,
  });

  let primaryError: unknown;
  let result: WorkflowRunnerResult | undefined;
  try {
    const readOpts: GitHubRequestOptions = {
      token: readToken,
      fetchImpl: options.fetchImplementation,
      apiBaseUrl: options.apiBaseUrl,
    };
    const writeOpts: GitHubRequestOptions = {
      token: installation.token,
      fetchImpl: options.fetchImplementation,
      apiBaseUrl: options.apiBaseUrl,
    };
    const repo = options.config.identity.repository;
    const pr = await fetchPullRequestState(repo, prNumber, readOpts);
    if (!HEX_COMMIT_SHA_PATTERN.test(pr.headSha)) {
      throw new Error(`Invalid pull request head SHA: ${pr.headSha}`);
    }
    const admitExecutor = options.admitExecutor === true;
    const confirmedHead =
      options.mode === "approve" ? options.confirmedHead : (options.confirmedHead ?? pr.headSha);
    const eligibility = await evaluateLivePullRequest(
      options.config,
      options.mode,
      prNumber,
      pr,
      confirmedHead,
      admitExecutor,
      readOpts,
    );
    if (!eligibility.eligible) {
      throw new Error(`PR #${prNumber} is ineligible: ${eligibility.reasons.join("; ")}`);
    }
    if (options.mode === "verify") {
      const reviews = await fetchPullRequestReviews(repo, prNumber, readOpts);
      const existing = findFreshBotApproval(reviews, appConfig.botLogin, pr.headSha);
      if (!existing) {
        throw new Error(
          `Missing fresh approving review from ${appConfig.botLogin} on ${pr.headSha}`,
        );
      }
      result = {
        mode: "verify",
        pullRequestNumber: prNumber,
        headSha: pr.headSha,
        selectedProvider: eligibility.selectedProvider,
        reviewId: existing.id,
        verifiedExistingApproval: true,
      };
    } else {
      const reviewId = await approveAndRevalidate(
        options.config,
        prNumber,
        pr,
        eligibility.selectedProvider,
        correlationId,
        admitExecutor,
        readOpts,
        writeOpts,
      );
      result = {
        mode: "approve",
        pullRequestNumber: prNumber,
        headSha: pr.headSha,
        selectedProvider: eligibility.selectedProvider,
        reviewId,
        verifiedExistingApproval: false,
      };
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      await installation.revoke();
    } catch (revocationError) {
      const revokeMessage = errorMessage(revocationError, "revocation failed");
      primaryError =
        primaryError !== undefined
          ? new Error(`${errorMessage(primaryError, String(primaryError))}; ${revokeMessage}`)
          : new Error(revokeMessage);
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return result!;
}
