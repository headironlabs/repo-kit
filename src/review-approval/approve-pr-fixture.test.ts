import { runApprovePullRequest } from "./approve-pr.ts";
import {
  approvalReview,
  createRunnerConfig,
  HEAD_SHA,
  READ_TOKEN,
} from "./workflow-runner-fixture.test.ts";

export const BASE_TIME = Date.parse("2026-01-01T00:10:00Z");
export const DISPATCH_CREATED_AT = "2026-01-01T00:10:01Z";
const CODEX_PAYLOAD = {
  code_review: {
    commit_sha: HEAD_SHA,
    status: "completed",
    has_any_findings: false,
    has_unresolved_findings: false,
  },
};
const CODEX_SUMMARY = [
  `<!-- codex-review-state:v1 ${JSON.stringify(CODEX_PAYLOAD)} -->`,
  `**Code Review** | ✅ **Completed** <relative-time datetime="2026-01-01T00:05:00Z">now</relative-time>`,
].join("\n");

export interface MockApproveState {
  reviews: Array<Record<string, unknown>>;
  headSha: string;
  draft: boolean;
  merged: boolean;
  mergeable: boolean | null;
  checkConclusion: string;
  terminalCheckConclusion?: string;
  terminalHeadSha?: string;
  terminalDraft?: boolean;
  terminalMergeable?: boolean | null;
  terminalState?: string;
  terminalMerged?: boolean;
  omitApprovalAfterRun?: boolean;
  preExistingRuns: Array<Record<string, unknown>>;
  runsAfterDispatch: Array<Record<string, unknown>>;
  runPollSequence?: Array<Record<string, unknown>>;
  jobsPages: Array<Array<Record<string, unknown>>>;
  dispatchedPayloads: Array<Record<string, unknown>>;
  requestLog: string[];
  throwTokenLeakOnDispatch?: boolean;
  dispatched: boolean;
  lockedPollIndex: number;
}

export function makeRun(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 700,
    display_title: "Sample Approver approve PR #7 [corr-1]",
    event: "workflow_dispatch",
    head_branch: "dev",
    head_sha: HEAD_SHA,
    actor: { id: 42 },
    created_at: DISPATCH_CREATED_AT,
    status: "completed",
    conclusion: "success",
    repository: { full_name: "acme/ledger" },
    path: ".github/workflows/approve.yml",
    ...overrides,
  };
}

export function makeJob(
  index: number,
  status = "completed",
  conclusion: string | null = "success",
) {
  return { id: 1000 + index, name: `job-${index}`, status, conclusion };
}

export function createApproveState(overrides: Partial<MockApproveState> = {}): MockApproveState {
  return {
    reviews: [],
    headSha: HEAD_SHA,
    draft: false,
    merged: false,
    mergeable: true,
    checkConclusion: "success",
    preExistingRuns: [],
    runsAfterDispatch: [makeRun()],
    jobsPages: [[makeJob(1)]],
    dispatchedPayloads: [],
    requestLog: [],
    dispatched: false,
    lockedPollIndex: 0,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function handleWorkflowEndpoints(
  url: string,
  method: string,
  body: string | undefined,
  state: MockApproveState,
): Response | undefined {
  if (url.endsWith("/actions/workflows/approve.yml/dispatches") && method === "POST") {
    if (state.throwTokenLeakOnDispatch) {
      throw new Error(`dispatch error leaked ${READ_TOKEN}`);
    }
    state.dispatched = true;
    state.dispatchedPayloads.push(JSON.parse(body ?? "{}") as Record<string, unknown>);
    return new Response(null, { status: 204 });
  }
  if (url.includes("/actions/workflows/approve.yml/runs")) {
    const runs = state.dispatched ? state.runsAfterDispatch : state.preExistingRuns;
    return jsonResponse({ total_count: runs.length, workflow_runs: runs });
  }
  const jobsMatch = /\/actions\/runs\/(\d+)\/jobs\?per_page=100(?:&page=(\d+))?$/.exec(url);
  if (jobsMatch) {
    const runId = jobsMatch[1]!;
    const pageNumber = Number(jobsMatch[2] ?? "1");
    const jobs = state.jobsPages[pageNumber - 1] ?? [];
    const totalCount = state.jobsPages.reduce((sum, page) => sum + page.length, 0);
    const headers: Record<string, string> =
      pageNumber < state.jobsPages.length
        ? {
            link: `<https://api.github.com/repos/acme/ledger/actions/runs/${runId}/jobs?per_page=100&page=${pageNumber + 1}>; rel="next"`,
          }
        : {};
    return jsonResponse({ total_count: totalCount, jobs }, 200, headers);
  }
  if (/\/actions\/runs\/\d+$/.test(url)) {
    const sequence = state.runPollSequence ?? state.runsAfterDispatch;
    const selected = sequence[Math.min(state.lockedPollIndex, sequence.length - 1)]!;
    state.lockedPollIndex += 1;
    return jsonResponse(selected);
  }
  return undefined;
}

function handlePullRequestEndpoints(url: string, state: MockApproveState): Response | undefined {
  if (url.endsWith("/pulls/7")) {
    const isTerminal = state.dispatched;
    return jsonResponse({
      state: isTerminal ? (state.terminalState ?? "open") : "open",
      merged: isTerminal ? (state.terminalMerged ?? state.merged) : state.merged,
      draft: isTerminal ? (state.terminalDraft ?? state.draft) : state.draft,
      mergeable: isTerminal ? (state.terminalMergeable ?? state.mergeable) : state.mergeable,
      base: { ref: "dev", repo: { id: 1001, full_name: "acme/ledger", owner: { id: 2002 } } },
      head: {
        ref: "feature/update",
        sha: isTerminal ? (state.terminalHeadSha ?? state.headSha) : state.headSha,
        repo: { full_name: "acme/ledger" },
      },
    });
  }
  if (url.includes("/pulls/7/reviews")) {
    if (state.dispatched && !state.omitApprovalAfterRun && state.reviews.length === 0) {
      state.reviews.push(approvalReview(902, state.headSha, "2026-01-01T00:10:02Z"));
    }
    return jsonResponse(state.reviews);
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
    const conclusion = state.dispatched
      ? (state.terminalCheckConclusion ?? state.checkConclusion)
      : state.checkConclusion;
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
          conclusion,
        },
      ],
    });
  }
  if (url.includes("/actions/runs?head_sha=")) {
    const conclusion = state.dispatched
      ? (state.terminalCheckConclusion ?? state.checkConclusion)
      : state.checkConclusion;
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
          conclusion,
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
        body: CODEX_SUMMARY,
        created_at: "2026-01-01T00:05:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      },
    ]);
  }
  return undefined;
}

export function createApproveFetch(state: MockApproveState): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const parsedUrl = new URL(url);
    state.requestLog.push(`${method} ${parsedUrl.pathname}${parsedUrl.search}`);
    const body = typeof init?.body === "string" ? init.body : undefined;
    const response =
      handleWorkflowEndpoints(url, method, body, state) ?? handlePullRequestEndpoints(url, state);
    if (!response) throw new Error(`Unexpected mock request: ${method} ${url}`);
    return response;
  };
}

export function runWithMock(
  state: MockApproveState,
  overrides: {
    correlationId?: string;
    head?: string;
    admitExecutor?: boolean;
    timeoutSeconds?: number;
    intervalSeconds?: number;
    now?: () => number;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
) {
  let clock = BASE_TIME;
  return runApprovePullRequest(createRunnerConfig(), {
    pullRequestNumber: 7,
    correlationId: overrides.correlationId ?? "corr-1",
    ...(overrides.head !== undefined ? { head: overrides.head } : {}),
    ...(overrides.admitExecutor !== undefined ? { admitExecutor: overrides.admitExecutor } : {}),
    timeoutSeconds: overrides.timeoutSeconds ?? 10,
    intervalSeconds: overrides.intervalSeconds ?? 2,
    token: READ_TOKEN,
    fetchImplementation: createApproveFetch(state),
    now: overrides.now ?? (() => clock),
    sleep:
      overrides.sleep ??
      (async (milliseconds) => {
        clock += milliseconds;
      }),
  });
}
