import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyCubicCheckOutput,
  evaluateAcceptedProviders,
  evaluateCodexReviewEvidence,
  evaluateCubicReviewEvidence,
  isCleanCubicReviewBody,
  isUneditedComment,
  parseCodexReceipt,
} from "./provider-evidence.ts";
import { CUBIC_APP_ID } from "./thread-policy.ts";

const HEAD_SHA = "a".repeat(40);
const SHORT_HEAD = HEAD_SHA.slice(0, 10);

function codexSummaryBody(options: {
  commitSha?: string;
  status?: string;
  hasAnyFindings?: boolean;
  hasUnresolvedFindings?: boolean;
  securityReview?: {
    commitSha: string;
    status: string;
    hasAnyFindings: boolean | null;
    hasUnresolvedFindings: boolean | null;
  };
  completedAt?: string;
  extraText?: string;
}): string {
  const completedAt = options.completedAt ?? "2026-12-27T01:00:00Z";
  const payload = {
    code_review: {
      commit_sha: options.commitSha ?? HEAD_SHA,
      status: options.status ?? "completed",
      has_any_findings: options.hasAnyFindings ?? false,
      has_unresolved_findings: options.hasUnresolvedFindings ?? false,
    },
    ...(options.securityReview
      ? {
          security_review: {
            commit_sha: options.securityReview.commitSha,
            status: options.securityReview.status,
            has_any_findings: options.securityReview.hasAnyFindings,
            has_unresolved_findings: options.securityReview.hasUnresolvedFindings,
          },
        }
      : {}),
  };
  return [
    `<!-- codex-review-state:v1 ${JSON.stringify(payload)} -->`,
    "## Codex Review Summary",
    `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${completedAt}">${completedAt}</relative-time> |`,
    ...(options.securityReview
      ? [
          `| 🔒 **Security Review** | ✅ **Completed** <relative-time datetime="${completedAt}">${completedAt}</relative-time> |`,
        ]
      : []),
    options.extraText ?? "",
  ].join("\n");
}

function cubicReportBody(summaryLine = "**No issues found** across 3 files"): string {
  return [
    "<!-- cubic:review-summary:start -->",
    summaryLine,
    "<!-- cubic:review-summary:end -->",
    `<!-- cubic:review-post:ai_pr_review_1_00000000-0000-0000-0000-000000000001:${HEAD_SHA}:00000000-0000-0000-0000-000000000002 -->`,
  ].join("\n");
}

describe("Codex provider evidence", () => {
  it("accepts clean single-round review and converged multi-round review with unedited receipt", () => {
    const singleRound = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({}),
      latestReceiptAt: "2026-12-27T01:00:00Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(singleRound.reasons, []);

    const multiRound = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({ hasAnyFindings: true, hasUnresolvedFindings: false }),
      codeReceipt: { commitPrefix: SHORT_HEAD, createdAt: "2026-12-27T01:00:20Z", edited: false },
      latestReceiptAt: "2026-12-27T01:00:20Z",
      latestBaseChangeAt: "2026-12-27T00:50:00Z",
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(multiRound.reasons, []);
  });

  it("rejects edited receipts, stale base changes, and unresolved security findings", () => {
    assert.equal(
      isUneditedComment({
        createdAt: "2026-12-27T01:00:00Z",
        updatedAt: "2026-12-27T01:01:00Z",
      }),
      false,
    );
    const edited = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({ hasAnyFindings: true, hasUnresolvedFindings: false }),
      codeReceipt: { commitPrefix: SHORT_HEAD, createdAt: "2026-12-27T01:00:20Z", edited: true },
      latestReceiptAt: "2026-12-27T01:00:20Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.ok(edited.reasons.length > 0);

    const baseChangedAfterReview = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({}),
      latestReceiptAt: "2026-12-27T01:00:00Z",
      latestBaseChangeAt: "2026-12-27T01:00:00Z",
      unresolvedThreadCount: 0,
    });
    assert.match(baseChangedAfterReview.reasons.join("; "), /base branch changed/);

    const securityPending = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({
        securityReview: {
          commitSha: HEAD_SHA,
          status: "running",
          hasAnyFindings: false,
          hasUnresolvedFindings: false,
        },
      }),
      latestReceiptAt: "2026-12-27T01:00:00Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.match(securityPending.reasons.join("; "), /security review status/);
  });

  it("parses clean Codex code and security receipts and rejects contradictory prose", () => {
    const codeReceipt = parseCodexReceipt(
      `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${SHORT_HEAD}\``,
    );
    assert.deepEqual(codeReceipt, { kind: "code", cleanPrefix: SHORT_HEAD });

    const contradictory = parseCodexReceipt(
      `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\nP1: bad\n\n**Reviewed commit:** \`${SHORT_HEAD}\``,
    );
    assert.deepEqual(contradictory, { kind: "code", cleanPrefix: null });
  });
});

describe("Codex security lane freshness", () => {
  it("requires a current-head security receipt for null-flag completed security state and ignores stale security receipts", () => {
    const nullFlagBody = codexSummaryBody({
      securityReview: {
        commitSha: HEAD_SHA,
        status: "completed",
        hasAnyFindings: null,
        hasUnresolvedFindings: null,
      },
    });
    const withReceipt = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: nullFlagBody,
      securityReceipt: {
        commitPrefix: SHORT_HEAD,
        createdAt: "2026-12-27T01:00:10Z",
        edited: false,
      },
      latestReceiptAt: "2026-12-27T01:00:10Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(withReceipt.reasons, []);

    const withoutReceipt = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: nullFlagBody,
      latestReceiptAt: "2026-12-27T01:00:00Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.match(withoutReceipt.reasons.join("; "), /security review/);

    const staleOtherCommitReceipt = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({}),
      securityReceipt: {
        commitPrefix: "b".repeat(10),
        createdAt: "2026-12-27T00:10:00Z",
        edited: true,
      },
      latestReceiptAt: "2026-12-27T01:00:00Z",
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(staleOtherCommitReceipt.reasons, []);

    const staleStateOnlySecurity = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: [
        `<!-- codex-review-state:v1 ${JSON.stringify({
          code_review: {
            commit_sha: HEAD_SHA,
            status: "completed",
            has_any_findings: false,
            has_unresolved_findings: false,
          },
          security_review: {
            commit_sha: HEAD_SHA,
            status: "completed",
            has_any_findings: false,
            has_unresolved_findings: false,
          },
        })} -->`,
        '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-27T01:10:00Z">2026-12-27T01:10:00Z</relative-time> |',
        '| 🔒 **Security Review** | ✅ **Completed** <relative-time datetime="2026-12-27T00:50:00Z">2026-12-27T00:50:00Z</relative-time> |',
      ].join("\n"),
      latestReceiptAt: "2026-12-27T01:10:00Z",
      latestBaseChangeAt: "2026-12-27T01:00:00Z",
      unresolvedThreadCount: 0,
    });
    assert.match(
      staleStateOnlySecurity.reasons.join("; "),
      /security review predates or lacks a timestamp/,
    );
  });
});

describe("Cubic provider evidence and accepted providers selector", () => {
  it("classifies quota notices and accepts clean Cubic review bound to check run", () => {
    assert.equal(
      classifyCubicCheckOutput({
        title: "AI review line limit reached",
        summary:
          "You've reached your plan's monthly review limit. cubic has reviewed 50,000 of the 50,000 allowed lines of code this month.",
        annotationsCount: 0,
      }),
      "quota",
    );
    assert.equal(isCleanCubicReviewBody(cubicReportBody(), HEAD_SHA), true);
    const reasons = evaluateCubicReviewEvidence({
      headSha: HEAD_SHA,
      checkRun: {
        appId: CUBIC_APP_ID,
        name: "cubic · AI code reviewer",
        headSha: HEAD_SHA,
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-12-27T01:00:00Z",
        completedAt: "2026-12-27T01:02:00Z",
        output: {
          title: "AI review completed",
          summary: "AI review completed with 1 review. No issues found in 3 files.",
          text: null,
          annotationsCount: 0,
        },
      },
      reviewReport: {
        commitSha: HEAD_SHA,
        state: "COMMENTED",
        body: cubicReportBody(),
        submittedAt: "2026-12-27T01:01:30Z",
      },
      latestBaseChangeAt: "2026-12-27T00:55:00Z",
    });
    assert.deepEqual(reasons, []);
  });

  it("blocks Cubic approval when an active Codex security review on HEAD has findings", () => {
    const outcome = evaluateAcceptedProviders(
      { accepted: ["cubic", "codex"], enforceSecurityReviewWhenPresent: true },
      {
        headSha: HEAD_SHA,
        latestBaseChangeAt: null,
        unresolvedThreadCount: 0,
        cubic: {
          checkRun: {
            appId: CUBIC_APP_ID,
            name: "cubic · AI code reviewer",
            headSha: HEAD_SHA,
            status: "COMPLETED",
            conclusion: "SUCCESS",
            startedAt: "2026-12-27T01:00:00Z",
            completedAt: "2026-12-27T01:02:00Z",
            output: {
              title: "AI review completed",
              summary: "AI review completed with 1 review. No issues found in 3 files.",
              annotationsCount: 0,
            },
          },
          reviewReport: {
            commitSha: HEAD_SHA,
            state: "COMMENTED",
            body: cubicReportBody(),
            submittedAt: "2026-12-27T01:01:30Z",
          },
        },
        codex: {
          commentBody: codexSummaryBody({
            securityReview: {
              commitSha: HEAD_SHA,
              status: "completed",
              hasAnyFindings: true,
              hasUnresolvedFindings: true,
            },
          }),
          latestReceiptAt: null,
        },
      },
    );
    assert.equal(outcome.passed, false);
    assert.match(outcome.reasons.join("; "), /security review/);
  });
});
