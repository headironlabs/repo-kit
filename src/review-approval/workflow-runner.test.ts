import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactSecrets } from "./secret-redaction.ts";
import {
  deriveAppDisplayName,
  fetchPullRequestState,
  findFreshBotApproval,
  runReviewApprovalWorkflow,
  validateWorkflowContext,
} from "./workflow-runner.ts";
import {
  approvalReview,
  BOT_LOGIN,
  createInitialState,
  createMockFetch,
  createRunnerConfig,
  HEAD_SHA,
  PRIVATE_KEY_PEM,
  READ_TOKEN,
  SECRET_TOKEN,
} from "./workflow-runner-fixture.test.ts";

describe("validateWorkflowContext and fetchPullRequestState", () => {
  it("enforces operator actor ID and GitHub Actions repository/ref invariants", () => {
    const config = createRunnerConfig();
    assert.equal(validateWorkflowContext(config, { GITHUB_ACTOR_ID: "42" }), 42);
    assert.equal(validateWorkflowContext(config, {}, 42), 42);
    assert.throws(() => validateWorkflowContext(config, {}), /Missing operator actor/);
    assert.throws(() => validateWorkflowContext(config, { GITHUB_ACTOR_ID: "99" }), /not allowed/);
    assert.throws(
      () => validateWorkflowContext(config, { GITHUB_ACTOR_ID: "42" }, 99),
      /does not match/,
    );
    const actionsEnvironment = {
      GITHUB_ACTIONS: "true",
      GITHUB_ACTOR_ID: "42",
      GITHUB_REPOSITORY: "acme/ledger",
      GITHUB_REPOSITORY_ID: "1001",
      GITHUB_REPOSITORY_OWNER_ID: "2002",
      GITHUB_REF: "refs/heads/dev",
    };
    assert.equal(validateWorkflowContext(config, actionsEnvironment), 42);
    for (const badFlag of ["TRUE", "True", "1", "true "]) {
      assert.throws(
        () => validateWorkflowContext(config, { ...actionsEnvironment, GITHUB_ACTIONS: badFlag }),
        /Invalid GITHUB_ACTIONS/,
      );
    }
    for (const badActor of [" 19648989", "42 "]) {
      assert.throws(
        () => validateWorkflowContext(config, { GITHUB_ACTOR_ID: badActor }),
        /Invalid or missing GITHUB_ACTOR_ID/,
      );
    }
    assert.throws(
      () => validateWorkflowContext(config, { ...actionsEnvironment, GITHUB_REPOSITORY: "x/y" }),
      /GITHUB_REPOSITORY/,
    );
    assert.throws(
      () => validateWorkflowContext(config, { ...actionsEnvironment, GITHUB_REPOSITORY_ID: "88" }),
      /GITHUB_REPOSITORY_ID/,
    );
    assert.throws(
      () =>
        validateWorkflowContext(config, {
          ...actionsEnvironment,
          GITHUB_REPOSITORY_OWNER_ID: "88",
        }),
      /GITHUB_REPOSITORY_OWNER_ID/,
    );
    assert.throws(
      () =>
        validateWorkflowContext(config, { ...actionsEnvironment, GITHUB_REF: "refs/heads/main" }),
      /GITHUB_REF/,
    );
    assert.throws(
      () =>
        validateWorkflowContext(createRunnerConfig({ controlBranch: null }), actionsEnvironment),
      /controlBranch/,
    );
  });

  it("rejects non-boolean draft/merged and mismatched base repository identity", async () => {
    const config = createRunnerConfig();
    const requestOptions = { token: READ_TOKEN };
    const badDraft = createInitialState();
    badDraft.draft = "false";
    await assert.rejects(
      () =>
        fetchPullRequestState(
          "acme/ledger",
          7,
          { ...requestOptions, fetchImpl: createMockFetch(badDraft) },
          config.identity,
        ),
      /Malformed pull request/,
    );
    const badMerged = createInitialState();
    badMerged.merged = undefined;
    await assert.rejects(
      () =>
        fetchPullRequestState(
          "acme/ledger",
          7,
          { ...requestOptions, fetchImpl: createMockFetch(badMerged) },
          config.identity,
        ),
      /Malformed pull request/,
    );
    const badBase = createInitialState();
    badBase.baseRepository = { id: 9999, full_name: "acme/ledger", owner: { id: 2002 } };
    await assert.rejects(
      () =>
        fetchPullRequestState(
          "acme/ledger",
          7,
          { ...requestOptions, fetchImpl: createMockFetch(badBase) },
          config.identity,
        ),
      /base repository identity/,
    );
    const badOwner = createInitialState();
    badOwner.baseRepository = { id: 1001, full_name: "acme/ledger", owner: { id: 5555 } };
    await assert.rejects(
      () =>
        fetchPullRequestState(
          "acme/ledger",
          7,
          { ...requestOptions, fetchImpl: createMockFetch(badOwner) },
          config.identity,
        ),
      /base repository identity/,
    );
  });
});

describe("findFreshBotApproval", () => {
  it("fails closed on invalid IDs or timestamps and checks strict freshness", () => {
    assert.equal(deriveAppDisplayName(createRunnerConfig()), "Sample Approver");
    assert.equal(
      deriveAppDisplayName(createRunnerConfig({ displayName: "Custom Bot" })),
      "Custom Bot",
    );
    assert.throws(
      () => findFreshBotApproval([approvalReview(1.5)], BOT_LOGIN, HEAD_SHA),
      /Invalid bot review ID/,
    );
    assert.throws(
      () => findFreshBotApproval([approvalReview(0)], BOT_LOGIN, HEAD_SHA),
      /Invalid bot review ID/,
    );
    assert.throws(
      () => findFreshBotApproval([approvalReview(10, HEAD_SHA, "")], BOT_LOGIN, HEAD_SHA),
      /missing or empty timestamp/,
    );
    assert.throws(
      () => findFreshBotApproval([approvalReview(10, HEAD_SHA, "not-a-date")], BOT_LOGIN, HEAD_SHA),
      /malformed ISO timestamp/,
    );
    assert.throws(
      () =>
        findFreshBotApproval(
          [approvalReview(10, HEAD_SHA, "2026-02-31T00:00:00Z")],
          BOT_LOGIN,
          HEAD_SHA,
        ),
      /out-of-range ISO timestamp/,
    );
    assert.equal(
      findFreshBotApproval(
        [approvalReview(10, HEAD_SHA, "2026-01-01T00:06:00Z")],
        BOT_LOGIN,
        HEAD_SHA,
        "2026-01-01T00:06:00Z",
      ),
      null,
    );
    assert.deepEqual(
      findFreshBotApproval(
        [approvalReview(10, HEAD_SHA, "2026-01-01T00:06:01Z")],
        BOT_LOGIN,
        HEAD_SHA,
        "2026-01-01T00:06:00Z",
      ),
      { id: 10, commitId: HEAD_SHA },
    );
  });
});

describe("runReviewApprovalWorkflow token lifecycle and dismissal", () => {
  it("never mints installation tokens in verify mode or when ineligible", async () => {
    const config = createRunnerConfig();
    const verifyState = createInitialState();
    verifyState.reviews.push(approvalReview(400));
    const verifyResult = await runReviewApprovalWorkflow({
      config,
      mode: "verify",
      pullRequestNumber: 7,
      actorId: 42,
      readToken: READ_TOKEN,
      environment: {},
      fetchImplementation: createMockFetch(verifyState),
    });
    assert.equal(verifyResult.reviewId, 400);
    assert.equal(verifyResult.verifiedExistingApproval, true);
    assert.equal(verifyState.mintCount, 0);
    assert.equal(verifyState.revokeCount, 0);

    const ineligibleState = createInitialState();
    ineligibleState.ineligibleCheckConclusion = "failure";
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
          environment: {},
          fetchImplementation: createMockFetch(ineligibleState),
        }),
      /ineligible/,
    );
    assert.equal(ineligibleState.mintCount, 0);
    assert.equal(ineligibleState.revokeCount, 0);
  });

  it("revokes tokens in finally, checks liveApproval ID, dismissal state, and redacts secrets", async () => {
    const config = createRunnerConfig();
    const failedCreate = createInitialState();
    failedCreate.createReviewTokenLeak = true;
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
          environment: {},
          fetchImplementation: createMockFetch(failedCreate),
        }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(message.includes("[redacted]"));
        assert.ok(!message.includes(SECRET_TOKEN));
        return true;
      },
    );
    assert.equal(failedCreate.mintCount, 1);
    assert.equal(failedCreate.revokeCount, 1);

    const mismatched = createInitialState();
    mismatched.mismatchLiveApprovalId = true;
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
          environment: {},
          fetchImplementation: createMockFetch(mismatched),
        }),
      /does not match submitted review 901; dismissed review 901/,
    );
    assert.deepEqual(mismatched.dismissedIds, [901]);
    assert.equal(mismatched.revokeCount, 1);

    const badDismiss = createInitialState();
    badDismiss.driftOnLiveCheck = true;
    badDismiss.dismissalState = "PENDING";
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
          environment: {},
          fetchImplementation: createMockFetch(badDismiss),
        }),
      /unexpected dismissal state "PENDING"/,
    );
    assert.equal(badDismiss.revokeCount, 1);

    const merged = createInitialState();
    merged.mergeAfterApprove = true;
    const mergedResult = await runReviewApprovalWorkflow({
      config,
      mode: "approve",
      pullRequestNumber: 7,
      confirmedHead: HEAD_SHA,
      actorId: 42,
      readToken: READ_TOKEN,
      clientId: "Iv1.sample",
      privateKey: PRIVATE_KEY_PEM,
      environment: {},
      fetchImplementation: createMockFetch(merged),
    });
    assert.equal(mergedResult.reviewId, 901);
    assert.deepEqual(merged.dismissedIds, []);
    assert.equal(merged.revokeCount, 1);
  });
});

describe("secret redaction, mint wrapping, and post-approval revocation errors", () => {
  it("redacts PEM variants, URL-encoded secrets, auth schemes, and GitHub token prefixes", () => {
    const clientId = "Iv1.sample-client";
    const escapedKey = PRIVATE_KEY_PEM.replaceAll("\n", "\\n");
    const windowsKey = PRIVATE_KEY_PEM.replaceAll("\n", "\r\n");
    const encodedClientId = encodeURIComponent(clientId);
    const sampleGitHubToken = ["github", "pat", "11ABCDEF", "secret"].join("_");
    const sampleFineToken = ["ghp", "0123456789abcdef"].join("_");
    const sampleBearerValue = ["abc", "def", "ghi"].join(".");
    const sampleLegacyToken = ["xyz", "987"].join("");
    const sampleBasicValue = Buffer.from(["sample", "credential"].join(":")).toString("base64");
    const raw = [
      `key=${windowsKey}`,
      `escaped=${escapedKey}`,
      `cid=${encodedClientId}`,
      `header=${["Bearer", sampleBearerValue].join(" ")}`,
      `legacy=${["token", sampleLegacyToken].join(" ")}`,
      `basic=${["Basic", sampleBasicValue].join(" ")}`,
      `pat=${sampleGitHubToken}`,
      `classic=${sampleFineToken}`,
    ].join(" | ");
    const scrubbed = redactSecrets(raw, [clientId, PRIVATE_KEY_PEM]);
    for (const forbidden of [
      "BEGIN PRIVATE KEY",
      encodedClientId,
      sampleBearerValue,
      sampleLegacyToken,
      sampleBasicValue,
      sampleGitHubToken,
      sampleFineToken,
    ]) {
      assert.ok(!scrubbed.includes(forbidden), `Expected scrubbed output to omit ${forbidden}`);
    }
  });

  it("redacts dismissal payloads, mint errors, and reports reviewId when revoke fails", async () => {
    const config = createRunnerConfig();
    const clientId = "Iv1.sample";
    const leakedDismiss = createInitialState();
    leakedDismiss.leakOnLivePullRequest = `failed ${clientId} Bearer ${SECRET_TOKEN} ${PRIVATE_KEY_PEM}`;
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config,
          mode: "approve",
          pullRequestNumber: 7,
          confirmedHead: HEAD_SHA,
          actorId: 42,
          readToken: READ_TOKEN,
          clientId,
          privateKey: PRIVATE_KEY_PEM,
          environment: {},
          fetchImplementation: createMockFetch(leakedDismiss),
        }),
      /dismissed/,
    );
    assert.equal(leakedDismiss.dismissalMessages.length, 1);
    const dismissalMessage = leakedDismiss.dismissalMessages[0]!;
    for (const forbidden of [clientId, SECRET_TOKEN, "BEGIN PRIVATE KEY"]) {
      assert.ok(!dismissalMessage.includes(forbidden), `Dismissal leaked ${forbidden}`);
    }

    const failedMint = createInitialState();
    failedMint.throwSecretOnApp = `mint failed ${clientId} ${encodeURIComponent(PRIVATE_KEY_PEM)}`;
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config,
          mode: "approve",
          pullRequestNumber: 7,
          confirmedHead: HEAD_SHA,
          actorId: 42,
          readToken: READ_TOKEN,
          clientId,
          privateKey: PRIVATE_KEY_PEM,
          environment: {},
          fetchImplementation: createMockFetch(failedMint),
        }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(!message.includes(clientId));
        assert.ok(!message.includes(encodeURIComponent(PRIVATE_KEY_PEM)));
        return true;
      },
    );

    const revokeFailed = createInitialState();
    revokeFailed.failRevoke = true;
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config,
          mode: "approve",
          pullRequestNumber: 7,
          confirmedHead: HEAD_SHA,
          actorId: 42,
          readToken: READ_TOKEN,
          clientId,
          privateKey: PRIVATE_KEY_PEM,
          environment: {},
          fetchImplementation: createMockFetch(revokeFailed),
        }),
      /approval review 901 was submitted and verified before revocation failed/,
    );
    assert.equal(revokeFailed.revokeCount, 1);
  });

  it("redacts read tokens and bearer headers on verify and pre-mint read failures", async () => {
    const config = createRunnerConfig();
    const leakedBearerValue = ["leaked", "jwt", "value"].join(".");
    const throwingFetch: typeof fetch = async () => {
      throw new Error(
        `network failed with ${READ_TOKEN} and ${["Bearer", leakedBearerValue].join(" ")}`,
      );
    };
    for (const mode of ["verify", "approve"] as const) {
      await assert.rejects(
        () =>
          runReviewApprovalWorkflow({
            config,
            mode,
            pullRequestNumber: 7,
            ...(mode === "approve" ? { confirmedHead: HEAD_SHA } : {}),
            actorId: 42,
            readToken: READ_TOKEN,
            environment: {},
            fetchImplementation: throwingFetch,
          }),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          assert.ok(!message.includes(READ_TOKEN));
          assert.ok(!message.includes(leakedBearerValue));
          assert.ok(message.includes("[redacted]"));
          return true;
        },
      );
    }
  });
});
