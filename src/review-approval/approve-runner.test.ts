import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { defineRepoKitConfig, type RepoKitConfig } from "../config.ts";
import {
  parseApprovePullRequestArgs,
  resolveWorkflowIdentifier,
  runApprovePullRequest,
} from "./approve-pr.ts";
import { CODEX_BOT_USER_ID } from "./thread-policy.ts";
import { deriveAppDisplayName, runReviewApprovalWorkflow } from "./workflow-runner.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const OTHER_SHA = "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const BOT_LOGIN = "sample-approver[bot]";
const SECRET_TOKEN = "ghs_test_secret_installation_token_999";
const READ_TOKEN = "ghs_test_read_snapshot_token_111";

function makeConfig(
  displayName?: string,
  freezeMode: "directory-lock" | "entrypoint-closure" = "directory-lock",
): Readonly<RepoKitConfig> {
  return defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [42],
      app: {
        id: 77,
        slug: "sample-approver",
        ...(displayName !== undefined ? { displayName } : {}),
        botLogin: BOT_LOGIN,
        clientIdEnv: "SAMPLE_APP_CLIENT_ID",
        privateKeyEnv: "SAMPLE_APP_PRIVATE_KEY",
      },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: {
      workflowFile: ".github/workflows/approve.yml",
      controlBranch: "dev",
      targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
      reviewProviders: { accepted: ["codex"] },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 20 }],
      },
      executorFreeze: {
        mode: freezeMode,
        exactFiles: ["pnpm-lock.yaml"],
        prefixes: [".github/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:preflight"],
      },
    },
  });
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const codexSummary = (): string =>
  [
    `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: HEAD_SHA, status: "completed", has_any_findings: false, has_unresolved_findings: false } })} -->`,
    `**Code Review** | ✅ **Completed** <relative-time datetime="2026-01-01T00:05:00Z">now</relative-time>`,
  ].join("\n");

interface MockState {
  reviews: Array<Record<string, unknown>>;
  headSha: string;
  draft?: boolean;
  mergeable?: boolean;
  workflowConclusion?: string;
  throwOnThreads?: boolean;
  driftOnLiveCheck?: boolean;
  mergeAfterApprove?: boolean;
  omitApprovalAfterRun?: boolean;
  revokedCount: number;
  createdReviews: Array<Record<string, unknown>>;
  dismissedIds: number[];
  dispatchedPayloads: Array<Record<string, unknown>>;
  workflowRequestUrls: string[];
  snapshotAuthorizationHeaders: string[];
  reviewWriteAuthorizationHeaders: string[];
}

function handleAppAndReviewRoutes(
  url: string,
  method: string,
  body: string | undefined,
  state: MockState,
): Response | undefined {
  if (url.endsWith("/app")) {
    return json({
      id: 77,
      slug: "sample-approver",
      client_id: "Iv1.sample",
      owner: { id: 2002, type: "Organization" },
    });
  }
  if (url.endsWith("/repos/acme/ledger/installation")) {
    return json({ id: 501, suspended_at: null, account: { id: 2002, type: "Organization" } });
  }
  if (url.endsWith("/app/installations/501/access_tokens") && method === "POST") {
    return json({
      token: SECRET_TOKEN,
      permissions: { pull_requests: "write" },
      repositories: [{ id: 1001 }],
    });
  }
  if (url.endsWith("/installation/token") && method === "DELETE") {
    state.revokedCount += 1;
    return new Response(null, { status: 204 });
  }
  if (url.includes("/pulls/7/reviews/") && url.endsWith("/dismissals") && method === "PUT") {
    const id = Number(url.split("/reviews/")[1]!.split("/")[0]);
    state.dismissedIds.push(id);
    return json({ id, state: "DISMISSED" });
  }
  if (url.endsWith("/pulls/7/reviews") && method === "POST") {
    const payload = JSON.parse(body ?? "{}") as Record<string, unknown>;
    state.createdReviews.push(payload);
    const created = {
      id: 901,
      commit_id: payload.commit_id,
      state: "APPROVED",
      submitted_at: "2026-01-01T00:06:00Z",
      user: { login: BOT_LOGIN, type: "Bot" },
    };
    state.reviews.push(created);
    return json(created);
  }
  if (url.includes("/pulls/7/reviews")) return json(state.reviews);
  return undefined;
}

function handleSnapshotAndDispatchRoutes(
  url: string,
  method: string,
  body: string | undefined,
  state: MockState,
): Response {
  if (url.includes("/rules/branches/dev")) {
    return json([
      { type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } },
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "ci", integration_id: 15368 }] },
      },
    ]);
  }
  if (url.includes("/branches/dev/protection")) return json({ message: "Not Found" }, 404);
  if (url.endsWith("/graphql")) {
    if (state.throwOnThreads) throw new Error("graphql failure");
    return json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
  }
  if (url.includes("/issues/7/timeline")) return json([]);
  if (url.includes("/check-runs")) {
    return json({
      total_count: 1,
      check_runs: [
        {
          id: 1,
          name: "ci",
          app: { id: 15368 },
          check_suite: { id: 30 },
          head_sha: state.headSha,
          status: "completed",
          conclusion: "success",
        },
      ],
    });
  }
  if (url.includes("/actions/runs?head_sha=")) {
    return json({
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
          head_sha: state.headSha,
          pull_requests: [{ number: 7 }],
        },
      ],
    });
  }
  if (url.includes("/pulls/7/files")) return json([{ filename: "README.md", status: "modified" }]);
  if (url.includes("/git/trees/")) {
    return json({
      truncated: false,
      tree: [{ path: "README.md", mode: "100644", type: "blob", sha: "blob1" }],
    });
  }
  if (url.includes("/issues/7/comments")) {
    return json([
      {
        user: { id: CODEX_BOT_USER_ID, type: "Bot", login: "chatgpt-codex-connector[bot]" },
        body: codexSummary(),
        created_at: "2026-01-01T00:05:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      },
    ]);
  }
  if (url.includes("/dispatches") && method === "POST") {
    state.workflowRequestUrls.push(url);
    const payload = JSON.parse(body ?? "{}") as Record<string, unknown>;
    state.dispatchedPayloads.push(payload);
    if (
      !state.omitApprovalAfterRun &&
      (payload.inputs as Record<string, unknown>).mode === "approve"
    ) {
      state.reviews.push({
        id: 902,
        commit_id: state.headSha,
        state: "APPROVED",
        submitted_at: "2026-01-01T00:07:00Z",
        user: { login: BOT_LOGIN, type: "Bot" },
      });
    }
    return new Response(null, { status: 204 });
  }
  if (url.includes("/actions/workflows/") && url.includes("/runs")) {
    state.workflowRequestUrls.push(url);
    const last = state.dispatchedPayloads.at(-1)?.inputs as Record<string, string> | undefined;
    return json({
      workflow_runs: [
        {
          id: 700,
          display_title: `Sample Approver ${last?.mode ?? "approve"} PR #7 [${last?.correlation_id ?? "cid"}]`,
          head_sha: state.headSha,
          created_at: new Date().toISOString(),
          status: "completed",
          conclusion: state.workflowConclusion ?? "success",
        },
      ],
    });
  }
  throw new Error(`Unhandled mock URL: ${method} ${url}`);
}

function createMockFetch(state: MockState): typeof fetch {
  let prFetches = 0;
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    if (url.includes("/actions/runs?head_sha=")) {
      state.snapshotAuthorizationHeaders.push(authorization);
    }
    if (url.endsWith("/pulls/7/reviews") && method === "POST") {
      state.reviewWriteAuthorizationHeaders.push(authorization);
    }
    const direct = handleAppAndReviewRoutes(url, method, body, state);
    if (direct) return direct;
    if (url.endsWith("/pulls/7")) {
      prFetches += 1;
      const sha = state.driftOnLiveCheck && prFetches >= 2 ? OTHER_SHA : state.headSha;
      const mergedAfter = state.mergeAfterApprove === true && state.createdReviews.length > 0;
      return json({
        state: mergedAfter ? "closed" : "open",
        merged: mergedAfter,
        draft: state.draft ?? false,
        mergeable: state.mergeable ?? true,
        base: { ref: "dev" },
        head: { ref: "feat/demo", sha, repo: { full_name: "acme/ledger" } },
      });
    }
    return handleSnapshotAndDispatchRoutes(url, method, body, state);
  };
}

const baseState = (): MockState => ({
  reviews: [],
  headSha: HEAD_SHA,
  revokedCount: 0,
  createdReviews: [],
  dismissedIds: [],
  dispatchedPayloads: [],
  workflowRequestUrls: [],
  snapshotAuthorizationHeaders: [],
  reviewWriteAuthorizationHeaders: [],
});

const runWorkflow = (
  mode: "verify" | "approve",
  state: MockState,
  correlationId?: string,
  confirmedHead: string | null = mode === "approve" ? HEAD_SHA : null,
  readToken: string | undefined = READ_TOKEN,
) =>
  runReviewApprovalWorkflow({
    config: makeConfig(),
    mode,
    pullRequestNumber: 7,
    ...(confirmedHead !== null ? { confirmedHead } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(readToken !== undefined ? { readToken } : {}),
    clientId: "Iv1.sample",
    privateKey: PRIVATE_KEY_PEM,
    fetchImplementation: createMockFetch(state),
  });

const runApprove = (state: MockState, correlationId?: string) =>
  runApprovePullRequest(makeConfig(), {
    pullRequestNumber: 7,
    ...(correlationId ? { correlationId } : {}),
    token: "tok",
    sleep: async () => {},
    fetchImplementation: createMockFetch(state),
  });

const approvalReview = (id: number, commitId = HEAD_SHA) => ({
  id,
  commit_id: commitId,
  state: "APPROVED",
  submitted_at: "2026-01-01T00:05:30Z",
  user: { login: BOT_LOGIN, type: "Bot" },
});

describe("deriveAppDisplayName", () => {
  it("prefers explicit displayName and title-cases slug otherwise", () => {
    assert.equal(deriveAppDisplayName(makeConfig("Custom Bot")), "Custom Bot");
    assert.equal(deriveAppDisplayName(makeConfig()), "Sample Approver");
  });
});

describe("runReviewApprovalWorkflow verify mode", () => {
  it("passes with fresh approval, fails on missing/stale, and always revokes token", async () => {
    const fresh = baseState();
    fresh.reviews.push(approvalReview(300));
    const res = await runWorkflow("verify", fresh);
    assert.equal(res.verifiedExistingApproval, true);
    assert.equal(res.reviewId, 300);
    assert.equal(fresh.createdReviews.length, 0);
    assert.equal(fresh.revokedCount, 1);

    const stale = baseState();
    stale.reviews.push(approvalReview(301, OTHER_SHA));
    await assert.rejects(() => runWorkflow("verify", stale), /Missing fresh approving review/);
    assert.equal(stale.revokedCount, 1);

    const errored = baseState();
    errored.throwOnThreads = true;
    await assert.rejects(() => runWorkflow("verify", errored), /graphql failure/);
    assert.equal(errored.revokedCount, 1);
  });
});

describe("runReviewApprovalWorkflow approve mode", () => {
  it("uses split tokens, requires confirmedHead, handles drift and post-approve merge", async () => {
    const ok = baseState();
    const res = await runWorkflow("approve", ok, "run-1");
    assert.equal(res.reviewId, 901);
    assert.equal(ok.createdReviews[0]?.commit_id, HEAD_SHA);
    assert.match(String(ok.createdReviews[0]?.body), /\[run-1\]/);
    assert.deepEqual(ok.snapshotAuthorizationHeaders, [
      `Bearer ${READ_TOKEN}`,
      `Bearer ${READ_TOKEN}`,
    ]);
    assert.deepEqual(ok.reviewWriteAuthorizationHeaders, [`Bearer ${SECRET_TOKEN}`]);
    assert.equal(ok.revokedCount, 1);

    await assert.rejects(
      () => runWorkflow("approve", baseState(), undefined, null),
      /confirmedHead/,
    );
    await assert.rejects(
      () => runWorkflow("verify", baseState(), undefined, null, ""),
      /Read-capable/,
    );
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config: makeConfig(undefined, "entrypoint-closure"),
          mode: "approve",
          pullRequestNumber: 7,
          confirmedHead: HEAD_SHA,
          readToken: READ_TOKEN,
          clientId: "Iv1.sample",
          privateKey: PRIVATE_KEY_PEM,
          fetchImplementation: createMockFetch(baseState()),
        }),
      /entrypoint-closure/,
    );

    const merged = baseState();
    merged.mergeAfterApprove = true;
    assert.equal((await runWorkflow("approve", merged)).reviewId, 901);
    assert.deepEqual(merged.dismissedIds, []);
    assert.equal(merged.revokedCount, 1);

    const drifted = baseState();
    drifted.driftOnLiveCheck = true;
    await assert.rejects(() => runWorkflow("approve", drifted), /head changed/);
    assert.deepEqual(drifted.dismissedIds, [901]);
    assert.equal(drifted.revokedCount, 1);
  });
});

describe("parseApprovePullRequestArgs", () => {
  it("parses valid arguments and rejects invalid flags or numbers", () => {
    assert.deepEqual(parseApprovePullRequestArgs(["--pr", "42"]), {
      pullRequestNumber: 42,
      timeoutSeconds: 300,
      intervalSeconds: 5,
    });
    assert.deepEqual(
      parseApprovePullRequestArgs([
        "--pr",
        "7",
        "--correlation-id",
        "abc_1",
        "--timeout-seconds",
        "60",
        "--interval-seconds",
        "2",
      ]),
      { pullRequestNumber: 7, correlationId: "abc_1", timeoutSeconds: 60, intervalSeconds: 2 },
    );
    assert.throws(
      () => parseApprovePullRequestArgs(["--pr", "7", "--unknown", "x"]),
      /Unknown flag/,
    );
    assert.throws(() => parseApprovePullRequestArgs(["--pr", "0"]), /Invalid pull request/);
    assert.throws(
      () =>
        parseApprovePullRequestArgs([
          "--pr",
          "7",
          "--timeout-seconds",
          "2",
          "--interval-seconds",
          "5",
        ]),
      /exceeds/,
    );
  });
});

describe("runApprovePullRequest", () => {
  it("selects verify or approve mode, correlates run, and enforces terminal invariants", async () => {
    const verifyState = baseState();
    verifyState.reviews.push(approvalReview(400));
    const verifyRes = await runApprove(verifyState, "c-verify");
    assert.equal(verifyRes.mode, "verify");
    assert.equal(verifyRes.reviewId, 400);
    assert.equal(
      (verifyState.dispatchedPayloads[0]?.inputs as Record<string, unknown>).mode,
      "verify",
    );

    const approveState = baseState();
    const approveRes = await runApprove(approveState, "c-approve");
    assert.equal(approveRes.mode, "approve");
    assert.equal(approveRes.reviewId, 902);
    assert.equal(approveRes.workflowRunId, 700);
    assert.ok(
      approveState.workflowRequestUrls.every((url) => url.includes("/workflows/approve.yml/")),
    );
    assert.equal(resolveWorkflowIdentifier(".github/workflows/approve.yml"), "approve.yml");
    assert.equal(resolveWorkflowIdentifier("12345"), "12345");
    assert.throws(() => resolveWorkflowIdentifier("nested/dir/approve.yml"), /Invalid workflow/);

    const failed = baseState();
    failed.workflowConclusion = "failure";
    await assert.rejects(() => runApprove(failed, "c-fail"), /failed/);

    const missing = baseState();
    missing.omitApprovalAfterRun = true;
    await assert.rejects(() => runApprove(missing, "c-miss"), /Missing live APPROVED/);

    const conflict = baseState();
    conflict.mergeable = false;
    await assert.rejects(() => runApprove(conflict), /conflicting/);

    const draft = baseState();
    draft.draft = true;
    await assert.rejects(() => runApprove(draft), /draft/);
  });
});
