import { CUBIC_APP_ID } from "./thread-policy.ts";

export interface CubicCheckOutput {
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly text?: string | null;
  readonly annotationsCount?: number | null;
}

export interface CubicCheckRunEvidence {
  readonly appId: number | null;
  readonly name: string;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly output: CubicCheckOutput | null;
}

export interface CubicReviewReportEvidence {
  readonly commitSha: string;
  readonly state: string;
  readonly body: string;
  readonly submittedAt: string | null;
  readonly effectivePublishedAt?: string | null;
  readonly tampered?: boolean;
}

export interface CubicEvidenceInput {
  readonly headSha: string;
  readonly checkRun: CubicCheckRunEvidence | null;
  readonly reviewReport: CubicReviewReportEvidence | null;
  readonly latestBaseChangeAt: string | null;
}

export const HEX_COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

const REPORTED_FINDINGS_PATTERN = /(?:\bP[0-3]\b|<violation\b|\*\*[1-9][0-9]* issues? found\*\*)/i;
const CUBIC_COMPLETION_SUMMARY_PATTERN =
  /^AI review completed with [1-9][0-9]* reviews?\. (?:No issues found in \d+ files\.|All reported issues addressed\.)$/;
const CUBIC_ADDRESSED_SUMMARY_PATTERN =
  /^AI review completed with [1-9][0-9]* reviews?\. Found [1-9][0-9]* issues? across [0-9]+ files\.$/;
const CUBIC_QUOTA_PATTERN =
  /^You've reached your plan's monthly review limit\. cubic has reviewed ([0-9,]+) of the ([0-9,]+) allowed lines of code this month\./;
const CUBIC_MERGE_ONLY_SUMMARY =
  "This commit only merges another branch into the PR branch, so cubic completed this check without running an AI review. cubic will review your next non-merge commit.";

export function stripHtmlComments(body: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf("<!--", cursor);
    if (start === -1) {
      result += body.slice(cursor);
      break;
    }
    const end = body.indexOf("-->", start + 4);
    if (end === -1) {
      // Keep unclosed markers so trailing findings cannot be suppressed.
      result += body.slice(cursor);
      break;
    }
    result += body.slice(cursor, start);
    cursor = end + 3;
  }
  return result;
}

export function hasReportedFindings(body: string): boolean {
  const prose = stripHtmlComments(body);
  return REPORTED_FINDINGS_PATTERN.test(prose);
}

export function classifyCubicCheckOutput(
  output: CubicCheckOutput | null | undefined,
): "review" | "quota" | "merge-only" | null {
  if (!output || output.annotationsCount !== 0) return null;
  const noTitle = output.title == null || output.title === "";
  const noText = output.text == null || output.text === "";
  if (
    noText &&
    (noTitle || output.title === "AI review completed") &&
    typeof output.summary === "string" &&
    (CUBIC_COMPLETION_SUMMARY_PATTERN.test(output.summary) ||
      CUBIC_ADDRESSED_SUMMARY_PATTERN.test(output.summary))
  ) {
    return "review";
  }
  const surfaces = [output.summary, output.text].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (
    (noTitle || output.title === "AI review line limit reached") &&
    surfaces.length === 1 &&
    CUBIC_QUOTA_PATTERN.test(surfaces[0]!.replace(/\s+/g, " ").trim())
  ) {
    return "quota";
  }
  if (noTitle && noText && output.summary === CUBIC_MERGE_ONLY_SUMMARY) {
    return "merge-only";
  }
  return null;
}

export function isCleanCubicReviewBody(body: string, headSha: string): boolean {
  if (typeof body !== "string" || hasReportedFindings(body)) return false;
  const summaries = [
    ...body.matchAll(
      /<!-- cubic:review-summary:start -->\n(\*\*No issues found\*\* across [0-9]+ files|\*\*All reported issues (?:were )?addressed\*\*(?: across [0-9]+ files)?)\n<!-- cubic:review-summary:end -->/g,
    ),
  ];
  const markers = [
    ...body.matchAll(
      /<!-- cubic:review-post:(ai_pr_review_(?:github_delivery_[a-f0-9]{64}|[0-9]+_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})):([a-f0-9]{40}):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}) -->/g,
    ),
  ];
  return (
    summaries.length === 1 &&
    markers.length === 1 &&
    markers[0]![2] === headSha &&
    body.startsWith(summaries[0]![0])
  );
}

export function evaluateCubicReviewEvidence(input: CubicEvidenceInput): string[] {
  const { checkRun, reviewReport, headSha, latestBaseChangeAt } = input;
  if (!HEX_COMMIT_SHA_PATTERN.test(headSha)) {
    return ["Invalid pull request HEAD SHA"];
  }
  if (!checkRun) return ["Missing current-head Cubic check run"];
  const reasons: string[] = [];
  if (latestBaseChangeAt !== null && !Number.isFinite(Date.parse(latestBaseChangeAt))) {
    reasons.push(`Invalid base-branch change timestamp on pull request: ${latestBaseChangeAt}`);
  }
  if (checkRun.appId !== CUBIC_APP_ID || checkRun.name !== "cubic · AI code reviewer") {
    reasons.push("Cubic check run identity mismatch");
  }
  if (checkRun.headSha !== headSha) {
    reasons.push(`Cubic check run SHA (${checkRun.headSha}) does not match HEAD (${headSha})`);
  }
  const normalizedStatus = checkRun.status.toUpperCase();
  const normalizedConclusion = checkRun.conclusion?.toUpperCase() ?? null;
  if (normalizedStatus !== "COMPLETED" || normalizedConclusion !== "SUCCESS") {
    reasons.push(
      `Cubic check run is not passing (status=${checkRun.status}, conclusion=${checkRun.conclusion ?? "null"})`,
    );
  }
  const outputKind = classifyCubicCheckOutput(checkRun.output);
  if (outputKind !== "review") {
    reasons.push(
      `Cubic check run output is not a clean completed review (kind=${outputKind ?? "unknown"})`,
    );
  }
  const startedMilliseconds = checkRun.startedAt ? Date.parse(checkRun.startedAt) : Number.NaN;
  const completedMilliseconds = checkRun.completedAt
    ? Date.parse(checkRun.completedAt)
    : Number.NaN;
  if (
    !Number.isFinite(startedMilliseconds) ||
    !Number.isFinite(completedMilliseconds) ||
    startedMilliseconds > completedMilliseconds
  ) {
    reasons.push("Cubic check run timestamps are missing or contradictory");
  }
  if (!reviewReport) {
    reasons.push("Missing current-head Cubic review report");
  } else {
    if (reviewReport.commitSha !== headSha) {
      reasons.push("Cubic review report commit does not match HEAD");
    }
    const normalizedReviewState = reviewReport.state.toUpperCase();
    if (normalizedReviewState !== "COMMENTED" && normalizedReviewState !== "APPROVED") {
      reasons.push(`Cubic review report state "${reviewReport.state}" is ineligible`);
    }
    if (reviewReport.tampered === true) {
      reasons.push("Cubic review report failed edit-provenance verification");
    }
    if (!isCleanCubicReviewBody(reviewReport.body, headSha)) {
      reasons.push("Cubic review report body is not a clean current-head report");
    }
    const addressedOnly = /\*\*All reported issues (?:were )?addressed\*\*/.test(reviewReport.body);
    if (
      checkRun.output?.summary &&
      CUBIC_ADDRESSED_SUMMARY_PATTERN.test(checkRun.output.summary) &&
      !addressedOnly
    ) {
      reasons.push("Cubic execution summary contradicts the review report body");
    }
    const submittedMilliseconds = reviewReport.submittedAt
      ? Date.parse(reviewReport.submittedAt)
      : Number.NaN;
    const effectiveRaw = reviewReport.effectivePublishedAt ?? reviewReport.submittedAt;
    const effectiveMilliseconds = effectiveRaw ? Date.parse(effectiveRaw) : Number.NaN;
    if (
      !Number.isFinite(submittedMilliseconds) ||
      (Number.isFinite(startedMilliseconds) && submittedMilliseconds < startedMilliseconds) ||
      (Number.isFinite(completedMilliseconds) && submittedMilliseconds > completedMilliseconds)
    ) {
      reasons.push("Cubic review report submission timestamp is outside check run bounds");
    }
    if (
      !Number.isFinite(effectiveMilliseconds) ||
      (Number.isFinite(submittedMilliseconds) && effectiveMilliseconds < submittedMilliseconds)
    ) {
      reasons.push("Cubic review report effective publication timestamp is invalid");
    }
    if (latestBaseChangeAt !== null) {
      const baseChangeMilliseconds = Date.parse(latestBaseChangeAt);
      if (
        !Number.isFinite(baseChangeMilliseconds) ||
        !Number.isFinite(startedMilliseconds) ||
        !Number.isFinite(submittedMilliseconds) ||
        !Number.isFinite(effectiveMilliseconds) ||
        startedMilliseconds <= baseChangeMilliseconds ||
        submittedMilliseconds <= baseChangeMilliseconds ||
        effectiveMilliseconds <= baseChangeMilliseconds
      ) {
        reasons.push("Cubic review predates latest pull request base-branch change");
      }
    }
  }
  return reasons;
}
