import type { RepoKitConfig } from "../config.ts";
import { mintInstallationToken } from "./credentials.ts";
import {
  parsePullRequestNumber,
  submitAndRevalidateApproval,
  type ApprovalMode,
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
  findFreshBotApproval,
  validateCorrelationId,
  type EvaluationHooks,
  type LiveBotApproval,
  type PullRequestStateWithMergeable,
} from "./pull-request-evaluator.ts";
import { redactSecrets, toSafeErrorMessage } from "./secret-redaction.ts";

export {
  deriveAppDisplayName,
  fetchPullRequestReviews,
  fetchPullRequestState,
  findFreshBotApproval,
  validateCorrelationId,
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
}

const POSITIVE_INTEGER_PATTERN = /^[1-9][0-9]*$/;

function parsePositiveSafeInteger(rawValue: string | number | undefined, label: string): number {
  const parsed =
    typeof rawValue === "number"
      ? rawValue
      : typeof rawValue === "string" && POSITIVE_INTEGER_PATTERN.test(rawValue)
        ? Number(rawValue)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Invalid or missing ${label}`);
  return parsed;
}

function isGitHubActionsEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  const rawFlag = environment.GITHUB_ACTIONS;
  if (rawFlag === undefined || rawFlag === "" || rawFlag === "false") return false;
  if (rawFlag === "true") return true;
  throw new Error(`Invalid GITHUB_ACTIONS value "${rawFlag}" (expected "true", "false", or empty)`);
}

function assertEnvironmentInteger(
  environment: Readonly<Record<string, string | undefined>>,
  key: string,
  expected: number,
): void {
  const actual = parsePositiveSafeInteger(environment[key], key);
  if (actual !== expected) throw new Error(`${key} ${actual} does not match ${expected}`);
}

export function validateWorkflowContext(
  config: Readonly<RepoKitConfig>,
  environment: Readonly<Record<string, string | undefined>>,
  actorIdOverride?: number | string,
): number {
  const allowedActors = new Set(config.identity.operatorActorIds);
  const environmentActorRaw = environment.GITHUB_ACTOR_ID;
  if (actorIdOverride === undefined && environmentActorRaw === undefined) {
    throw new Error("Missing operator actor identifier (GITHUB_ACTOR_ID)");
  }
  const environmentActorId =
    environmentActorRaw !== undefined
      ? parsePositiveSafeInteger(environmentActorRaw, "GITHUB_ACTOR_ID")
      : undefined;
  const explicitActorId =
    actorIdOverride !== undefined
      ? parsePositiveSafeInteger(actorIdOverride, "actorId")
      : undefined;
  if (
    environmentActorId !== undefined &&
    explicitActorId !== undefined &&
    environmentActorId !== explicitActorId
  ) {
    throw new Error("Configured actorId does not match GITHUB_ACTOR_ID");
  }
  const resolvedActorId = explicitActorId ?? environmentActorId!;
  if (!allowedActors.has(resolvedActorId)) {
    throw new Error(`Operator actor ID ${resolvedActorId} is not allowed for this repository`);
  }
  if (isGitHubActionsEnvironment(environment)) {
    if (environment.GITHUB_REPOSITORY !== config.identity.repository) {
      throw new Error(
        `GITHUB_REPOSITORY "${environment.GITHUB_REPOSITORY ?? ""}" does not match "${config.identity.repository}"`,
      );
    }
    assertEnvironmentInteger(environment, "GITHUB_REPOSITORY_ID", config.identity.repositoryId);
    assertEnvironmentInteger(
      environment,
      "GITHUB_REPOSITORY_OWNER_ID",
      config.identity.organizationId,
    );
    const controlBranch = config.reviewApproval?.controlBranch;
    if (!controlBranch) {
      throw new Error("reviewApproval.controlBranch is required in GitHub Actions");
    }
    const expectedReference = `refs/heads/${controlBranch}`;
    if (environment.GITHUB_REF !== expectedReference) {
      throw new Error(
        `GITHUB_REF "${environment.GITHUB_REF ?? ""}" does not match "${expectedReference}"`,
      );
    }
  }
  return resolvedActorId;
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

async function approveAndRevalidate(
  config: Readonly<RepoKitConfig>,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  provider: "codex" | "cubic" | null,
  correlationId: string | undefined,
  admitExecutor: boolean,
  repositoryRoot: string | undefined,
  readOptions: GitHubRequestOptions,
  writeOptions: GitHubRequestOptions,
  secrets: readonly (string | undefined)[],
  hooks?: EvaluationHooks,
): Promise<number> {
  const repository = config.identity.repository;
  const botLogin = config.identity.app!.botLogin;
  const displayName = deriveAppDisplayName(config);
  const correlationTag = correlationId ? ` [${correlationId}]` : "";
  const reviewBody = `${displayName} approved PR #${pullRequestNumber} at ${pullRequest.headSha} (${provider ?? "verified"})${correlationTag}.`;

  const dismissApproval = async (
    reviewId: number,
    message: string,
  ): Promise<{ readonly state: string | null }> => {
    const dismissalPath = `/repos/${repository}/pulls/${pullRequestNumber}/reviews/${reviewId}/dismissals`;
    const response = asObject(
      await githubJson(dismissalPath, {
        ...writeOptions,
        method: "PUT",
        body: { message: redactSecrets(message, secrets) },
      }),
    );
    return { state: typeof response?.state === "string" ? response.state : null };
  };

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
        fetchPullRequestState(repository, pullRequestNumber, writeOptions, config.identity),
      dismissApproval,
    },
    displayName,
  );

  try {
    const live = await fetchPullRequestState(
      repository,
      pullRequestNumber,
      readOptions,
      config.identity,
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
      const postEvaluation = await evaluateLivePullRequest(
        config,
        "verify",
        pullRequestNumber,
        live,
        pullRequest.headSha,
        admitExecutor,
        readOptions,
        repositoryRoot,
        hooks,
      );
      if (!postEvaluation.outcome.eligible) {
        throw new Error(
          `post-approval snapshot ineligible: ${postEvaluation.outcome.reasons.join("; ")}`,
        );
      }
      latestBaseChangeAt = postEvaluation.latestBaseChangeAt;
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

async function executeApproveWorkflow(
  options: WorkflowRunnerOptions,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  selectedProvider: "codex" | "cubic" | null,
  correlationId: string | undefined,
  admitExecutor: boolean,
  repositoryRoot: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  readOptions: GitHubRequestOptions,
): Promise<WorkflowRunnerResult> {
  const appConfig = options.config.identity.app!;
  const { clientIdEnv, privateKeyEnv } = appConfig;
  if (!clientIdEnv || !privateKeyEnv) {
    throw new Error("GitHub App credential environment variable names are not configured");
  }
  const privateKeyValue =
    options.privateKey !== undefined ? options.privateKey : environment[privateKeyEnv];
  const clientIdValue =
    options.clientId !== undefined ? options.clientId : environment[clientIdEnv];
  const mintSecrets = [readOptions.token, privateKeyValue, clientIdValue];
  let installation: Awaited<ReturnType<typeof mintInstallationToken>>;
  try {
    installation = await mintInstallationToken(options.config.identity, {
      environment: { [clientIdEnv]: clientIdValue, [privateKeyEnv]: privateKeyValue },
      fetchImplementation: options.fetchImplementation,
      apiBaseUrl: options.apiBaseUrl,
      now: options.now,
    });
  } catch (error) {
    throw new Error(toSafeErrorMessage(error, "installation token minting failed", mintSecrets));
  }
  const secrets = [readOptions.token, installation.token, privateKeyValue, clientIdValue];
  let primaryError: unknown;
  let reviewId = 0;
  try {
    const writeOptions: GitHubRequestOptions = {
      token: installation.token,
      fetchImpl: options.fetchImplementation,
      apiBaseUrl: options.apiBaseUrl,
    };
    reviewId = await approveAndRevalidate(
      options.config,
      pullRequestNumber,
      pullRequest,
      selectedProvider,
      correlationId,
      admitExecutor,
      repositoryRoot,
      readOptions,
      writeOptions,
      secrets,
      options.hooks,
    );
  } catch (error) {
    primaryError = new Error(toSafeErrorMessage(error, "approval workflow failed", secrets));
  } finally {
    try {
      await installation.revoke();
    } catch (revocationError) {
      const revokeMessage = toSafeErrorMessage(revocationError, "revocation failed", secrets);
      if (primaryError !== undefined) {
        primaryError = new Error(
          `${toSafeErrorMessage(primaryError, "error", secrets)}; ${revokeMessage}`,
        );
      } else if (reviewId > 0) {
        primaryError = new Error(
          `${revokeMessage} (approval review ${reviewId} was submitted and verified before revocation failed)`,
        );
      } else {
        primaryError = new Error(revokeMessage);
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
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
  if (options.mode !== "verify" && options.mode !== "approve") {
    throw new Error(`Unsupported review-approval mode: ${String(options.mode)}`);
  }
  if (!Number.isSafeInteger(options.pullRequestNumber) || options.pullRequestNumber <= 0) {
    throw new Error(`Invalid pull request number: "${String(options.pullRequestNumber)}"`);
  }
  const pullRequestNumber = parsePullRequestNumber(String(options.pullRequestNumber));
  const correlationId =
    options.correlationId !== undefined ? validateCorrelationId(options.correlationId) : undefined;
  const appConfig = options.config.identity.app;
  if (!appConfig || !options.config.reviewApproval)
    throw new Error("Configuration requires identity.app and reviewApproval policy");
  if (options.mode === "approve" && !options.confirmedHead) {
    throw new Error("Approve mode requires an explicit confirmedHead SHA");
  }
  const environment = options.environment ?? process.env;
  validateWorkflowContext(options.config, environment, options.actorId);
  const repositoryRoot = resolveRepositoryRoot(options.repositoryRoot, environment);
  const admitExecutor = options.admitExecutor === true;
  if (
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
  const readStageSecrets = [
    readToken,
    options.clientId ?? (appConfig.clientIdEnv ? environment[appConfig.clientIdEnv] : undefined),
    options.privateKey ??
      (appConfig.privateKeyEnv ? environment[appConfig.privateKeyEnv] : undefined),
  ];
  try {
    const repository = options.config.identity.repository;
    const pullRequest = await fetchPullRequestState(
      repository,
      pullRequestNumber,
      readOptions,
      options.config.identity,
    );
    if (!HEX_COMMIT_SHA_PATTERN.test(pullRequest.headSha)) {
      throw new Error(`Invalid pull request head SHA: ${pullRequest.headSha}`);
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
    if (options.mode === "verify") {
      const reviews = await fetchPullRequestReviews(repository, pullRequestNumber, readOptions);
      const existingApproval = findFreshBotApproval(
        reviews,
        appConfig.botLogin,
        pullRequest.headSha,
        evaluation.latestBaseChangeAt,
      );
      if (!existingApproval) {
        throw new Error(
          `Missing fresh approving review from ${appConfig.botLogin} on ${pullRequest.headSha}`,
        );
      }
      return {
        mode: "verify",
        pullRequestNumber,
        headSha: pullRequest.headSha,
        selectedProvider: evaluation.outcome.selectedProvider,
        reviewId: existingApproval.id,
        verifiedExistingApproval: true,
      };
    }
    return await executeApproveWorkflow(
      options,
      pullRequestNumber,
      pullRequest,
      evaluation.outcome.selectedProvider,
      correlationId,
      admitExecutor,
      repositoryRoot,
      environment,
      readOptions,
    );
  } catch (error) {
    throw new Error(toSafeErrorMessage(error, "review-approval workflow failed", readStageSecrets));
  }
}
