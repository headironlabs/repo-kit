import { generateKeyPairSync } from "node:crypto";
import { defineRepoKitConfig, type RepoKitConfig } from "../config.ts";

export const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
export const OTHER_SHA = "f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const PRIVATE_KEY_PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
export const BOT_LOGIN = "sample-approver[bot]";
export const SECRET_TOKEN = "ghs_test_secret_installation_token_999";
export const READ_TOKEN = "ghs_test_read_snapshot_token_111";

export function createRunnerConfig(
  overrides: {
    readonly displayName?: string;
    readonly controlBranch?: string | null;
    readonly freezeMode?: "directory-lock" | "entrypoint-closure";
  } = {},
): Readonly<RepoKitConfig> {
  const controlBranch =
    overrides.controlBranch === null ? undefined : (overrides.controlBranch ?? "dev");
  return defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [42],
      app: {
        id: 77,
        slug: "sample-approver",
        ...(overrides.displayName !== undefined ? { displayName: overrides.displayName } : {}),
        botLogin: BOT_LOGIN,
        clientIdEnv: "SAMPLE_APP_CLIENT_ID",
        privateKeyEnv: "SAMPLE_APP_PRIVATE_KEY",
      },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: {
      workflowFile: ".github/workflows/approve.yml",
      ...(controlBranch !== undefined ? { controlBranch } : {}),
      targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
      reviewProviders: { accepted: ["codex"] },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 20 }],
      },
      executorFreeze: {
        mode: overrides.freezeMode ?? "directory-lock",
        exactFiles: ["pnpm-lock.yaml"],
        prefixes: [".github/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:preflight"],
      },
    },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildCodexSummary(): string {
  const payload = {
    code_review: {
      commit_sha: HEAD_SHA,
      status: "completed",
      has_any_findings: false,
      has_unresolved_findings: false,
    },
  };
  return [
    `<!-- codex-review-state:v1 ${JSON.stringify(payload)} -->`,
    `**Code Review** | ✅ **Completed** <relative-time datetime="2026-01-01T00:05:00Z">now</relative-time>`,
  ].join("\n");
}

export function approvalReview(
  id: number,
  commitId = HEAD_SHA,
  submittedAt = "2026-01-01T00:06:00Z",
): Record<string, unknown> {
  return {
    id,
    state: "APPROVED",
    commit_id: commitId,
    submitted_at: submittedAt,
    user: { type: "Bot", login: BOT_LOGIN },
  };
}

export interface MockServerState {
  reviews: Array<Record<string, unknown>>;
  headSha: string;
  draft: unknown;
  merged: unknown;
  baseRepository: Record<string, unknown>;
  throwOnCreateReview?: boolean;
  createReviewTokenLeak?: boolean;
  throwSecretOnApp?: string;
  failRevoke?: boolean;
  leakOnLivePullRequest?: string;
  mismatchLiveApprovalId?: boolean;
  dismissalState?: string | null;
  driftOnLiveCheck?: boolean;
  mergeAfterApprove?: boolean;
  ineligibleCheckConclusion?: string;
  mintCount: number;
  revokeCount: number;
  liveCheckCount: number;
  createdReviews: Array<Record<string, unknown>>;
  dismissedIds: number[];
  dismissalMessages: string[];
  snapshotAuthorizationHeaders: string[];
  reviewWriteAuthorizationHeaders: string[];
}

export function createInitialState(): MockServerState {
  return {
    reviews: [],
    headSha: HEAD_SHA,
    draft: false,
    merged: false,
    baseRepository: { id: 1001, full_name: "acme/ledger", owner: { id: 2002 } },
    dismissalState: "DISMISSED",
    mintCount: 0,
    revokeCount: 0,
    liveCheckCount: 0,
    createdReviews: [],
    dismissedIds: [],
    dismissalMessages: [],
    snapshotAuthorizationHeaders: [],
    reviewWriteAuthorizationHeaders: [],
  };
}

function handleAppRoutes(
  url: string,
  method: string,
  state: MockServerState,
): Response | undefined {
  if (url.endsWith("/app")) {
    if (state.throwSecretOnApp) {
      throw new Error(state.throwSecretOnApp);
    }
    return jsonResponse({
      id: 77,
      slug: "sample-approver",
      client_id: "Iv1.sample",
      owner: { id: 2002, type: "Organization" },
    });
  }
  if (url.endsWith("/repos/acme/ledger/installation")) {
    return jsonResponse({
      id: 501,
      suspended_at: null,
      account: { id: 2002, type: "Organization" },
    });
  }
  if (url.endsWith("/app/installations/501/access_tokens") && method === "POST") {
    state.mintCount += 1;
    return jsonResponse({
      token: SECRET_TOKEN,
      permissions: { pull_requests: "write" },
      repositories: [{ id: 1001 }],
    });
  }
  if (url.endsWith("/installation/token") && method === "DELETE") {
    state.revokeCount += 1;
    return new Response(null, { status: state.failRevoke ? 500 : 204 });
  }
  return undefined;
}

function handleSnapshotRoutes(
  url: string,
  method: string,
  body: string | undefined,
  state: MockServerState,
): Response | undefined {
  if (url.includes("/pulls/7/reviews/") && url.endsWith("/dismissals") && method === "PUT") {
    const idText = url.split("/reviews/")[1]!.split("/")[0]!;
    state.dismissedIds.push(Number(idText));
    const parsed = JSON.parse(body ?? "{}") as Record<string, unknown>;
    if (typeof parsed.message === "string") state.dismissalMessages.push(parsed.message);
    return jsonResponse({ state: state.dismissalState ?? null });
  }
  if (url.endsWith("/pulls/7/reviews") && method === "POST") {
    if (state.createReviewTokenLeak) throw new Error(`upstream failure leaked ${SECRET_TOKEN}`);
    if (state.throwOnCreateReview) throw new Error("review submission failed");
    const parsed = JSON.parse(body ?? "{}") as Record<string, unknown>;
    state.createdReviews.push(parsed);
    const createdId = 901;
    state.reviews.push(
      approvalReview(
        state.mismatchLiveApprovalId ? createdId + 50 : createdId,
        String(parsed.commit_id),
      ),
    );
    return jsonResponse({ id: createdId, commit_id: parsed.commit_id });
  }
  if (url.includes("/pulls/7/reviews")) return jsonResponse(state.reviews);
  if (url.endsWith("/pulls/7")) {
    state.liveCheckCount += 1;
    const isAfterApprove = state.createdReviews.length > 0;
    if (isAfterApprove && state.leakOnLivePullRequest) {
      throw new Error(state.leakOnLivePullRequest);
    }
    const merged = isAfterApprove && state.mergeAfterApprove ? true : state.merged;
    const pullRequestState = isAfterApprove && state.mergeAfterApprove ? "closed" : "open";
    const currentHead = isAfterApprove && state.driftOnLiveCheck ? OTHER_SHA : state.headSha;
    return jsonResponse({
      state: pullRequestState,
      merged,
      draft: state.draft,
      mergeable: true,
      base: { ref: "dev", repo: state.baseRepository },
      head: { ref: "feature/update", sha: currentHead, repo: { full_name: "acme/ledger" } },
    });
  }
  if (url.includes("/rules/branches/dev")) {
    return jsonResponse([
      { type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } },
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
      },
    ]);
  }
  if (url.endsWith("/branches/dev/protection")) {
    return jsonResponse({ message: "Not Found" }, 404);
  }
  if (url.includes("/graphql")) {
    return jsonResponse({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
  }
  if (url.includes("/issues/7/timeline")) return jsonResponse([]);
  if (url.includes("/check-runs")) {
    return jsonResponse({
      total_count: 1,
      check_runs: [
        {
          id: 10,
          name: "verify",
          app: { id: 15368 },
          check_suite: { id: 300 },
          head_sha: state.headSha,
          status: "completed",
          conclusion: state.ineligibleCheckConclusion ?? "success",
        },
      ],
    });
  }
  if (url.includes("/actions/runs")) {
    return jsonResponse({
      total_count: 1,
      workflow_runs: [
        {
          id: 200,
          workflow_id: 20,
          path: ".github/workflows/ci.yml",
          check_suite_id: 300,
          event: "pull_request",
          status: "completed",
          conclusion: state.ineligibleCheckConclusion ?? "success",
          head_sha: state.headSha,
          pull_requests: [{ number: 7 }],
        },
      ],
    });
  }
  if (url.includes("/pulls/7/files")) {
    return jsonResponse([{ filename: "src/index.ts", status: "modified" }]);
  }
  if (url.includes("/git/trees/")) {
    return jsonResponse({
      truncated: false,
      tree: [
        { path: "src", mode: "040000", type: "tree", sha: "tree_src" },
        { path: "index.ts", mode: "100644", type: "blob", sha: "blob_index" },
      ],
    });
  }
  if (url.includes("/issues/7/comments")) {
    return jsonResponse([
      {
        user: { type: "Bot", id: 199175422, login: "chatgpt-codex-connector[bot]" },
        body: buildCodexSummary(),
        created_at: "2026-01-01T00:05:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      },
    ]);
  }
  return undefined;
}

export function createMockFetch(state: MockServerState): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const authorization = headers.get("Authorization") ?? "";
    if (url.endsWith("/pulls/7/reviews") && method === "POST") {
      state.reviewWriteAuthorizationHeaders.push(authorization);
    } else if (url.includes("/rules/branches/") || url.includes("/graphql")) {
      state.snapshotAuthorizationHeaders.push(authorization);
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    const response =
      handleAppRoutes(url, method, state) ?? handleSnapshotRoutes(url, method, body, state);
    if (!response) throw new Error(`Unexpected mock request: ${method} ${url}`);
    return response;
  };
}
