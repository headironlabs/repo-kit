import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readApprovalIntentFile, writeApprovalIntentFile } from "./approval-intent.ts";
import { evaluateEligibility } from "./eligibility.ts";
import {
  evaluateLivePullRequest,
  fetchPullRequestState,
  type EvaluationHooks,
} from "./pull-request-evaluator.ts";
import {
  approvalReview,
  BOT_LOGIN,
  createInitialState,
  createMockFetch,
  createRunnerConfig,
  HEAD_SHA,
  OTHER_SHA,
  PRIVATE_KEY_PEM,
  READ_TOKEN,
} from "./workflow-runner-fixture.test.ts";
import { runReviewApprovalWorkflow } from "./workflow-runner.ts";

function baseRequestOptions(state: ReturnType<typeof createInitialState>) {
  return { token: READ_TOKEN, fetchImpl: createMockFetch(state) };
}

function createTimelineFetch(
  state: ReturnType<typeof createInitialState>,
  baseChangedAt: string,
): typeof fetch {
  const inner = createMockFetch(state);
  return async (input, init) => {
    if (String(input).includes("/issues/7/timeline")) {
      return new Response(
        JSON.stringify([{ event: "base_ref_changed", created_at: baseChangedAt }]),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return inner(input, init);
  };
}

describe("EvaluationHooks in evaluateLivePullRequest", () => {
  it("runs customExecutorVerifier and honors replaceBuiltInExecutorFreeze", async () => {
    const config = createRunnerConfig({ freezeMode: "entrypoint-closure" });
    const state = createInitialState();
    const requestOptions = baseRequestOptions(state);
    const pullRequest = await fetchPullRequestState(
      "acme/ledger",
      7,
      requestOptions,
      config.identity,
    );

    await assert.rejects(
      () =>
        evaluateLivePullRequest(
          config,
          "verify",
          7,
          pullRequest,
          HEAD_SHA,
          false,
          requestOptions,
          undefined,
          { replaceBuiltInExecutorFreeze: true },
        ),
      /replaceBuiltInExecutorFreeze requires customExecutorVerifier/,
    );

    let executorCalls = 0;
    const hooks: EvaluationHooks = {
      replaceBuiltInExecutorFreeze: true,
      customExecutorVerifier: async (context) => {
        executorCalls += 1;
        assert.equal(context.admitExecutor, false);
        assert.equal(context.pullRequest.headSha, HEAD_SHA);
      },
    };
    const passed = await evaluateLivePullRequest(
      config,
      "verify",
      7,
      pullRequest,
      HEAD_SHA,
      false,
      requestOptions,
      undefined,
      hooks,
    );
    assert.equal(passed.outcome.eligible, true);
    assert.equal(executorCalls, 1);

    const skipped = await evaluateLivePullRequest(
      config,
      "verify",
      7,
      pullRequest,
      HEAD_SHA,
      true,
      requestOptions,
      undefined,
      hooks,
    );
    assert.equal(skipped.outcome.eligible, true);
    assert.equal(executorCalls, 1);

    await assert.rejects(
      () =>
        evaluateLivePullRequest(
          config,
          "verify",
          7,
          pullRequest,
          HEAD_SHA,
          false,
          requestOptions,
          undefined,
          {
            replaceBuiltInExecutorFreeze: true,
            customExecutorVerifier: async () => {
              throw new Error("custom executor rejected");
            },
          },
        ),
      /custom executor rejected/,
    );
  });

  it("merges customCiVerifier reasons and propagates failures", async () => {
    const config = createRunnerConfig();
    const state = createInitialState();
    const requestOptions = baseRequestOptions(state);
    const pullRequest = await fetchPullRequestState(
      "acme/ledger",
      7,
      requestOptions,
      config.identity,
    );

    const clean = await evaluateLivePullRequest(
      config,
      "verify",
      7,
      pullRequest,
      HEAD_SHA,
      false,
      requestOptions,
      undefined,
      { customCiVerifier: () => [] },
    );
    assert.equal(clean.outcome.eligible, true);

    const blocked = await evaluateLivePullRequest(
      config,
      "verify",
      7,
      pullRequest,
      HEAD_SHA,
      false,
      requestOptions,
      undefined,
      { customCiVerifier: async () => ["Missing custom attestation"] },
    );
    assert.equal(blocked.outcome.eligible, false);
    assert.ok(blocked.outcome.reasons.includes("Missing custom attestation"));
  });
});

describe("intent and approve receipt modes", () => {
  it("writes an intent receipt on eligible intent mode and skips write when ineligible", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "repo-kit-workflow-intent-"));
    try {
      const intentPath = join(tempDir, "intent.json");
      const config = createRunnerConfig();
      const state = createInitialState();
      const result = await runReviewApprovalWorkflow({
        config,
        mode: "intent",
        pullRequestNumber: 7,
        actorId: 42,
        readToken: READ_TOKEN,
        intentFilePath: intentPath,
        environment: {},
        now: () => Date.parse("2026-06-01T12:00:00Z"),
        fetchImplementation: createMockFetch(state),
      });
      assert.equal(result.mode, "intent");
      assert.equal(result.verifiedExistingApproval, false);
      assert.equal(state.mintCount, 0);
      assert.deepEqual(readApprovalIntentFile(intentPath), {
        prNumber: 7,
        headSha: HEAD_SHA,
        evaluatedAt: "2026-06-01T12:00:00.000Z",
        admitExecutor: false,
      });

      const failedPath = join(tempDir, "ineligible.json");
      const ineligibleState = createInitialState();
      ineligibleState.ineligibleCheckConclusion = "failure";
      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode: "intent",
            pullRequestNumber: 7,
            actorId: 42,
            readToken: READ_TOKEN,
            intentFilePath: failedPath,
            environment: {},
            fetchImplementation: createMockFetch(ineligibleState),
          }),
        /ineligible/,
      );
      assert.throws(() => readApprovalIntentFile(failedPath), /ENOENT/);

      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode: "intent",
            pullRequestNumber: 7,
            confirmedHead: OTHER_SHA,
            actorId: 42,
            readToken: READ_TOKEN,
            environment: {},
            fetchImplementation: createMockFetch(state),
          }),
        /Intent requires confirmed_head matching current head/,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("approve mode with intent receipt", () => {
  it("verifies intent receipt before minting token in approve mode", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "repo-kit-workflow-approve-"));
    try {
      const config = createRunnerConfig();
      const validPath = join(tempDir, "valid.json");
      writeApprovalIntentFile(validPath, {
        prNumber: 7,
        headSha: HEAD_SHA,
        evaluatedAt: "2026-06-01T12:00:00.000Z",
        admitExecutor: false,
      });
      const mismatchState = createInitialState();
      const mismatchPath = join(tempDir, "mismatch.json");
      writeApprovalIntentFile(mismatchPath, {
        prNumber: 7,
        headSha: OTHER_SHA,
        evaluatedAt: "2026-06-01T12:00:00.000Z",
        admitExecutor: false,
      });
      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode: "approve",
            pullRequestNumber: 7,
            confirmedHead: HEAD_SHA,
            actorId: 42,
            readToken: READ_TOKEN,
            clientId: "Iv1.sample",
            privateKey: PRIVATE_KEY_PEM,
            intentFilePath: mismatchPath,
            environment: {},
            now: () => Date.parse("2026-06-01T12:05:00Z"),
            fetchImplementation: createMockFetch(mismatchState),
          }),
        /Approval intent mismatch/,
      );
      assert.equal(mismatchState.mintCount, 0);

      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode: "approve",
            pullRequestNumber: 7,
            confirmedHead: HEAD_SHA,
            actorId: 42,
            readToken: READ_TOKEN,
            clientId: "Iv1.sample",
            privateKey: PRIVATE_KEY_PEM,
            intentFilePath: validPath,
            environment: {},
            now: () => Date.parse("2026-06-03T12:00:00Z"),
            fetchImplementation: createMockFetch(mismatchState),
          }),
        /expired/,
      );
      assert.equal(mismatchState.mintCount, 0);

      const linkPath = join(tempDir, "link.json");
      symlinkSync(validPath, linkPath);
      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode: "approve",
            pullRequestNumber: 7,
            confirmedHead: HEAD_SHA,
            actorId: 42,
            readToken: READ_TOKEN,
            clientId: "Iv1.sample",
            privateKey: PRIVATE_KEY_PEM,
            intentFilePath: linkPath,
            environment: {},
            now: () => Date.parse("2026-06-01T12:05:00Z"),
            fetchImplementation: createMockFetch(mismatchState),
          }),
        /non-directory or symlink|regular non-symlink/,
      );
      assert.equal(mismatchState.mintCount, 0);

      const approvedState = createInitialState();
      const approved = await runReviewApprovalWorkflow({
        config,
        mode: "approve",
        pullRequestNumber: 7,
        confirmedHead: HEAD_SHA,
        actorId: 42,
        readToken: READ_TOKEN,
        clientId: "Iv1.sample",
        privateKey: PRIVATE_KEY_PEM,
        intentFilePath: validPath,
        environment: {},
        now: () => Date.parse("2026-06-01T12:05:00Z"),
        fetchImplementation: createMockFetch(approvedState),
      });
      assert.equal(approved.mode, "approve");
      assert.equal(approved.reviewId, 901);
      assert.equal(approvedState.mintCount, 1);
      assert.equal(approvedState.revokeCount, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("invalidate mode and withdrawBotApprovals", () => {
  it("dismisses only stale bot approvals in invalidate mode and handles errors safely", async () => {
    const config = createRunnerConfig();
    const state = createInitialState();
    state.reviews = [
      approvalReview(101, OTHER_SHA, "2026-01-01T00:01:00Z"),
      approvalReview(102, HEAD_SHA, "2026-01-01T00:06:00Z"),
      {
        id: 103,
        state: "APPROVED",
        commit_id: OTHER_SHA,
        submitted_at: "2026-01-01T00:02:00Z",
        user: { type: "Bot", login: "other-bot[bot]" },
      },
      {
        id: 104,
        state: "COMMENTED",
        commit_id: OTHER_SHA,
        submitted_at: null,
        user: { type: "Bot", login: BOT_LOGIN },
      },
      {
        id: 105,
        state: "PENDING",
        commit_id: OTHER_SHA,
        submitted_at: null,
        user: { type: "Bot", login: BOT_LOGIN },
      },
      {
        id: 106,
        state: "DISMISSED",
        commit_id: OTHER_SHA,
        submitted_at: null,
        user: { type: "Bot", login: BOT_LOGIN },
      },
    ];
    const skipped = await runReviewApprovalWorkflow({
      config,
      mode: "invalidate",
      pullRequestNumber: 7,
      actorId: 42,
      readToken: READ_TOKEN,
      withdrawBotApprovals: false,
      environment: {},
      fetchImplementation: createMockFetch(state),
    });
    assert.deepEqual(skipped.dismissedReviewIds, []);
    assert.equal(state.mintCount, 0);

    const invalidated = await runReviewApprovalWorkflow({
      config,
      mode: "invalidate",
      pullRequestNumber: 7,
      actorId: 42,
      readToken: READ_TOKEN,
      clientId: "Iv1.sample",
      privateKey: PRIVATE_KEY_PEM,
      environment: {},
      fetchImplementation: createMockFetch(state),
    });
    assert.deepEqual(invalidated.dismissedReviewIds, [101]);
    assert.deepEqual(state.dismissedIds, [101]);
    assert.equal(state.mintCount, 1);
    assert.equal(state.revokeCount, 1);

    const baseChangedState = createInitialState();
    baseChangedState.reviews = [approvalReview(201, HEAD_SHA, "2026-01-01T00:06:00Z")];
    const baseInvalidated = await runReviewApprovalWorkflow({
      config,
      mode: "invalidate",
      pullRequestNumber: 7,
      actorId: 42,
      readToken: READ_TOKEN,
      clientId: "Iv1.sample",
      privateKey: PRIVATE_KEY_PEM,
      environment: {},
      fetchImplementation: createTimelineFetch(baseChangedState, "2026-01-01T00:10:00Z"),
    });
    assert.deepEqual(baseInvalidated.dismissedReviewIds, [201]);

    const cleanState = createInitialState();
    cleanState.reviews = [approvalReview(301, HEAD_SHA, "2026-01-01T00:06:00Z")];
    const none = await runReviewApprovalWorkflow({
      config,
      mode: "invalidate",
      pullRequestNumber: 7,
      actorId: 42,
      readToken: READ_TOKEN,
      environment: {},
      fetchImplementation: createMockFetch(cleanState),
    });
    assert.deepEqual(none.dismissedReviewIds, []);
    assert.equal(cleanState.mintCount, 0);

    const badDismissState = createInitialState();
    badDismissState.reviews = [approvalReview(401, OTHER_SHA, "2026-01-01T00:01:00Z")];
    badDismissState.dismissalState = "APPROVED";
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config,
          mode: "invalidate",
          pullRequestNumber: 7,
          actorId: 42,
          readToken: READ_TOKEN,
          clientId: "Iv1.sample",
          privateKey: PRIVATE_KEY_PEM,
          environment: {},
          fetchImplementation: createMockFetch(badDismissState),
        }),
      /unexpected state "APPROVED"/,
    );
    assert.equal(badDismissState.revokeCount, 1);

    const outcome = evaluateEligibility(config, {
      mode: "invalidate",
      pullRequestNumber: 7,
      state: "OPEN",
      draft: false,
      baseRef: "dev",
      headRefName: "feature/test",
      headRepositoryFullName: "acme/ledger",
      headSha: HEAD_SHA,
      requiredChecks: [],
      dismissStaleReviewsOnPush: true,
      executorChange: {
        policy: config.reviewApproval!.executorFreeze,
        admitExecutor: false,
        baseRef: "dev",
        changedPaths: [],
        changedPathsTruncated: false,
        packageJson: {
          changed: false,
          baseContent: null,
          headContent: null,
          baseIsRegularBlob: true,
          headIsRegularBlob: true,
        },
      },
      checkRuns: [],
      workflowRuns: [],
      providerEvidence: {},
      latestBaseChangeAt: null,
      unresolvedThreads: 0,
      reviewThreads: [],
    });
    assert.equal(outcome.eligible, false);
    assert.ok(outcome.reasons.some((reason) => reason.includes('Mode "invalidate"')));
  });
});
