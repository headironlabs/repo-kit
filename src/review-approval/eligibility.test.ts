import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineRepoKitConfig, type BranchAdmissionRule } from "../config.ts";
import {
  GITHUB_ACTIONS_APP_ID,
  evaluateBranchTarget,
  evaluateEligibility,
  parseNextLinkPath,
  parsePullRequestNumber,
  submitAndRevalidateApproval,
  type EligibilityInput,
} from "./eligibility.ts";

const HEAD_SHA = "a".repeat(40);
const SAMPLE_CONFIG = defineRepoKitConfig({
  identity: {
    repository: "acme/ledger",
    repositoryId: 4201,
    organizationId: 9901,
    operatorActorIds: [1001],
    app: { id: 777, slug: "gatekeeper", displayName: "Gatekeeper", botLogin: "gatekeeper[bot]" },
  },
  guardrails: { limits: { mode: "zero-debt" } },
  reviewApproval: {
    targetBranches: [
      { base: "dev", allowedHeads: { kind: "non-protected", forbiddenPrefixes: ["backup/"] } },
      { base: "main", allowedHeads: { kind: "exact", branch: "dev" } },
    ],
    reviewProviders: { accepted: ["codex"], enforceSecurityReviewWhenPresent: true },
    ciVerification: {
      kind: "ruleset-workflow",
      trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 5001 }],
    },
    executorFreeze: {
      mode: "directory-lock",
      exactFiles: ["pnpm-lock.yaml"],
      prefixes: [".github/"],
      allowedBareImports: [],
      frozenPackageJsonScripts: ["check:preflight"],
    },
  },
});

function baseEligibilityInput(): EligibilityInput {
  return {
    mode: "approve",
    confirmedHead: HEAD_SHA,
    pullRequestNumber: 12,
    state: "OPEN",
    draft: false,
    baseRef: "dev",
    headRefName: "feat/example",
    headRepositoryFullName: "acme/ledger",
    headSha: HEAD_SHA,
    requiredChecks: [{ context: "Foundation & Docs", integrationId: GITHUB_ACTIONS_APP_ID }],
    dismissStaleReviewsOnPush: true,
    executorChange: {
      policy: SAMPLE_CONFIG.reviewApproval!.executorFreeze,
      admitExecutor: false,
      baseRef: "dev",
      changedPaths: ["src/feature.ts"],
      changedPathsTruncated: false,
      packageJson: {
        changed: false,
        baseContent: null,
        headContent: null,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
    },
    checkRuns: [
      {
        id: 10,
        name: "Foundation & Docs",
        appId: GITHUB_ACTIONS_APP_ID,
        checkSuiteId: 90,
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
    ],
    workflowRuns: [
      {
        id: 20,
        workflowId: 5001,
        path: ".github/workflows/ci.yml",
        checkSuiteId: 90,
        event: "pull_request",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        headSha: HEAD_SHA,
        pullRequestNumbers: [12],
      },
    ],
    providerEvidence: {
      codex: {
        commentBody: [
          `<!-- codex-review-state:v1 ${JSON.stringify({
            code_review: {
              commit_sha: HEAD_SHA,
              status: "completed",
              has_any_findings: false,
              has_unresolved_findings: false,
            },
          })} -->`,
          '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-27T01:00:00Z">2026-12-27T01:00:00Z</relative-time> |',
        ].join("\n"),
      },
    },
    latestBaseChangeAt: null,
    unresolvedThreads: 0,
    reviewThreads: [],
  };
}

describe("eligibility helpers and branch target rules", () => {
  it("parses pull request numbers and enforces strict GitHub API pagination origins", () => {
    assert.equal(parsePullRequestNumber("42"), 42);
    assert.throws(() => parsePullRequestNumber("0"), /Invalid pull request number/);
    assert.equal(
      parseNextLinkPath(
        '<https://api.github.com/repos/acme/ledger/rules/branches/dev?page=2>; rel="next"',
      ),
      "/repos/acme/ledger/rules/branches/dev?page=2",
    );
    assert.throws(
      () => parseNextLinkPath('<https://evil.example/api?page=2>; rel="next"'),
      /Unexpected GitHub Link pagination origin/,
    );
    assert.throws(
      () => parseNextLinkPath('<https://user:pass@api.github.com/repos/a/b>; rel="next"'),
      /Unexpected GitHub Link pagination origin/,
    );
  });

  it("enforces exact main source branch and forbidden prefixes for dev", () => {
    const rules = SAMPLE_CONFIG.reviewApproval!.targetBranches;
    assert.deepEqual(evaluateBranchTarget("dev", "feat/ok", rules), []);
    assert.ok(evaluateBranchTarget("dev", "backup/wip", rules).length > 0);
    assert.ok(evaluateBranchTarget("dev", "main", rules).length > 0);
    assert.deepEqual(evaluateBranchTarget("main", "dev", rules), []);
    assert.ok(evaluateBranchTarget("main", "feat/bad", rules).length > 0);
  });

  it("permits head branch when any matching rule for the same base succeeds", () => {
    const rules: readonly BranchAdmissionRule[] = [
      { base: "dev", allowedHeads: { kind: "non-protected", forbiddenPrefixes: ["backup/"] } },
      { base: "dev", allowedHeads: { kind: "exact", branch: "backup/hotfix" } },
      { base: "main", allowedHeads: { kind: "exact", branch: "dev" } },
    ];
    assert.deepEqual(evaluateBranchTarget("dev", "feat/ok", rules), []);
    assert.deepEqual(evaluateBranchTarget("dev", "backup/hotfix", rules), []);
    assert.ok(evaluateBranchTarget("dev", "backup/wip", rules).length > 0);
    assert.ok(evaluateBranchTarget("dev", "main", rules).length > 0);
    const unknownBaseReasons = evaluateBranchTarget("staging", "feat/ok", rules);
    assert.deepEqual(unknownBaseReasons, [
      'Base branch "staging" is not allowed (expected one of: dev, main)',
    ]);
  });
});

describe("evaluateEligibility and submitAndRevalidateApproval", () => {
  it("passes clean candidate and rejects untrusted CI workflow IDs", () => {
    const eligibleOutcome = evaluateEligibility(SAMPLE_CONFIG, baseEligibilityInput());
    assert.equal(eligibleOutcome.eligible, true);
    assert.equal(eligibleOutcome.selectedProvider, "codex");

    const untrustedInput = baseEligibilityInput();
    const untrustedOutcome = evaluateEligibility(SAMPLE_CONFIG, {
      ...untrustedInput,
      workflowRuns: [{ ...untrustedInput.workflowRuns[0]!, workflowId: 9999 }],
    });
    assert.equal(untrustedOutcome.eligible, false);
    assert.match(untrustedOutcome.reasons.join("; "), /untrusted workflow/);
  });

  it("passes when in-place job rerun attempts share the same workflow run ID", () => {
    const rerunInput = baseEligibilityInput();
    const rerunOutcome = evaluateEligibility(SAMPLE_CONFIG, {
      ...rerunInput,
      checkRuns: [
        {
          id: 10,
          name: "Foundation & Docs",
          appId: GITHUB_ACTIONS_APP_ID,
          checkSuiteId: 90,
          status: "COMPLETED",
          conclusion: "FAILURE",
        },
        {
          id: 11,
          name: "Foundation & Docs",
          appId: GITHUB_ACTIONS_APP_ID,
          checkSuiteId: 90,
          status: "COMPLETED",
          conclusion: "SUCCESS",
        },
      ],
    });
    assert.equal(rerunOutcome.eligible, true);
    assert.deepEqual(rerunOutcome.reasons, []);
  });

  it("dismisses created approval when live pull request state drifts or fetch fails", async () => {
    let dismissedReason = "";
    await assert.rejects(
      submitAndRevalidateApproval(
        {
          pullRequestNumber: 12,
          headSha: HEAD_SHA,
          baseRef: "dev",
          headRefName: "feat/example",
          headRepositoryFullName: "acme/ledger",
        },
        {
          createApproval: async () => ({ id: 88, commitId: HEAD_SHA }),
          fetchLivePullRequest: async () => ({
            state: "OPEN",
            merged: false,
            draft: false,
            baseRef: "dev",
            headRefName: "feat/example",
            headSha: "b".repeat(40),
            headRepositoryFullName: "acme/ledger",
          }),
          dismissApproval: async (_reviewId, message) => {
            dismissedReason = message;
            return { state: "DISMISSED" };
          },
        },
        "Gatekeeper",
      ),
      /dismissed Gatekeeper review 88/,
    );
    assert.match(dismissedReason, /head changed/);
  });
});
