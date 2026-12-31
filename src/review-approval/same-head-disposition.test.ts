import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchProviderEvidence } from "./github-snapshot.ts";
import {
  evaluateAcceptedProviders,
  evaluateCodexReviewEvidence,
  matchCodexSuggestionsReviewBody,
} from "./provider-evidence.ts";
import {
  CODEX_BOT_USER_ID,
  type CodexHeadReviewEvidence,
  type CodexHeadThreadCommentEvidence,
  type CodexHeadThreadEvidence,
} from "./thread-policy.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const SHORT_HEAD = HEAD_SHA.slice(0, 7);
const COLLIDING_OTHER_SHA = `${SHORT_HEAD}fffffffffffffffffffffffffffffffff`;
const OPERATOR_ID = 19648989;
const OTHER_USER_ID = 22222222;
const CODEX_ACTOR = {
  __typename: "Bot",
  login: "chatgpt-codex-connector[bot]",
  databaseId: CODEX_BOT_USER_ID,
};
const OPERATOR_ACTOR = { __typename: "User", login: "maintainer", databaseId: OPERATOR_ID };
const OTHER_ACTOR = { __typename: "User", login: "contributor", databaseId: OTHER_USER_ID };
const STANDARD_DETAILS = [
  "<details> <summary>ℹ️ About Codex in GitHub</summary>",
  "<br/>",
  "[Your team has set up Codex to review pull requests in this repo](https://chatgpt.com/codex/settings/general). Reviews are triggered when you",
  "- Open a pull request for review",
  "- Mark a draft as ready",
  '- Comment "@codex review".',
  "If Codex has suggestions, it will comment; otherwise it will react with 👍.",
  'Codex can also answer questions or update the PR. Try commenting "@codex address that feedback".',
  "</details>",
].join("\n");

function makeSuggestionsBody(options?: {
  commit?: string;
  withDetails?: boolean;
  turnMarker?: string;
  extraProse?: string;
}): string {
  return [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "### 💡 Codex Review",
    "",
    "Here are some automated review suggestions for this pull request.",
    "",
    `**Reviewed commit:** \`${options?.commit ?? SHORT_HEAD}\``,
    ...(options?.withDetails !== false ? ["", STANDARD_DETAILS] : []),
    ...(options?.extraProse ? ["", options.extraProse] : []),
    ...(options?.turnMarker ? ["", options.turnMarker] : []),
  ].join("\n");
}

function makeSummaryBody(options?: {
  codeCompletedAt?: string;
  securityReview?: {
    commitSha: string;
    status: string;
    hasAnyFindings: boolean | null;
    hasUnresolvedFindings: boolean | null;
    completedAt?: string;
  };
}): string {
  const codeCompletedAt = options?.codeCompletedAt ?? "2026-12-27T01:00:00Z";
  const secAt = options?.securityReview?.completedAt ?? "2026-12-27T01:00:00Z";
  const payload = {
    code_review: {
      commit_sha: HEAD_SHA,
      status: "completed",
      has_any_findings: true,
      has_unresolved_findings: true,
    },
    ...(options?.securityReview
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
    `| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="${codeCompletedAt}">${codeCompletedAt}</relative-time> |`,
    ...(options?.securityReview
      ? [
          `| 🔒 **Security Review** | ✅ **Completed** <relative-time datetime="${secAt}">${secAt}</relative-time> |`,
        ]
      : []),
  ].join("\n");
}

const makeHeadReview = (
  overrides: Partial<CodexHeadReviewEvidence> = {},
): CodexHeadReviewEvidence => ({
  id: "PRR_head",
  state: "COMMENTED",
  body: makeSuggestionsBody(),
  commitOid: HEAD_SHA,
  submittedAt: "2026-12-27T01:00:10Z",
  author: CODEX_ACTOR,
  commentsTotalCount: 1,
  includesCreatedEdit: false,
  lastEditedAt: null,
  editorPresent: false,
  editCount: 0,
  editsHasNextPage: false,
  ...overrides,
});

const makeComment = (
  overrides: Partial<CodexHeadThreadCommentEvidence> = {},
): CodexHeadThreadCommentEvidence => ({
  id: "PRRC_root",
  createdAt: "2026-12-27T01:00:10Z",
  body: "Consider tightening this boundary check.",
  isMinimized: false,
  pullRequestReviewId: "PRR_head",
  author: CODEX_ACTOR,
  includesCreatedEdit: false,
  lastEditedAt: null,
  editorPresent: false,
  editCount: 0,
  editsHasNextPage: false,
  ...overrides,
});

const makeReply = (overrides: Partial<CodexHeadThreadCommentEvidence> = {}) =>
  makeComment({
    id: "PRRC_reply",
    createdAt: "2026-12-27T01:05:00Z",
    body: "Declined: keeping the existing boundary invariant.",
    pullRequestReviewId: null,
    author: OPERATOR_ACTOR,
    ...overrides,
  });

function makeThread(
  overrides: Partial<CodexHeadThreadEvidence> = {},
  replyOverrides: Partial<CodexHeadThreadCommentEvidence> = {},
): CodexHeadThreadEvidence {
  const comments = overrides.comments ?? [makeComment(), makeReply(replyOverrides)];
  return {
    id: "PRRT_one",
    isResolved: true,
    resolvedBy: OPERATOR_ACTOR,
    commentsTotalCount: comments.length,
    ...overrides,
    comments,
  };
}

function assertAllRejected(
  cases: ReadonlyArray<Partial<Parameters<typeof evaluateCodexReviewEvidence>[0]>>,
): void {
  for (const override of cases) {
    const verdict = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: makeSummaryBody(),
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
      operatorActorIds: [OPERATOR_ID],
      headReviews: [makeHeadReview()],
      headThreads: [makeThread()],
      ...override,
    });
    assert.ok(verdict.reasons.length > 0, `Expected rejection for ${JSON.stringify(override)}`);
  }
}

describe("same-head Codex code review disposition acceptance", () => {
  it("accepts anchored suggestions review bodies with or without turn marker and details", () => {
    const withTurn = makeSuggestionsBody({
      turnMarker: "<!-- codex-review-turn:deadbeef01:findings -->",
    });
    const withoutDetails = makeSuggestionsBody({ withDetails: false });
    assert.equal(matchCodexSuggestionsReviewBody(withTurn), SHORT_HEAD);
    assert.equal(matchCodexSuggestionsReviewBody(withoutDetails), SHORT_HEAD);
    assert.equal(
      matchCodexSuggestionsReviewBody(makeSuggestionsBody({ extraProse: "Standalone note." })),
      null,
    );
    for (const body of [
      withTurn,
      makeSuggestionsBody(),
      withoutDetails,
      makeSuggestionsBody({ commit: HEAD_SHA }),
    ]) {
      const verdict = evaluateCodexReviewEvidence({
        headSha: HEAD_SHA,
        commentBody: makeSummaryBody(),
        latestBaseChangeAt: "2026-12-27T00:50:00Z",
        unresolvedThreadCount: 0,
        operatorActorIds: [OPERATOR_ID],
        headReviews: [makeHeadReview({ body })],
        headThreads: [makeThread()],
      });
      assert.deepEqual(verdict.reasons, []);
    }
    const cleanSecurityBody = [
      "<!-- codex-review-receipt:v1 -->",
      "Codex Security Review: No security issues were found in this pull request.",
      `**Reviewed commit:** \`${SHORT_HEAD}\``,
    ].join("\n");
    const oldSha = "b".repeat(40);
    const oldSecReview = makeHeadReview({ id: "PRR_old_sec", commitOid: oldSha });
    const oldSecThread = makeThread({
      id: "PRRT_old_sec",
      comments: [
        makeComment({
          id: "PRRC_old_sec",
          pullRequestReviewId: "PRR_old_sec",
          body: "<!-- codex-security-review-finding:v1 -->\nHistorical finding",
        }),
        makeReply({ id: "PRRC_old_reply" }),
      ],
    });
    const deferred = evaluateAcceptedProviders(
      { accepted: ["codex"], enforceSecurityReviewWhenPresent: true },
      {
        headSha: HEAD_SHA,
        latestBaseChangeAt: "2026-12-27T00:50:00Z",
        unresolvedThreadCount: 0,
        codex: {
          commentBody: makeSummaryBody(),
          operatorActorIds: [OPERATOR_ID],
          headReviews: [
            oldSecReview,
            makeHeadReview(),
            makeHeadReview({ id: "PRR_sec", body: cleanSecurityBody, commentsTotalCount: 0 }),
          ],
          headThreads: [
            oldSecThread,
            makeThread({}, { body: "Deferred to the follow-up boundary cleanup slice." }),
          ],
        },
      },
    );
    assert.equal(deferred.passed, true);
    assert.equal(deferred.selectedProvider, "codex");
  });
});

describe("same-head Codex code review security and actor rejections", () => {
  it("rejects security findings, unlinked security markers, and tainted security reviews", () => {
    const cleanSecurityBody = [
      "<!-- codex-review-receipt:v1 -->",
      "Codex Security Review: No security issues were found in this pull request.",
      `**Reviewed commit:** \`${SHORT_HEAD}\``,
    ].join("\n");
    assertAllRejected([
      {
        commentBody: makeSummaryBody({
          securityReview: {
            commitSha: HEAD_SHA,
            status: "completed",
            hasAnyFindings: true,
            hasUnresolvedFindings: false,
            completedAt: "2026-12-27T01:02:00Z",
          },
        }),
      },
      {
        headThreads: [
          makeThread(),
          makeThread({
            id: "PRRT_unlinked_security",
            comments: [
              makeComment({
                id: "PRRC_sec",
                pullRequestReviewId: null,
                body: "<!-- codex-security-review-finding:v1 -->\nUnlinked finding",
              }),
            ],
          }),
        ],
      },
      {
        headReviews: [
          makeHeadReview(),
          makeHeadReview({
            id: "PRR_sec",
            body: cleanSecurityBody,
            commentsTotalCount: 0,
            includesCreatedEdit: true,
          }),
        ],
      },
      {
        headReviews: [
          makeHeadReview(),
          makeHeadReview({
            id: "PRR_sec",
            body: cleanSecurityBody,
            commentsTotalCount: 0,
            state: "CHANGES_REQUESTED",
          }),
        ],
      },
      {
        headReviews: [
          makeHeadReview(),
          makeHeadReview({ id: "PRR_sec", body: cleanSecurityBody, commentsTotalCount: 1 }),
        ],
      },
      {
        headReviews: [
          makeHeadReview(),
          makeHeadReview({
            id: "PRR_sec",
            body: `${cleanSecurityBody}\nExtra prose`,
            commentsTotalCount: 0,
          }),
        ],
      },
      {
        headReviews: [
          makeHeadReview({ id: "PRR_other", commitOid: COLLIDING_OTHER_SHA }),
          makeHeadReview(),
          makeHeadReview({ id: "PRR_sec", body: cleanSecurityBody, commentsTotalCount: 0 }),
        ],
      },
    ]);
  });

  it("rejects untrusted actors, missing operatorActorIds, unclosed comments, and non-declined replies", () => {
    assertAllRejected([
      { operatorActorIds: [] },
      { operatorActorIds: undefined },
      { headThreads: [makeThread({ resolvedBy: OTHER_ACTOR })] },
      { headThreads: [makeThread({}, { author: OTHER_ACTOR })] },
      { headThreads: [makeThread({}, { body: "Fixed in commit abc1234." })] },
      { headThreads: [makeThread({}, { body: "<!-- declined -->" })] },
      { headThreads: [makeThread({}, { body: "<!-- declined" })] },
      { headThreads: [makeThread({}, { body: "<!-- ok --> <!-- declined" })] },
      { headThreads: [makeThread({}, { body: "This is not declined." })] },
      {
        headThreads: [
          makeThread({}, { author: { __typename: "Bot", login: "x", databaseId: OPERATOR_ID } }),
        ],
      },
    ]);
  });
});

describe("same-head Codex code review integrity rejections", () => {
  it("rejects edits, minimization, smuggled details, incomplete links, states, ambiguity, and staleness", () => {
    const smuggledDetails = `${makeSuggestionsBody({ withDetails: false })}\n\n<details> <summary>ℹ️ About Codex in GitHub</summary>\nConsider adding a null check here.\n</details>`;
    assertAllRejected([
      { headReviews: [makeHeadReview({ includesCreatedEdit: true })] },
      { headReviews: [makeHeadReview({ editCount: 1 })] },
      { headThreads: [makeThread({}, { includesCreatedEdit: true })] },
      { headThreads: [makeThread({}, { isMinimized: true })] },
      {
        headThreads: [makeThread({ comments: [makeComment({ isMinimized: true }), makeReply()] })],
      },
      { headReviews: [makeHeadReview({ body: smuggledDetails })] },
      {
        headReviews: [
          makeHeadReview({
            body: `${makeSuggestionsBody({ withDetails: false })}\n\n<details> <summary>ℹ️ About Codex in GitHub</summary>\n<!-- hidden --!>\n</details>`,
          }),
        ],
      },
      {
        headReviews: [
          makeHeadReview({ body: makeSuggestionsBody({ commit: HEAD_SHA.slice(0, 6) }) }),
        ],
      },
      { headReviews: [makeHeadReview({ body: makeSuggestionsBody({ extraProse: "Extra" }) })] },
      { headReviews: [makeHeadReview({ commentsTotalCount: 2 })] },
      { headThreads: [makeThread({ commentsTotalCount: 3 })] },
      { headReviews: [makeHeadReview({ state: "CHANGES_REQUESTED" })] },
      { headReviews: [makeHeadReview({ state: "DISMISSED" })] },
      {
        headReviews: [
          makeHeadReview({ id: "PRR_other", commitOid: COLLIDING_OTHER_SHA }),
          makeHeadReview(),
        ],
      },
      {
        latestBaseChangeAt: "2026-12-27T01:00:30Z",
        commentBody: makeSummaryBody({ codeCompletedAt: "2026-12-27T01:01:00Z" }),
        headReviews: [makeHeadReview({ submittedAt: "2026-12-27T01:00:10Z" })],
      },
      {
        codeReceipt: {
          commitPrefix: HEAD_SHA.slice(0, 12),
          createdAt: "2026-12-27T01:00:20Z",
          edited: true,
        },
      },
    ]);
  });
});

describe("fetchProviderEvidence same-head Codex GraphQL loader", () => {
  it("loads GraphQL reviews and thread comments for same-head disposition", async () => {
    const cleanEdits = { totalCount: 0, pageInfo: { hasNextPage: false } };
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const page = (nodes: unknown[]) => ({
      nodes,
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/issues/79/comments")) {
        return json([
          {
            user: { id: CODEX_BOT_USER_ID, type: "Bot", login: CODEX_ACTOR.login },
            body: makeSummaryBody(),
            created_at: "2026-12-27T01:00:00Z",
            updated_at: "2026-12-27T01:00:00Z",
          },
        ]);
      }
      if (url.includes("/pulls/79/reviews")) {
        return json([
          {
            id: 100,
            commit_id: HEAD_SHA,
            state: "COMMENTED",
            body: makeSuggestionsBody(),
            user: { id: CODEX_BOT_USER_ID, type: "Bot", login: CODEX_ACTOR.login },
          },
        ]);
      }
      if (url.includes("/check-runs")) return json({ total_count: 0, check_runs: [] });
      const query = (JSON.parse(String(init?.body)) as { query: string }).query;
      const reviewNode = {
        id: "PRR_head",
        state: "COMMENTED",
        body: makeSuggestionsBody(),
        submittedAt: "2026-12-27T01:00:10Z",
        lastEditedAt: null,
        includesCreatedEdit: false,
        commit: { oid: HEAD_SHA },
        author: CODEX_ACTOR,
        editor: null,
        comments: { totalCount: 1 },
        userContentEdits: cleanEdits,
      };
      const threadNode = {
        id: "PRRT_one",
        isResolved: true,
        resolvedBy: OPERATOR_ACTOR,
        comments: {
          totalCount: 2,
          nodes: [
            {
              ...makeComment(),
              editor: null,
              pullRequestReview: { id: "PRR_head" },
              userContentEdits: cleanEdits,
            },
            { ...makeReply(), editor: null, pullRequestReview: null, userContentEdits: cleanEdits },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      return json({
        data: {
          repository: {
            pullRequest: query.includes("reviews(first:100")
              ? { reviews: page([reviewNode]) }
              : { reviewThreads: page([threadNode]) },
          },
        },
      });
    };
    const snapshot = await fetchProviderEvidence("acme/ledger", 79, HEAD_SHA, {
      token: "tok",
      fetchImpl,
    });
    assert.equal(snapshot.codex.headReviews?.length, 1);
    assert.equal(snapshot.codex.headThreads?.length, 1);
    const verdict = evaluateCodexReviewEvidence({
      ...snapshot.codex,
      headSha: HEAD_SHA,
      latestBaseChangeAt: "2026-12-27T00:50:00Z",
      unresolvedThreadCount: 0,
      operatorActorIds: [OPERATOR_ID],
    });
    assert.deepEqual(verdict.reasons, []);
  });
});
