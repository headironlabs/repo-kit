export type ReviewProviderName = "codex" | "cubic";

export interface ReviewCommentAuthor {
  readonly __typename: string;
  readonly login: string;
  readonly databaseId?: number | null;
}

export interface ReviewThreadComment {
  readonly createdAt: string;
  readonly body: string;
  readonly author: ReviewCommentAuthor | null;
}

export interface ReviewThreadSummary {
  readonly id: string;
  readonly isResolved: boolean;
  readonly resolvedBy?: ReviewCommentAuthor | null;
  readonly comments: readonly ReviewThreadComment[];
}

export interface CodexEditableState {
  readonly includesCreatedEdit: boolean;
  readonly lastEditedAt?: string | null;
  readonly editorPresent?: boolean;
  readonly editCount?: number | null;
  readonly editsHasNextPage?: boolean;
}

export interface CodexHeadReviewEvidence extends CodexEditableState {
  readonly id: string;
  readonly state: string;
  readonly body: string;
  readonly commitOid: string | null;
  readonly submittedAt: string | null;
  readonly author: ReviewCommentAuthor | null;
  readonly commentsTotalCount: number;
}

export interface CodexHeadThreadCommentEvidence extends CodexEditableState {
  readonly id: string;
  readonly createdAt: string;
  readonly body: string;
  readonly isMinimized: boolean;
  readonly pullRequestReviewId: string | null;
  readonly author: ReviewCommentAuthor | null;
}

export interface CodexHeadThreadEvidence {
  readonly id: string;
  readonly isResolved: boolean;
  readonly resolvedBy: ReviewCommentAuthor | null;
  readonly commentsTotalCount: number;
  readonly comments: readonly CodexHeadThreadCommentEvidence[];
}

export interface SameHeadCodeDispositionInput {
  readonly headSha: string;
  readonly latestBaseChangeAt: string | null;
  readonly operatorActorIds: readonly number[] | undefined;
  readonly headReviews: readonly CodexHeadReviewEvidence[] | undefined;
  readonly headThreads: readonly CodexHeadThreadEvidence[] | undefined;
  readonly matchSuggestionsBody: (body: string) => string | null;
  readonly matchCleanSecurityBody: (body: string) => string | null;
  readonly stripComments: (body: string) => string;
}

export const CODEX_APP_ID = 1144995;
export const CODEX_BOT_USER_ID = 199175422;
export const CUBIC_APP_ID = 1082092;
export const CUBIC_BOT_USER_ID = 191113872;

export const CODEX_SECURITY_FINDING_MARKER_PATTERN =
  /<!--\s*codex-security-review-finding:v1\s*-->/i;

const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CUBIC_LOGINS = new Set(["cubic-dev-ai", "cubic-dev-ai[bot]"]);
const CUBIC_ADDRESSED_PATTERN = /✅\s*Addressed in\s+\[`[a-f0-9]{7,40}`\]/;
const DISPOSITION_KEYWORD_PATTERN = /\b(?:deferred|declined)\b/i;
const NEGATED_DISPOSITION_PATTERN = /\bnot\s+(?:deferred|declined)\b/i;

function isValidAuthorField(author: unknown): author is ReviewCommentAuthor | null {
  if (author === null) return true;
  if (typeof author !== "object") return false;
  const candidate = author as { __typename?: unknown; login?: unknown };
  return typeof candidate.__typename === "string" && typeof candidate.login === "string";
}

function normalizedLogin(author: ReviewCommentAuthor): string {
  return author.login.trim().toLowerCase();
}

export function isCodexBot(author: ReviewCommentAuthor | null): boolean {
  if (!author || author.__typename !== "Bot" || typeof author.login !== "string") {
    return false;
  }
  return CODEX_LOGINS.has(normalizedLogin(author));
}

export function isCubicBot(author: ReviewCommentAuthor | null): boolean {
  if (!author || author.__typename !== "Bot" || typeof author.login !== "string") {
    return false;
  }
  return CUBIC_LOGINS.has(normalizedLogin(author));
}

/**
 * Matches Cubic in GraphQL `resolvedBy` fields, where GitHub reports bot actors
 * with `__typename: "User"` and a `[bot]` suffix.
 */
export function isCubicIdentity(author: ReviewCommentAuthor | null): boolean {
  if (!author || typeof author.login !== "string") return false;
  if (author.__typename !== "Bot" && author.__typename !== "User") return false;
  return CUBIC_LOGINS.has(normalizedLogin(author));
}

export function isValidDispositionReplyAuthor(author: ReviewCommentAuthor | null): boolean {
  if (!author || author.__typename !== "User" || typeof author.login !== "string") {
    return false;
  }
  const login = normalizedLogin(author);
  if (!login || login.endsWith("[bot]")) return false;
  return !CODEX_LOGINS.has(login) && !CUBIC_LOGINS.has(login);
}

interface ParsedThreadComment {
  readonly comment: ReviewThreadComment;
  readonly createdAtMilliseconds: number;
}

function parseResolvedThreadComments(
  thread: ReviewThreadSummary,
):
  | { readonly comments: readonly ParsedThreadComment[]; readonly error?: undefined }
  | { readonly error: string } {
  if (thread.resolvedBy !== undefined && !isValidAuthorField(thread.resolvedBy)) {
    return { error: `Resolved review thread ${thread.id} contains an invalid resolver identity` };
  }
  const parsed: ParsedThreadComment[] = [];
  for (const comment of thread.comments) {
    if (!isValidAuthorField(comment.author)) {
      return {
        error: `Resolved review thread ${thread.id} contains a comment with an invalid author`,
      };
    }
    if (typeof comment.createdAt !== "string") {
      return {
        error: `Resolved review thread ${thread.id} contains a comment with an invalid timestamp`,
      };
    }
    const createdAtMilliseconds = Date.parse(comment.createdAt);
    if (!Number.isFinite(createdAtMilliseconds)) {
      return {
        error: `Resolved review thread ${thread.id} contains a comment with an invalid timestamp`,
      };
    }
    parsed.push({ comment, createdAtMilliseconds });
  }
  return { comments: parsed };
}

function hasSubsequentHumanReply(
  parsedComments: readonly ParsedThreadComment[],
  initialBotMilliseconds: number,
): boolean {
  return parsedComments.some(
    ({ comment, createdAtMilliseconds }) =>
      createdAtMilliseconds > initialBotMilliseconds &&
      isValidDispositionReplyAuthor(comment.author) &&
      typeof comment.body === "string" &&
      comment.body.trim().length > 0,
  );
}

function evaluateThreadForProviders(
  thread: ReviewThreadSummary,
  checkCodex: boolean,
  checkCubic: boolean,
): string[] {
  const parsedResult = parseResolvedThreadComments(thread);
  if (parsedResult.error !== undefined) {
    return [parsedResult.error];
  }
  const reasons: string[] = [];
  const parsedComments = parsedResult.comments;

  let initialCodexMilliseconds = Number.POSITIVE_INFINITY;
  let initialCubicMilliseconds = Number.POSITIVE_INFINITY;
  let hasCubicAddressedMarker = false;

  for (const { comment, createdAtMilliseconds } of parsedComments) {
    if (isCodexBot(comment.author) && createdAtMilliseconds < initialCodexMilliseconds) {
      initialCodexMilliseconds = createdAtMilliseconds;
    }
    if (isCubicBot(comment.author)) {
      if (createdAtMilliseconds < initialCubicMilliseconds) {
        initialCubicMilliseconds = createdAtMilliseconds;
      }
      if (typeof comment.body === "string" && CUBIC_ADDRESSED_PATTERN.test(comment.body)) {
        hasCubicAddressedMarker = true;
      }
    }
  }

  if (
    checkCodex &&
    initialCodexMilliseconds < Number.POSITIVE_INFINITY &&
    !hasSubsequentHumanReply(parsedComments, initialCodexMilliseconds)
  ) {
    reasons.push(
      `Resolved Codex review thread ${thread.id} is missing a subsequent non-bot disposition reply`,
    );
  }

  if (checkCubic && initialCubicMilliseconds < Number.POSITIVE_INFINITY) {
    const resolvedByCubicWithProof =
      isCubicIdentity(thread.resolvedBy ?? null) && hasCubicAddressedMarker;
    if (
      !resolvedByCubicWithProof &&
      !hasSubsequentHumanReply(parsedComments, initialCubicMilliseconds)
    ) {
      reasons.push(
        `Resolved Cubic review thread ${thread.id} is missing a subsequent non-bot disposition reply or verified auto-resolution`,
      );
    }
  }

  return reasons;
}

export function evaluateCodexThreadDispositions(threads: readonly ReviewThreadSummary[]): string[] {
  const reasons: string[] = [];
  for (const thread of threads) {
    if (!thread.isResolved) continue;
    reasons.push(...evaluateThreadForProviders(thread, true, false));
  }
  return reasons;
}

export function evaluateReviewThreadDispositions(
  threads: readonly ReviewThreadSummary[],
  acceptedProviders: readonly ReviewProviderName[] = ["codex", "cubic"],
): string[] {
  const checkCodex = acceptedProviders.includes("codex");
  const checkCubic = acceptedProviders.includes("cubic");
  const reasons: string[] = [];
  for (const thread of threads) {
    if (!thread.isResolved) continue;
    reasons.push(...evaluateThreadForProviders(thread, checkCodex, checkCubic));
  }
  return reasons;
}

function isSafePositiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isVerifiedCodexBotActor(actor: ReviewCommentAuthor | null | undefined): boolean {
  return (
    actor !== null &&
    actor !== undefined &&
    actor.__typename === "Bot" &&
    actor.databaseId === CODEX_BOT_USER_ID
  );
}

function isTrustedOperatorActor(
  actor: ReviewCommentAuthor | null | undefined,
  trustedIds: ReadonlySet<number>,
): boolean {
  if (!actor || actor.__typename !== "User" || typeof actor.login !== "string") return false;
  const login = normalizedLogin(actor);
  if (!login || login.endsWith("[bot]")) return false;
  return isSafePositiveId(actor.databaseId) && trustedIds.has(actor.databaseId);
}

function isStrictlyUnedited(item: CodexEditableState): boolean {
  if (item.includesCreatedEdit !== false) return false;
  if (item.lastEditedAt !== undefined && item.lastEditedAt !== null) return false;
  if (item.editorPresent === true) return false;
  if (item.editCount !== undefined && item.editCount !== 0) return false;
  if (item.editsHasNextPage === true) return false;
  return true;
}

function parseTimestamp(value: string | null | undefined): number {
  if (typeof value !== "string" || value.length === 0) return Number.NaN;
  return Date.parse(value);
}

function findRootComment(
  comments: readonly CodexHeadThreadCommentEvidence[],
): { readonly root: CodexHeadThreadCommentEvidence; readonly rootMilliseconds: number } | null {
  if (comments.length === 0) return null;
  let root = comments[0]!;
  let rootMilliseconds = parseTimestamp(root.createdAt);
  if (!Number.isFinite(rootMilliseconds)) return null;
  for (let index = 1; index < comments.length; index += 1) {
    const candidate = comments[index]!;
    const candidateMilliseconds = parseTimestamp(candidate.createdAt);
    if (!Number.isFinite(candidateMilliseconds)) return null;
    if (candidateMilliseconds < rootMilliseconds) {
      root = candidate;
      rootMilliseconds = candidateMilliseconds;
    }
  }
  return { root, rootMilliseconds };
}

function hasValidSameHeadThreadDisposition(
  thread: CodexHeadThreadEvidence,
  trustedIds: ReadonlySet<number>,
  stripComments: (body: string) => string,
): boolean {
  if (thread.isResolved !== true) return false;
  if (!isTrustedOperatorActor(thread.resolvedBy, trustedIds)) return false;
  if (
    typeof thread.commentsTotalCount !== "number" ||
    !Number.isSafeInteger(thread.commentsTotalCount) ||
    thread.commentsTotalCount < 0 ||
    thread.comments.length < thread.commentsTotalCount
  ) {
    return false;
  }
  for (const comment of thread.comments) {
    if (CODEX_SECURITY_FINDING_MARKER_PATTERN.test(comment.body)) return false;
  }
  const rootInfo = findRootComment(thread.comments);
  if (!rootInfo) return false;
  const { root, rootMilliseconds } = rootInfo;
  if (
    root.isMinimized !== false ||
    !isStrictlyUnedited(root) ||
    !isVerifiedCodexBotActor(root.author)
  ) {
    return false;
  }
  return thread.comments.some((comment) => {
    if (comment.id === root.id) return false;
    const replyMilliseconds = parseTimestamp(comment.createdAt);
    if (!Number.isFinite(replyMilliseconds) || replyMilliseconds <= rootMilliseconds) return false;
    if (comment.isMinimized !== false || !isStrictlyUnedited(comment)) return false;
    if (!isTrustedOperatorActor(comment.author, trustedIds)) return false;
    const cleanedBody = stripComments(comment.body);
    if (cleanedBody.includes("<!--")) return false;
    if (NEGATED_DISPOSITION_PATTERN.test(cleanedBody)) return false;
    return DISPOSITION_KEYWORD_PATTERN.test(cleanedBody);
  });
}

function isAllowedHeadReviewState(state: string): boolean {
  const normalizedState = state.toUpperCase();
  return normalizedState === "COMMENTED" || normalizedState === "APPROVED";
}

function matchesUniqueHeadPrefix(
  prefix: string | null,
  headSha: string,
  knownCommitOids: ReadonlySet<string>,
): boolean {
  if (prefix === null) return false;
  const matchesHead = prefix.length === 40 ? prefix === headSha : headSha.startsWith(prefix);
  if (!matchesHead) return false;
  for (const oid of knownCommitOids) {
    if (oid !== headSha && oid.startsWith(prefix)) return false;
  }
  return true;
}

function isVerifiedOldCommitCodexThread(
  thread: CodexHeadThreadEvidence,
  oldCommitReviewIds: ReadonlySet<string>,
  headReviewIds: ReadonlySet<string>,
): boolean {
  const rootInfo = findRootComment(thread.comments);
  return (
    rootInfo !== null &&
    isVerifiedCodexBotActor(rootInfo.root.author) &&
    rootInfo.root.pullRequestReviewId !== null &&
    oldCommitReviewIds.has(rootInfo.root.pullRequestReviewId) &&
    !thread.comments.some(
      (comment) =>
        comment.pullRequestReviewId !== null && headReviewIds.has(comment.pullRequestReviewId),
    )
  );
}

export function hasValidSameHeadCodeDispositions(input: SameHeadCodeDispositionInput): boolean {
  if (!input.operatorActorIds || input.operatorActorIds.length === 0) return false;
  if (!input.headReviews || !input.headThreads) return false;
  const trustedIds = new Set<number>();
  for (const actorId of input.operatorActorIds) {
    if (!isSafePositiveId(actorId)) return false;
    trustedIds.add(actorId);
  }
  const baseChangeMilliseconds =
    input.latestBaseChangeAt === null ? null : parseTimestamp(input.latestBaseChangeAt);
  if (baseChangeMilliseconds !== null && !Number.isFinite(baseChangeMilliseconds)) return false;

  const knownCommitOids = new Set<string>();
  const oldCommitReviewIds = new Set<string>();
  const codexHeadReviews: CodexHeadReviewEvidence[] = [];
  for (const review of input.headReviews) {
    if (!isVerifiedCodexBotActor(review.author)) continue;
    if (typeof review.commitOid === "string" && review.commitOid.length > 0) {
      knownCommitOids.add(review.commitOid);
      if (/^[a-f0-9]{40}$/.test(review.commitOid) && review.commitOid !== input.headSha) {
        oldCommitReviewIds.add(review.id);
        continue;
      }
    }
    if (review.commitOid !== input.headSha) continue;
    codexHeadReviews.push(review);
  }

  const headReviewIds = new Set(codexHeadReviews.map((review) => review.id));
  for (const review of codexHeadReviews) {
    if (CODEX_SECURITY_FINDING_MARKER_PATTERN.test(review.body)) return false;
  }
  for (const thread of input.headThreads) {
    if (
      !isVerifiedOldCommitCodexThread(thread, oldCommitReviewIds, headReviewIds) &&
      thread.comments.some((comment) => CODEX_SECURITY_FINDING_MARKER_PATTERN.test(comment.body))
    ) {
      return false;
    }
  }

  let nonSecurityReviewCount = 0;
  for (const review of codexHeadReviews) {
    if (!isAllowedHeadReviewState(review.state) || !isStrictlyUnedited(review)) return false;
    if (
      typeof review.commentsTotalCount !== "number" ||
      !Number.isSafeInteger(review.commentsTotalCount) ||
      review.commentsTotalCount < 0
    ) {
      return false;
    }
    if (baseChangeMilliseconds !== null) {
      const submittedMilliseconds = parseTimestamp(review.submittedAt);
      if (
        !Number.isFinite(submittedMilliseconds) ||
        submittedMilliseconds <= baseChangeMilliseconds
      )
        return false;
    }
    const securityPrefix = input.matchCleanSecurityBody(review.body);
    if (securityPrefix !== null) {
      if (!matchesUniqueHeadPrefix(securityPrefix, input.headSha, knownCommitOids)) return false;
      const hasAnyLinkedThread = input.headThreads.some((thread) =>
        thread.comments.some((comment) => comment.pullRequestReviewId === review.id),
      );
      if (review.commentsTotalCount !== 0 || hasAnyLinkedThread) return false;
      continue;
    }
    nonSecurityReviewCount += 1;
    const prefix = input.matchSuggestionsBody(review.body);
    if (!matchesUniqueHeadPrefix(prefix, input.headSha, knownCommitOids)) return false;
    const linkedThreads = input.headThreads.filter((thread) => {
      const rootInfo = findRootComment(thread.comments);
      return rootInfo !== null && rootInfo.root.pullRequestReviewId === review.id;
    });
    if (linkedThreads.length < 1 || linkedThreads.length < review.commentsTotalCount) return false;
    for (const thread of linkedThreads) {
      if (!hasValidSameHeadThreadDisposition(thread, trustedIds, input.stripComments)) {
        return false;
      }
    }
  }
  for (const thread of input.headThreads) {
    if (isVerifiedOldCommitCodexThread(thread, oldCommitReviewIds, headReviewIds)) continue;
    const hasUnboundOrCurrentCodexComment = thread.comments.some(
      (comment) =>
        isVerifiedCodexBotActor(comment.author) &&
        (comment.pullRequestReviewId === null ||
          !oldCommitReviewIds.has(comment.pullRequestReviewId)),
    );
    if (!hasUnboundOrCurrentCodexComment) continue;
    const rootInfo = findRootComment(thread.comments);
    if (
      rootInfo !== null &&
      rootInfo.root.pullRequestReviewId !== null &&
      headReviewIds.has(rootInfo.root.pullRequestReviewId)
    ) {
      continue;
    }
    if (!hasValidSameHeadThreadDisposition(thread, trustedIds, input.stripComments)) {
      return false;
    }
  }
  return nonSecurityReviewCount > 0;
}
