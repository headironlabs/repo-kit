import assert from "node:assert/strict";
import test from "node:test";
import { defineRepoKitConfig, type RepoKitConfig } from "./config.ts";

function baseConfig(): RepoKitConfig {
  return {
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [3003],
      app: {
        id: 4004,
        slug: "gatekeeper",
        botLogin: "gatekeeper[bot]",
        clientIdEnv: "GATEKEEPER_CLIENT_ID",
        privateKeyEnv: "GATEKEEPER_PRIVATE_KEY",
      },
    },
    guardrails: {
      limits: {
        mode: "zero-debt",
        maxFileLines: 500,
        maxFunctionLines: 150,
        includeTestsInFileSize: true,
      },
      naming: {
        bannedTokens: ["admin", "auth", "db"],
        allowlist: [
          {
            pathPrefix: "packages/compat",
            identifier: "legacyEntry",
            reason: "Published external contract",
          },
        ],
      },
      sql: {
        allowedSchemas: ["identity", "ledger"],
        runtimeGrantees: ["ledger_app"],
      },
      openapi: {
        specGlobs: ["openapi/**/*.yaml"],
        requiredPathPrefixes: ["/api/v1/"],
      },
    },
    reviewApproval: {
      targetBranches: [
        { base: "dev", allowedHeads: { kind: "non-protected" } },
        { base: "main", allowedHeads: { kind: "exact", branch: "dev" } },
      ],
      reviewProviders: {
        accepted: ["cubic", "codex"],
        enforceSecurityReviewWhenPresent: true,
      },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 5005 }],
      },
      executorFreeze: {
        mode: "directory-lock",
        exactFiles: ["pnpm-lock.yaml", "repo-kit.config.ts"],
        prefixes: [".github/"],
        allowedBareImports: ["@headironlabs/repo-kit"],
        frozenPackageJsonScripts: ["check:executor-freeze"],
      },
    },
  };
}

test("defineRepoKitConfig validates, populates defaults, and deeply freezes a valid configuration", () => {
  const raw = baseConfig();
  const frozen = defineRepoKitConfig(raw);
  assert.equal(frozen.identity.repository, "acme/ledger");
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.identity), true);
  assert.equal(Object.isFrozen(frozen.reviewApproval?.targetBranches), true);
  assert.equal(Object.isFrozen(frozen.reviewApproval?.targetBranches[0]), true);
  assert.equal(Object.isFrozen(frozen.reviewApproval?.targetBranches[0]?.allowedHeads), true);

  const defaulted = defineRepoKitConfig({
    ...raw,
    guardrails: {
      ...raw.guardrails,
      limits: { mode: "zero-debt" },
    },
  });
  assert.equal(defaulted.guardrails.limits.maxFileLines, 500);
  assert.equal(defaulted.guardrails.limits.maxFunctionLines, 150);
});

test("defineRepoKitConfig rejects invalid repository, actor, and cross-product limit configs", () => {
  const badRepo = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...badRepo,
        identity: {
          ...badRepo.identity,
          repository: "../escape" as `${string}/${string}`,
        },
      }),
    /identity\.repository/,
  );

  const dupActor = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...dupActor,
        identity: { ...dupActor.identity, operatorActorIds: [3003, 3003] },
      }),
    /duplicate operatorActorId/,
  );

  const zeroDebtWithBaseline = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...zeroDebtWithBaseline,
        guardrails: {
          ...zeroDebtWithBaseline.guardrails,
          limits: {
            mode: "zero-debt",
            fileSizeBaselinePath: "tools/baseline.json",
          },
        },
      }),
    /zero-debt mode must not configure baseline paths/,
  );

  const ratchetWithoutBaseline = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...ratchetWithoutBaseline,
        guardrails: {
          ...ratchetWithoutBaseline.guardrails,
          limits: { mode: "ratchet" },
        },
      }),
    /ratchet mode requires at least one baseline path/,
  );

  const ratchetWithTraversal = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...ratchetWithTraversal,
        guardrails: {
          ...ratchetWithTraversal.guardrails,
          limits: { mode: "ratchet", fileSizeBaselinePath: "../baseline.json" },
        },
      }),
    /without parent traversal/,
  );
});

test("defineRepoKitConfig validates SQL, OpenAPI, and reviewApproval constraints", () => {
  const cfg = baseConfig();
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          sql: {
            allowedSchemas: ["BAD-SCHEMA"],
            runtimeGrantees: ["ledger_app"],
          },
        },
      }),
    /invalid SQL schema name/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: ["api.yaml"],
            requiredPathPrefixes: ["api/v1"],
          },
        },
      }),
    /must start with \//,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: ["api.yaml"],
            requiredPathPrefixes: ["/api/v1"],
            extraBannedActionSegments: ["Delete"],
          },
        },
      }),
    /lowercase kebab-case/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: ["api.yaml"],
            requiredPathPrefixes: ["/api/v1"],
            frozenCompatExemptions: { pathPrefixes: ["api/v0"] },
          },
        },
      }),
    /must start with \//,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: ["api.yaml"],
            requiredPathPrefixes: ["/api/v1"],
            frozenCompatExemptions: { pathPrefixes: "/" as unknown as readonly string[] },
          },
        },
      }),
    /must be an array/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          naming: {
            allowlist: [{ pathPrefix: "src", identifier: "x", reason: "  " }],
          },
        },
      }),
    /reason must be non-empty/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          naming: {
            allowlist: [{ pathPrefix: "C:\\outside\\file", identifier: "x", reason: "test" }],
          },
        },
      }),
    /without parent traversal/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          targetBranches: [],
        },
      }),
    /targetBranches must be non-empty/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          targetBranches: [
            {
              base: "dev",
              allowedHeads: { kind: "unknown" } as unknown as {
                kind: "non-protected";
              },
            },
          ],
        },
      }),
    /unsupported allowedHeads\.kind/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          ciVerification: { kind: "unknown" } as unknown as {
            kind: "native-receipt";
            unifiedWorkflow: string;
            jobNamePrefix: string;
            receiptMarker: string;
          },
        },
      }),
    /unsupported ciVerification\.kind/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          executorFreeze: {
            ...cfg.reviewApproval!.executorFreeze,
            exactFiles: ["../outside.ts"],
          },
        },
      }),
    /without parent traversal/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          executorFreeze: {
            ...cfg.reviewApproval!.executorFreeze,
            prefixes: ["../escape/"],
          },
        },
      }),
    /without parent traversal/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        reviewApproval: {
          ...cfg.reviewApproval!,
          executorFreeze: {
            ...cfg.reviewApproval!.executorFreeze,
            frozenWorkspaceManifests: ["packages/../../secret.toml"],
          },
        },
      }),
    /without parent traversal/,
  );
  const validGlobs = defineRepoKitConfig({
    ...cfg,
    guardrails: {
      ...cfg.guardrails,
      openapi: {
        specGlobs: ["api/openapi*.{json,yaml,yml}", "api/openapi-[ab].json"],
        requiredPathPrefixes: ["/api/v1"],
        sameOriginDownloadPathPatterns: ["**/payroll-csv"],
      },
    },
  });
  assert.deepEqual(validGlobs.guardrails.openapi?.specGlobs, [
    "api/openapi*.{json,yaml,yml}",
    "api/openapi-[ab].json",
  ]);
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: ["/api/*a*a*a*x"],
            requiredPathPrefixes: ["/api/v1"],
          },
        },
      }),
    /too many wildcards/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: [`api/${"a".repeat(256)}.json`],
            requiredPathPrefixes: ["/api/v1"],
          },
        },
      }),
    /exceeds max length 256/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          openapi: {
            specGlobs: Array.from({ length: 65 }, (_, i) => `api/spec-${i}.json`),
            requiredPathPrefixes: ["/api/v1"],
          },
        },
      }),
    /exceeds max count 64/,
  );
});

test("defineRepoKitConfig validates displayName and extended directory-lock fields", () => {
  const config = defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [3003],
      app: {
        id: 4004,
        slug: "gatekeeper",
        displayName: "Gatekeeper",
        botLogin: "gatekeeper[bot]",
      },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: {
      targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
      reviewProviders: { accepted: ["codex"] },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml" }],
      },
      executorFreeze: {
        mode: "directory-lock",
        exactFiles: ["pnpm-lock.yaml"],
        prefixes: [".github/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:preflight"],
        allowedRootFiles: ["README.md", "package.json"],
        allowedSubdirectoryRoots: ["src", "docs"],
        allowedDocsExtensions: [".md", ".svg"],
      },
    },
  });
  assert.equal(config.identity.app?.displayName, "Gatekeeper");
  assert.deepEqual(config.reviewApproval?.executorFreeze.allowedDocsExtensions, [".md", ".svg"]);

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: {
          repository: "acme/ledger",
          repositoryId: 1001,
          organizationId: 2002,
          operatorActorIds: [3003],
          app: {
            id: 4004,
            slug: "gatekeeper",
            displayName: "Bad\nName",
            botLogin: "gatekeeper[bot]",
          },
        },
        guardrails: { limits: { mode: "zero-debt" } },
      }),
    /control characters/,
  );

  assert.throws(
    () =>
      defineRepoKitConfig({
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
            trustedWorkflows: [{ path: ".github/workflows/ci.yml" }],
          },
          executorFreeze: {
            mode: "directory-lock",
            exactFiles: ["pnpm-lock.yaml"],
            prefixes: [".github/"],
            allowedBareImports: [],
            frozenPackageJsonScripts: ["check:preflight"],
            allowedDocsExtensions: ["md"],
          },
        },
      }),
    /start with '\.'/,
  );
});
