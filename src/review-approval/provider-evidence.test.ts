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
  parseCodexReviewState,
} from "./provider-evidence.ts";
import { CUBIC_APP_ID } from "./thread-policy.ts";

const HEAD_SHA = "a".repeat(40);
const SHORT_HEAD = HEAD_SHA.slice(0, 10);
const OTHER_SHORT_HEAD = "b".repeat(10);

function codexSummaryBody(options: {
  commitSha?: string;
  omitCodeReview?: boolean;
  status?: string;
  hasAnyFindings?: boolean;
  hasUnresolvedFindings?: boolean;
  codeCompletedAt?: string;
  securityReview?: {
    commitSha: string;
    status: string;
    hasAnyFindings: boolean | null;
    hasUnresolvedFindings: boolean | null;
    completedAt?: string;
  };
}): string {
  const codeCompletedAt = options.codeCompletedAt ?? "2026-12-27T01:00:00Z";
  const securityCompletedAt = options.securityReview?.completedAt ?? "2026-12-27T01:00:00Z";
  const payload = {
    ...(options.omitCodeReview
      ? {}
      : {
          code_review: {
            commit_sha: options.commitSha ?? HEAD_SHA,
            status: options.status ?? "completed",
            has_any_findings: options.hasAnyFindings ?? false,
            has_unresolved_findings: options.hasUnresolvedFindings ?? false,
          },
        }),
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
    ...(options.omitCodeReview
      ? []
      : [
          `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${codeCompletedAt}">${codeCompletedAt}</relative-time> |`,
        ]),
    ...(options.securityReview
      ? [
          `| 🔒 **Security Review** | ✅ **Completed** <relative-time datetime="${securityCompletedAt}">${securityCompletedAt}</relative-time> |`,
        ]
      : []),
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

function validCubicEvidence() {
  return {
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
  };
}

describe("Codex code review evidence", () => {
  it("accepts clean single-round, ignores older-commit receipts, and converges multi-round with bound receipt", () => {
    const singleRound = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({}),
      codeReceipt: {
        commitPrefix: OTHER_SHORT_HEAD,
        createdAt: "2026-12-27T00:10:00Z",
        edited: true,
      },
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(singleRound.reasons, []);

    const multiRound = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({ hasAnyFindings: true, hasUnresolvedFindings: false }),
      codeReceipt: { commitPrefix: SHORT_HEAD, createdAt: "2026-12-27T01:00:20Z", edited: false },
      latestBaseChangeAt: "2026-12-27T00:50:00Z",
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(multiRound.reasons, []);
  });

  it("rejects edited current-head receipts, stale code reviews, and invalid HEAD SHAs", () => {
    assert.equal(
      isUneditedComment({ createdAt: "2026-12-27T01:00:00Z", updatedAt: "2026-12-27T01:01:00Z" }),
      false,
    );
    const edited = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({ hasAnyFindings: true, hasUnresolvedFindings: false }),
      codeReceipt: { commitPrefix: SHORT_HEAD, createdAt: "2026-12-27T01:00:20Z", edited: true },
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.match(edited.reasons.join("; "), /receipt targeting HEAD/);

    const staleCodeFreshSecurity = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({
        codeCompletedAt: "2026-12-27T00:50:00Z",
        securityReview: {
          commitSha: HEAD_SHA,
          status: "completed",
          hasAnyFindings: false,
          hasUnresolvedFindings: false,
          completedAt: "2026-12-27T01:10:00Z",
        },
      }),
      securityReceipt: {
        commitPrefix: SHORT_HEAD,
        createdAt: "2026-12-27T01:10:10Z",
        edited: false,
      },
      latestBaseChangeAt: "2026-12-27T01:00:00Z",
      unresolvedThreadCount: 0,
    });
    assert.match(staleCodeFreshSecurity.reasons.join("; "), /Codex code review/);

    const badHead = evaluateCodexReviewEvidence({
      headSha: "short",
      commentBody: codexSummaryBody({}),
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.match(badHead.reasons.join("; "), /Invalid pull request HEAD SHA/);
  });

  it("parses clean receipts and rejects contradictory or mixed prose", () => {
    assert.deepEqual(
      parseCodexReceipt(
        `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${SHORT_HEAD}\``,
      ),
      { kind: "code", cleanPrefix: SHORT_HEAD },
    );
    assert.deepEqual(
      parseCodexReceipt(
        `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\nP1: bad\n\n**Reviewed commit:** \`${SHORT_HEAD}\``,
      ),
      { kind: "code", cleanPrefix: null },
    );
  });
});

describe("Codex state marker linear-time parsing", () => {
  it("parses valid state markers with surrounding comments, whitespace, and embedded arrow text", () => {
    const payload = JSON.stringify({
      note: "x-->y",
      code_review: {
        commit_sha: HEAD_SHA,
        status: "completed",
        has_any_findings: false,
        has_unresolved_findings: false,
      },
    });
    const body = [
      "<!-- unrelated comment -->",
      "<!-- codex-review-state:v1 not-json",
      `<!--codex-review-state:v1\u00a0\n${payload}\t\n-->`,
      `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-27T01:00:00Z">2026-12-27T01:00:00Z</relative-time> |`,
    ].join("\n");
    const state = parseCodexReviewState(body);
    assert.ok(state !== null);
    assert.equal(state.hasCodeReview, true);
    assert.equal(state.commitSha, HEAD_SHA);
    assert.equal(state.status, "completed");
    assert.equal(state.completedAt, "2026-12-27T01:00:00Z");

    const duplicate = `${codexSummaryBody({})}\n${codexSummaryBody({})}`;
    assert.equal(parseCodexReviewState(duplicate), null);
    assert.equal(parseCodexReviewState("<!-- codex-review-state:v1 { -->"), null);
    assert.equal(
      parseCodexReviewState(`<!-- codex-review-state:v1 { broken ${codexSummaryBody({})}`),
      null,
    );
    assert.equal(
      parseCodexReviewState(
        `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: HEAD_SHA } })}} -->`,
      ),
      null,
    );
    assert.equal(
      parseCodexReviewState(
        `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: HEAD_SHA, note: "} -->" } })} -->`,
      ),
      null,
    );
  });

  it("rejects large adversarial non-matching state markers in linear time", () => {
    const repeatedPrefix = "<!--codex-review-state:v1 {{".repeat(25_000);
    const repeatedArrows = `<!-- codex-review-state:v1 {${"   -->".repeat(25_000)}`;
    const repeatedOpeners = `${"<!--".repeat(25_000)}${" ".repeat(25_000)}`;
    const inputs = [
      repeatedPrefix,
      `${repeatedPrefix}-->`,
      repeatedArrows,
      repeatedOpeners,
      `<!--${" ".repeat(25_000)}<!--codex-review-state:v1 {{`,
    ];
    const startedAt = performance.now();
    for (const input of inputs) {
      assert.equal(parseCodexReviewState(input), null);
    }
    const elapsedMilliseconds = performance.now() - startedAt;
    assert.ok(
      elapsedMilliseconds < 1_000,
      `Expected linear-time rejection, took ${elapsedMilliseconds.toFixed(1)}ms`,
    );
  });
});

describe("Codex security lane isolation and freshness", () => {
  it("ignores stale older-commit security receipts when HEAD security state is clean", () => {
    const outcome = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: codexSummaryBody({
        securityReview: {
          commitSha: HEAD_SHA,
          status: "completed",
          hasAnyFindings: false,
          hasUnresolvedFindings: false,
        },
      }),
      securityReceipt: {
        commitPrefix: OTHER_SHORT_HEAD,
        createdAt: "2026-12-27T00:10:00Z",
        edited: true,
      },
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.deepEqual(outcome.reasons, []);
  });

  it("requires a bound receipt for null-flag security state and checks state-only freshness", () => {
    const nullFlagBody = codexSummaryBody({
      securityReview: {
        commitSha: HEAD_SHA,
        status: "completed",
        hasAnyFindings: null,
        hasUnresolvedFindings: null,
      },
    });
    assert.deepEqual(
      evaluateCodexReviewEvidence({
        headSha: HEAD_SHA,
        commentBody: nullFlagBody,
        securityReceipt: {
          commitPrefix: SHORT_HEAD,
          createdAt: "2026-12-27T01:00:10Z",
          edited: false,
        },
        latestBaseChangeAt: null,
        unresolvedThreadCount: 0,
      }).reasons,
      [],
    );
    assert.match(
      evaluateCodexReviewEvidence({
        headSha: HEAD_SHA,
        commentBody: nullFlagBody,
        latestBaseChangeAt: null,
        unresolvedThreadCount: 0,
      }).reasons.join("; "),
      /security review/,
    );
    assert.match(
      evaluateCodexReviewEvidence({
        headSha: HEAD_SHA,
        commentBody: codexSummaryBody({
          codeCompletedAt: "2026-12-27T01:10:00Z",
          securityReview: {
            commitSha: HEAD_SHA,
            status: "completed",
            hasAnyFindings: false,
            hasUnresolvedFindings: false,
            completedAt: "2026-12-27T00:50:00Z",
          },
        }),
        latestBaseChangeAt: "2026-12-27T01:00:00Z",
        unresolvedThreadCount: 0,
      }).reasons.join("; "),
      /Codex security review/,
    );
  });

  it("blocks Cubic approval when prior-HEAD Codex security state is stale after HEAD advances", () => {
    const outcome = evaluateAcceptedProviders(
      { accepted: ["cubic", "codex"], enforceSecurityReviewWhenPresent: true },
      {
        headSha: HEAD_SHA,
        latestBaseChangeAt: null,
        unresolvedThreadCount: 0,
        cubic: validCubicEvidence(),
        codex: {
          commentBody: codexSummaryBody({
            omitCodeReview: true,
            securityReview: {
              commitSha: "b".repeat(40),
              status: "completed",
              hasAnyFindings: true,
              hasUnresolvedFindings: true,
            },
          }),
          securityReceipt: {
            commitPrefix: OTHER_SHORT_HEAD,
            createdAt: "2026-12-27T00:20:00Z",
            edited: false,
          },
        },
      },
    );
    assert.equal(outcome.passed, false);
    assert.match(outcome.reasons.join("; "), /does not match HEAD/);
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
      ...validCubicEvidence(),
      latestBaseChangeAt: "2026-12-27T00:55:00Z",
    });
    assert.deepEqual(reasons, []);
  });

  it("blocks Cubic approval when a security-only Codex summary on HEAD has findings", () => {
    const outcome = evaluateAcceptedProviders(
      { accepted: ["cubic", "codex"], enforceSecurityReviewWhenPresent: true },
      {
        headSha: HEAD_SHA,
        latestBaseChangeAt: null,
        unresolvedThreadCount: 0,
        cubic: validCubicEvidence(),
        codex: {
          commentBody: codexSummaryBody({
            omitCodeReview: true,
            securityReview: {
              commitSha: HEAD_SHA,
              status: "completed",
              hasAnyFindings: true,
              hasUnresolvedFindings: true,
            },
          }),
        },
      },
    );
    assert.equal(outcome.passed, false);
    assert.match(outcome.reasons.join("; "), /security review/);
  });
});
