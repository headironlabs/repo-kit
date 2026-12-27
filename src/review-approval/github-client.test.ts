import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { evaluateExecutorChanges } from "./executor-policy.ts";
import {
  GitHubHttpError,
  fetchBranchPolicy,
  githubGraphql,
  githubRequest,
  paginatePullRequestConnection,
  paginateRestArray,
  parseNextLinkPath,
} from "./github-client.ts";
import {
  fetchAllCheckRuns,
  fetchAllWorkflowRuns,
  fetchChangedFilesAndPackageJsonDiff,
  fetchLatestBaseChangeAt,
  fetchProviderEvidence,
  fetchRepositoryBlob,
  fetchReviewThreads,
} from "./github-snapshot.ts";
import { evaluateCodexReviewEvidence } from "./provider-codex.ts";
import { CODEX_BOT_USER_ID, CUBIC_APP_ID, CUBIC_BOT_USER_ID } from "./thread-policy.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const SECRET_TOKEN = "ghs_super_secret_token_value_12345";
const FREEZE_POLICY: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("github-client transport, pagination, and link security", () => {
  it("never leaks bearer tokens in HTTP or GraphQL errors", async () => {
    const httpFetch: typeof fetch = async () =>
      jsonResponse({ message: `bad ${SECRET_TOKEN}` }, 403);
    await assert.rejects(
      () =>
        githubRequest(`/repos/acme/ledger/issues?note=${SECRET_TOKEN}`, {
          token: SECRET_TOKEN,
          fetchImpl: httpFetch,
        }),
      (error: unknown) => {
        assert.ok(error instanceof GitHubHttpError);
        assert.equal(error.status, 403);
        assert.ok(!error.message.includes(SECRET_TOKEN));
        assert.ok(!error.path.includes(SECRET_TOKEN));
        assert.ok(!error.message.includes("Authorization"));
        return true;
      },
    );

    const graphqlFetch: typeof fetch = async () =>
      jsonResponse({ errors: [{ message: `denied Bearer ${SECRET_TOKEN}` }] });
    await assert.rejects(
      () =>
        githubGraphql(
          "query { viewer { login } }",
          {},
          { token: SECRET_TOKEN, fetchImpl: graphqlFetch },
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(!error.message.includes(SECRET_TOKEN));
        assert.match(error.message, /\[redacted\]/);
        return true;
      },
    );
  });

  it("enforces same-origin https Link headers and rejects malformed entries", () => {
    assert.equal(
      parseNextLinkPath('<https://api.github.com/repos/acme/ledger/issues?page=2>; rel="next"'),
      "/repos/acme/ledger/issues?page=2",
    );
    assert.equal(
      parseNextLinkPath(
        '<https://github.example.test/api/v3/items?page=3>; rel="next"',
        "https://github.example.test",
      ),
      "/api/v3/items?page=3",
    );
    assert.throws(() => parseNextLinkPath('<https://evil.example/repos?page=2>; rel="next"'));
    assert.throws(() => parseNextLinkPath('<http://api.github.com/repos?page=2>; rel="next"'));
    assert.throws(() =>
      parseNextLinkPath('<https://user:pass@api.github.com/repos?page=2>; rel="next"'),
    );
    assert.throws(() => parseNextLinkPath("not-a-valid-link-header"));
    assert.throws(() =>
      parseNextLinkPath(
        '<https://api.github.com/a>; rel="next", <https://api.github.com/b>; rel="next"',
      ),
    );
    assert.throws(() =>
      parseNextLinkPath(
        '<https://github.example.test/other/items?page=2>; rel="next"',
        "https://github.example.test/api/v3",
      ),
    );
  });

  it("preserves apiBaseUrl path prefix without double-prefixing pagination links", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const requestUrl = String(input);
      requestedUrls.push(requestUrl);
      if (!requestUrl.includes("page=2")) {
        return jsonResponse([{ id: 1 }], 200, {
          link: '<https://github.example.test/api/v3/repos/acme/ledger/issues?page=2>; rel="next"',
        });
      }
      return jsonResponse([{ id: 2 }]);
    };
    const result = await paginateRestArray<{ id: number }>("/repos/acme/ledger/issues", {
      token: "tok",
      apiBaseUrl: "https://github.example.test/api/v3",
      fetchImpl,
    });
    assert.deepEqual(requestedUrls, [
      "https://github.example.test/api/v3/repos/acme/ledger/issues",
      "https://github.example.test/api/v3/repos/acme/ledger/issues?page=2",
    ]);
    assert.deepEqual(
      result.items.map((item) => item.id),
      [1, 2],
    );
    const graphqlUrls: string[] = [];
    const recordGraphql: typeof fetch = async (input) => {
      graphqlUrls.push(String(input));
      return jsonResponse({ data: { viewer: { login: "bot" } } });
    };
    const enterprise = {
      token: "tok",
      apiBaseUrl: "https://github.example.test/api/v3",
      fetchImpl: recordGraphql,
    };
    await githubGraphql("query { viewer { login } }", {}, enterprise);
    await githubGraphql(
      "query { viewer { login } }",
      {},
      { token: "tok", fetchImpl: recordGraphql },
    );
    assert.deepEqual(graphqlUrls, [
      "https://github.example.test/api/graphql",
      "https://api.github.com/graphql",
    ]);
  });
});

describe("github-client pagination and branch policy", () => {
  it("rejects missing, non-advancing, and >50-page GraphQL cursors", async () => {
    await assert.rejects(
      () =>
        paginatePullRequestConnection(async () => ({
          nodes: ["one"],
          pageInfo: { hasNextPage: true, endCursor: null },
        })),
      /missing endCursor/,
    );
    await assert.rejects(
      () =>
        paginatePullRequestConnection(
          async () => ({
            nodes: ["one"],
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
          }),
          { initialCursor: "cursor-1" },
        ),
      /did not advance/,
    );
    let page = 0;
    await assert.rejects(
      () =>
        paginatePullRequestConnection(async () => {
          page += 1;
          return { nodes: [page], pageInfo: { hasNextPage: true, endCursor: `c-${page}` } };
        }),
      /exceeded 50 pages/,
    );
    assert.equal(page, 50);
  });

  it("merges rulesets and classic branch protection and handles classic 404", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const requestUrl = String(input);
      if (requestUrl.includes("/rules/branches/dev")) {
        return jsonResponse([
          { type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } },
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [{ context: "ci/build", integration_id: 15368 }],
            },
          },
        ]);
      }
      return jsonResponse({ message: "Not Found" }, 404);
    };
    const policy = await fetchBranchPolicy("acme/ledger", "dev", { token: "tok", fetchImpl });
    assert.equal(policy.dismissStaleReviewsOnPush, true);
    assert.deepEqual(policy.requiredChecks, [{ context: "ci/build", integrationId: 15368 }]);
  });
});

describe("github-snapshot pull request evidence loaders", () => {
  it("paginates multi-page review thread comments and maps resolvedBy databaseId", async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (payload.query.includes("reviewThreads")) {
        return jsonResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "thread-1",
                      isResolved: true,
                      resolvedBy: { __typename: "User", login: "reviewer", databaseId: 42 },
                      comments: {
                        nodes: [
                          {
                            createdAt: "2026-01-01T00:00:00Z",
                            body: "first",
                            author: { __typename: "Bot", login: "chatgpt-codex-connector[bot]" },
                          },
                        ],
                        pageInfo: { hasNextPage: true, endCursor: "comment-c1" },
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      }
      assert.equal(payload.variables.threadId, "thread-1");
      assert.equal(payload.variables.after, "comment-c1");
      return jsonResponse({
        data: {
          node: {
            comments: {
              nodes: [
                {
                  createdAt: "2026-01-01T00:01:00Z",
                  body: "fixed",
                  author: { __typename: "User", login: "reviewer" },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      });
    };
    const result = await fetchReviewThreads("acme/ledger", 7, { token: "tok", fetchImpl });
    assert.equal(result.unresolvedCount, 0);
    assert.equal(result.threads.length, 1);
    assert.equal(result.threads[0]?.resolvedBy?.databaseId, 42);
    assert.equal(result.threads[0]?.comments.length, 2);
  });
});

describe("github-snapshot provider evidence", () => {
  it("flags edited Codex receipt comments and maps Cubic evidence", async () => {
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
        return jsonResponse([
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
        ]);
      }
      if (requestUrl.includes("/pulls/7/reviews")) {
        return jsonResponse([
          {
            user: { id: CUBIC_BOT_USER_ID, type: "Bot", login: "cubic-dev-ai[bot]" },
            commit_id: HEAD_SHA,
            state: "COMMENTED",
            body: "clean",
            submitted_at: "2026-01-01T00:05:20Z",
          },
        ]);
      }
      return jsonResponse({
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
      });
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
  });
});

describe("github-snapshot files, blobs, timeline, and runs", () => {
  it("detects truncated PR files, non-regular modes anywhere, and package.json diffs", async () => {
    const basePackageJson = Buffer.from(
      JSON.stringify({ name: "acme", scripts: { "check:preflight": "node check.ts" } }),
    ).toString("base64");
    const headPackageJson = Buffer.from(
      JSON.stringify({
        name: "acme",
        scripts: { "check:preflight": "node check.ts", postinstall: "evil" },
      }),
    ).toString("base64");
    const fetchImpl: typeof fetch = async (input) => {
      const requestUrl = String(input);
      if (requestUrl.includes("/pulls/7/files")) {
        return jsonResponse(
          Array.from({ length: 3000 }, (_, index) => ({
            filename:
              index === 0
                ? "package.json"
                : index === 1
                  ? "tools/sub"
                  : index === 2
                    ? "src/link.ts"
                    : `src/file-${index}.ts`,
            status: "modified",
          })),
        );
      }
      if (requestUrl.includes("/git/trees/dev")) {
        return jsonResponse({
          truncated: false,
          tree: [{ path: "package.json", mode: "100644", type: "blob", sha: "base-pkg-sha" }],
        });
      }
      if (requestUrl.includes(`/git/trees/${HEAD_SHA}`)) {
        return jsonResponse({
          truncated: false,
          tree: [
            { path: "package.json", mode: "100644", type: "blob", sha: "head-pkg-sha" },
            { path: "tools", mode: "040000", type: "tree", sha: "tools-tree-sha" },
            { path: "src", mode: "040000", type: "tree", sha: "src-tree-sha" },
          ],
        });
      }
      if (requestUrl.includes("/git/trees/tools-tree-sha")) {
        return jsonResponse({
          truncated: false,
          tree: [{ path: "sub", mode: "160000", type: "commit", sha: "sub-commit-sha" }],
        });
      }
      if (requestUrl.includes("/git/trees/src-tree-sha")) {
        return jsonResponse({
          truncated: false,
          tree: Array.from({ length: 3000 }, (_, index) => ({
            path: index === 2 ? "link.ts" : `file-${index}.ts`,
            mode: index === 2 ? "120000" : "100644",
            type: "blob",
            sha: `sha-${index}`,
          })),
        });
      }
      if (requestUrl.includes("/git/blobs/base-pkg-sha")) {
        return jsonResponse({ encoding: "base64", content: basePackageJson });
      }
      return jsonResponse({ encoding: "base64", content: headPackageJson });
    };
    const snapshot = await fetchChangedFilesAndPackageJsonDiff("acme/ledger", 7, "dev", HEAD_SHA, {
      token: "tok",
      fetchImpl,
    });
    assert.equal(snapshot.changedPathsTruncated, true);
    assert.deepEqual(snapshot.nonRegularChangedPaths, ["tools/sub", "src/link.ts"]);
    assert.equal(snapshot.packageJson.changed, true);
    const reasons = evaluateExecutorChanges({
      policy: FREEZE_POLICY,
      admitExecutor: false,
      baseRef: "dev",
      ...snapshot,
    });
    assert.match(reasons.join("; "), /truncated/);

    const symlinkBlob = await fetchRepositoryBlob("acme/ledger", "package.json", HEAD_SHA, {
      token: "tok",
      fetchImpl: async () =>
        jsonResponse({
          truncated: false,
          tree: [{ path: "package.json", mode: "120000", type: "blob", sha: "sym-sha" }],
        }),
    });
    assert.equal(symlinkBlob.isRegularBlob, false);
    assert.equal(symlinkBlob.mode, "120000");
  });

  it("loads timeline base changes and fails closed on truncated check/workflow runs", async () => {
    const timelineFetch: typeof fetch = async () =>
      jsonResponse([
        { event: "base_ref_changed", created_at: "2026-01-01T00:01:00Z" },
        { event: "base_ref_force_pushed", created_at: "2026-01-01T00:02:00Z" },
      ]);
    assert.equal(
      await fetchLatestBaseChangeAt("acme/ledger", 7, { token: "tok", fetchImpl: timelineFetch }),
      "2026-01-01T00:02:00Z",
    );

    const checkFetch: typeof fetch = async () =>
      jsonResponse({
        total_count: 2,
        check_runs: [
          { id: 1, name: "ci", head_sha: HEAD_SHA, status: "completed", conclusion: "success" },
        ],
      });
    await assert.rejects(
      () => fetchAllCheckRuns("acme/ledger", HEAD_SHA, { token: "tok", fetchImpl: checkFetch }),
      /Truncated/,
    );

    const workflowFetch: typeof fetch = async () =>
      jsonResponse({
        total_count: 1,
        workflow_runs: [
          {
            id: 10,
            workflow_id: 20,
            path: ".github/workflows/ci.yml",
            check_suite_id: 30,
            event: "pull_request",
            status: "completed",
            conclusion: "success",
            head_sha: HEAD_SHA,
            pull_requests: [{ number: 7 }],
          },
        ],
      });
    const runs = await fetchAllWorkflowRuns("acme/ledger", HEAD_SHA, {
      token: "tok",
      fetchImpl: workflowFetch,
    });
    assert.deepEqual(runs[0]?.pullRequestNumbers, [7]);
  });
});
