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
const OPERATOR_ACTOR = {
  __typename: "User",
  login: "maintainer",
  databaseId: OPERATOR_ID,
};
const OTHER_ACTOR = {
  __typename: "User",
  login: "contributor",
  databaseId: OTHER_USER_ID,
};

function makeSuggestionsBody(options?: {
  commit?: string;
  withDetails?: boolean;
  turnMarker?: string;
  extraProse?: string;
}): string {
  const parts = [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "### 💡 Codex Review",
    "",
    "Here are some automated review suggestions for this pull request.",
    "",
    `**Reviewed commit:** \`${options?.commit ?? SHORT_HEAD}\``,
  ];
  if (options?.withDetails !== false) {
    parts.push(
      "",
      "<details> <summary>ℹ️ About Codex in GitHub</summary>",
      "<br/>",
      "Your team has set up Codex to review pull requests in this repo.",
      "</details>",
    );
  }
  if (options?.extraProse) {
    parts.push("", options.extraProse);
  }
  if (options?.turnMarker) {
    parts.push("", options.turnMarker);
  }
  return parts.join("\n");
}

function makeSummaryBody(options?: {
  commitSha?: string;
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
  const codeCompletedAt = options?.codeCompletedAt ?? "2026-12-27T01:00:00Z";
  const securityCompletedAt = options?.securityReview?.completedAt ?? "2026-12-27T01:00:00Z";
  const payload = {
    code_review: {
      commit_sha: options?.commitSha ?? HEAD_SHA,
      status: options?.status ?? "completed",
      has_any_findings: options?.hasAnyFindings ?? true,
      has_unresolved_findings: options?.hasUnresolvedFindings ?? true,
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
          `| 🔒 **Security Review** | ✅ **Completed** <relative-time datetime="${securityCompletedAt}">${securityCompletedAt}</relative-time> |`,
        ]
      : []),
  ].join("\n");
}

function makeHeadReview(overrides: Partial<CodexHeadReviewEvidence> = {}): CodexHeadReviewEvidence {
  return {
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
  };
}

function makeComment(
  overrides: Partial<CodexHeadThreadCommentEvidence> = {},
): CodexHeadThreadCommentEvidence {
  return {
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
  };
}

function makeThread(
  overrides: Partial<CodexHeadThreadEvidence> = {},
  replyOverrides: Partial<CodexHeadThreadCommentEvidence> = {},
): CodexHeadThreadEvidence {
  const comments = overrides.comments ?? [
    makeComment(),
    makeComment({
      id: "PRRC_reply",
      createdAt: "2026-12-27T01:05:00Z",
      body: "Declined: keeping the existing boundary invariant.",
      pullRequestReviewId: null,
      author: OPERATOR_ACTOR,
      ...replyOverrides,
    }),
  ];
  return {
    id: "PRRT_one",
    isResolved: true,
    resolvedBy: OPERATOR_ACTOR,
    commentsTotalCount: comments.length,
    ...overrides,
    comments,
  };
}

function evaluateWith(overrides: Parameters<typeof evaluateCodexReviewEvidence>[0]) {
  return evaluateCodexReviewEvidence(overrides);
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
      const verdict = evaluateWith({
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

    const deferred = evaluateAcceptedProviders(
      { accepted: ["codex"], enforceSecurityReviewWhenPresent: true },
      {
        headSha: HEAD_SHA,
        latestBaseChangeAt: "2026-12-27T00:50:00Z",
        unresolvedThreadCount: 0,
        codex: {
          commentBody: makeSummaryBody(),
          operatorActorIds: [OPERATOR_ID],
          headReviews: [makeHeadReview()],
          headThreads: [
            makeThread({}, { body: "Deferred to the follow-up boundary cleanup slice." }),
          ],
        },
      },
    );
    assert.equal(deferred.passed, true);
    assert.equal(deferred.selectedProvider, "codex");
  });
});

describe("same-head Codex code review disposition rejections", () => {
  it("rejects security findings on HEAD and security marker comments", () => {
    const securitySummary = evaluateWith({
      headSha: HEAD_SHA,
      commentBody: makeSummaryBody({
        securityReview: {
          commitSha: HEAD_SHA,
          status: "completed",
          hasAnyFindings: true,
          hasUnresolvedFindings: false,
          completedAt: "2026-12-27T01:02:00Z",
        },
      }),
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
      operatorActorIds: [OPERATOR_ID],
      headReviews: [makeHeadReview()],
      headThreads: [makeThread()],
    });
    assert.ok(securitySummary.reasons.length > 0);

    const securityMarker = evaluateWith({
      headSha: HEAD_SHA,
      commentBody: makeSummaryBody(),
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
      operatorActorIds: [OPERATOR_ID],
      headReviews: [makeHeadReview()],
      headThreads: [
        makeThread({
          comments: [
            makeComment({ body: "<!-- codex-security-review-finding:v1 -->\nFinding text" }),
            makeComment({
              id: "PRRC_reply",
              createdAt: "2026-12-27T01:05:00Z",
              body: "Declined.",
              author: OPERATOR_ACTOR,
            }),
          ],
        }),
      ],
    });
    assert.ok(securityMarker.reasons.length > 0);
  });

  it("rejects untrusted actors, missing operatorActorIds, and non-declined replies", () => {
    const cases: Array<Partial<Parameters<typeof evaluateCodexReviewEvidence>[0]>> = [
      { operatorActorIds: [] },
      { operatorActorIds: undefined },
      { headThreads: [makeThread({ resolvedBy: OTHER_ACTOR })] },
      { headThreads: [makeThread({}, { author: OTHER_ACTOR })] },
      { headThreads: [makeThread({}, { body: "Fixed in commit abc1234." })] },
      { headThreads: [makeThread({}, { body: "<!-- declined -->" })] },
      {
        headThreads: [
          makeThread(
            {
              comments: [
                makeComment(),
                makeComment({
                  id: "PRRC_reply",
                  createdAt: "2026-12-27T01:05:00Z",
                  body: "Declined.",
                  author: { __typename: "Bot", login: "maintainer", databaseId: OPERATOR_ID },
                }),
              ],
            },
            {},
          ),
        ],
      },
    ];
    for (const override of cases) {
      const verdict = evaluateWith({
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
  });

  it("rejects edits, minimization, extra prose, incomplete links, states, ambiguity, and staleness", () => {
    const cases: Array<Partial<Parameters<typeof evaluateCodexReviewEvidence>[0]>> = [
      { headReviews: [makeHeadReview({ includesCreatedEdit: true })] },
      { headReviews: [makeHeadReview({ editCount: 1 })] },
      { headThreads: [makeThread({}, { includesCreatedEdit: true })] },
      { headThreads: [makeThread({}, { isMinimized: true })] },
      {
        headThreads: [
          makeThread({
            comments: [
              makeComment({ isMinimized: true }),
              makeComment({
                id: "PRRC_reply",
                createdAt: "2026-12-27T01:05:00Z",
                body: "Declined.",
                author: OPERATOR_ACTOR,
              }),
            ],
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
    ];
    for (const override of cases) {
      const verdict = evaluateWith({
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
              id: "PRRC_root",
              createdAt: "2026-12-27T01:00:10Z",
              lastEditedAt: null,
              includesCreatedEdit: false,
              isMinimized: false,
              body: "Suggestion body.",
              pullRequestReview: { id: "PRR_head" },
              author: CODEX_ACTOR,
              editor: null,
              userContentEdits: cleanEdits,
            },
            {
              id: "PRRC_reply",
              createdAt: "2026-12-27T01:05:00Z",
              lastEditedAt: null,
              includesCreatedEdit: false,
              isMinimized: false,
              body: "Declined: intentional boundary.",
              pullRequestReview: null,
              author: OPERATOR_ACTOR,
              editor: null,
              userContentEdits: cleanEdits,
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      };
      const page = (nodes: unknown[]) => ({
        nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
      });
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
