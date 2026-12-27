export type ReviewProviderName = "codex" | "cubic";

export interface ReviewCommentAuthor {
  readonly __typename: string;
  readonly login: string;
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

export const CODEX_APP_ID = 1144995;
export const CODEX_BOT_USER_ID = 199175422;
export const CUBIC_APP_ID = 1082092;
export const CUBIC_BOT_USER_ID = 191113872;

const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CUBIC_LOGINS = new Set(["cubic-dev-ai", "cubic-dev-ai[bot]"]);
const CUBIC_ADDRESSED_PATTERN = /✅\s*Addressed in\s+\[`[a-f0-9]{7,40}`\]/;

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
    (checkCodex || initialCodexMilliseconds < Number.POSITIVE_INFINITY) &&
    initialCodexMilliseconds < Number.POSITIVE_INFINITY &&
    !hasSubsequentHumanReply(parsedComments, initialCodexMilliseconds)
  ) {
    reasons.push(
      `Resolved Codex review thread ${thread.id} is missing a subsequent non-bot disposition reply`,
    );
  }

  if (
    (checkCubic || initialCubicMilliseconds < Number.POSITIVE_INFINITY) &&
    initialCubicMilliseconds < Number.POSITIVE_INFINITY
  ) {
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
