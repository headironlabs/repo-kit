import { hasReportedFindings } from "./provider-cubic.ts";

export interface CodexReviewEntry {
  readonly commitSha: string | null;
  readonly status: string | null;
  readonly hasAnyFindings: boolean | null;
  readonly hasUnresolvedFindings: boolean | null;
  readonly completedAt?: string | null;
}

export interface CodexReviewState extends CodexReviewEntry {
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
  readonly latestReceiptAt: string | null;
  readonly latestBaseChangeAt: string | null;
  readonly unresolvedThreadCount: number;
  readonly enforceSecurityReviewWhenPresent?: boolean;
}

const RECEIPT_ROUND_WINDOW_MILLISECONDS = 120_000;
const CODEX_STATE_MARKER_PATTERN = /<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/g;
const CODEX_RECEIPT_COMMIT_PATTERN = /\*\*Reviewed commit:\*\* `([a-f0-9]{10,40})`/g;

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
  const pattern = new RegExp(
    `${labelPattern}\\s*\\|\\s*✅\\s*\\*\\*Completed\\*\\*\\s*<relative-time datetime="([0-9T:.Z-]+)">`,
  );
  return body.match(pattern)?.[1] ?? null;
}

export function parseCodexReviewState(body: string | null): CodexReviewState | null {
  if (typeof body !== "string") return null;
  const matches = [...body.matchAll(CODEX_STATE_MARKER_PATTERN)];
  if (matches.length !== 1 || !matches[0]?.[1]) return null;
  try {
    const parsed = JSON.parse(matches[0][1]) as Record<string, unknown>;
    const codeReview = parseCodexEntry(parsed.code_review);
    if (!codeReview) return null;
    const securityReview = parseCodexEntry(parsed.security_review);
    return {
      ...codeReview,
      completedAt: extractSummaryCompletedAt(body, "\\*\\*Code Review\\*\\*"),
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
  if (typeof body !== "string" || !body.includes("<!-- codex-review-receipt:v1 -->")) {
    return null;
  }
  const isSecurity = body.includes("Codex Security Review");
  const isClean = isSecurity
    ? body.includes("No security issues were found in this pull request.") &&
      !hasReportedFindings(body)
    : body.includes("Codex Review: Didn't find any major issues.") && !hasReportedFindings(body);
  const matches = [...body.matchAll(CODEX_RECEIPT_COMMIT_PATTERN)];
  return {
    kind: isSecurity ? "security" : "code",
    cleanPrefix: isClean && matches.length === 1 ? (matches[0]![1] ?? null) : null,
  };
}

function isReceiptBoundToHead(
  receipt: CodexReceiptEvidence | null | undefined,
  headSha: string,
  summaryCompletedAt: string | null | undefined,
): boolean {
  if (!receipt || receipt.edited === true) return false;
  if (!/^[a-f0-9]{10,40}$/.test(receipt.commitPrefix)) return false;
  if (receipt.commitPrefix.length === 40) return receipt.commitPrefix === headSha;
  if (!headSha.startsWith(receipt.commitPrefix)) return false;
  const receiptMilliseconds = Date.parse(receipt.createdAt);
  const completedMilliseconds = summaryCompletedAt ? Date.parse(summaryCompletedAt) : Number.NaN;
  return (
    Number.isFinite(receiptMilliseconds) &&
    Number.isFinite(completedMilliseconds) &&
    Math.abs(receiptMilliseconds - completedMilliseconds) <= RECEIPT_ROUND_WINDOW_MILLISECONDS
  );
}

export function evaluateCodexSecurityLane(
  input: CodexEvidenceInput,
  codexState: CodexReviewState | null,
): string[] {
  const security = codexState?.securityReview ?? null;
  const hasCurrentSecurityState = security !== null && security.commitSha === input.headSha;
  const hasCurrentSecurityReceipt =
    input.securityReceipt !== undefined &&
    input.securityReceipt !== null &&
    (input.securityReceipt.commitPrefix.length === 40
      ? input.securityReceipt.commitPrefix === input.headSha
      : input.headSha.startsWith(input.securityReceipt.commitPrefix));
  if (!hasCurrentSecurityState && !hasCurrentSecurityReceipt) {
    return [];
  }
  const reasons: string[] = [];
  const receiptBound = isReceiptBoundToHead(
    input.securityReceipt,
    input.headSha,
    security?.completedAt,
  );
  if (hasCurrentSecurityState) {
    if (security.status !== "completed") {
      reasons.push(
        `Codex security review status on HEAD is "${security.status ?? "unknown"}" (expected "completed")`,
      );
    }
    const cleanSingleRound =
      security.hasAnyFindings === false &&
      security.hasUnresolvedFindings === false &&
      (input.securityReceipt === undefined || receiptBound);
    const cleanWithReceipt =
      (security.hasUnresolvedFindings === false || security.hasUnresolvedFindings === null) &&
      input.unresolvedThreadCount === 0 &&
      receiptBound;
    if (!cleanSingleRound && !cleanWithReceipt) {
      reasons.push("Codex security review on HEAD has unresolved or unconfirmed findings");
    }
  } else if (!receiptBound) {
    reasons.push("Codex security review receipt on HEAD is edited or not bound to HEAD");
  }
  if (input.latestBaseChangeAt !== null) {
    const baseChangeMilliseconds = Date.parse(input.latestBaseChangeAt);
    const securityTimestamp =
      input.securityReceipt && receiptBound
        ? input.securityReceipt.createdAt
        : hasCurrentSecurityState
          ? (security.completedAt ?? null)
          : null;
    const securityMilliseconds =
      securityTimestamp !== null ? Date.parse(securityTimestamp) : Number.NaN;
    if (
      Number.isFinite(baseChangeMilliseconds) &&
      (!Number.isFinite(securityMilliseconds) || securityMilliseconds <= baseChangeMilliseconds)
    ) {
      reasons.push(
        "Codex security review predates or lacks a timestamp after latest base-branch change",
      );
    }
  }
  return reasons;
}

export function evaluateCodexReviewEvidence(input: CodexEvidenceInput): {
  readonly reasons: readonly string[];
  readonly codexState: CodexReviewState | null;
} {
  const reasons: string[] = [];
  const codexState = parseCodexReviewState(input.commentBody);
  const codeReceiptBound = isReceiptBoundToHead(
    input.codeReceipt,
    input.headSha,
    codexState?.completedAt,
  );
  if (!codexState || input.commentBody === null) {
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
    const cleanSingleRound =
      codexState.hasAnyFindings === false &&
      (codexState.hasUnresolvedFindings === false || codexState.hasUnresolvedFindings === null);
    const convergedMultiRound =
      codexState.hasAnyFindings === true &&
      codexState.hasUnresolvedFindings === false &&
      input.unresolvedThreadCount === 0 &&
      codeReceiptBound;
    if (!cleanSingleRound && !convergedMultiRound) {
      reasons.push(
        "Codex code review reported findings without an unedited current-head clean receipt and resolved threads",
      );
    } else if (input.codeReceipt !== undefined && !codeReceiptBound) {
      reasons.push(
        `Codex code review receipt is edited, missing, or not bound to HEAD (${input.headSha})`,
      );
    }
  }
  if (input.enforceSecurityReviewWhenPresent !== false) {
    reasons.push(...evaluateCodexSecurityLane(input, codexState));
  }
  const latestTimestamp = input.latestReceiptAt ?? codexState?.completedAt ?? null;
  const receiptMilliseconds = latestTimestamp !== null ? Date.parse(latestTimestamp) : Number.NaN;
  if (latestTimestamp === null || !Number.isFinite(receiptMilliseconds)) {
    reasons.push("Missing valid Codex clean review timestamp on pull request");
  }
  if (input.latestBaseChangeAt !== null) {
    const baseChangeMilliseconds = Date.parse(input.latestBaseChangeAt);
    if (!Number.isFinite(baseChangeMilliseconds)) {
      reasons.push(
        `Invalid base-branch change timestamp on pull request: ${input.latestBaseChangeAt}`,
      );
    } else if (
      !Number.isFinite(receiptMilliseconds) ||
      receiptMilliseconds <= baseChangeMilliseconds
    ) {
      reasons.push(
        `Pull request base branch changed (${input.latestBaseChangeAt}) at or after latest Codex review (${latestTimestamp ?? "none"})`,
      );
    }
  }
  return { reasons, codexState };
}
