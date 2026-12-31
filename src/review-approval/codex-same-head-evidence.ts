import * as gh from "./github-client.ts";
import { parseCodexReviewState, type CodexReceiptEvidence } from "./provider-codex.ts";
import {
  CODEX_BOT_USER_ID,
  type CodexHeadReviewEvidence,
  type CodexHeadThreadCommentEvidence,
  type CodexHeadThreadEvidence,
  type ReviewCommentAuthor,
} from "./thread-policy.ts";

type JsonObject = Record<string, unknown>;
type Options = gh.GitHubRequestOptions;

const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const ACTOR_FIELDS = `__typename login ... on Bot{databaseId} ... on User{databaseId}`;
const COMMENT_FIELDS = `id createdAt lastEditedAt includesCreatedEdit isMinimized body pullRequestReview{id} author{${ACTOR_FIELDS}} editor{${ACTOR_FIELDS}} userContentEdits(first:1){totalCount pageInfo{hasNextPage}}`;
const CODEX_REVIEWS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id state body submittedAt lastEditedAt includesCreatedEdit commit{oid} author{${ACTOR_FIELDS}} editor{${ACTOR_FIELDS}} comments(first:1){totalCount} userContentEdits(first:1){totalCount pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}}}`;
const CODEX_THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved resolvedBy{${ACTOR_FIELDS}} comments(first:100){totalCount nodes{${COMMENT_FIELDS}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}`;
const CODEX_THREAD_COMMENTS_QUERY = `query($threadId:ID!,$after:String){node(id:$threadId){... on PullRequestReviewThread{comments(first:100,after:$after){totalCount nodes{${COMMENT_FIELDS}} pageInfo{hasNextPage endCursor}}}}}`;

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null);

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const matchesHeadPrefix = (prefix: string, headSha: string): boolean =>
  prefix.length === 40 ? prefix === headSha : headSha.startsWith(prefix);

function isCodexRestBot(user: unknown): boolean {
  const record = gh.asObject(user);
  return (
    record !== null &&
    (record.id === CODEX_BOT_USER_ID ||
      (record.type === "Bot" &&
        typeof record.login === "string" &&
        CODEX_LOGINS.has(record.login.trim().toLowerCase())))
  );
}

function mapGraphqlActor(rawActor: unknown): ReviewCommentAuthor | null {
  if (rawActor === null || rawActor === undefined) return null;
  const entry = gh.asObject(rawActor);
  if (!entry || typeof entry.__typename !== "string" || typeof entry.login !== "string") {
    throw new Error("Malformed GraphQL actor");
  }
  const baseActor = { __typename: entry.__typename, login: entry.login };
  return typeof entry.databaseId === "number"
    ? { ...baseActor, databaseId: entry.databaseId }
    : baseActor;
}

function readEditMetadata(node: JsonObject) {
  const editsConnection = gh.asObject(node.userContentEdits);
  const pageInfo = gh.asObject(editsConnection?.pageInfo);
  return {
    includesCreatedEdit: node.includesCreatedEdit !== false,
    lastEditedAt: asString(node.lastEditedAt),
    editorPresent: node.editor !== null && node.editor !== undefined,
    editCount: isNonNegativeInteger(editsConnection?.totalCount)
      ? editsConnection.totalCount
      : null,
    editsHasNextPage: pageInfo?.hasNextPage !== false,
  };
}

function mapThreadComment(
  rawComment: JsonObject,
  threadId: string,
): CodexHeadThreadCommentEvidence {
  if (
    typeof rawComment.id !== "string" ||
    typeof rawComment.createdAt !== "string" ||
    typeof rawComment.body !== "string" ||
    typeof rawComment.isMinimized !== "boolean"
  ) {
    throw new Error(`Malformed GraphQL review thread comment in ${threadId}`);
  }
  return {
    id: rawComment.id,
    createdAt: rawComment.createdAt,
    body: rawComment.body,
    isMinimized: rawComment.isMinimized,
    pullRequestReviewId: asString(gh.asObject(rawComment.pullRequestReview)?.id),
    author: mapGraphqlActor(rawComment.author),
    ...readEditMetadata(rawComment),
  };
}

function mapHeadReview(rawReview: JsonObject): CodexHeadReviewEvidence {
  const totalCount = gh.asObject(rawReview.comments)?.totalCount;
  if (
    typeof rawReview.id !== "string" ||
    typeof rawReview.state !== "string" ||
    typeof rawReview.body !== "string" ||
    !isNonNegativeInteger(totalCount)
  ) {
    throw new Error("Malformed GraphQL pull request review");
  }
  return {
    id: rawReview.id,
    state: rawReview.state,
    body: rawReview.body,
    commitOid: asString(gh.asObject(rawReview.commit)?.oid),
    submittedAt: asString(rawReview.submittedAt),
    author: mapGraphqlActor(rawReview.author),
    commentsTotalCount: totalCount,
    ...readEditMetadata(rawReview),
  };
}

export async function fetchCodexSameHeadEvidence(
  repository: string,
  pullRequestNumber: number,
  options: Options,
): Promise<{
  readonly headReviews: readonly CodexHeadReviewEvidence[];
  readonly headThreads: readonly CodexHeadThreadEvidence[];
}> {
  const repositorySegments = repository.split("/");
  const [owner, name] = repositorySegments;
  if (!owner || !name || repositorySegments.length !== 2) {
    throw new Error(`Invalid repository: "${repository}"`);
  }
  const fetchPullRequestConnection = (query: string, field: "reviews" | "reviewThreads") =>
    gh.paginatePullRequestConnection<JsonObject>(async (cursor) => {
      const responseData = await gh.githubGraphql<{
        repository?: { pullRequest?: Record<string, gh.GraphqlConnection<JsonObject>> };
      }>(query, { owner, name, number: pullRequestNumber, after: cursor }, options);
      const connection = responseData.repository?.pullRequest?.[field];
      if (!connection) throw new Error(`Missing ${field} connection`);
      return connection;
    });
  const [rawReviews, rawThreads] = await Promise.all([
    fetchPullRequestConnection(CODEX_REVIEWS_QUERY, "reviews"),
    fetchPullRequestConnection(CODEX_THREADS_QUERY, "reviewThreads"),
  ]);
  const headThreads: CodexHeadThreadEvidence[] = [];
  for (const rawThread of rawThreads) {
    const commentsConnection = rawThread.comments as
      (gh.GraphqlConnection<JsonObject> & { readonly totalCount?: unknown }) | undefined;
    if (
      typeof rawThread.id !== "string" ||
      typeof rawThread.isResolved !== "boolean" ||
      !Array.isArray(commentsConnection?.nodes) ||
      !commentsConnection.pageInfo ||
      !isNonNegativeInteger(commentsConnection.totalCount)
    ) {
      throw new Error("Malformed GraphQL review thread");
    }
    const commentNodes = [...commentsConnection.nodes];
    if (commentsConnection.pageInfo.hasNextPage) {
      if (!commentsConnection.pageInfo.endCursor) {
        throw new Error(`Missing endCursor for ${rawThread.id} comments`);
      }
      const remainingComments = await gh.paginatePullRequestConnection<JsonObject>(
        async (cursor) => {
          const responseData = await gh.githubGraphql<{
            node?: { comments?: gh.GraphqlConnection<JsonObject> };
          }>(CODEX_THREAD_COMMENTS_QUERY, { threadId: rawThread.id, after: cursor }, options);
          if (!responseData.node?.comments) {
            throw new Error(`Missing comments page for ${rawThread.id}`);
          }
          return responseData.node.comments;
        },
        { initialCursor: commentsConnection.pageInfo.endCursor },
      );
      commentNodes.push(...remainingComments);
    }
    headThreads.push({
      id: rawThread.id,
      isResolved: rawThread.isResolved,
      resolvedBy: mapGraphqlActor(rawThread.resolvedBy),
      commentsTotalCount: commentsConnection.totalCount,
      comments: commentNodes.map((commentNode) =>
        mapThreadComment(commentNode, String(rawThread.id)),
      ),
    });
  }
  return { headReviews: rawReviews.map(mapHeadReview), headThreads };
}

export function shouldFetchSameHeadEvidence(
  commentBody: string | null,
  codeReceipt: CodexReceiptEvidence | null,
  reviews: readonly JsonObject[],
  headSha: string,
): boolean {
  const reviewState = parseCodexReviewState(commentBody);
  if (
    !reviewState?.hasCodeReview ||
    reviewState.commitSha !== headSha ||
    reviewState.status !== "completed" ||
    reviewState.hasAnyFindings !== true
  ) {
    return false;
  }
  const securityReview = reviewState.securityReview;
  if (
    securityReview?.commitSha === headSha &&
    (securityReview.hasAnyFindings === true || securityReview.hasUnresolvedFindings === true)
  ) {
    return false;
  }
  const receiptMatchesHead =
    codeReceipt !== null && matchesHeadPrefix(codeReceipt.commitPrefix, headSha);
  if (
    receiptMatchesHead &&
    (codeReceipt.edited === true || reviewState.hasUnresolvedFindings === false)
  ) {
    return false;
  }
  return reviews.some((review) => isCodexRestBot(review.user) && review.commit_id === headSha);
}
