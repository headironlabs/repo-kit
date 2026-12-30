import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createApproveFetch,
  createApproveState,
  makeJob,
  makeRun,
  runWithMock,
  type MockApproveState,
} from "./approve-pr-fixture.test.ts";
import {
  parseApprovePullRequestArgs,
  resolveGitHubCliToken,
  resolveWorkflowIdentifier,
  waitForNextPoll,
} from "./approve-pr.ts";
import { verifyCompletedRunJobs } from "./workflow-dispatch.ts";
import { approvalReview, HEAD_SHA, OTHER_SHA, READ_TOKEN } from "./workflow-runner-fixture.test.ts";

describe("parseApprovePullRequestArgs and waitForNextPoll", () => {
  it("parses --admit-executor, --head, and rejects invalid flags", () => {
    assert.deepEqual(parseApprovePullRequestArgs(["--pr", "42"]), {
      pullRequestNumber: 42,
      admitExecutor: false,
      timeoutSeconds: 300,
      intervalSeconds: 5,
    });
    assert.deepEqual(
      parseApprovePullRequestArgs([
        "--pr",
        "7",
        "--head",
        HEAD_SHA,
        "--admit-executor",
        "--correlation-id",
        "abc_1",
        "--timeout-seconds",
        "60",
        "--interval-seconds",
        "2",
      ]),
      {
        pullRequestNumber: 7,
        head: HEAD_SHA,
        admitExecutor: true,
        correlationId: "abc_1",
        timeoutSeconds: 60,
        intervalSeconds: 2,
      },
    );
    assert.throws(
      () => parseApprovePullRequestArgs(["--pr", "7", "--admit-executor", "--admit-executor"]),
      /Duplicate flag/,
    );
    assert.throws(() => parseApprovePullRequestArgs(["--pr", "7", "--head", "bad"]), /--head/);
    assert.throws(() => parseApprovePullRequestArgs(["--pr", "7", "extra"]), /positional/);
    assert.throws(() => parseApprovePullRequestArgs(["--pr", "7", "--nope", "1"]), /Unknown flag/);
    assert.equal(resolveWorkflowIdentifier(".github/workflows/approve.yml"), "approve.yml");
    assert.equal(resolveWorkflowIdentifier("12345"), "12345");
    assert.throws(() => resolveWorkflowIdentifier("nested/approve.yml"), /Invalid workflow/);
  });

  it("clamps waitForNextPoll to remaining timeout milliseconds", async () => {
    const delays: number[] = [];
    await waitForNextPoll(5_000, 1_250, async (milliseconds) => {
      delays.push(milliseconds);
    });
    await waitForNextPoll(1_000, 5_000, async (milliseconds) => {
      delays.push(milliseconds);
    });
    assert.deepEqual(delays, [1_250, 1_000]);
    await assert.rejects(() => waitForNextPoll(1_000, 0, async () => {}), /timed out/i);
  });
});

describe("resolveGitHubCliToken", () => {
  it("resolves environment and gh CLI tokens while rejecting unsafe characters silently", () => {
    const secret = "ghp_super_secret_value_123";
    assert.equal(resolveGitHubCliToken({ GH_TOKEN: secret }), secret);
    assert.equal(resolveGitHubCliToken({ GH_TOKEN: "", GITHUB_TOKEN: secret }), secret);
    assert.throws(
      () => resolveGitHubCliToken({ GH_TOKEN: `${secret} extra` }),
      (error: Error) =>
        !error.message.includes(secret) && /whitespace or control/.test(error.message),
    );
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-gh-token-"));
    try {
      const fakeGh = path.join(temporaryDirectory, "gh");
      const runWithFakeGh = (scriptBody: string): string => {
        writeFileSync(fakeGh, `#!/bin/sh\n${scriptBody}\n`, "utf8");
        chmodSync(fakeGh, 0o755);
        return resolveGitHubCliToken({ PATH: temporaryDirectory });
      };
      assert.equal(runWithFakeGh(`printf '%s\\n' '${secret}'`), secret);
      assert.throws(
        () => runWithFakeGh(`printf '%s\\tbad\\n' '${secret}'`),
        (error: Error) =>
          !error.message.includes(secret) && /whitespace or control/.test(error.message),
      );
      assert.throws(() => runWithFakeGh(`printf '\\n'`), /empty/);
      assert.throws(
        () => runWithFakeGh(`echo '${secret}' >&2; exit 1`),
        (error: Error) => !error.message.includes(secret) && /gh auth token/.test(error.message),
      );
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });
});

describe("runApprovePullRequest precheck, dispatch, and terminal invariants", () => {
  it("supports approve/verify modes, --admit-executor, --head, and secret redaction", async () => {
    const approveState = createApproveState();
    const approveResult = await runWithMock(approveState, { head: HEAD_SHA });
    assert.equal(approveResult.mode, "approve");
    assert.equal(approveResult.workflowRunId, 700);
    assert.equal(approveResult.reviewId, 902);
    const approveInputs = approveState.dispatchedPayloads[0]?.inputs as Record<string, unknown>;
    assert.equal("admit_executor" in approveInputs, false);
    const snapshotIndex = approveState.requestLog.findIndex((entry) =>
      entry.includes("/actions/workflows/approve.yml/runs"),
    );
    const dispatchIndex = approveState.requestLog.findIndex((entry) =>
      entry.startsWith("POST /repos/acme/ledger/actions/workflows/approve.yml/dispatches"),
    );
    assert.ok(snapshotIndex >= 0 && dispatchIndex > snapshotIndex);

    const admitState = createApproveState();
    await runWithMock(admitState, { admitExecutor: true });
    assert.equal(
      (admitState.dispatchedPayloads[0]?.inputs as Record<string, unknown>).admit_executor,
      "true",
    );

    const verifyState = createApproveState({
      reviews: [approvalReview(400, HEAD_SHA, "2026-01-01T00:06:00Z")],
      runsAfterDispatch: [makeRun({ display_title: "Sample Approver verify PR #7 [corr-v]" })],
    });
    const verifyResult = await runWithMock(verifyState, { correlationId: "corr-v" });
    assert.equal(verifyResult.mode, "verify");
    assert.equal(verifyResult.reviewId, 400);

    const ineligibleState = createApproveState({ checkConclusion: "failure" });
    await assert.rejects(() => runWithMock(ineligibleState), /ineligible/);
    assert.equal(ineligibleState.dispatched, false);

    await assert.rejects(() => runWithMock(createApproveState(), { head: OTHER_SHA }), /--head/);

    const leaked = createApproveState({ throwTokenLeakOnDispatch: true });
    await assert.rejects(
      () => runWithMock(leaked),
      (error: Error) => !error.message.includes(READ_TOKEN) && error.message.includes("[redacted]"),
    );

    const expireBeforeEvaluate = createApproveState();
    let evaluateClockCalls = 0;
    const baseTime = Date.parse("2026-01-01T00:10:00Z");
    await assert.rejects(
      () =>
        runWithMock(expireBeforeEvaluate, {
          timeoutSeconds: 10,
          now: () => {
            evaluateClockCalls += 1;
            return evaluateClockCalls >= 2 ? baseTime + 10_000 : baseTime;
          },
        }),
      /before evaluating eligibility/,
    );
    assert.equal(expireBeforeEvaluate.dispatched, false);

    const expireBeforeDispatch = createApproveState();
    let dispatchClockCalls = 0;
    await assert.rejects(
      () =>
        runWithMock(expireBeforeDispatch, {
          timeoutSeconds: 10,
          now: () => {
            dispatchClockCalls += 1;
            return dispatchClockCalls >= 3 ? baseTime + 10_000 : baseTime;
          },
        }),
      /before dispatching workflow/,
    );
    assert.equal(expireBeforeDispatch.dispatched, false);
  });

  it("enforces terminal open-PR recheck and allows closed merged PRs", async () => {
    const cases: Array<[string, Partial<MockApproveState>, RegExp]> = [
      ["head drift", { terminalHeadSha: OTHER_SHA }, /drifted/],
      ["draft flip", { terminalDraft: true }, /draft/],
      ["conflict", { terminalMergeable: false }, /conflicting/],
      ["closed unmerged", { terminalState: "closed", terminalMerged: false }, /invalid state/],
      [
        "terminal ineligible",
        { terminalCheckConclusion: "failure" },
        /terminal state is ineligible/,
      ],
      ["missing approval", { omitApprovalAfterRun: true }, /Missing live APPROVED/],
    ];
    for (const [label, overrides, pattern] of cases) {
      await assert.rejects(() => runWithMock(createApproveState(overrides)), pattern, label);
    }
    const mergedResult = await runWithMock(
      createApproveState({ terminalState: "closed", terminalMerged: true }),
    );
    assert.equal(mergedResult.reviewId, 902);
  });
});

describe("runApprovePullRequest run matching and job verification", () => {
  it("ignores existingRunIds, enforces strict criteria and skew bound, and locks run ID", async () => {
    const existing = makeRun({ id: 700 });
    const lockedState = createApproveState({
      preExistingRuns: [existing],
      runsAfterDispatch: [
        existing,
        makeRun({ id: 701, display_title: "Wrong [corr-1]" }),
        makeRun({ id: 702, event: "push" }),
        makeRun({ id: 703, head_branch: "other" }),
        makeRun({ id: 704, actor: { id: 999 } }),
        makeRun({ id: 705, created_at: "2026-01-01T00:09:54.999Z" }),
        makeRun({ id: 708, repository: { full_name: "evil/fork" } }),
        makeRun({ id: 709, path: ".github/workflows/other.yml" }),
        makeRun({ id: 706, status: "queued", conclusion: null }),
      ],
      runPollSequence: [
        makeRun({ id: 706, status: "in_progress", conclusion: null }),
        makeRun({ id: 706, status: "completed", conclusion: "success" }),
      ],
    });
    const result = await runWithMock(lockedState);
    assert.equal(result.workflowRunId, 706);
    const listCallsAfterDispatch = lockedState.requestLog.filter((entry) =>
      entry.includes("/actions/workflows/approve.yml/runs"),
    );
    assert.equal(listCallsAfterDispatch.length, 2);
    assert.ok(lockedState.requestLog.some((entry) => entry.endsWith("/actions/runs/706")));

    const boundarySkewOk = createApproveState({
      runsAfterDispatch: [makeRun({ id: 707, created_at: "2026-01-01T00:09:55.000Z" })],
    });
    assert.equal((await runWithMock(boundarySkewOk)).workflowRunId, 707);

    const ambiguous = createApproveState({
      runsAfterDispatch: [makeRun({ id: 801 }), makeRun({ id: 802 })],
    });
    await assert.rejects(() => runWithMock(ambiguous), /Ambiguous/);
  });

  it("rejects all-skipped, incomplete, or failed jobs and supports paginated jobs > 100", async () => {
    await assert.rejects(
      () => runWithMock(createApproveState({ jobsPages: [[makeJob(1, "completed", "skipped")]] })),
      /without any succeeded job/,
    );
    await assert.rejects(
      () =>
        runWithMock(
          createApproveState({ jobsPages: [[makeJob(1), makeJob(2, "completed", "cancelled")]] }),
        ),
      /did not succeed \(cancelled\)/,
    );
    await assert.rejects(
      () =>
        runWithMock(
          createApproveState({ jobsPages: [[makeJob(1), makeJob(2, "in_progress", null)]] }),
        ),
      /incomplete/,
    );
    const pageOne = Array.from({ length: 100 }, (_, index) =>
      makeJob(index, "completed", "skipped"),
    );
    const paginatedOk = createApproveState({ jobsPages: [pageOne, [makeJob(101)]] });
    assert.equal((await runWithMock(paginatedOk)).workflowRunId, 700);

    const paginatedFail = createApproveState({
      jobsPages: [pageOne, [makeJob(101), makeJob(102, "completed", "failure")]],
    });
    await assert.rejects(
      () =>
        verifyCompletedRunJobs("acme/ledger", 700, {
          token: READ_TOKEN,
          fetchImpl: createApproveFetch(paginatedFail),
        }),
      /did not succeed \(failure\)/,
    );
  });
});
