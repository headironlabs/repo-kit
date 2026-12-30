import type { BranchAdmissionRule, RepoKitConfig } from "../config.ts";
import {
  GITHUB_ACTIONS_APP_ID,
  evaluateRequiredChecks,
  type CheckRunSummary,
  type RequiredCheck,
  type RequiredChecksInput,
  type WorkflowRunSummary,
} from "./ci-verification.ts";
import { evaluateExecutorChanges, type ExecutorChangeInput } from "./executor-policy.ts";
import { asObject } from "./github-client.ts";
import {
  evaluateAcceptedProviders,
  type AcceptedProvidersEvaluationInput,
  type CodexReviewState,
} from "./provider-evidence.ts";
import {
  evaluateReviewThreadDispositions,
  type ReviewProviderName,
  type ReviewThreadSummary,
} from "./thread-policy.ts";

export {
  GITHUB_ACTIONS_APP_ID,
  evaluateRequiredChecks,
  type CheckRunSummary,
  type RequiredCheck,
  type RequiredChecksInput,
  type WorkflowRunSummary,
};

export type ApprovalMode = "verify" | "approve";

const HEX_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

export interface EligibilityInput {
  readonly mode: ApprovalMode;
  readonly confirmedHead?: string;
  readonly pullRequestNumber: number;
  readonly state: string;
  readonly draft: boolean;
  readonly baseRef: string;
  readonly headRefName: string;
  readonly headRepositoryFullName: string | null;
  readonly headSha: string;
  readonly requiredChecks: readonly RequiredCheck[];
  readonly dismissStaleReviewsOnPush: boolean;
  readonly executorChange: ExecutorChangeInput;
  readonly checkRuns: readonly CheckRunSummary[];
  readonly workflowRuns: readonly WorkflowRunSummary[];
  readonly providerEvidence: Omit<
    AcceptedProvidersEvaluationInput,
    "headSha" | "latestBaseChangeAt" | "unresolvedThreadCount"
  >;
  readonly latestBaseChangeAt: string | null;
  readonly unresolvedThreads: number;
  readonly reviewThreads: readonly ReviewThreadSummary[];
}

export interface EligibilityOutcome {
  readonly eligible: boolean;
  readonly selectedProvider: "codex" | "cubic" | null;
  readonly codexState: CodexReviewState | null;
  readonly reasons: readonly string[];
}

export interface LivePullRequestState {
  readonly state: string;
  readonly merged: boolean;
  readonly draft: boolean;
  readonly baseRef: string;
  readonly headRefName: string;
  readonly headSha: string;
  readonly headRepositoryFullName: string | null;
}

export interface CreatedApprovalReview {
  readonly id: number;
  readonly commitId: string | null;
}

export interface ApprovalClient {
  readonly createApproval: () => Promise<CreatedApprovalReview>;
  readonly fetchLivePullRequest: () => Promise<LivePullRequestState>;
  readonly dismissApproval: (
    reviewId: number,
    message: string,
  ) => Promise<{ readonly state: string | null }>;
}

export interface ApprovalExpected {
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRefName: string;
  readonly headRepositoryFullName: string;
}

export function parsePullRequestNumber(rawValue: string): number {
  const trimmed = rawValue.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) {
    throw new Error(`Invalid pull request number: "${rawValue}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid pull request number: "${rawValue}"`);
  }
  return parsed;
}

export function parseNextLinkPath(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/^\s*<([^>]+)>\s*;\s*([^]*)$/);
    if (!match) continue;
    const rawUrl = match[1]!;
    const parameters = match[2]!;
    if (!/(?:^|;)\s*rel=(?:"next"|next)\s*(?:;|$)/i.test(parameters)) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid GitHub Link pagination URL: "${rawUrl}"`);
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "api.github.com" ||
      parsed.port !== "" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      throw new Error(`Unexpected GitHub Link pagination origin: "${parsed.origin}"`);
    }
    return `${parsed.pathname}${parsed.search}`;
  }
  return null;
}

function evaluateBranchTargetPolicy(
  baseRef: string,
  headRefName: string,
  rules: readonly BranchAdmissionRule[],
): { readonly reasons: string[]; readonly requireProviderReview: boolean } {
  const baseRules = rules.filter((rule) => rule.base === baseRef);
  if (baseRules.length === 0) {
    const allowed = [...new Set(rules.map((rule) => rule.base))].join(", ");
    return {
      reasons: [`Base branch "${baseRef}" is not allowed (expected one of: ${allowed})`],
      requireProviderReview: true,
    };
  }
  const protectedBases = new Set(rules.map((rule) => rule.base));
  const reasons: string[] = [];
  const matched: BranchAdmissionRule[] = [];
  for (const rule of baseRules) {
    if (rule.allowedHeads.kind === "exact") {
      if (headRefName === rule.allowedHeads.branch) matched.push(rule);
      else
        reasons.push(
          `Pull requests targeting ${baseRef} must originate from branch "${rule.allowedHeads.branch}" (found "${headRefName || "empty"}")`,
        );
    } else if (!headRefName || protectedBases.has(headRefName)) {
      reasons.push(
        `Pull requests targeting ${baseRef} must originate from a non-protected branch (found "${headRefName || "empty"}")`,
      );
    } else {
      const forbiddenPrefix = rule.allowedHeads.forbiddenPrefixes?.find((prefix) =>
        headRefName.startsWith(prefix),
      );
      if (forbiddenPrefix !== undefined)
        reasons.push(
          `Head branch "${headRefName}" uses forbidden prefix "${forbiddenPrefix}" for base "${baseRef}"`,
        );
      else matched.push(rule);
    }
  }
  if (matched.length === 0) return { reasons, requireProviderReview: true };
  return {
    reasons: [],
    requireProviderReview: !matched.every((rule) => rule.requireProviderReview === false),
  };
}

export function evaluateBranchTarget(
  baseRef: string,
  headRefName: string,
  rules: readonly BranchAdmissionRule[],
): string[] {
  return evaluateBranchTargetPolicy(baseRef, headRefName, rules).reasons;
}

export function evaluateEligibility(
  config: Readonly<RepoKitConfig>,
  input: EligibilityInput,
): EligibilityOutcome {
  const reviewApproval = config.reviewApproval;
  if (!reviewApproval) {
    return {
      eligible: false,
      selectedProvider: null,
      codexState: null,
      reasons: ["Repository configuration is missing reviewApproval policy"],
    };
  }
  const reasons: string[] = [];
  if (input.state !== "OPEN") {
    reasons.push(`Pull request #${input.pullRequestNumber} must be OPEN (found ${input.state})`);
  }
  if (input.draft) {
    reasons.push(`Pull request #${input.pullRequestNumber} must not be a draft`);
  }
  if (input.headRepositoryFullName !== config.identity.repository) {
    reasons.push(
      `Cross-repository fork pull requests are ineligible (head repository: ${input.headRepositoryFullName ?? "unknown"})`,
    );
  }
  const branchPolicy = evaluateBranchTargetPolicy(
    input.baseRef,
    input.headRefName,
    reviewApproval.targetBranches,
  );
  reasons.push(...branchPolicy.reasons);
  if (!HEX_COMMIT_SHA_PATTERN.test(input.headSha)) {
    reasons.push(`Invalid pull request head SHA: ${input.headSha}`);
  }
  if (input.mode === "approve" && input.confirmedHead !== input.headSha) {
    reasons.push(`Approve requires confirmed_head matching current head ${input.headSha}`);
  }
  if (!input.dismissStaleReviewsOnPush) {
    reasons.push(
      `Branch ${input.baseRef} must enforce pull_request rule dismiss_stale_reviews_on_push=true`,
    );
  }
  reasons.push(...evaluateExecutorChanges(input.executorChange));
  reasons.push(...evaluateRequiredChecks(config, input));

  const unresolvedThreadCount = Math.max(
    input.unresolvedThreads,
    input.reviewThreads.filter((thread) => !thread.isResolved).length,
  );
  let selectedProvider: "codex" | "cubic" | null = null;
  let codexState: CodexReviewState | null = null;
  if (branchPolicy.requireProviderReview) {
    const providerOutcome = evaluateAcceptedProviders(reviewApproval.reviewProviders, {
      ...input.providerEvidence,
      headSha: input.headSha,
      latestBaseChangeAt: input.latestBaseChangeAt,
      unresolvedThreadCount,
    });
    reasons.push(...providerOutcome.reasons);
    selectedProvider = providerOutcome.selectedProvider;
    codexState = providerOutcome.codexState;
  }
  if (unresolvedThreadCount > 0) {
    reasons.push(`Pull request has ${unresolvedThreadCount} unresolved review thread(s)`);
  }
  const threadProviders: ReviewProviderName[] = [...reviewApproval.reviewProviders.accepted];
  if (
    reviewApproval.reviewProviders.enforceSecurityReviewWhenPresent !== false &&
    !threadProviders.includes("codex")
  ) {
    threadProviders.push("codex");
  }
  reasons.push(...evaluateReviewThreadDispositions(input.reviewThreads, threadProviders));
  return { eligible: reasons.length === 0, selectedProvider, codexState, reasons };
}

export async function submitAndRevalidateApproval(
  expected: ApprovalExpected,
  client: ApprovalClient,
  botDisplayName = "Admission bot",
): Promise<{ readonly reviewId: number }> {
  const created = await client.createApproval();
  if (!Number.isSafeInteger(created.id) || created.id <= 0) {
    throw new Error(
      `Invalid created review ID for pull request #${expected.pullRequestNumber}: ${created.id}`,
    );
  }
  const dismissOrThrow = async (reason: string): Promise<never> => {
    try {
      const dismissed = await client.dismissApproval(created.id, reason);
      if (dismissed.state?.toUpperCase() !== "DISMISSED") {
        throw new Error(`unexpected dismissal state "${dismissed.state ?? "null"}"`);
      }
    } catch (dismissError) {
      const detail = dismissError instanceof Error ? dismissError.message : String(dismissError);
      throw new Error(
        `${reason}; failed to dismiss ${botDisplayName} review ${created.id}: ${detail}`,
      );
    }
    throw new Error(`${reason}; dismissed ${botDisplayName} review ${created.id}`);
  };
  if (created.commitId !== null && created.commitId !== expected.headSha) {
    await dismissOrThrow(
      `Created review ${created.id} bound to ${created.commitId} instead of ${expected.headSha}`,
    );
  }
  let live: LivePullRequestState;
  try {
    live = await client.fetchLivePullRequest();
  } catch (fetchError) {
    const detail = fetchError instanceof Error ? fetchError.message : String(fetchError);
    throw await dismissOrThrow(`Post-approval pull request revalidation failed: ${detail}`);
  }
  const mismatches: string[] = [];
  if (live.headSha !== expected.headSha) {
    mismatches.push(`head changed from ${expected.headSha} to ${live.headSha}`);
  }
  if (live.baseRef !== expected.baseRef) {
    mismatches.push(`base changed from ${expected.baseRef} to ${live.baseRef}`);
  }
  if (live.headRefName !== expected.headRefName) {
    mismatches.push(`head branch changed from ${expected.headRefName} to ${live.headRefName}`);
  }
  if (live.headRepositoryFullName !== expected.headRepositoryFullName) {
    mismatches.push(
      `head repository changed from ${expected.headRepositoryFullName} to ${live.headRepositoryFullName ?? "null"}`,
    );
  }
  if (live.draft) mismatches.push("pull request converted to draft");
  const normalizedState = live.state.toUpperCase();
  if (normalizedState !== "OPEN" && !(normalizedState === "CLOSED" && live.merged === true)) {
    mismatches.push(`unexpected live state "${live.state}" (merged=${live.merged})`);
  }
  if (mismatches.length > 0) {
    await dismissOrThrow(
      `Post-approval pull request state drifted on #${expected.pullRequestNumber}: ${mismatches.join("; ")}`,
    );
  }
  return { reviewId: created.id };
}

export interface LiveBotApproval {
  readonly id: number;
  readonly commitId: string;
}

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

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
  const decisive: Array<{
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
    decisive.push({ timestamp, id: review.id, state, commitId });
  }
  decisive.sort((left, right) => left.timestamp - right.timestamp || left.id - right.id);
  const latest = decisive.at(-1);
  if (!latest || latest.state !== "APPROVED" || latest.commitId !== headSha) return null;
  if (
    latestBaseChangeAt !== null &&
    latest.timestamp <= parseStrictIsoTimestamp(latestBaseChangeAt, "latestBaseChangeAt")
  ) {
    return null;
  }
  return { id: latest.id, commitId: latest.commitId };
}
