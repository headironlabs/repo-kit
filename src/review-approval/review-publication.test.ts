import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchProviderEvidence } from "./github-snapshot.ts";
import { evaluateCodexReviewEvidence } from "./provider-codex.ts";
import { evaluateCubicReviewEvidence } from "./provider-cubic.ts";
import { verifyCubicReviewPublication } from "./review-publication.ts";
import { CODEX_BOT_USER_ID, CUBIC_APP_ID, CUBIC_BOT_USER_ID } from "./thread-policy.ts";

const HEAD_SHA = "b".repeat(40);
const CLEAN_BODY = `<!-- cubic:review-summary:start -->\n**No issues found** across 2 files\n<!-- cubic:review-summary:end -->\n<!-- cubic:review-post:ai_pr_review_1_11111111-1111-1111-1111-111111111111:${HEAD_SHA}:22222222-2222-2222-2222-222222222222 -->`;

function makeReview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 501,
    node_id: "PRR_501",
    commit_id: HEAD_SHA,
    state: "COMMENTED",
    body: CLEAN_BODY,
    submitted_at: "2026-01-01T00:05:20Z",
    ...overrides,
  };
}

function makeGraphqlFetch(node: Record<string, unknown> | null): typeof fetch {
  return async () =>
    new Response(JSON.stringify({ data: { node } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function makeNode(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    __typename: "PullRequestReview",
    fullDatabaseId: "501",
    state: "COMMENTED",
    body: CLEAN_BODY,
    createdAt: "2026-01-01T00:05:10Z",
    publishedAt: "2026-01-01T00:05:15Z",
    submittedAt: "2026-01-01T00:05:20Z",
    updatedAt: "2026-01-01T00:05:20Z",
    lastEditedAt: null,
    includesCreatedEdit: false,
    commit: { oid: HEAD_SHA },
    author: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
    editor: null,
    userContentEdits: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
    ...overrides,
  };
}

describe("verifyCubicReviewPublication", () => {
  it("accepts an unedited Cubic review matching GraphQL provenance", async () => {
    const report = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(makeNode()),
    });
    assert.equal(report.tampered, false);
    assert.equal(report.effectivePublishedAt, "2026-01-01T00:05:20Z");
  });

  it("marks missing node_id or human-edited reviews as tampered", async () => {
    const missingNode = await verifyCubicReviewPublication(
      makeReview({ node_id: undefined }),
      HEAD_SHA,
      { token: "tok", fetchImpl: makeGraphqlFetch(makeNode()) },
    );
    assert.equal(missingNode.tampered, true);

    const humanEdited = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          includesCreatedEdit: true,
          lastEditedAt: "2026-01-01T00:08:00Z",
          updatedAt: "2026-01-01T00:08:00Z",
          editor: { __typename: "User", databaseId: 9999, login: "editor-user" },
        }),
      ),
    });
    assert.equal(humanEdited.tampered, true);
  });

  it("accepts bot self-edits and tracks effectivePublishedAt", async () => {
    const selfEdited = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          includesCreatedEdit: true,
          lastEditedAt: "2026-01-01T00:09:00Z",
          updatedAt: "2026-01-01T00:09:00Z",
          editor: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
          userContentEdits: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                editedAt: "2026-01-01T00:09:00Z",
                editor: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
              },
            ],
          },
        }),
      ),
    });
    assert.equal(selfEdited.tampered, false);
    assert.equal(selfEdited.effectivePublishedAt, "2026-01-01T00:09:00Z");

    const humanThenBotEdit = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          includesCreatedEdit: true,
          lastEditedAt: "2026-01-01T00:09:00Z",
          updatedAt: "2026-01-01T00:09:00Z",
          editor: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
          userContentEdits: {
            totalCount: 2,
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                editedAt: "2026-01-01T00:07:00Z",
                editor: { __typename: "User", databaseId: 9999, login: "editor-user" },
              },
              {
                editedAt: "2026-01-01T00:09:00Z",
                editor: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
              },
            ],
          },
        }),
      ),
    });
    assert.equal(humanThenBotEdit.tampered, true);
  });

  it("rejects body mismatches and non-monotonic timestamps", async () => {
    const bodyMismatch = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(makeNode({ body: "different" })),
    });
    assert.equal(bodyMismatch.tampered, true);

    const skewedUnedited = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          submittedAt: "2026-01-01T00:05:20Z",
          createdAt: "2026-01-01T00:05:21Z",
          publishedAt: "2026-01-01T00:05:21Z",
          updatedAt: "2026-01-01T00:05:21Z",
          lastEditedAt: null,
          includesCreatedEdit: false,
          editor: null,
          userContentEdits: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
        }),
      ),
    });
    assert.equal(skewedUnedited.tampered, false);

    const badTimestamps = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          createdAt: "2026-01-01T00:05:25Z",
          publishedAt: "2026-01-01T00:05:20Z",
          updatedAt: "2026-01-01T00:05:30Z",
        }),
      ),
    });
    assert.equal(badTimestamps.tampered, true);

    const restMismatch = await verifyCubicReviewPublication(
      makeReview({ submitted_at: "2026-01-01T00:09:59Z" }),
      HEAD_SHA,
      { token: "tok", fetchImpl: makeGraphqlFetch(makeNode()) },
    );
    assert.equal(restMismatch.tampered, true);

    const missingBoolean = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(makeNode({ includesCreatedEdit: undefined })),
    });
    assert.equal(missingBoolean.tampered, true);

    const badLastEdited = await verifyCubicReviewPublication(makeReview(), HEAD_SHA, {
      token: "tok",
      fetchImpl: makeGraphqlFetch(
        makeNode({
          includesCreatedEdit: true,
          lastEditedAt: "2026-01-01T00:10:00Z",
          updatedAt: "2026-01-01T00:08:00Z",
          editor: { __typename: "Bot", databaseId: CUBIC_BOT_USER_ID, login: "cubic-dev-ai" },
        }),
      ),
    });
    assert.equal(badLastEdited.tampered, true);
  });
});

describe("evaluateCubicReviewEvidence provenance and casing", () => {
  it("normalizes casing and rejects tampered or stale effective publication", () => {
    const baseCheck = {
      appId: CUBIC_APP_ID,
      name: "cubic · AI code reviewer",
      headSha: HEAD_SHA,
      status: "completed",
      conclusion: "success",
      startedAt: "2026-01-01T00:05:00Z",
      completedAt: "2026-01-01T00:06:00Z",
      output: {
        title: "AI review completed",
        summary: "AI review completed with 1 review. No issues found in 2 files.",
        text: null,
        annotationsCount: 0,
      },
    };
    const passing = evaluateCubicReviewEvidence({
      headSha: HEAD_SHA,
      checkRun: baseCheck,
      reviewReport: {
        commitSha: HEAD_SHA,
        state: "commented",
        body: CLEAN_BODY,
        submittedAt: "2026-01-01T00:05:20Z",
        effectivePublishedAt: "2026-01-01T00:05:20Z",
        tampered: false,
      },
      latestBaseChangeAt: "2026-01-01T00:04:00Z",
    });
    assert.deepEqual(passing, []);

    const tampered = evaluateCubicReviewEvidence({
      headSha: HEAD_SHA,
      checkRun: baseCheck,
      reviewReport: {
        commitSha: HEAD_SHA,
        state: "COMMENTED",
        body: CLEAN_BODY,
        submittedAt: "2026-01-01T00:05:20Z",
        tampered: true,
      },
      latestBaseChangeAt: null,
    });
    assert.ok(tampered.some((reason) => reason.includes("edit-provenance")));
  });
});

describe("fetchProviderEvidence", () => {
  it("flags edited Codex receipt comments and verifies Cubic provenance", async () => {
    const stateBody = [
      `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: HEAD_SHA, status: "completed", has_any_findings: true, has_unresolved_findings: false } })} -->`,
      `**Code Review** | ✅ **Completed** <relative-time datetime="2026-01-01T00:05:00Z">now</relative-time>`,
    ].join("\n");
    const editedReceipt = [
      "<!-- codex-review-receipt:v1 -->",
      "Codex Review: Didn't find any major issues.",
      `**Reviewed commit:** \`${HEAD_SHA.slice(0, 12)}\``,
    ].join("\n");
    const fetchImpl: typeof fetch = async (input) => {
      const requestUrl = String(input);
      if (requestUrl.includes("/issues/7/comments")) {
        return new Response(
          JSON.stringify([
            {
              user: { id: CODEX_BOT_USER_ID, type: "Bot", login: "chatgpt-codex-connector[bot]" },
              body: stateBody,
              created_at: "2026-01-01T00:05:00Z",
              updated_at: "2026-01-01T00:05:00Z",
            },
            {
              user: { id: CODEX_BOT_USER_ID, type: "Bot", login: "chatgpt-codex-connector[bot]" },
              body: editedReceipt,
              created_at: "2026-01-01T00:05:10Z",
              updated_at: "2026-01-01T00:06:10Z",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (requestUrl.includes("/graphql")) {
        return new Response(JSON.stringify({ data: { node: makeNode() } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (requestUrl.includes("/pulls/7/reviews")) {
        return new Response(
          JSON.stringify([
            {
              ...makeReview(),
              user: { id: CUBIC_BOT_USER_ID, type: "Bot", login: "cubic-dev-ai[bot]" },
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          total_count: 1,
          check_runs: [
            {
              id: 99,
              name: "cubic · AI code reviewer",
              app: { id: CUBIC_APP_ID },
              check_suite: { id: 12 },
              head_sha: HEAD_SHA,
              status: "completed",
              conclusion: "success",
              started_at: "2026-01-01T00:05:00Z",
              completed_at: "2026-01-01T00:06:00Z",
              output: {
                title: "AI review completed",
                summary: "ok",
                text: null,
                annotations_count: 0,
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const evidence = await fetchProviderEvidence("acme/ledger", 7, HEAD_SHA, {
      token: "tok",
      fetchImpl,
    });
    assert.equal(evidence.codex.codeReceipt?.edited, true);
    const verdict = evaluateCodexReviewEvidence({
      headSha: HEAD_SHA,
      commentBody: evidence.codex.commentBody,
      codeReceipt: evidence.codex.codeReceipt,
      latestBaseChangeAt: null,
      unresolvedThreadCount: 0,
    });
    assert.ok(verdict.reasons.some((reason) => reason.includes("edited")));
    assert.equal(evidence.cubic.checkRun?.output?.annotationsCount, 0);
    assert.equal(evidence.cubic.reviewReport?.commitSha, HEAD_SHA);
    assert.equal(evidence.cubic.reviewReport?.tampered, false);
  });
});
