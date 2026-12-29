import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  pollDispatchedRun,
  resolveWorkflowIdentifier,
  snapshotExistingWorkflowRunIds,
  verifyCompletedRunJobs,
  waitForNextPoll,
  type DispatchedRunCriteria,
  type PollSchedule,
} from "./workflow-dispatch.ts";

const REPOSITORY = "acme/ledger";
const TOKEN = "ghp_test_token_value_123";
const STARTED_AT = Date.parse("2026-01-01T00:10:00Z");
const EXPECTED_TITLE = "Sample Approver approve PR #7 [corr-1]";

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeRun(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 700,
    display_title: EXPECTED_TITLE,
    event: "workflow_dispatch",
    head_branch: "dev",
    actor: { id: 42 },
    created_at: "2026-01-01T00:10:01Z",
    status: "completed",
    conclusion: "success",
    repository: { full_name: REPOSITORY },
    workflow_id: 20,
    path: ".github/workflows/approve.yml",
    ...overrides,
  };
}

function makeJob(
  index: number,
  status = "completed",
  conclusion: string | null = "success",
): Record<string, unknown> {
  return { id: 1000 + index, name: `job-${index}`, status, conclusion };
}

function makeCriteria(overrides: Partial<DispatchedRunCriteria> = {}): DispatchedRunCriteria {
  return {
    expectedTitle: EXPECTED_TITLE,
    dispatchReference: "dev",
    operatorActorIds: new Set([42]),
    existingRunIds: new Set<number>(),
    startedAt: STARTED_AT,
    ...overrides,
  };
}

function makeSchedule(
  overrides: Partial<PollSchedule> & { clock?: () => number } = {},
): PollSchedule {
  let current = STARTED_AT;
  return {
    now: overrides.now ?? overrides.clock ?? (() => current),
    sleep:
      overrides.sleep ??
      (async (milliseconds) => {
        current += milliseconds;
      }),
    deadline: overrides.deadline ?? STARTED_AT + 10_000,
    interval: overrides.interval ?? 2_000,
  };
}

describe("waitForNextPoll", () => {
  it("clamps valid intervals and rejects non-finite or non-positive bounds", async () => {
    const delays: number[] = [];
    await waitForNextPoll(5_000, 1_250, async (milliseconds) => {
      delays.push(milliseconds);
    });
    await waitForNextPoll(1_000, 5_000, async (milliseconds) => {
      delays.push(milliseconds);
    });
    assert.deepEqual(delays, [1_250, 1_000]);

    for (const invalidInterval of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => waitForNextPoll(invalidInterval, 1_000, async () => {}),
        /finite positive/,
      );
    }
    for (const invalidRemaining of [
      0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      await assert.rejects(
        () => waitForNextPoll(1_000, invalidRemaining, async () => {}),
        /timed out/i,
      );
    }
  });
});

describe("resolveWorkflowIdentifier", () => {
  it("accepts numeric IDs and workflow filenames and rejects unsafe values", () => {
    assert.equal(resolveWorkflowIdentifier("12345"), "12345");
    assert.equal(resolveWorkflowIdentifier("approve.yml"), "approve.yml");
    assert.equal(resolveWorkflowIdentifier("approve.yaml"), "approve.yaml");
    assert.equal(resolveWorkflowIdentifier(".github/workflows/approve.yml"), "approve.yml");
    const invalidInputs = [
      "",
      "   ",
      "0",
      "approve\n.yml",
      "approve .yml",
      "approve\t.yml",
      "approve.yml\n",
      " approve.yml ",
      ".yml",
      ".yaml",
      ".github/workflows/.yml",
      "..yml",
      "nested/approve.yml",
      "../approve.yml",
      "approve\\file.yml",
      "approve.json",
    ];
    for (const invalidInput of invalidInputs) {
      assert.throws(
        () => resolveWorkflowIdentifier(invalidInput),
        /Invalid workflow/,
        invalidInput,
      );
    }
  });
});

describe("snapshotExistingWorkflowRunIds", () => {
  it("paginates workflow runs and fails closed on truncation or malformed IDs", async () => {
    const fetchPaginated: typeof fetch = async (input) => {
      const url = String(input);
      if (!url.includes("page=2")) {
        return jsonResponse(
          { total_count: 2, workflow_runs: [{ id: 10 }] },
          {
            link: `<https://api.github.com/repos/${REPOSITORY}/actions/workflows/approve.yml/runs?event=workflow_dispatch&branch=dev&per_page=100&page=2>; rel="next"`,
          },
        );
      }
      return jsonResponse({ total_count: 2, workflow_runs: [{ id: 20 }] });
    };
    const ids = await snapshotExistingWorkflowRunIds(REPOSITORY, "approve.yml", "dev", {
      token: TOKEN,
      fetchImpl: fetchPaginated,
    });
    assert.deepEqual([...ids], [10, 20]);

    const fetchTruncated: typeof fetch = async () =>
      jsonResponse({ total_count: 5, workflow_runs: [{ id: 10 }] });
    await assert.rejects(
      () =>
        snapshotExistingWorkflowRunIds(REPOSITORY, "approve.yml", "dev", {
          token: TOKEN,
          fetchImpl: fetchTruncated,
        }),
      /Truncated/,
    );

    const fetchMalformed: typeof fetch = async () =>
      jsonResponse({ total_count: 1, workflow_runs: [{ id: "bad" }] });
    await assert.rejects(
      () =>
        snapshotExistingWorkflowRunIds(REPOSITORY, "approve.yml", "dev", {
          token: TOKEN,
          fetchImpl: fetchMalformed,
        }),
      /Malformed workflow run ID/,
    );
  });
});

describe("pollDispatchedRun", () => {
  it("enforces optional repository/workflow metadata, skew bounds, and lock-on", async () => {
    const requestLog: string[] = [];
    let pollIndex = 0;
    const sequence = [
      makeRun({ id: 710, status: "in_progress", conclusion: null }),
      makeRun({ id: 710, status: "completed", conclusion: "success" }),
    ];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      requestLog.push(new URL(url).pathname);
      if (url.includes("/actions/workflows/approve.yml/runs")) {
        return jsonResponse({
          total_count: 8,
          workflow_runs: [
            makeRun({ id: 700 }),
            makeRun({ id: 701, repository: { full_name: "other/repo" } }),
            makeRun({ id: 702, path: ".github/workflows/other.yml" }),
            makeRun({ id: 703, actor: { id: 999 } }),
            makeRun({ id: 704, event: "push" }),
            makeRun({ id: 705, head_branch: "other" }),
            makeRun({ id: 706, created_at: "2026-01-01T00:09:54.999Z" }),
            makeRun({ id: 710, status: "queued", conclusion: null }),
          ],
        });
      }
      if (url.endsWith("/actions/runs/710")) {
        const current = sequence[Math.min(pollIndex, sequence.length - 1)]!;
        pollIndex += 1;
        return jsonResponse(current);
      }
      if (url.includes("/actions/runs/710/jobs")) {
        return jsonResponse({ total_count: 1, jobs: [makeJob(1)] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const matchedId = await pollDispatchedRun({
      repository: REPOSITORY,
      workflowIdentifier: "approve.yml",
      criteria: makeCriteria({ existingRunIds: new Set([700]) }),
      requestOptions: { token: TOKEN, fetchImpl: fetchMock },
      schedule: makeSchedule(),
    });
    assert.equal(matchedId, 710);
    assert.equal(
      requestLog.filter((entry) => entry.includes("/actions/workflows/approve.yml/runs")).length,
      1,
    );
    assert.equal(requestLog.filter((entry) => entry.endsWith("/actions/runs/710")).length, 2);

    const fetchNumericMismatch: typeof fetch = async () =>
      jsonResponse({ total_count: 1, workflow_runs: [makeRun({ id: 720, workflow_id: 99 })] });
    await assert.rejects(
      () =>
        pollDispatchedRun({
          repository: REPOSITORY,
          workflowIdentifier: "20",
          criteria: makeCriteria(),
          requestOptions: { token: TOKEN, fetchImpl: fetchNumericMismatch },
          schedule: makeSchedule({ deadline: STARTED_AT }),
        }),
      /Timed out/,
    );

    await assert.rejects(
      () =>
        pollDispatchedRun({
          repository: REPOSITORY,
          workflowIdentifier: "approve.yml",
          criteria: makeCriteria(),
          requestOptions: {
            token: TOKEN,
            fetchImpl: async () => jsonResponse({ total_count: 0, workflow_runs: [] }),
          },
          schedule: makeSchedule({ now: () => Number.NaN }),
        }),
      /Timed out/,
    );
  });
});

describe("verifyCompletedRunJobs", () => {
  it("prevents all-skipped false greens, rejects failures, and paginates over 100 jobs", async () => {
    const fetchAllSkipped: typeof fetch = async () =>
      jsonResponse({ total_count: 1, jobs: [makeJob(1, "completed", "skipped")] });
    await assert.rejects(
      () => verifyCompletedRunJobs(REPOSITORY, 700, { token: TOKEN, fetchImpl: fetchAllSkipped }),
      /without any succeeded job/,
    );

    const fetchFailed: typeof fetch = async () =>
      jsonResponse({ total_count: 2, jobs: [makeJob(1), makeJob(2, "completed", "failure")] });
    await assert.rejects(
      () => verifyCompletedRunJobs(REPOSITORY, 700, { token: TOKEN, fetchImpl: fetchFailed }),
      /did not succeed \(failure\)/,
    );

    const pageOne = Array.from({ length: 100 }, (_, index) =>
      makeJob(index, "completed", "skipped"),
    );
    const fetchPaginated: typeof fetch = async (input) => {
      const url = String(input);
      if (!url.includes("page=2")) {
        return jsonResponse(
          { total_count: 101, jobs: pageOne },
          {
            link: `<https://api.github.com/repos/${REPOSITORY}/actions/runs/700/jobs?per_page=100&page=2>; rel="next"`,
          },
        );
      }
      return jsonResponse({ total_count: 101, jobs: [makeJob(101)] });
    };
    await verifyCompletedRunJobs(REPOSITORY, 700, { token: TOKEN, fetchImpl: fetchPaginated });
  });
});
