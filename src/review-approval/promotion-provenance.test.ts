import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defineRepoKitConfig, type BranchAdmissionRule, type RepoKitConfig } from "../config.ts";
import { evaluateEligibility, GITHUB_ACTIONS_APP_ID } from "./eligibility.ts";
import {
  evaluateBranchTarget,
  evaluateBranchTargetPolicy,
  evaluateLivePromotionProvenance,
  isValidPromotionBranchName,
} from "./promotion-provenance.ts";

const MAIN_TIP_SHA = "1111111111111111111111111111111111111111";
const DEV_TIP_SHA = "2222222222222222222222222222222222222222";
const PROMOTE_HEAD_SHA = "3333333333333333333333333333333333333333";
const SOURCE_TREE_SHA = "4444444444444444444444444444444444444444";
const OTHER_TREE_SHA = "5555555555555555555555555555555555555555";
const STALE_COMMIT_SHA = "6666666666666666666666666666666666666666";

function createPromotionConfig(
  targetBranches: readonly BranchAdmissionRule[] = [
    { base: "dev", allowedHeads: { kind: "non-protected" } },
    {
      base: "main",
      allowedHeads: {
        kind: "promotion",
        prefix: "release/promote-",
        sourceBranch: "dev",
      },
      requireProviderReview: false,
    },
  ],
): Readonly<RepoKitConfig> {
  return defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [42],
      app: {
        id: 77,
        slug: "sample-approver",
        botLogin: "sample-approver[bot]",
      },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: {
      workflowFile: ".github/workflows/approve.yml",
      controlBranch: "dev",
      targetBranches,
      reviewProviders: { accepted: ["codex"] },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 20 }],
      },
      executorFreeze: {
        mode: "directory-lock",
        exactFiles: ["package.json"],
        prefixes: [".github/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:verify"],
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

function createMockFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const pathname = new URL(rawUrl).pathname;
    const handler = routes[pathname];
    if (!handler) return jsonResponse({ message: `Not found: ${pathname}` }, 404);
    return handler();
  }) as typeof fetch;
}

function createBaseRoutes(overrides?: {
  readonly mainRef?: () => Response;
  readonly devRef?: () => Response;
  readonly headCommit?: () => Response;
  readonly sourceCommit?: () => Response;
}): Record<string, () => Response> {
  return {
    "/repos/acme/ledger/git/ref/heads/main":
      overrides?.mainRef ??
      (() =>
        jsonResponse({ ref: "refs/heads/main", object: { type: "commit", sha: MAIN_TIP_SHA } })),
    "/repos/acme/ledger/git/ref/heads/dev":
      overrides?.devRef ??
      (() => jsonResponse({ ref: "refs/heads/dev", object: { type: "commit", sha: DEV_TIP_SHA } })),
    [`/repos/acme/ledger/commits/${PROMOTE_HEAD_SHA}`]:
      overrides?.headCommit ??
      (() =>
        jsonResponse({
          sha: PROMOTE_HEAD_SHA,
          parents: [{ sha: MAIN_TIP_SHA }, { sha: DEV_TIP_SHA }],
          commit: {
            tree: { sha: SOURCE_TREE_SHA },
            verification: { verified: true },
          },
        })),
    [`/repos/acme/ledger/commits/${DEV_TIP_SHA}`]:
      overrides?.sourceCommit ??
      (() =>
        jsonResponse({
          sha: DEV_TIP_SHA,
          commit: {
            tree: { sha: SOURCE_TREE_SHA },
          },
        })),
  };
}

describe("promotion branch config and target policy", () => {
  it("validates promotion allowedHeads rules and requireProviderReview", () => {
    const config = createPromotionConfig();
    assert.equal(config.reviewApproval?.targetBranches[1]?.requireProviderReview, false);

    assert.throws(
      () =>
        createPromotionConfig([
          {
            base: "main",
            allowedHeads: { kind: "promotion", prefix: "release/promote-", sourceBranch: "main" },
          },
        ]),
      /sourceBranch must differ from base branch/,
    );
    assert.throws(
      () =>
        createPromotionConfig([
          {
            base: "main",
            allowedHeads: {
              kind: "promotion",
              prefix: "release/",
              sourceBranch: "release/dev",
            },
          },
        ]),
      /sourceBranch must not start with promotion prefix/,
    );
    assert.throws(
      () =>
        createPromotionConfig([
          {
            base: "main",
            allowedHeads: {
              kind: "promotion",
              prefix: "release/../promote-",
              sourceBranch: "dev",
            },
          },
        ]),
      /valid Git branch prefix/,
    );
    assert.throws(
      () =>
        createPromotionConfig([
          {
            base: "main",
            allowedHeads: {
              kind: "promotion",
              prefix: "release/promote-",
              sourceBranch: "dev",
            },
          },
          {
            base: "main",
            allowedHeads: {
              kind: "promotion",
              prefix: "release/",
              sourceBranch: "stable",
            },
          },
        ]),
      /overlapping promotion prefixes/,
    );
  });

  it("matches valid promotion branches and reserves prefix on non-protected rules", () => {
    const rules = createPromotionConfig().reviewApproval!.targetBranches;
    assert.equal(isValidPromotionBranchName("release/promote-0.2.0", "release/promote-"), true);
    assert.equal(isValidPromotionBranchName("release/promote-../x", "release/promote-"), false);
    assert.equal(isValidPromotionBranchName("release/promote-bad.lock", "release/promote-"), false);
    assert.deepEqual(evaluateBranchTarget("main", "release/promote-0.2.0", rules), []);

    const mainPolicy = evaluateBranchTargetPolicy("main", "release/promote-0.2.0", rules);
    assert.equal(mainPolicy.requireProviderReview, false);
    assert.deepEqual(mainPolicy.promotionRules, [
      { base: "main", prefix: "release/promote-", sourceBranch: "dev" },
    ]);

    const reservedOnDev = evaluateBranchTarget("dev", "release/promote-0.2.0", rules);
    assert.match(reservedOnDev[0] ?? "", /reserved promotion prefix/);
    assert.match(
      evaluateBranchTarget("main", "dev", rules)[0] ?? "",
      /promotion branch matching "release\/promote-<label>"/,
    );
  });

  it("fails closed in evaluateEligibility when promotionProvenance is omitted", () => {
    const config = createPromotionConfig();
    const outcome = evaluateEligibility(config, {
      mode: "approve",
      confirmedHead: PROMOTE_HEAD_SHA,
      pullRequestNumber: 12,
      state: "OPEN",
      draft: false,
      baseRef: "main",
      headRefName: "release/promote-0.2.0",
      headRepositoryFullName: "acme/ledger",
      headSha: PROMOTE_HEAD_SHA,
      requiredChecks: [{ context: "Foundation & Docs", integrationId: GITHUB_ACTIONS_APP_ID }],
      dismissStaleReviewsOnPush: true,
      executorChange: {
        policy: config.reviewApproval!.executorFreeze,
        admitExecutor: true,
        baseRef: "main",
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
      checkRuns: [
        {
          id: 1,
          name: "Foundation & Docs",
          appId: GITHUB_ACTIONS_APP_ID,
          checkSuiteId: 10,
          status: "COMPLETED",
          conclusion: "SUCCESS",
        },
      ],
      workflowRuns: [
        {
          id: 100,
          workflowId: 20,
          path: ".github/workflows/ci.yml",
          checkSuiteId: 10,
          event: "pull_request",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          headSha: PROMOTE_HEAD_SHA,
          pullRequestNumbers: [12],
        },
      ],
      providerEvidence: {},
      latestBaseChangeAt: null,
      unresolvedThreads: 0,
      reviewThreads: [],
    });
    assert.equal(outcome.eligible, false);
    assert.ok(outcome.reasons.some((reason) => reason.includes("two-parent merge provenance")));
  });
});

describe("evaluateLivePromotionProvenance", () => {
  const config = createPromotionConfig();
  const pullRequest = {
    baseRef: "main",
    headRefName: "release/promote-0.2.0",
    headSha: PROMOTE_HEAD_SHA,
  };

  it("verifies signed two-parent tree-identical merge commit and skips non-promotion PRs", async () => {
    const skipped = await evaluateLivePromotionProvenance(
      config,
      { baseRef: "dev", headRefName: "feat/sample", headSha: PROMOTE_HEAD_SHA },
      { token: "tok", fetchImpl: createMockFetch({}) },
    );
    assert.equal(skipped, undefined);

    const verified = await evaluateLivePromotionProvenance(config, pullRequest, {
      token: "tok",
      fetchImpl: createMockFetch(createBaseRoutes()),
    });
    assert.deepEqual(verified, { verified: true, reasons: [] });

    const alternativeConfig: Readonly<RepoKitConfig> = {
      ...config,
      reviewApproval: {
        ...config.reviewApproval!,
        targetBranches: [
          {
            base: "main",
            allowedHeads: { kind: "promotion", prefix: "release/promote-", sourceBranch: "stable" },
          },
          {
            base: "main",
            allowedHeads: { kind: "promotion", prefix: "release/promote-", sourceBranch: "dev" },
          },
        ],
      },
    };
    const alternativeVerified = await evaluateLivePromotionProvenance(
      alternativeConfig,
      pullRequest,
      {
        token: "tok",
        fetchImpl: createMockFetch({
          ...createBaseRoutes(),
          "/repos/acme/ledger/git/ref/heads/stable": () =>
            jsonResponse({
              ref: "refs/heads/stable",
              object: { type: "commit", sha: STALE_COMMIT_SHA },
            }),
        }),
      },
    );
    assert.deepEqual(alternativeVerified, { verified: true, reasons: [] });
  });

  it("rejects single-parent, swapped-parent, stale-tip, unsigned, and mismatched-tree commits", async () => {
    const cases: Array<{
      readonly label: string;
      readonly routes: Record<string, () => Response>;
      readonly pattern: RegExp;
    }> = [
      {
        label: "single-parent commit",
        routes: createBaseRoutes({
          headCommit: () =>
            jsonResponse({
              sha: PROMOTE_HEAD_SHA,
              parents: [{ sha: MAIN_TIP_SHA }],
              commit: { tree: { sha: SOURCE_TREE_SHA }, verification: { verified: true } },
            }),
        }),
        pattern: /two-parent merge/,
      },
      {
        label: "swapped parents",
        routes: createBaseRoutes({
          headCommit: () =>
            jsonResponse({
              sha: PROMOTE_HEAD_SHA,
              parents: [{ sha: DEV_TIP_SHA }, { sha: MAIN_TIP_SHA }],
              commit: { tree: { sha: SOURCE_TREE_SHA }, verification: { verified: true } },
            }),
        }),
        pattern: /two-parent merge/,
      },
      {
        label: "stale source tip",
        routes: createBaseRoutes({
          headCommit: () =>
            jsonResponse({
              sha: PROMOTE_HEAD_SHA,
              parents: [{ sha: MAIN_TIP_SHA }, { sha: STALE_COMMIT_SHA }],
              commit: { tree: { sha: SOURCE_TREE_SHA }, verification: { verified: true } },
            }),
        }),
        pattern: /two-parent merge/,
      },
      {
        label: "unsigned merge commit",
        routes: createBaseRoutes({
          headCommit: () =>
            jsonResponse({
              sha: PROMOTE_HEAD_SHA,
              parents: [{ sha: MAIN_TIP_SHA }, { sha: DEV_TIP_SHA }],
              commit: { tree: { sha: SOURCE_TREE_SHA }, verification: { verified: false } },
            }),
        }),
        pattern: /verified signature/,
      },
      {
        label: "mismatched tree SHA",
        routes: createBaseRoutes({
          headCommit: () =>
            jsonResponse({
              sha: PROMOTE_HEAD_SHA,
              parents: [{ sha: MAIN_TIP_SHA }, { sha: DEV_TIP_SHA }],
              commit: { tree: { sha: OTHER_TREE_SHA }, verification: { verified: true } },
            }),
        }),
        pattern: /tree .* must match/,
      },
      {
        label: "prefix-match array ref response",
        routes: createBaseRoutes({
          devRef: () =>
            jsonResponse([
              { ref: "refs/heads/dev-extra", object: { type: "commit", sha: DEV_TIP_SHA } },
            ]),
        }),
        pattern: /did not resolve to an exact commit object/,
      },
      {
        label: "missing branch ref",
        routes: createBaseRoutes({
          mainRef: () => jsonResponse({ message: "Not Found" }, 404),
        }),
        pattern: /HTTP 404/,
      },
    ];

    for (const testCase of cases) {
      const result = await evaluateLivePromotionProvenance(config, pullRequest, {
        token: "tok",
        fetchImpl: createMockFetch(testCase.routes),
      });
      assert.equal(result?.verified, false, testCase.label);
      assert.ok(
        result?.reasons.some((reason) => testCase.pattern.test(reason)),
        `${testCase.label}: unexpected reasons ${JSON.stringify(result?.reasons)}`,
      );
    }
  });
});
