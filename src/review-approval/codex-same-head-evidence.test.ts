import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldFetchSameHeadEvidence } from "./codex-same-head-evidence.ts";
import { fetchProviderEvidence } from "./github-snapshot.ts";
import { evaluateCodexReviewEvidence } from "./provider-evidence.ts";
import { CODEX_BOT_USER_ID } from "./thread-policy.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const SHORT_HEAD = HEAD_SHA.slice(0, 7);
const OPERATOR_ID = 19648989;
const CODEX_ACTOR = {
  __typename: "Bot",
  login: "chatgpt-codex-connector[bot]",
  databaseId: CODEX_BOT_USER_ID,
};
const OPERATOR_ACTOR = { __typename: "User", login: "maintainer", databaseId: OPERATOR_ID };

function makeSuggestionsBody(): string {
  return [
    "<!-- codex-review-receipt:v1 -->",
    "",
    "### 💡 Codex Review",
    "",
    "Here are some automated review suggestions for this pull request.",
    "",
    `**Reviewed commit:** \`${SHORT_HEAD}\``,
  ].join("\n");
}

function makeSummaryBody(hasUnresolvedFindings = true): string {
  const payload = {
    code_review: {
      commit_sha: HEAD_SHA,
      status: "completed",
      has_any_findings: true,
      has_unresolved_findings: hasUnresolvedFindings,
    },
  };
  return [
    `<!-- codex-review-state:v1 ${JSON.stringify(payload)} -->`,
    "## Codex Review Summary",
    '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-27T01:00:00Z">2026-12-27T01:00:00Z</relative-time> |',
  ].join("\n");
}

function makeLoaderFetch(includeCleanReceipt = false): typeof fetch {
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
  return async (input, init) => {
    const requestUrl = String(input);
    if (requestUrl.includes("/issues/79/comments")) {
      const comments = [
        {
          user: { id: CODEX_BOT_USER_ID, type: "Bot", login: CODEX_ACTOR.login },
          body: makeSummaryBody(),
          created_at: "2026-12-27T01:00:00Z",
          updated_at: "2026-12-27T01:00:00Z",
        },
      ];
      if (includeCleanReceipt) {
        comments.push({
          user: { id: CODEX_BOT_USER_ID, type: "Bot", login: CODEX_ACTOR.login },
          body: `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${HEAD_SHA.slice(0, 12)}\``,
          created_at: "2026-12-27T01:00:20Z",
          updated_at: "2026-12-27T01:00:20Z",
        });
      }
      return json(comments);
    }
    if (requestUrl.includes("/pulls/79/reviews")) {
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
    if (requestUrl.includes("/check-runs")) return json({ total_count: 0, check_runs: [] });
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
            body: "Consider tightening this boundary check.",
            isMinimized: false,
            lastEditedAt: null,
            includesCreatedEdit: false,
            pullRequestReview: { id: "PRR_head" },
            author: CODEX_ACTOR,
            editor: null,
            userContentEdits: cleanEdits,
          },
          {
            id: "PRRC_reply",
            createdAt: "2026-12-27T01:05:00Z",
            body: "Declined: keeping the existing boundary invariant.",
            isMinimized: false,
            lastEditedAt: null,
            includesCreatedEdit: false,
            pullRequestReview: null,
            author: OPERATOR_ACTOR,
            editor: null,
            userContentEdits: cleanEdits,
          },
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
}

describe("codex same-head evidence loader and gating", () => {
  it("loads GraphQL reviews and thread comments even when a clean receipt coexists with unresolved findings", async () => {
    for (const includeCleanReceipt of [false, true]) {
      const snapshot = await fetchProviderEvidence("acme/ledger", 79, HEAD_SHA, {
        token: "tok",
        fetchImpl: makeLoaderFetch(includeCleanReceipt),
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
    }
  });

  it("gates GraphQL loading on unresolved status and receipt validity", () => {
    const headReceipt = {
      commitPrefix: HEAD_SHA.slice(0, 12),
      createdAt: "2026-12-27T01:00:20Z",
      edited: false,
    };
    const codexReviews = [{ user: { id: CODEX_BOT_USER_ID }, commit_id: HEAD_SHA }];
    assert.equal(
      shouldFetchSameHeadEvidence(makeSummaryBody(true), headReceipt, codexReviews, HEAD_SHA),
      true,
    );
    assert.equal(
      shouldFetchSameHeadEvidence(
        makeSummaryBody(true),
        { ...headReceipt, edited: true },
        codexReviews,
        HEAD_SHA,
      ),
      false,
    );
    assert.equal(
      shouldFetchSameHeadEvidence(makeSummaryBody(false), headReceipt, codexReviews, HEAD_SHA),
      false,
    );
  });
});
