import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig, RepoKitConfig, RepositoryIdentityConfig } from "../config.ts";
import {
  evaluateEligibility,
  type ApprovalMode,
  type EligibilityOutcome,
  type LivePullRequestState,
} from "./eligibility.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";
import { validateExecutorFreeze } from "./executor-workflow.ts";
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

export type PullRequestStateWithMergeable = LivePullRequestState & {
  readonly mergeable: boolean | null;
};

export interface LivePullRequestEvaluation {
  readonly outcome: EligibilityOutcome;
  readonly latestBaseChangeAt: string | null;
}

interface CompareSnapshot {
  readonly status: string;
  readonly baseCommitSha: string;
  readonly mergeBaseCommitSha: string;
  readonly changedPaths: readonly string[];
}

const CORRELATION_IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const COMPARE_FILES_LIMIT = 300;
const ALLOWED_HEAD_COMPARE_STATUSES = new Set(["identical", "ahead", "diverged"]);
const ALLOWED_BASE_COMPARE_STATUSES = new Set(["identical", "ahead"]);
const AMBIENT_GIT_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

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
  if (!CORRELATION_IDENTIFIER_PATTERN.test(correlationId)) {
    throw new Error("Correlation identifier must match ^[A-Za-z0-9._-]{1,64}$");
  }
  return correlationId;
}

function parseStrictIsoTimestamp(value: unknown, label: string): number {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: missing or empty timestamp`);
  }
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) throw new Error(`Invalid ${label}: malformed ISO timestamp "${trimmed}"`);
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
    throw new Error(`Invalid ${label}: out-of-range ISO timestamp "${trimmed}"`);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${label}: unparseable "${trimmed}"`);
  return parsed;
}

export function findFreshBotApproval(
  reviews: readonly unknown[],
  botLogin: string,
  headSha: string,
  latestBaseChangeAt: string | null = null,
): LiveBotApproval | null {
  const targetLogin = botLogin.trim().toLowerCase();
  const decisiveReviews: Array<{
    readonly timestamp: number;
    readonly id: number;
    readonly state: string;
    readonly commitId: string;
  }> = [];
  for (const rawReview of reviews) {
    const review = asObject(rawReview);
    const user = asObject(review?.user);
    if (!review || !user || user.type !== "Bot") continue;
    const login = typeof user.login === "string" ? user.login.trim().toLowerCase() : "";
    const state = typeof review.state === "string" ? review.state.toUpperCase() : "";
    if (login !== targetLogin || state === "COMMENTED" || state === "PENDING") continue;
    if (typeof review.id !== "number" || !Number.isSafeInteger(review.id) || review.id <= 0) {
      throw new Error(`Invalid bot review ID for ${botLogin}: ${String(review.id)}`);
    }
    const timestamp = parseStrictIsoTimestamp(review.submitted_at, "bot review submitted_at");
    const commitId = typeof review.commit_id === "string" ? review.commit_id : "";
    decisiveReviews.push({ timestamp, id: review.id, state, commitId });
  }
  decisiveReviews.sort((left, right) => left.timestamp - right.timestamp || left.id - right.id);
  const latest = decisiveReviews.at(-1);
  if (!latest || latest.state !== "APPROVED" || latest.commitId !== headSha) return null;
  if (latestBaseChangeAt !== null) {
    if (latest.timestamp <= parseStrictIsoTimestamp(latestBaseChangeAt, "latestBaseChangeAt")) {
      return null;
    }
  }
  return { id: latest.id, commitId: latest.commitId };
}

export async function fetchPullRequestState(
  repository: string,
  pullRequestNumber: number,
  requestOptions: GitHubRequestOptions,
  expectedIdentity?: Readonly<RepositoryIdentityConfig>,
): Promise<PullRequestStateWithMergeable> {
  const payload = asObject(
    await githubJson(`/repos/${repository}/pulls/${pullRequestNumber}`, requestOptions),
  );
  const base = asObject(payload?.base);
  const head = asObject(payload?.head);
  if (
    !payload ||
    typeof payload.state !== "string" ||
    typeof payload.draft !== "boolean" ||
    typeof payload.merged !== "boolean" ||
    typeof base?.ref !== "string" ||
    typeof head?.ref !== "string" ||
    typeof head?.sha !== "string"
  ) {
    throw new Error(`Malformed pull request payload for #${pullRequestNumber}`);
  }
  const baseRepository = asObject(base.repo);
  const baseOwner = asObject(baseRepository?.owner);
  if (expectedIdentity !== undefined) {
    if (
      !baseRepository ||
      !baseOwner ||
      baseRepository.id !== expectedIdentity.repositoryId ||
      baseRepository.full_name !== expectedIdentity.repository ||
      baseOwner.id !== expectedIdentity.organizationId
    ) {
      throw new Error(
        `Pull request #${pullRequestNumber} base repository identity does not match configured repository`,
      );
    }
  } else if (baseRepository?.full_name !== repository) {
    throw new Error(
      `Pull request #${pullRequestNumber} base repository "${String(baseRepository?.full_name ?? "")}" does not match "${repository}"`,
    );
  }
  const headRepository = asObject(head.repo);
  return {
    state: payload.state.toUpperCase(),
    merged: payload.merged,
    draft: payload.draft,
    baseRef: base.ref,
    headRefName: head.ref,
    headSha: head.sha,
    headRepositoryFullName:
      typeof headRepository?.full_name === "string" ? headRepository.full_name : null,
    mergeable: typeof payload.mergeable === "boolean" ? payload.mergeable : null,
  };
}

export async function fetchPullRequestReviews(
  repository: string,
  pullRequestNumber: number,
  requestOptions: GitHubRequestOptions,
): Promise<unknown[]> {
  const result = await paginateRestArray<unknown>(
    `/repos/${repository}/pulls/${pullRequestNumber}/reviews?per_page=100`,
    requestOptions,
  );
  if (result.truncated) {
    throw new Error(`Pull request #${pullRequestNumber} reviews exceeded limit`);
  }
  return result.items;
}

function readSingleString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Malformed ${label}`);
  return value;
}

function parseComparePayload(
  rawPayload: unknown,
  label: string,
  allowedStatuses: ReadonlySet<string>,
): CompareSnapshot {
  const payload = asObject(rawPayload);
  if (!payload || typeof payload.status !== "string") {
    throw new Error(`Malformed compare response for ${label}`);
  }
  if (payload.status === "behind" || !allowedStatuses.has(payload.status)) {
    throw new Error(`Compare status "${payload.status}" failed closed for ${label}`);
  }
  if (payload.truncated !== undefined && payload.truncated !== false) {
    throw new Error(`Compare response was truncated for ${label}`);
  }
  if (!Array.isArray(payload.files)) {
    throw new Error(`Compare response omitted files list for ${label}`);
  }
  if (payload.files.length >= COMPARE_FILES_LIMIT) {
    throw new Error(
      `Compare response reached file limit (${payload.files.length}/${COMPARE_FILES_LIMIT}) for ${label}`,
    );
  }
  const baseCommitSha = asObject(payload.base_commit)?.sha;
  const mergeBaseCommitSha = asObject(payload.merge_base_commit)?.sha;
  if (
    typeof baseCommitSha !== "string" ||
    !HEX_COMMIT_SHA_PATTERN.test(baseCommitSha) ||
    typeof mergeBaseCommitSha !== "string" ||
    !HEX_COMMIT_SHA_PATTERN.test(mergeBaseCommitSha)
  ) {
    throw new Error(`Malformed commit SHA fields in compare response for ${label}`);
  }
  const changedPaths: string[] = [];
  for (const rawFile of payload.files) {
    const fileEntry = asObject(rawFile);
    if (!fileEntry) throw new Error(`Malformed file entry in compare response for ${label}`);
    changedPaths.push(readSingleString(fileEntry.filename, `compare filename for ${label}`));
    if (fileEntry.previous_filename !== undefined) {
      changedPaths.push(
        readSingleString(fileEntry.previous_filename, `compare previous_filename for ${label}`),
      );
    }
  }
  return { status: payload.status, baseCommitSha, mergeBaseCommitSha, changedPaths };
}

const WORKFLOW_PROBE_PATH = ".github/workflows/__probe__.yml";

function runGitReadCommand(repositoryRoot: string, argumentsList: readonly string[]): string {
  const environment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" };
  for (const variableName of AMBIENT_GIT_VARIABLES) delete environment[variableName];
  try {
    return execFileSync("git", argumentsList, {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: environment,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Git check failed in repositoryRoot: ${detail}`);
  }
}

function verifyCleanRepositoryRoot(repositoryRoot: string | undefined): {
  readonly resolvedRoot: string;
  readonly checkedOutHeadSha: string;
} {
  const trimmedRoot = repositoryRoot?.trim();
  if (!trimmedRoot) {
    throw new Error(
      'executorFreeze.mode "entrypoint-closure" requires an explicit repositoryRoot (REPO_KIT_WORKSPACE_ROOT or GITHUB_WORKSPACE)',
    );
  }
  if (!path.isAbsolute(trimmedRoot)) {
    throw new Error(`repositoryRoot must be an absolute path: "${trimmedRoot}"`);
  }
  const resolvedRoot = path.resolve(trimmedRoot);
  let stats: ReturnType<typeof lstatSync>;
  let canonicalRoot: string;
  try {
    stats = lstatSync(resolvedRoot);
    canonicalRoot = realpathSync.native(resolvedRoot);
  } catch {
    throw new Error(`repositoryRoot is missing or inaccessible: "${resolvedRoot}"`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`repositoryRoot must be a real non-symlink directory: "${resolvedRoot}"`);
  }
  if (canonicalRoot !== resolvedRoot) {
    throw new Error(
      `repositoryRoot must not traverse symbolic links: "${resolvedRoot}" resolves to "${canonicalRoot}"`,
    );
  }
  const topLevel = runGitReadCommand(resolvedRoot, ["rev-parse", "--show-toplevel"]).trim();
  if (!topLevel || realpathSync.native(topLevel) !== resolvedRoot) {
    throw new Error(`repositoryRoot must be the root of a git worktree: "${resolvedRoot}"`);
  }
  if (runGitReadCommand(resolvedRoot, ["status", "--porcelain", "--untracked-files=all"])) {
    throw new Error(`repositoryRoot worktree must be clean: "${resolvedRoot}"`);
  }
  const checkedOutHeadSha = runGitReadCommand(resolvedRoot, ["rev-parse", "HEAD"]).trim();
  if (!HEX_COMMIT_SHA_PATTERN.test(checkedOutHeadSha)) {
    throw new Error(`Invalid checked-out HEAD SHA in repositoryRoot: "${checkedOutHeadSha}"`);
  }
  return { resolvedRoot, checkedOutHeadSha };
}

async function fetchCompareSnapshot(
  repository: string,
  baseReference: string,
  headReference: string,
  allowedStatuses: ReadonlySet<string>,
  requestOptions: GitHubRequestOptions,
): Promise<CompareSnapshot> {
  const label = `${baseReference}...${headReference}`;
  const pathSuffix = `${encodeURIComponent(baseReference)}...${encodeURIComponent(headReference)}`;
  return parseComparePayload(
    await githubJson(`/repos/${repository}/compare/${pathSuffix}`, requestOptions),
    label,
    allowedStatuses,
  );
}

async function verifyBaseSkewCompare(
  repository: string,
  headCompare: CompareSnapshot,
  policy: ExecutorFreezeConfig,
  requestOptions: GitHubRequestOptions,
): Promise<void> {
  if (headCompare.mergeBaseCommitSha === headCompare.baseCommitSha) return;
  const baseCompareLabel = `${headCompare.mergeBaseCommitSha}...${headCompare.baseCommitSha}`;
  const baseCompare = await fetchCompareSnapshot(
    repository,
    headCompare.mergeBaseCommitSha,
    headCompare.baseCommitSha,
    ALLOWED_BASE_COMPARE_STATUSES,
    requestOptions,
  );
  if (baseCompare.baseCommitSha !== headCompare.mergeBaseCommitSha) {
    throw new Error(
      `Base compare commit mismatch for ${baseCompareLabel}: expected base_commit ${headCompare.mergeBaseCommitSha}, received ${baseCompare.baseCommitSha}`,
    );
  }
  const conflictingPaths = baseCompare.changedPaths.filter(
    (filePath) =>
      filePath.toLowerCase() === "package.json" || isFrozenExecutorPath(filePath, policy),
  );
  if (conflictingPaths.length > 0) {
    const uniqueConflicts = [...new Set(conflictingPaths)].sort().join(", ");
    throw new Error(
      `Stale base skew detected across ${baseCompareLabel}; frozen or package.json path(s) changed: ${uniqueConflicts}`,
    );
  }
}

export async function verifyEntrypointClosureAndCompare(
  config: Readonly<RepoKitConfig>,
  pullRequest: LivePullRequestState,
  policy: ExecutorFreezeConfig,
  repositoryRoot: string | undefined,
  requestOptions: GitHubRequestOptions,
): Promise<void> {
  const { resolvedRoot, checkedOutHeadSha } = verifyCleanRepositoryRoot(repositoryRoot);
  if (isFrozenExecutorPath(WORKFLOW_PROBE_PATH, policy) !== true) {
    throw new Error(
      `executorFreeze policy failed closed: ${WORKFLOW_PROBE_PATH} must be classified as frozen`,
    );
  }
  const freezeProblems = validateExecutorFreeze(resolvedRoot, policy);
  if (freezeProblems.length > 0) {
    throw new Error(`Executor freeze validation failed: ${freezeProblems.join("; ")}`);
  }
  const repository = config.identity.repository;
  const controlReference = config.reviewApproval?.controlBranch ?? pullRequest.baseRef;
  const headCompare = await fetchCompareSnapshot(
    repository,
    controlReference,
    pullRequest.headSha,
    ALLOWED_HEAD_COMPARE_STATUSES,
    requestOptions,
  );
  if (checkedOutHeadSha !== headCompare.baseCommitSha) {
    throw new Error(
      `Checked-out repositoryRoot HEAD (${checkedOutHeadSha}) does not match compare base_commit (${headCompare.baseCommitSha})`,
    );
  }
  await verifyBaseSkewCompare(repository, headCompare, policy, requestOptions);
  if (pullRequest.baseRef !== controlReference) {
    const targetCompare = await fetchCompareSnapshot(
      repository,
      pullRequest.baseRef,
      pullRequest.headSha,
      ALLOWED_HEAD_COMPARE_STATUSES,
      requestOptions,
    );
    await verifyBaseSkewCompare(repository, targetCompare, policy, requestOptions);
  }
}

export async function evaluateLivePullRequest(
  config: Readonly<RepoKitConfig>,
  mode: ApprovalMode,
  pullRequestNumber: number,
  pullRequest: LivePullRequestState,
  confirmedHead: string | undefined,
  admitExecutor: boolean,
  requestOptions: GitHubRequestOptions,
  repositoryRoot?: string,
): Promise<LivePullRequestEvaluation> {
  const reviewApproval = config.reviewApproval;
  if (!reviewApproval) {
    throw new Error("Configuration is missing reviewApproval policy");
  }
  const repository = config.identity.repository;
  const policy = reviewApproval.executorFreeze;
  if (!admitExecutor && policy.mode === "entrypoint-closure") {
    await verifyEntrypointClosureAndCompare(
      config,
      pullRequest,
      policy,
      repositoryRoot,
      requestOptions,
    );
  }
  const [branchPolicy, threads, latestBaseChangeAt, checkRuns, workflowRuns, files] =
    await Promise.all([
      fetchBranchPolicy(repository, pullRequest.baseRef, requestOptions),
      fetchReviewThreads(repository, pullRequestNumber, requestOptions),
      fetchLatestBaseChangeAt(repository, pullRequestNumber, requestOptions),
      fetchAllCheckRuns(repository, pullRequest.headSha, requestOptions),
      fetchAllWorkflowRuns(repository, pullRequest.headSha, requestOptions),
      fetchChangedFilesAndPackageJsonDiff(
        repository,
        pullRequestNumber,
        pullRequest.baseRef,
        pullRequest.headSha,
        requestOptions,
      ),
    ]);
  const providerEvidence = await fetchProviderEvidence(
    repository,
    pullRequestNumber,
    pullRequest.headSha,
    requestOptions,
    checkRuns,
  );
  const outcome = evaluateEligibility(config, {
    mode,
    confirmedHead,
    pullRequestNumber,
    state: pullRequest.state,
    draft: pullRequest.draft,
    baseRef: pullRequest.baseRef,
    headRefName: pullRequest.headRefName,
    headRepositoryFullName: pullRequest.headRepositoryFullName,
    headSha: pullRequest.headSha,
    requiredChecks: branchPolicy.requiredChecks,
    dismissStaleReviewsOnPush: branchPolicy.dismissStaleReviewsOnPush,
    executorChange: { policy, admitExecutor, baseRef: pullRequest.baseRef, ...files },
    checkRuns,
    workflowRuns,
    providerEvidence,
    latestBaseChangeAt,
    unresolvedThreads: threads.unresolvedCount,
    reviewThreads: threads.threads,
  });
  return { outcome, latestBaseChangeAt };
}
