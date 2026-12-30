import * as gh from "./github-client.ts";
import {
  isUneditedComment,
  parseCodexReceipt,
  parseCodexReviewState,
  type CodexReceiptEvidence,
} from "./provider-codex.ts";
import type { CubicCheckRunEvidence, CubicReviewReportEvidence } from "./provider-cubic.ts";
import { CODEX_BOT_USER_ID, CUBIC_APP_ID, CUBIC_BOT_USER_ID } from "./thread-policy.ts";

type JsonObject = Record<string, unknown>;
type Options = gh.GitHubRequestOptions;

export interface ProviderEvidenceSnapshot {
  readonly codex: {
    readonly commentBody: string | null;
    readonly codeReceipt: CodexReceiptEvidence | null;
    readonly securityReceipt: CodexReceiptEvidence | null;
  };
  readonly cubic: {
    readonly checkRun: CubicCheckRunEvidence | null;
    readonly reviewReport: CubicReviewReportEvidence | null;
  };
}

const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CUBIC_LOGINS = new Set(["cubic-dev-ai", "cubic-dev-ai[bot]"]);
const REVIEW_PROVENANCE_QUERY = `query($id:ID!){node(id:$id){__typename ... on PullRequestReview{id fullDatabaseId state body submittedAt createdAt publishedAt updatedAt lastEditedAt includesCreatedEdit commit{oid} author{__typename login ... on Bot{databaseId} ... on User{databaseId}} editor{__typename login ... on Bot{databaseId} ... on User{databaseId}}}}}`;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function isBot(user: unknown, knownId: number, logins: ReadonlySet<string>): boolean {
  const record = gh.asObject(user);
  return (
    record !== null &&
    (record.id === knownId ||
      (record.type === "Bot" &&
        typeof record.login === "string" &&
        logins.has(record.login.trim().toLowerCase())))
  );
}

function isCubicGraphqlBot(actor: unknown): boolean {
  const record = gh.asObject(actor);
  return record?.__typename === "Bot" && record.databaseId === CUBIC_BOT_USER_ID;
}

function selectReceipt(
  list: readonly CodexReceiptEvidence[],
  headSha: string,
): CodexReceiptEvidence | null {
  const matches = list.filter((receipt) =>
    receipt.commitPrefix.length === 40
      ? receipt.commitPrefix === headSha
      : headSha.startsWith(receipt.commitPrefix),
  );
  return matches.length > 0
    ? (matches.find((receipt) => receipt.edited === true) ?? matches[matches.length - 1]!)
    : (list[list.length - 1] ?? null);
}

function pickLatestIsoTimestamp(candidates: readonly (string | null)[]): string | null {
  let latestIso: string | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    if (candidate === null) continue;
    const parsed = Date.parse(candidate);
    if (!Number.isFinite(parsed)) continue;
    if (parsed >= latestMs) {
      latestMs = parsed;
      latestIso = candidate;
    }
  }
  return latestIso;
}

export async function verifyCubicReviewPublication(
  latestCubic: JsonObject,
  headSha: string,
  options: Options,
): Promise<CubicReviewReportEvidence> {
  const submittedAt = str(latestCubic.submitted_at);
  const baseReport: CubicReviewReportEvidence = {
    commitSha: String(latestCubic.commit_id),
    state: String(latestCubic.state ?? ""),
    body: String(latestCubic.body),
    submittedAt,
    effectivePublishedAt: submittedAt,
  };
  const nodeId = str(latestCubic.node_id);
  const reviewId = latestCubic.id;
  if (
    !nodeId ||
    nodeId.trim().length === 0 ||
    typeof reviewId !== "number" ||
    !Number.isSafeInteger(reviewId) ||
    reviewId <= 0
  ) {
    return { ...baseReport, tampered: true };
  }
  const data = await gh.githubGraphql<{ node?: unknown }>(
    REVIEW_PROVENANCE_QUERY,
    { id: nodeId },
    options,
  );
  const node = gh.asObject(data.node);
  if (!node || node.__typename !== "PullRequestReview") {
    return { ...baseReport, tampered: true };
  }
  const commitRecord = gh.asObject(node.commit);
  if (
    String(node.fullDatabaseId ?? "") !== String(reviewId) ||
    commitRecord?.oid !== headSha ||
    node.body !== baseReport.body ||
    String(node.state ?? "").toUpperCase() !== baseReport.state.toUpperCase() ||
    !isCubicGraphqlBot(node.author)
  ) {
    return { ...baseReport, tampered: true };
  }
  const nodeSubmittedAt = str(node.submittedAt);
  const nodeCreatedAt = str(node.createdAt);
  const nodePublishedAt = str(node.publishedAt);
  const nodeUpdatedAt = str(node.updatedAt);
  const nodeLastEditedAt = str(node.lastEditedAt);
  const submittedMs = nodeSubmittedAt ? Date.parse(nodeSubmittedAt) : Number.NaN;
  const updatedMs = nodeUpdatedAt ? Date.parse(nodeUpdatedAt) : Number.NaN;
  if (!Number.isFinite(submittedMs) || !Number.isFinite(updatedMs) || submittedMs > updatedMs) {
    return { ...baseReport, tampered: true };
  }
  let createdMs: number | null = null;
  if (nodeCreatedAt !== null) {
    createdMs = Date.parse(nodeCreatedAt);
    if (!Number.isFinite(createdMs) || createdMs > submittedMs) {
      return { ...baseReport, tampered: true };
    }
  }
  if (nodePublishedAt !== null) {
    const publishedMs = Date.parse(nodePublishedAt);
    if (
      !Number.isFinite(publishedMs) ||
      publishedMs > submittedMs ||
      (createdMs !== null && createdMs > publishedMs)
    ) {
      return { ...baseReport, tampered: true };
    }
  }
  const hasEdit =
    node.includesCreatedEdit === true || nodeLastEditedAt !== null || updatedMs > submittedMs;
  if (hasEdit && !isCubicGraphqlBot(node.editor)) {
    return { ...baseReport, tampered: true };
  }
  if (nodeLastEditedAt !== null && !Number.isFinite(Date.parse(nodeLastEditedAt))) {
    return { ...baseReport, tampered: true };
  }
  const effectivePublishedAt =
    pickLatestIsoTimestamp([
      submittedAt,
      nodeSubmittedAt,
      nodePublishedAt,
      nodeLastEditedAt,
      nodeUpdatedAt,
    ]) ?? submittedAt;
  return {
    ...baseReport,
    effectivePublishedAt,
    tampered: false,
  };
}

export async function fetchProviderEvidence(
  repository: string,
  pullRequestNumber: number,
  headSha: string,
  options: Options,
  preloadedCheckRuns?: readonly CubicCheckRunEvidence[],
  fetchCheckRuns?: () => Promise<readonly CubicCheckRunEvidence[]>,
): Promise<ProviderEvidenceSnapshot> {
  const [comments, reviews, checkRuns] = await Promise.all([
    gh.paginateRestArray<JsonObject>(
      `/repos/${repository}/issues/${pullRequestNumber}/comments?per_page=100`,
      options,
    ),
    gh.paginateRestArray<JsonObject>(
      `/repos/${repository}/pulls/${pullRequestNumber}/reviews?per_page=100`,
      options,
    ),
    preloadedCheckRuns
      ? Promise.resolve(preloadedCheckRuns)
      : fetchCheckRuns
        ? fetchCheckRuns()
        : Promise.resolve([]),
  ]);
  if (comments.truncated || reviews.truncated) throw new Error("Provider evidence truncated");
  let commentBody: string | null = null;
  const codeReceipts: CodexReceiptEvidence[] = [];
  const securityReceipts: CodexReceiptEvidence[] = [];
  for (const comment of comments.items) {
    if (!isBot(comment.user, CODEX_BOT_USER_ID, CODEX_LOGINS) || typeof comment.body !== "string")
      continue;
    if (parseCodexReviewState(comment.body) !== null) commentBody = comment.body;
    const receipt = parseCodexReceipt(comment.body);
    if (!receipt?.cleanPrefix) continue;
    const createdAt = str(comment.created_at) ?? "";
    const edited = !isUneditedComment({
      createdAt,
      updatedAt: str(comment.updated_at),
      lastEditedAt: str(comment.last_edited_at),
    });
    (receipt.kind === "security" ? securityReceipts : codeReceipts).push({
      commitPrefix: receipt.cleanPrefix,
      createdAt,
      edited,
    });
  }
  const cubicRuns = checkRuns.filter(
    (run) =>
      run.appId === CUBIC_APP_ID &&
      run.name === "cubic · AI code reviewer" &&
      run.headSha === headSha,
  );
  const cubicReviews = reviews.items.filter(
    (review) =>
      isBot(review.user, CUBIC_BOT_USER_ID, CUBIC_LOGINS) &&
      review.commit_id === headSha &&
      typeof review.body === "string",
  );
  const latestCubic = cubicReviews[cubicReviews.length - 1];
  const reviewReport = latestCubic
    ? await verifyCubicReviewPublication(latestCubic, headSha, options)
    : null;
  return {
    codex: {
      commentBody,
      codeReceipt: selectReceipt(codeReceipts, headSha),
      securityReceipt: selectReceipt(securityReceipts, headSha),
    },
    cubic: {
      checkRun: cubicRuns[cubicRuns.length - 1] ?? null,
      reviewReport,
    },
  };
}
