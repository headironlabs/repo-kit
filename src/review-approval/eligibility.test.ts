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

function buildCheckRun(id: number, checkSuiteId: number, conclusion: string) {
  return {
    id,
    name: "Foundation & Docs",
    appId: GITHUB_ACTIONS_APP_ID,
    checkSuiteId,
    status: "COMPLETED",
    conclusion,
  };
}

describe("required Actions check workflow run reconciliation", () => {
  it("passes when a draft SKIPPED run is followed by a ready SUCCESS run of the same workflow", () => {
    const baseInput = baseEligibilityInput();
    const outcome = evaluateEligibility(SAMPLE_CONFIG, {
      ...baseInput,
      checkRuns: [buildCheckRun(10, 90, "SKIPPED"), buildCheckRun(11, 91, "SUCCESS")],
      workflowRuns: [
        { ...baseInput.workflowRuns[0]!, id: 100, checkSuiteId: 90, conclusion: "SKIPPED" },
        { ...baseInput.workflowRuns[0]!, id: 200, checkSuiteId: 91, conclusion: "SUCCESS" },
      ],
    });
    assert.equal(outcome.eligible, true);
    assert.deepEqual(outcome.reasons, []);
  });

  it("fails when a ready SUCCESS run is followed by a newer SKIPPED run", () => {
    const baseInput = baseEligibilityInput();
    const workflowRuns = [
      { ...baseInput.workflowRuns[0]!, id: 100, checkSuiteId: 90, conclusion: "SUCCESS" },
      { ...baseInput.workflowRuns[0]!, id: 200, checkSuiteId: 91, conclusion: "SKIPPED" },
    ];
    const outcome = evaluateEligibility(SAMPLE_CONFIG, {
      ...baseInput,
      checkRuns: [buildCheckRun(10, 90, "SUCCESS"), buildCheckRun(11, 91, "SKIPPED")],
      workflowRuns,
    });
    assert.equal(outcome.eligible, false);
    assert.match(outcome.reasons.join("; "), /latest run 11 is not passing/);

    const invertedIdsOutcome = evaluateEligibility(SAMPLE_CONFIG, {
      ...baseInput,
      checkRuns: [buildCheckRun(11, 90, "SUCCESS"), buildCheckRun(10, 91, "SKIPPED")],
      workflowRuns,
    });
    assert.equal(invertedIdsOutcome.eligible, false);
    assert.match(invertedIdsOutcome.reasons.join("; "), /latest workflow run 200 is not passing/);
  });

  it("fails when different workflow IDs or paths collide on the same check name", () => {
    const dualWorkflowConfig = defineRepoKitConfig({
      ...SAMPLE_CONFIG,
      reviewApproval: {
        ...SAMPLE_CONFIG.reviewApproval!,
        ciVerification: {
          kind: "ruleset-workflow",
          trustedWorkflows: [
            { path: ".github/workflows/ci.yml", workflowId: 5001 },
            { path: ".github/workflows/ci.yml", workflowId: 5002 },
            { path: ".github/workflows/ci-alt.yml", workflowId: 5001 },
          ],
        },
      },
    });
    const baseInput = baseEligibilityInput();
    const sharedCheckRuns = [buildCheckRun(10, 90, "SKIPPED"), buildCheckRun(11, 91, "SUCCESS")];
    const differentIdOutcome = evaluateEligibility(dualWorkflowConfig, {
      ...baseInput,
      checkRuns: sharedCheckRuns,
      workflowRuns: [
        {
          ...baseInput.workflowRuns[0]!,
          id: 100,
          workflowId: 5002,
          checkSuiteId: 90,
          conclusion: "SKIPPED",
        },
        {
          ...baseInput.workflowRuns[0]!,
          id: 200,
          workflowId: 5001,
          checkSuiteId: 91,
          conclusion: "SUCCESS",
        },
      ],
    });
    assert.equal(differentIdOutcome.eligible, false);
    assert.match(differentIdOutcome.reasons.join("; "), /multiple workflow definitions/);

    const differentPathOutcome = evaluateEligibility(dualWorkflowConfig, {
      ...baseInput,
      checkRuns: sharedCheckRuns,
      workflowRuns: [
        {
          ...baseInput.workflowRuns[0]!,
          id: 100,
          path: ".github/workflows/ci-alt.yml",
          checkSuiteId: 90,
          conclusion: "SKIPPED",
        },
        {
          ...baseInput.workflowRuns[0]!,
          id: 200,
          path: ".github/workflows/ci.yml",
          checkSuiteId: 91,
          conclusion: "SUCCESS",
        },
      ],
    });
    assert.equal(differentPathOutcome.eligible, false);
    assert.match(differentPathOutcome.reasons.join("; "), /multiple workflow definitions/);
  });
});

describe("AI-exempt exact-branch promotion rules", () => {
  const buildPromotionConfig = (targetBranches: readonly BranchAdmissionRule[]) =>
    defineRepoKitConfig({
      ...SAMPLE_CONFIG,
      reviewApproval: { ...SAMPLE_CONFIG.reviewApproval!, targetBranches },
    });
  const buildPromotionInput = (overrides: Partial<EligibilityInput> = {}): EligibilityInput => {
    const base = baseEligibilityInput();
    return {
      ...base,
      baseRef: "main",
      headRefName: "dev",
      executorChange: { ...base.executorChange, baseRef: "main" },
      providerEvidence: {
        codex: {
          commentBody: `<!-- codex-review-state:v1 ${JSON.stringify({
            code_review: {
              commit_sha: "c".repeat(40),
              status: "completed",
              has_any_findings: true,
              has_unresolved_findings: true,
            },
          })} -->`,
        },
      },
      ...overrides,
    };
  };

  it("validates requireProviderReview flag constraints via defineRepoKitConfig", () => {
    const allowed = buildPromotionConfig([
      {
        base: "main",
        allowedHeads: { kind: "exact", branch: "dev" },
        requireProviderReview: false,
      },
    ]);
    assert.equal(allowed.reviewApproval?.targetBranches[0]?.requireProviderReview, false);
    assert.throws(
      () =>
        buildPromotionConfig([
          { base: "dev", allowedHeads: { kind: "non-protected" }, requireProviderReview: false },
        ]),
      /may only be false when allowedHeads\.kind is "exact"/,
    );
    assert.throws(
      () =>
        buildPromotionConfig([
          {
            base: "main",
            allowedHeads: { kind: "exact", branch: "dev" },
            requireProviderReview: "no" as unknown as boolean,
          },
        ]),
      /requireProviderReview must be a boolean/,
    );
  });

  it("skips provider review on exact-branch promotion while ignoring stale comments", () => {
    const config = buildPromotionConfig([
      {
        base: "main",
        allowedHeads: { kind: "exact", branch: "dev" },
        requireProviderReview: false,
      },
    ]);
    const outcome = evaluateEligibility(config, buildPromotionInput());
    assert.equal(outcome.eligible, true);
    assert.equal(outcome.selectedProvider, null);
    assert.equal(outcome.codexState, null);
    assert.deepEqual(outcome.reasons, []);
  });

  it("still fails closed on unresolved threads or missing non-bot replies in resolved AI threads", () => {
    const config = buildPromotionConfig([
      {
        base: "main",
        allowedHeads: { kind: "exact", branch: "dev" },
        requireProviderReview: false,
      },
    ]);
    const unresolvedOutcome = evaluateEligibility(
      config,
      buildPromotionInput({ unresolvedThreads: 1 }),
    );
    assert.equal(unresolvedOutcome.eligible, false);
    assert.match(unresolvedOutcome.reasons.join("; "), /unresolved review thread/);

    const missingReplyOutcome = evaluateEligibility(
      config,
      buildPromotionInput({
        reviewThreads: [
          {
            id: "PRRT_1",
            isResolved: true,
            resolvedBy: { __typename: "User", login: "operator" },
            comments: [
              {
                author: { __typename: "Bot", login: "chatgpt-codex-connector" },
                body: "finding",
                createdAt: "2026-12-27T00:00:00Z",
              },
            ],
          },
        ],
      }),
    );
    assert.equal(missingReplyOutcome.eligible, false);
    assert.match(missingReplyOutcome.reasons.join("; "), /missing a subsequent non-bot/);
  });

  it("fails closed when overlapping matching rules disagree on requireProviderReview", () => {
    const config = buildPromotionConfig([
      {
        base: "main",
        allowedHeads: { kind: "exact", branch: "dev" },
        requireProviderReview: false,
      },
      { base: "main", allowedHeads: { kind: "exact", branch: "dev" } },
    ]);
    const outcome = evaluateEligibility(config, buildPromotionInput());
    assert.equal(outcome.eligible, false);
    assert.ok(outcome.reasons.length > 0);
  });
});
