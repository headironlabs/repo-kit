import type { BranchAdmissionRule, RepoKitConfig } from "../config.ts";
import { evaluateExecutorChanges, type ExecutorChangeInput } from "./executor-policy.ts";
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

export type ApprovalMode = "verify" | "approve";

export const GITHUB_ACTIONS_APP_ID = 15368;
const HEX_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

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
}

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

export function evaluateRequiredChecks(
  config: Readonly<RepoKitConfig>,
  input: EligibilityInput,
): string[] {
  const reviewApproval = config.reviewApproval;
  if (!reviewApproval || reviewApproval.ciVerification.kind !== "ruleset-workflow") {
    return ["Repository configuration does not use ruleset-workflow CI verification"];
  }
  if (input.requiredChecks.length === 0) {
    return [`No required status checks configured for branch ${input.baseRef}`];
  }
  const trustedWorkflows = reviewApproval.ciVerification.trustedWorkflows;
  const reasons: string[] = [];

  for (const required of input.requiredChecks) {
    const appSuffix =
      required.integrationId !== null ? ` (integration ${required.integrationId})` : "";
    const matchingRuns = input.checkRuns.filter(
      (run) =>
        run.name === required.context &&
        (required.integrationId === null || run.appId === required.integrationId),
    );
    if (matchingRuns.length === 0) {
      reasons.push(
        `Required check "${required.context}"${appSuffix} is missing on ${input.headSha}`,
      );
      continue;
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
    if (hasWorkflowFailure || matchingRuns.some((run) => run.status !== "COMPLETED")) continue;
    if (matchedWorkflows.size > 0 && matchedWorkflows.size !== matchingRuns.length) {
      reasons.push(
        `Required check "${required.context}"${appSuffix} mixes GitHub Actions and non-Actions runs`,
      );
      continue;
    }
    const allSucceeded = matchingRuns.every(
      (run) =>
        run.conclusion === "SUCCESS" &&
        (!matchedWorkflows.has(run) || matchedWorkflows.get(run)!.conclusion === "SUCCESS"),
    );
    if (allSucceeded) continue;
    if (matchingRuns.length === 1) {
      const onlyRun = matchingRuns[0]!;
      const onlyWorkflow = matchedWorkflows.get(onlyRun);
      reasons.push(
        onlyRun.conclusion !== "SUCCESS"
          ? `Required check "${required.context}"${appSuffix} has non-passing run (conclusion=${onlyRun.conclusion ?? "null"})`
          : `Required Actions check "${required.context}" workflow run ${onlyWorkflow!.id} is not passing`,
      );
      continue;
    }
    if (
      !matchingRuns.every(
        (run) => typeof run.id === "number" && Number.isSafeInteger(run.id) && run.id > 0,
      )
    ) {
      reasons.push(
        `Required check "${required.context}"${appSuffix} has non-passing runs without monotonic IDs`,
      );
      continue;
    }
    const latestRunId = Math.max(...matchingRuns.map((run) => run.id!));
    const latestRuns = matchingRuns.filter((run) => run.id === latestRunId);
    if (latestRuns.length !== 1 || latestRuns[0]!.conclusion !== "SUCCESS") {
      reasons.push(
        `Required check "${required.context}"${appSuffix} latest run ${latestRunId} is not passing`,
      );
    } else if (matchedWorkflows.size > 0) {
      const latestWorkflow = matchedWorkflows.get(latestRuns[0]!);
      const uniqueRunIds = [...new Set([...matchedWorkflows.values()].map((run) => run.id))];
      const latestWorkflowRunId = uniqueRunIds.length > 0 ? Math.max(...uniqueRunIds) : 0;
      const uniqueWorkflowDefinitions = new Set(
        [...matchedWorkflows.values()].map(
          (run) => `${run.workflowId ?? "null"}:${run.path ?? ""}`,
        ),
      );
      if (uniqueWorkflowDefinitions.size !== 1) {
        reasons.push(
          `Required Actions check "${required.context}" matched multiple workflow definitions (${[...uniqueWorkflowDefinitions].join(", ")})`,
        );
      } else if (
        !latestWorkflow ||
        latestWorkflowRunId <= 0 ||
        latestWorkflow.id !== latestWorkflowRunId ||
        latestWorkflow.conclusion !== "SUCCESS"
      ) {
        reasons.push(
          `Required Actions check "${required.context}" latest workflow run ${latestWorkflowRunId} is not passing`,
        );
      }
    }
  }
  return reasons;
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
