import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineRepoKitConfig } from "../config.ts";
import {
  GITHUB_ACTIONS_APP_ID,
  evaluateRequiredChecks,
  type CheckRunSummary,
  type RequiredChecksInput,
  type WorkflowRunSummary,
} from "./ci-verification.ts";

const HEAD_SHA = "a".repeat(40);
const BASE_CONFIG = defineRepoKitConfig({
  identity: {
    repository: "acme/ledger",
    repositoryId: 1001,
    organizationId: 2002,
    operatorActorIds: [3003],
  },
  guardrails: { limits: { mode: "zero-debt" } },
  reviewApproval: {
    targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
    reviewProviders: { accepted: ["codex"] },
    ciVerification: {
      kind: "ruleset-workflow",
      trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 42 }],
    },
    executorFreeze: {
      mode: "directory-lock",
      exactFiles: ["package.json"],
      prefixes: ["src/"],
      allowedBareImports: [],
      frozenPackageJsonScripts: ["check:preflight"],
    },
  },
});

function makeInput(
  checkRuns: readonly CheckRunSummary[],
  workflowRuns: readonly WorkflowRunSummary[],
  latestBaseChangeAt: string | null = null,
): RequiredChecksInput {
  return {
    pullRequestNumber: 7,
    baseRef: "dev",
    headSha: HEAD_SHA,
    requiredChecks: [{ context: "CI", integrationId: GITHUB_ACTIONS_APP_ID }],
    checkRuns,
    workflowRuns,
    latestBaseChangeAt,
  };
}

function makeWorkflowRun(
  id: number,
  checkSuiteId: number,
  conclusion: string,
  createdAt = "2026-01-01T00:10:00Z",
): WorkflowRunSummary {
  return {
    id,
    workflowId: 42,
    path: ".github/workflows/ci.yml",
    checkSuiteId,
    event: "pull_request",
    status: "COMPLETED",
    conclusion,
    headSha: HEAD_SHA,
    pullRequestNumbers: [7],
    createdAt,
    updatedAt: createdAt,
  };
}

function makeCheckRun(
  id: number,
  checkSuiteId: number,
  conclusion: string,
  startedAt = "2026-01-01T00:10:00Z",
): CheckRunSummary {
  return {
    id,
    name: "CI",
    appId: GITHUB_ACTIONS_APP_ID,
    checkSuiteId,
    status: "COMPLETED",
    conclusion,
    startedAt,
    completedAt: startedAt,
  };
}

describe("evaluateRequiredChecks trailing skipped runs", () => {
  it("accepts trailing skipped runs after a fresh passing run on the same workflow", () => {
    const reasons = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          makeCheckRun(10, 100, "SUCCESS", "2026-01-01T00:10:00Z"),
          makeCheckRun(11, 101, "SKIPPED", "2026-01-01T00:15:00Z"),
        ],
        [
          makeWorkflowRun(1000, 100, "SUCCESS", "2026-01-01T00:10:00Z"),
          makeWorkflowRun(1001, 101, "SKIPPED", "2026-01-01T00:15:00Z"),
        ],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.deepEqual(reasons, []);
  });

  it("rejects trailing skipped runs when the prior success predates base change or lacks timestamp", () => {
    const stale = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          makeCheckRun(10, 100, "SUCCESS", "2026-01-01T00:04:00Z"),
          makeCheckRun(11, 101, "SKIPPED", "2026-01-01T00:15:00Z"),
        ],
        [
          makeWorkflowRun(1000, 100, "SUCCESS", "2026-01-01T00:04:00Z"),
          makeWorkflowRun(1001, 101, "SKIPPED", "2026-01-01T00:15:00Z"),
        ],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.ok(stale.some((reason) => reason.includes("predates")));

    const missingTimestamp = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          {
            id: 10,
            name: "CI",
            appId: GITHUB_ACTIONS_APP_ID,
            checkSuiteId: 100,
            status: "COMPLETED",
            conclusion: "SUCCESS",
          },
          {
            id: 11,
            name: "CI",
            appId: GITHUB_ACTIONS_APP_ID,
            checkSuiteId: 101,
            status: "COMPLETED",
            conclusion: "SKIPPED",
          },
        ],
        [
          { ...makeWorkflowRun(1000, 100, "SUCCESS"), createdAt: null },
          { ...makeWorkflowRun(1001, 101, "SKIPPED"), createdAt: null },
        ],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.ok(missingTimestamp.some((reason) => reason.includes("predates")));
  });

  it("rejects failed run after success or all-skipped runs without a success", () => {
    const failedAfterSuccess = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          makeCheckRun(10, 100, "SUCCESS"),
          makeCheckRun(11, 101, "FAILURE"),
          makeCheckRun(12, 102, "SKIPPED"),
        ],
        [
          makeWorkflowRun(1000, 100, "SUCCESS"),
          makeWorkflowRun(1001, 101, "FAILURE"),
          makeWorkflowRun(1002, 102, "SKIPPED"),
        ],
      ),
    );
    assert.ok(failedAfterSuccess.some((reason) => reason.includes("non-skipped run")));

    const onlySkipped = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [makeCheckRun(10, 100, "SKIPPED"), makeCheckRun(11, 101, "SKIPPED")],
        [makeWorkflowRun(1000, 100, "SKIPPED"), makeWorkflowRun(1001, 101, "SKIPPED")],
      ),
    );
    assert.ok(onlySkipped.some((reason) => reason.includes("not passing")));
  });
});

describe("evaluateRequiredChecks freshness and workflow IDs", () => {
  it("rejects invalid base-branch change timestamp and stale passing runs", () => {
    const invalidBase = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput([makeCheckRun(10, 100, "SUCCESS")], [makeWorkflowRun(1000, 100, "SUCCESS")], "bad"),
    );
    assert.ok(invalidBase.some((reason) => reason.includes("Invalid base-branch")));

    const staleSuccess = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [makeCheckRun(10, 100, "SUCCESS", "2026-01-01T00:01:00Z")],
        [makeWorkflowRun(1000, 100, "SUCCESS", "2026-01-01T00:01:00Z")],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.ok(staleSuccess.some((reason) => reason.includes("predates")));

    const rerunAfterBaseChange = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [makeCheckRun(10, 100, "SUCCESS", "2026-01-01T00:10:00Z")],
        [makeWorkflowRun(1000, 100, "SUCCESS", "2026-01-01T00:01:00Z")],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.deepEqual(rerunAfterBaseChange, []);

    const historicalThenFreshSuccess = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          makeCheckRun(10, 100, "SUCCESS", "2026-01-01T00:01:00Z"),
          makeCheckRun(11, 101, "SUCCESS", "2026-01-01T00:10:00Z"),
        ],
        [
          makeWorkflowRun(1000, 100, "SUCCESS", "2026-01-01T00:01:00Z"),
          makeWorkflowRun(1001, 101, "SUCCESS", "2026-01-01T00:10:00Z"),
        ],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.deepEqual(historicalThenFreshSuccess, []);

    const missingSuccessTimestamp = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [
          {
            id: 10,
            name: "CI",
            appId: GITHUB_ACTIONS_APP_ID,
            checkSuiteId: 100,
            status: "COMPLETED",
            conclusion: "SUCCESS",
          },
        ],
        [{ ...makeWorkflowRun(1000, 100, "SUCCESS"), createdAt: null }],
        "2026-01-01T00:05:00Z",
      ),
    );
    assert.ok(missingSuccessTimestamp.some((reason) => reason.includes("predates")));

    const zeroWorkflowId = evaluateRequiredChecks(
      BASE_CONFIG,
      makeInput(
        [makeCheckRun(10, 100, "SUCCESS"), makeCheckRun(11, 101, "SKIPPED")],
        [makeWorkflowRun(0, 100, "SUCCESS"), makeWorkflowRun(1001, 101, "SKIPPED")],
      ),
    );
    assert.ok(zeroWorkflowId.some((reason) => reason.includes("invalid workflow run IDs")));
  });
});
