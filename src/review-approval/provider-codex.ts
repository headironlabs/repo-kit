import {
  HEX_COMMIT_SHA_PATTERN,
  hasReportedFindings,
  stripHtmlComments,
} from "./provider-cubic.ts";
import {
  hasValidSameHeadCodeDispositions,
  type CodexHeadReviewEvidence,
  type CodexHeadThreadEvidence,
} from "./thread-policy.ts";

export interface CodexReviewEntry {
  readonly commitSha: string | null;
  readonly status: string | null;
  readonly hasAnyFindings: boolean | null;
  readonly hasUnresolvedFindings: boolean | null;
  readonly completedAt?: string | null;
}

export interface CodexReviewState extends CodexReviewEntry {
  readonly hasCodeReview: boolean;
  readonly securityReview: CodexReviewEntry | null;
}

export interface CodexReceiptEvidence {
  readonly commitPrefix: string;
  readonly createdAt: string;
  readonly edited?: boolean;
}

export interface CodexEvidenceInput {
  readonly headSha: string;
  readonly commentBody: string | null;
  readonly codeReceipt?: CodexReceiptEvidence | null;
  readonly securityReceipt?: CodexReceiptEvidence | null;
  readonly latestBaseChangeAt: string | null;
  readonly unresolvedThreadCount: number;
  readonly enforceSecurityReviewWhenPresent?: boolean;
  readonly operatorActorIds?: readonly number[];
  readonly headReviews?: readonly CodexHeadReviewEvidence[];
  readonly headThreads?: readonly CodexHeadThreadEvidence[];
}

type ReceiptClassification =
  | { readonly status: "none" }
  | { readonly status: "other-commit" }
  | { readonly status: "malformed" }
  | { readonly status: "invalid-current-head" }
  | {
      readonly status: "bound-current-head";
      readonly createdAt: string;
      readonly createdAtMilliseconds: number;
    };

const RECEIPT_ROUND_WINDOW_MILLISECONDS = 120_000;
const CODEX_STATE_MARKER_PREFIX = "codex-review-state:v1";
const WHITESPACE_CHAR_PATTERN = /\s/;
const CODEX_RECEIPT_COMMIT_PATTERN = /\*\*Reviewed commit:\*\* `([a-f0-9]{10,40})`/g;
const RECEIPT_PREFIX_PATTERN = /^[a-f0-9]{10,40}$/;
const CODEX_DETAILS_BODY_PATTERN =
  /^\[Your team has set up Codex to review pull requests in this repo\]\(https?:\/\/chatgpt\.com\/codex\/settings\/general\)\. Reviews are triggered when you - Open a pull request for review - Mark a draft as ready - Comment "@codex review"\. If Codex has suggestions, it will comment; otherwise it will react with 👍\. Codex can also answer questions or update the PR\. Try commenting "@codex address that feedback"\.$/;
const CODEX_SUGGESTIONS_REVIEW_BODY_PATTERN =
  /^<!--\s*codex-review-receipt:v1\s*-->\s+### 💡 Codex Review\s+Here are some automated review suggestions for this pull request\.\s+\*\*Reviewed commit:\*\*\s*`([a-f0-9]{7,40})`(?:\s+<details>\s*<summary>ℹ️ About Codex in GitHub<\/summary>([\s\S]*?)<\/details>)?(?:\s*<!--\s*codex-review-turn:[a-f0-9]+:[a-z_-]+\s*-->)?$/;
const CODEX_CLEAN_SECURITY_REVIEW_BODY_PATTERN =
  /^<!--\s*codex-review-receipt:v1\s*-->\s+(?:###\s+🔒\s+)?Codex Security Review(?::|\s+)\s*No security issues were found in this pull request\.\s+\*\*Reviewed commit:\*\*\s*`([a-f0-9]{7,40})`(?:\s+<details>\s*<summary>ℹ️ About Codex in GitHub<\/summary>([\s\S]*?)<\/details>)?(?:\s*<!--\s*codex-review-turn:[a-f0-9]+:[a-z_-]+\s*-->)?$/;

function isAllowedCodexDetailsContent(detailsBody: string | undefined): boolean {
  if (detailsBody === undefined) return true;
  if (
    detailsBody.includes("<!--") ||
    detailsBody.includes("-->") ||
    detailsBody.includes("--!>") ||
    /<\/?details\b/i.test(detailsBody)
  ) {
    return false;
  }
  const normalized = detailsBody
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return CODEX_DETAILS_BODY_PATTERN.test(normalized);
}

export function matchCodexSuggestionsReviewBody(body: string): string | null {
  if (typeof body !== "string" || hasReportedFindings(body)) return null;
  const match = CODEX_SUGGESTIONS_REVIEW_BODY_PATTERN.exec(body.trim());
  if (!match?.[1] || !isAllowedCodexDetailsContent(match[2])) return null;
  return match[1];
}

function matchCleanCodexSecurityReviewBody(body: string): string | null {
  if (typeof body !== "string" || hasReportedFindings(body)) return null;
  const match = CODEX_CLEAN_SECURITY_REVIEW_BODY_PATTERN.exec(body.trim());
  if (!match?.[1] || !isAllowedCodexDetailsContent(match[2])) return null;
  return match[1];
}

export function isUneditedComment(comment: {
  readonly createdAt: string;
  readonly updatedAt?: string | null;
  readonly lastEditedAt?: string | null;
}): boolean {
  if (comment.lastEditedAt !== undefined && comment.lastEditedAt !== null) {
    return false;
  }
  const createdMilliseconds = Date.parse(comment.createdAt);
  if (!Number.isFinite(createdMilliseconds)) return false;
  if (comment.updatedAt === undefined || comment.updatedAt === null) {
    return true;
  }
  const updatedMilliseconds = Date.parse(comment.updatedAt);
  return Number.isFinite(updatedMilliseconds) && createdMilliseconds === updatedMilliseconds;
}

function parseCodexEntry(value: unknown): CodexReviewEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  return {
    commitSha: typeof entry.commit_sha === "string" ? entry.commit_sha : null,
    status: typeof entry.status === "string" ? entry.status : null,
    hasAnyFindings: typeof entry.has_any_findings === "boolean" ? entry.has_any_findings : null,
    hasUnresolvedFindings:
      typeof entry.has_unresolved_findings === "boolean" ? entry.has_unresolved_findings : null,
  };
}

function extractSummaryCompletedAt(body: string, labelPattern: string): string | null {
  const prose = stripHtmlComments(body);
  const pattern = new RegExp(
    `${labelPattern}\\s*\\|\\s*✅\\s*\\*\\*Completed\\*\\*\\s*<relative-time datetime="([0-9T:.Z+-]+)">`,
    "g",
  );
  const matches = [...prose.matchAll(pattern)];
  if (matches.length !== 1 || !matches[0]?.[1]) return null;
  const timestamp = matches[0][1];
  return Number.isFinite(Date.parse(timestamp)) ? timestamp : null;
}

function skipWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && WHITESPACE_CHAR_PATTERN.test(text[cursor]!)) {
    cursor += 1;
  }
  return cursor;
}

function trimTrailingWhitespaceEnd(text: string, start: number, end: number): number {
  let cursor = end;
  while (cursor > start && WHITESPACE_CHAR_PATTERN.test(text[cursor - 1]!)) {
    cursor -= 1;
  }
  return cursor;
}

function findCodexStatePayload(body: string): string | null {
  let cursor = 0;
  let matchedPayload: string | null = null;
  while (cursor < body.length) {
    const commentStart = body.indexOf("<!--", cursor);
    if (commentStart === -1) break;
    const prefixStart = skipWhitespace(body, commentStart + 4);
    if (!body.startsWith(CODEX_STATE_MARKER_PREFIX, prefixStart)) {
      cursor = prefixStart;
      continue;
    }
    const afterPrefix = prefixStart + CODEX_STATE_MARKER_PREFIX.length;
    const payloadStart = skipWhitespace(body, afterPrefix);
    if (payloadStart === afterPrefix || body[payloadStart] !== "{") {
      cursor = payloadStart;
      continue;
    }
    let searchFrom = payloadStart + 1;
    let commentEnd = -1;
    let payloadEnd = -1;
    while (searchFrom < body.length) {
      const candidateEnd = body.indexOf("-->", searchFrom);
      if (candidateEnd === -1) return null;
      const trimmedEnd = trimTrailingWhitespaceEnd(body, searchFrom, candidateEnd);
      if (trimmedEnd > searchFrom && body[trimmedEnd - 1] === "}") {
        commentEnd = candidateEnd;
        payloadEnd = trimmedEnd;
        break;
      }
      searchFrom = candidateEnd + 3;
    }
    if (commentEnd === -1 || matchedPayload !== null) return null;
    matchedPayload = body.slice(payloadStart, payloadEnd);
    cursor = commentEnd + 3;
  }
  return matchedPayload;
}

export function parseCodexReviewState(body: string | null): CodexReviewState | null {
  if (typeof body !== "string") return null;
  const payload = findCodexStatePayload(body);
  if (payload === null) return null;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const codeReview = parseCodexEntry(parsed.code_review);
    const securityReview = parseCodexEntry(parsed.security_review);
    if (!codeReview && !securityReview) return null;
    const baseEntry: CodexReviewEntry = codeReview ?? {
      commitSha: null,
      status: null,
      hasAnyFindings: null,
      hasUnresolvedFindings: null,
    };
    return {
      ...baseEntry,
      hasCodeReview: codeReview !== null,
      completedAt: codeReview ? extractSummaryCompletedAt(body, "\\*\\*Code Review\\*\\*") : null,
      securityReview: securityReview
        ? {
            ...securityReview,
            completedAt: extractSummaryCompletedAt(body, "\\*\\*Security Review\\*\\*"),
          }
        : null,
    };
  } catch {
    return null;
  }
}

export function parseCodexReceipt(
  body: string,
): { readonly kind: "code" | "security"; readonly cleanPrefix: string | null } | null {
  if (
    typeof body !== "string" ||
    !body.trimStart().startsWith("<!-- codex-review-receipt:v1 -->")
  ) {
    return null;
  }
  const prose = stripHtmlComments(body);
  const mentionsSecurity = prose.includes("Codex Security Review");
  const mentionsCodeClean = prose.includes("Codex Review: Didn't find any major issues.");
  if (mentionsSecurity && mentionsCodeClean) {
    return { kind: "security", cleanPrefix: null };
  }
  const isClean = mentionsSecurity
    ? prose.includes("No security issues were found in this pull request.") &&
      !hasReportedFindings(body)
    : mentionsCodeClean && !hasReportedFindings(body);
  const matches = [...prose.matchAll(CODEX_RECEIPT_COMMIT_PATTERN)];
  return {
    kind: mentionsSecurity ? "security" : "code",
    cleanPrefix: isClean && matches.length === 1 ? (matches[0]![1] ?? null) : null,
  };
}

function classifyReceiptForHead(
  receipt: CodexReceiptEvidence | null | undefined,
  headSha: string,
  summaryCompletedAt: string | null | undefined,
): ReceiptClassification {
  if (receipt === undefined || receipt === null) {
    return { status: "none" };
  }
  if (
    typeof receipt.commitPrefix !== "string" ||
    !RECEIPT_PREFIX_PATTERN.test(receipt.commitPrefix)
  ) {
    return { status: "malformed" };
  }
  const isExactLength = receipt.commitPrefix.length === 40;
  const matchesHead = isExactLength
    ? receipt.commitPrefix === headSha
    : headSha.startsWith(receipt.commitPrefix);
  if (!matchesHead) {
    return { status: "other-commit" };
  }
  if (receipt.edited === true) {
    return { status: "invalid-current-head" };
  }
  const createdAtMilliseconds = Date.parse(receipt.createdAt);
  if (!Number.isFinite(createdAtMilliseconds)) {
    return { status: "invalid-current-head" };
  }
  const hasSummaryCompletedAt = typeof summaryCompletedAt === "string";
  if (hasSummaryCompletedAt) {
    const completedMilliseconds = Date.parse(summaryCompletedAt);
    if (
      !Number.isFinite(completedMilliseconds) ||
      Math.abs(createdAtMilliseconds - completedMilliseconds) > RECEIPT_ROUND_WINDOW_MILLISECONDS
    ) {
      return { status: "invalid-current-head" };
    }
  } else if (!isExactLength) {
    return { status: "invalid-current-head" };
  }
  return { status: "bound-current-head", createdAt: receipt.createdAt, createdAtMilliseconds };
}

function checkLaneFreshness(
  label: string,
  completedAt: string | null | undefined,
  receiptClass: ReceiptClassification,
  latestBaseChangeAt: string | null,
): string[] {
  const reasons: string[] = [];
  const completedMilliseconds =
    typeof completedAt === "string" ? Date.parse(completedAt) : Number.NaN;
  if (!Number.isFinite(completedMilliseconds)) {
    reasons.push(`Missing valid Codex ${label} review completion timestamp on HEAD`);
  }
  if (latestBaseChangeAt === null) {
    return reasons;
  }
  const baseChangeMilliseconds = Date.parse(latestBaseChangeAt);
  if (!Number.isFinite(baseChangeMilliseconds)) {
    reasons.push(`Invalid base-branch change timestamp on pull request: ${latestBaseChangeAt}`);
    return reasons;
  }
  if (Number.isFinite(completedMilliseconds) && completedMilliseconds <= baseChangeMilliseconds) {
    reasons.push(
      `Pull request base branch changed (${latestBaseChangeAt}) at or after Codex ${label} review (${completedAt})`,
    );
  }
  if (
    receiptClass.status === "bound-current-head" &&
    receiptClass.createdAtMilliseconds <= baseChangeMilliseconds
  ) {
    reasons.push(
      `Pull request base branch changed (${latestBaseChangeAt}) at or after Codex ${label} receipt (${receiptClass.createdAt})`,
    );
  }
  return reasons;
}

export function evaluateCodexSecurityLane(
  input: CodexEvidenceInput,
  codexState: CodexReviewState | null,
): string[] {
  if (!HEX_COMMIT_SHA_PATTERN.test(input.headSha)) {
    return ["Invalid pull request HEAD SHA"];
  }
  const security = codexState?.securityReview ?? null;
  const hasAnySecurityState =
    security !== null &&
    (security.commitSha !== null ||
      security.status !== null ||
      security.hasAnyFindings !== null ||
      security.hasUnresolvedFindings !== null);
  const hasCurrentSecurityState = security !== null && security.commitSha === input.headSha;
  const receiptClass = classifyReceiptForHead(
    input.securityReceipt,
    input.headSha,
    hasCurrentSecurityState ? security.completedAt : null,
  );
  if (
    !hasAnySecurityState &&
    (receiptClass.status === "none" || receiptClass.status === "other-commit")
  ) {
    return [];
  }
  const reasons: string[] = [];
  if (hasAnySecurityState && !hasCurrentSecurityState) {
    reasons.push(
      `Codex security review SHA (${security.commitSha ?? "none"}) does not match HEAD (${input.headSha}); re-run security review on HEAD`,
    );
  }
  if (receiptClass.status === "malformed" || receiptClass.status === "invalid-current-head") {
    reasons.push(
      "Codex security review receipt targeting HEAD is malformed, edited, or not bound to the summary completion window",
    );
  }
  if (hasCurrentSecurityState) {
    if (security.status !== "completed") {
      reasons.push(
        `Codex security review status on HEAD is "${security.status ?? "unknown"}" (expected "completed")`,
      );
    }
    const cleanSingleRound =
      security.hasAnyFindings === false &&
      security.hasUnresolvedFindings === false &&
      receiptClass.status !== "malformed" &&
      receiptClass.status !== "invalid-current-head";
    const cleanWithReceipt =
      (security.hasUnresolvedFindings === false || security.hasUnresolvedFindings === null) &&
      input.unresolvedThreadCount === 0 &&
      receiptClass.status === "bound-current-head";
    if (!cleanSingleRound && !cleanWithReceipt) {
      reasons.push("Codex security review on HEAD has unresolved or unconfirmed findings");
    }
    reasons.push(
      ...checkLaneFreshness(
        "security",
        security.completedAt,
        receiptClass,
        input.latestBaseChangeAt,
      ),
    );
  } else if (receiptClass.status === "bound-current-head" && input.latestBaseChangeAt !== null) {
    const baseChangeMilliseconds = Date.parse(input.latestBaseChangeAt);
    if (!Number.isFinite(baseChangeMilliseconds)) {
      reasons.push(
        `Invalid base-branch change timestamp on pull request: ${input.latestBaseChangeAt}`,
      );
    } else if (receiptClass.createdAtMilliseconds <= baseChangeMilliseconds) {
      reasons.push(
        `Pull request base branch changed (${input.latestBaseChangeAt}) at or after Codex security receipt (${receiptClass.createdAt})`,
      );
    }
  }
  return reasons;
}

export function evaluateCodexReviewEvidence(input: CodexEvidenceInput): {
  readonly reasons: readonly string[];
  readonly codexState: CodexReviewState | null;
} {
  if (!HEX_COMMIT_SHA_PATTERN.test(input.headSha)) {
    return { reasons: ["Invalid pull request HEAD SHA"], codexState: null };
  }
  const reasons: string[] = [];
  const codexState = parseCodexReviewState(input.commentBody);
  const hasCurrentCodeState =
    codexState !== null && codexState.hasCodeReview && codexState.commitSha === input.headSha;
  const codeReceiptClass = classifyReceiptForHead(
    input.codeReceipt,
    input.headSha,
    hasCurrentCodeState ? codexState.completedAt : null,
  );
  if (!codexState || !codexState.hasCodeReview || input.commentBody === null) {
    reasons.push("Missing Codex review summary state comment on pull request");
  } else {
    if (codexState.commitSha !== input.headSha) {
      reasons.push(
        `Codex review SHA (${codexState.commitSha ?? "none"}) does not match HEAD (${input.headSha})`,
      );
    }
    if (codexState.status !== "completed") {
      reasons.push(
        `Codex code review status is "${codexState.status ?? "unknown"}" (expected "completed")`,
      );
    }
    if (hasReportedFindings(input.commentBody)) {
      reasons.push("Codex review summary comment contradicts clean state with reported findings");
    }
    if (
      codeReceiptClass.status === "malformed" ||
      codeReceiptClass.status === "invalid-current-head"
    ) {
      reasons.push(
        "Codex code review receipt targeting HEAD is malformed, edited, or not bound to the summary completion window",
      );
    }
    const cleanSingleRound =
      codexState.hasAnyFindings === false &&
      (codexState.hasUnresolvedFindings === false || codexState.hasUnresolvedFindings === null) &&
      codeReceiptClass.status !== "malformed" &&
      codeReceiptClass.status !== "invalid-current-head";
    const convergedMultiRound =
      codexState.hasAnyFindings === true &&
      codexState.hasUnresolvedFindings === false &&
      input.unresolvedThreadCount === 0 &&
      codeReceiptClass.status === "bound-current-head";
    const securityHasFindingsOnHead =
      codexState.securityReview !== null &&
      codexState.securityReview.commitSha === input.headSha &&
      (codexState.securityReview.hasAnyFindings === true ||
        codexState.securityReview.hasUnresolvedFindings === true);
    const sameHeadCodeDisposed =
      !securityHasFindingsOnHead &&
      codexState.commitSha === input.headSha &&
      codexState.status === "completed" &&
      codexState.hasAnyFindings === true &&
      input.unresolvedThreadCount === 0 &&
      codeReceiptClass.status !== "malformed" &&
      codeReceiptClass.status !== "invalid-current-head" &&
      hasValidSameHeadCodeDispositions({
        headSha: input.headSha,
        latestBaseChangeAt: input.latestBaseChangeAt,
        operatorActorIds: input.operatorActorIds,
        headReviews: input.headReviews,
        headThreads: input.headThreads,
        matchSuggestionsBody: matchCodexSuggestionsReviewBody,
        matchCleanSecurityBody: matchCleanCodexSecurityReviewBody,
        stripComments: stripHtmlComments,
      });
    if (!cleanSingleRound && !convergedMultiRound && !sameHeadCodeDisposed) {
      reasons.push(
        "Codex code review reported findings without an unedited current-head clean receipt and resolved threads",
      );
    }
  }
  if (hasCurrentCodeState) {
    reasons.push(
      ...checkLaneFreshness(
        "code",
        codexState.completedAt,
        codeReceiptClass,
        input.latestBaseChangeAt,
      ),
    );
  }
  if (input.enforceSecurityReviewWhenPresent !== false) {
    reasons.push(...evaluateCodexSecurityLane(input, codexState));
  }
  return { reasons, codexState };
}
