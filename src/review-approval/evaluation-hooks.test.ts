import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateLivePullRequest,
  fetchPullRequestState,
  type EvaluationHooks,
} from "./pull-request-evaluator.ts";
import {
  createInitialState,
  createMockFetch,
  createRunnerConfig,
  HEAD_SHA,
  READ_TOKEN,
} from "./workflow-runner-fixture.test.ts";

function baseRequestOptions(state: ReturnType<typeof createInitialState>) {
  return { token: READ_TOKEN, fetchImpl: createMockFetch(state) };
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
