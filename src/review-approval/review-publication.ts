import * as gh from "./github-client.ts";
import {
  isUneditedComment,
  parseCodexReceipt,
  parseCodexReviewState,
  type CodexReceiptEvidence,
} from "./provider-codex.ts";
import type { CubicCheckRunEvidence, CubicReviewReportEvidence } from "./provider-cubic.ts";
import {
  CODEX_BOT_USER_ID,
  CUBIC_APP_ID,
  CUBIC_BOT_USER_ID,
  type CodexHeadReviewEvidence,
  type CodexHeadThreadCommentEvidence,
  type CodexHeadThreadEvidence,
  type ReviewCommentAuthor,
} from "./thread-policy.ts";

type JsonObject = Record<string, unknown>;
type Options = gh.GitHubRequestOptions;

export interface ProviderEvidenceSnapshot {
  readonly codex: {
    readonly commentBody: string | null;
    readonly codeReceipt: CodexReceiptEvidence | null;
    readonly securityReceipt: CodexReceiptEvidence | null;
    readonly headReviews?: readonly CodexHeadReviewEvidence[];
    readonly headThreads?: readonly CodexHeadThreadEvidence[];
  };
  readonly cubic: {
    readonly checkRun: CubicCheckRunEvidence | null;
    readonly reviewReport: CubicReviewReportEvidence | null;
  };
}

const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CUBIC_LOGINS = new Set(["cubic-dev-ai", "cubic-dev-ai[bot]"]);
const REVIEW_PROVENANCE_QUERY = `query($id:ID!){node(id:$id){__typename ... on PullRequestReview{id fullDatabaseId state body submittedAt createdAt publishedAt updatedAt lastEditedAt includesCreatedEdit commit{oid} author{__typename login ... on Bot{databaseId} ... on User{databaseId}} editor{__typename login ... on Bot{databaseId} ... on User{databaseId}} userContentEdits(first:100){totalCount pageInfo{hasNextPage} nodes{editedAt editor{__typename login ... on Bot{databaseId} ... on User{databaseId}}}}}}}`;
const ACTOR_FIELDS = `__typename login ... on Bot{databaseId} ... on User{databaseId}`;
const COMMENT_FIELDS = `id createdAt lastEditedAt includesCreatedEdit isMinimized body pullRequestReview{id} author{${ACTOR_FIELDS}} editor{${ACTOR_FIELDS}} userContentEdits(first:1){totalCount pageInfo{hasNextPage}}`;
const CODEX_REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id state body submittedAt lastEditedAt includesCreatedEdit commit{oid} author{${ACTOR_FIELDS}} editor{${ACTOR_FIELDS}} comments(first:1){totalCount} userContentEdits(first:1){totalCount pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}}}`;
const CODEX_THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved resolvedBy{${ACTOR_FIELDS}} comments(first:100){totalCount nodes{${COMMENT_FIELDS}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}`;
const CODEX_THREAD_COMMENTS_QUERY = `query($threadId:ID!,$after:String){node(id:$threadId){... on PullRequestReviewThread{comments(first:100,after:$after){totalCount nodes{${COMMENT_FIELDS}} pageInfo{hasNextPage endCursor}}}}}`;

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

function readOptionalIso(
  record: JsonObject,
  key: string,
):
  | { readonly ok: true; readonly iso: string | null; readonly ms: number | null }
  | { readonly ok: false } {
  const value = record[key];
  if (value === null || value === undefined) return { ok: true, iso: null, ms: null };
  if (typeof value !== "string") return { ok: false };
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return { ok: false };
  return { ok: true, iso: value, ms: parsed };
}

function readRequiredIso(
  value: unknown,
): { readonly ok: true; readonly iso: string; readonly ms: number } | { readonly ok: false } {
  if (typeof value !== "string") return { ok: false };
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return { ok: false };
  return { ok: true, iso: value, ms: parsed };
}

function verifyEditHistory(
  node: JsonObject,
  createdMs: number | null,
  updatedMs: number,
  editDetected: boolean,
): { readonly valid: boolean; readonly latestEditIso: string | null } {
  const editsConnection = gh.asObject(node.userContentEdits);
  if (!editsConnection) {
    return { valid: !editDetected, latestEditIso: null };
  }
  const pageInfo = gh.asObject(editsConnection.pageInfo);
  const totalCount = editsConnection.totalCount;
  const nodes = editsConnection.nodes;
  if (
    typeof totalCount !== "number" ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    pageInfo?.hasNextPage !== false ||
    !Array.isArray(nodes) ||
    nodes.length !== totalCount
  ) {
    return { valid: false, latestEditIso: null };
  }
  const anyEdit = editDetected || totalCount > 0;
  if (anyEdit && !isCubicGraphqlBot(node.editor)) {
    return { valid: false, latestEditIso: null };
  }
  if (anyEdit && totalCount === 0) {
    return { valid: false, latestEditIso: null };
  }
  let latestEditIso: string | null = null;
  let latestEditMs = Number.NEGATIVE_INFINITY;
  for (const rawEdit of nodes) {
    const edit = gh.asObject(rawEdit);
    if (!edit || !isCubicGraphqlBot(edit.editor)) return { valid: false, latestEditIso: null };
    const editedAt = readRequiredIso(edit.editedAt);
    if (
      !editedAt.ok ||
      editedAt.ms > updatedMs ||
      (createdMs !== null && editedAt.ms < createdMs)
    ) {
      return { valid: false, latestEditIso: null };
    }
    if (editedAt.ms >= latestEditMs) {
      latestEditMs = editedAt.ms;
      latestEditIso = editedAt.iso;
    }
  }
  return { valid: true, latestEditIso };
}

const matchesHeadPrefix = (prefix: string, headSha: string): boolean =>
  prefix.length === 40 ? prefix === headSha : headSha.startsWith(prefix);

function selectReceipt(
  list: readonly CodexReceiptEvidence[],
  headSha: string,
): CodexReceiptEvidence | null {
  const matches = list.filter((receipt) => matchesHeadPrefix(receipt.commitPrefix, headSha));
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
  const restSubmitted = readRequiredIso(latestCubic.submitted_at);
  const baseReport: CubicReviewReportEvidence = {
    commitSha: String(latestCubic.commit_id),
    state: String(latestCubic.state ?? ""),
    body: String(latestCubic.body),
    submittedAt: restSubmitted.ok ? restSubmitted.iso : null,
    effectivePublishedAt: restSubmitted.ok ? restSubmitted.iso : null,
  };
  const nodeId = str(latestCubic.node_id);
  const reviewId = latestCubic.id;
  if (
    !restSubmitted.ok ||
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
    (typeof node.id === "string" && node.id !== nodeId) ||
    String(node.fullDatabaseId ?? "") !== String(reviewId) ||
    commitRecord?.oid !== headSha ||
    node.body !== baseReport.body ||
    String(node.state ?? "").toUpperCase() !== baseReport.state.toUpperCase() ||
    !isCubicGraphqlBot(node.author) ||
    typeof node.includesCreatedEdit !== "boolean"
  ) {
    return { ...baseReport, tampered: true };
  }
  const nodeSubmitted = readRequiredIso(node.submittedAt);
  const nodeUpdated = readRequiredIso(node.updatedAt);
  const nodeCreated = readOptionalIso(node, "createdAt");
  const nodePublished = readOptionalIso(node, "publishedAt");
  const nodeLastEdited = readOptionalIso(node, "lastEditedAt");
  if (
    !nodeSubmitted.ok ||
    !nodeUpdated.ok ||
    !nodeCreated.ok ||
    !nodePublished.ok ||
    !nodeLastEdited.ok ||
    restSubmitted.ms !== nodeSubmitted.ms ||
    nodeSubmitted.ms > nodeUpdated.ms
  ) {
    return { ...baseReport, tampered: true };
  }
  if (nodeCreated.ms !== null && nodeCreated.ms > nodeUpdated.ms) {
    return { ...baseReport, tampered: true };
  }
  if (
    nodePublished.ms !== null &&
    (nodePublished.ms > nodeUpdated.ms ||
      (nodeCreated.ms !== null && nodeCreated.ms > nodePublished.ms))
  ) {
    return { ...baseReport, tampered: true };
  }
  const originFloorMs = Math.min(
    nodeSubmitted.ms,
    ...(nodeCreated.ms !== null ? [nodeCreated.ms] : []),
  );
  const initialCeilingMs = Math.max(
    nodeSubmitted.ms,
    nodeCreated.ms ?? nodeSubmitted.ms,
    nodePublished.ms ?? nodeSubmitted.ms,
  );
  if (
    nodeLastEdited.ms !== null &&
    (nodeLastEdited.ms < originFloorMs || nodeLastEdited.ms > nodeUpdated.ms)
  ) {
    return { ...baseReport, tampered: true };
  }
  const editDetected =
    node.includesCreatedEdit ||
    nodeLastEdited.iso !== null ||
    node.editor !== null ||
    nodeUpdated.ms > initialCeilingMs;
  const history = verifyEditHistory(node, originFloorMs, nodeUpdated.ms, editDetected);
  if (!history.valid) {
    return { ...baseReport, submittedAt: nodeSubmitted.iso, tampered: true };
  }
  const effectivePublishedAt =
    pickLatestIsoTimestamp([
      nodeSubmitted.iso,
      nodePublished.iso,
      nodeLastEdited.iso,
      history.latestEditIso,
      nodeUpdated.iso,
    ]) ?? nodeSubmitted.iso;
  return {
    ...baseReport,
    submittedAt: nodeSubmitted.iso,
    effectivePublishedAt,
    tampered: false,
  };
}

function mapActor(raw: unknown): ReviewCommentAuthor | null {
  if (raw === null || raw === undefined) return null;
  const entry = gh.asObject(raw);
  if (!entry || typeof entry.__typename !== "string" || typeof entry.login !== "string")
    throw new Error("Malformed GraphQL actor");
  const base = { __typename: entry.__typename, login: entry.login };
  return typeof entry.databaseId === "number" ? { ...base, databaseId: entry.databaseId } : base;
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readEditMetadata(node: JsonObject) {
  const edits = gh.asObject(node.userContentEdits);
  return {
    includesCreatedEdit: node.includesCreatedEdit !== false,
    lastEditedAt: str(node.lastEditedAt),
    editorPresent: node.editor !== null && node.editor !== undefined,
    editCount: isNonNegativeInt(edits?.totalCount) ? edits.totalCount : null,
    editsHasNextPage: gh.asObject(edits?.pageInfo)?.hasNextPage !== false,
  };
}

function mapThreadComment(raw: JsonObject, threadId: string): CodexHeadThreadCommentEvidence {
  if (
    typeof raw.id !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.body !== "string" ||
    typeof raw.isMinimized !== "boolean"
  ) {
    throw new Error(`Malformed GraphQL review thread comment in ${threadId}`);
  }
  return {
    id: raw.id,
    createdAt: raw.createdAt,
    body: raw.body,
    isMinimized: raw.isMinimized,
    pullRequestReviewId: str(gh.asObject(raw.pullRequestReview)?.id),
    author: mapActor(raw.author),
    ...readEditMetadata(raw),
  };
}

function mapHeadReview(row: JsonObject): CodexHeadReviewEvidence {
  const totalCount = gh.asObject(row.comments)?.totalCount;
  if (
    typeof row.id !== "string" ||
    typeof row.state !== "string" ||
    typeof row.body !== "string" ||
    !isNonNegativeInt(totalCount)
  ) {
    throw new Error("Malformed GraphQL pull request review");
  }
  return {
    id: row.id,
    state: row.state,
    body: row.body,
    commitOid: str(gh.asObject(row.commit)?.oid),
    submittedAt: str(row.submittedAt),
    author: mapActor(row.author),
    commentsTotalCount: totalCount,
    ...readEditMetadata(row),
  };
}

async function fetchCodexSameHeadEvidence(repository: string, pr: number, options: Options) {
  const [owner, name] = repository.split("/");
  if (!owner || !name || repository.split("/").length !== 2)
    throw new Error(`Invalid repository: "${repository}"`);
  const fetchPr = (query: string, field: "reviews" | "reviewThreads") =>
    gh.paginatePullRequestConnection<JsonObject>(async (cursor) => {
      const data = await gh.githubGraphql<{
        repository?: { pullRequest?: Record<string, gh.GraphqlConnection<JsonObject>> };
      }>(query, { owner, name, number: pr, after: cursor }, options);
      const connection = data.repository?.pullRequest?.[field];
      if (!connection) throw new Error(`Missing ${field} connection`);
      return connection;
    });
  const [rawReviews, rawThreads] = await Promise.all([
    fetchPr(CODEX_REVIEWS_QUERY, "reviews"),
    fetchPr(CODEX_THREADS_QUERY, "reviewThreads"),
  ]);
  const headThreads: CodexHeadThreadEvidence[] = [];
  for (const row of rawThreads) {
    const c = row.comments as
      (gh.GraphqlConnection<JsonObject> & { readonly totalCount?: unknown }) | undefined;
    if (
      typeof row.id !== "string" ||
      typeof row.isResolved !== "boolean" ||
      !Array.isArray(c?.nodes) ||
      !c.pageInfo ||
      !isNonNegativeInt(c.totalCount)
    )
      throw new Error("Malformed GraphQL review thread");
    const nodes = [...c.nodes];
    if (c.pageInfo.hasNextPage) {
      if (!c.pageInfo.endCursor) throw new Error(`Missing endCursor for ${row.id} comments`);
      const rest = await gh.paginatePullRequestConnection<JsonObject>(
        async (cursor) => {
          const d = await gh.githubGraphql<{
            node?: { comments?: gh.GraphqlConnection<JsonObject> };
          }>(CODEX_THREAD_COMMENTS_QUERY, { threadId: row.id, after: cursor }, options);
          if (!d.node?.comments) throw new Error(`Missing comments page for ${row.id}`);
          return d.node.comments;
        },
        { initialCursor: c.pageInfo.endCursor },
      );
      nodes.push(...rest);
    }
    headThreads.push({
      id: row.id,
      isResolved: row.isResolved,
      resolvedBy: mapActor(row.resolvedBy),
      commentsTotalCount: c.totalCount,
      comments: nodes.map((item) => mapThreadComment(item, String(row.id))),
    });
  }
  return { headReviews: rawReviews.map(mapHeadReview), headThreads };
}

function shouldFetchSameHeadEvidence(
  body: string | null,
  receipt: CodexReceiptEvidence | null,
  reviews: readonly JsonObject[],
  headSha: string,
): boolean {
  const s = parseCodexReviewState(body);
  const sec = s?.securityReview;
  return (
    !!s?.hasCodeReview &&
    s.commitSha === headSha &&
    s.status === "completed" &&
    s.hasAnyFindings === true &&
    !(sec?.commitSha === headSha && (sec.hasAnyFindings || sec.hasUnresolvedFindings)) &&
    !(receipt && matchesHeadPrefix(receipt.commitPrefix, headSha)) &&
    reviews.some((r) => isBot(r.user, CODEX_BOT_USER_ID, CODEX_LOGINS) && r.commit_id === headSha)
  );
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
  const selectedCodeReceipt = selectReceipt(codeReceipts, headSha);
  const fetchSameHead = shouldFetchSameHeadEvidence(
    commentBody,
    selectedCodeReceipt,
    reviews.items,
    headSha,
  );
  const sameHead = fetchSameHead
    ? await fetchCodexSameHeadEvidence(repository, pullRequestNumber, options)
    : null;
  const cubicRuns = checkRuns.filter(
    (run) =>
      run.appId === CUBIC_APP_ID &&
      run.name === "cubic · AI code reviewer" &&
      run.headSha === headSha,
  );
  const cubicReviews = reviews.items.filter(
    (r) =>
      isBot(r.user, CUBIC_BOT_USER_ID, CUBIC_LOGINS) &&
      r.commit_id === headSha &&
      typeof r.body === "string",
  );
  const latestCubic = cubicReviews[cubicReviews.length - 1];
  const reviewReport = latestCubic
    ? await verifyCubicReviewPublication(latestCubic, headSha, options)
    : null;
  return {
    codex: {
      commentBody,
      codeReceipt: selectedCodeReceipt,
      securityReceipt: selectReceipt(securityReceipts, headSha),
      ...(sameHead ?? {}),
    },
    cubic: { checkRun: cubicRuns[cubicRuns.length - 1] ?? null, reviewReport },
  };
}
