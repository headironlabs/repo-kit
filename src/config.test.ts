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
  assert.equal(defaulted.guardrails.limits.warnFileLines, undefined);
  assert.equal(defaulted.guardrails.limits.warnFunctionLines, undefined);

  const withSoftLimits = defineRepoKitConfig({
    ...raw,
    guardrails: {
      ...raw.guardrails,
      limits: { mode: "zero-debt", warnFileLines: 499, warnFunctionLines: 149 },
    },
  });
  assert.equal(withSoftLimits.guardrails.limits.warnFileLines, 499);
  assert.equal(withSoftLimits.guardrails.limits.warnFunctionLines, 149);
});

test("defineRepoKitConfig validates warnFileLines and warnFunctionLines", () => {
  const cfg = baseConfig();
  for (const invalid of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 500, 501]) {
    assert.throws(
      () =>
        defineRepoKitConfig({
          ...cfg,
          guardrails: {
            ...cfg.guardrails,
            limits: { mode: "zero-debt", warnFileLines: invalid },
          },
        }),
      /warnFileLines/,
    );
  }
  for (const invalid of [0, -1, 2.2, Number.NaN, Number.POSITIVE_INFINITY, 150, 151]) {
    assert.throws(
      () =>
        defineRepoKitConfig({
          ...cfg,
          guardrails: {
            ...cfg.guardrails,
            limits: { mode: "zero-debt", warnFunctionLines: invalid },
          },
        }),
      /warnFunctionLines/,
    );
  }
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          limits: { mode: "zero-debt", maxFileLines: 800, warnFileLines: 800 },
        },
      }),
    /strictly less than maxFileLines \(800\)/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...cfg,
        guardrails: {
          ...cfg.guardrails,
          limits: { mode: "zero-debt", maxFunctionLines: 220, warnFunctionLines: 220 },
        },
      }),
    /strictly less than maxFunctionLines \(220\)/,
  );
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

test("defineRepoKitConfig validates SQL, OpenAPI action/exemption, and naming allowlist constraints", () => {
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
});

test("defineRepoKitConfig validates reviewApproval branch, CI verification, and executor freeze paths", () => {
  const cfg = baseConfig();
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
            kind: "ruleset-workflow";
            trustedWorkflows: ReadonlyArray<{ path: string }>;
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
});

test("defineRepoKitConfig validates OpenAPI specGlobs patterns and limits", () => {
  const cfg = baseConfig();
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

test("defineRepoKitConfig enforces strict normalization, cross-products, and clones before validation", () => {
  const baseReview = {
    targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" as const } }],
    reviewProviders: { accepted: ["codex" as const] },
    ciVerification: {
      kind: "ruleset-workflow" as const,
      trustedWorkflows: [{ path: ".github/workflows/ci.yml" }],
    },
    executorFreeze: {
      mode: "directory-lock" as const,
      exactFiles: ["pnpm-lock.yaml"],
      prefixes: [".github"],
      allowedBareImports: ["yaml"],
      frozenPackageJsonScripts: ["check:preflight"],
    },
  };
  const valid = defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [3003],
      app: { id: 4004, slug: "gatekeeper", displayName: "Gatekeeper", botLogin: "gatekeeper[bot]" },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: baseReview,
  });
  assert.deepEqual(valid.reviewApproval?.executorFreeze.prefixes, [".github/"]);

  assert.throws(
    () =>
      defineRepoKitConfig({
        ...valid,
        reviewApproval: {
          ...baseReview,
          executorFreeze: { ...baseReview.executorFreeze, prefixes: ["./tools/"] },
        },
      }),
    /normalized relative POSIX/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...valid,
        reviewApproval: {
          ...baseReview,
          executorFreeze: {
            ...baseReview.executorFreeze,
            mode: "entrypoint-closure",
            allowedRootFiles: ["README.md"],
          },
        },
      }),
    /entrypoint-closure/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        ...valid,
        reviewApproval: {
          ...baseReview,
          executorFreeze: { ...baseReview.executorFreeze, allowedBareImports: [""] },
        },
      }),
    /invalid package name/,
  );
});

test("defineRepoKitConfig validates executorFreeze.entrypointSeeds paths and duplicates", () => {
  const cfg = baseConfig();
  const valid = defineRepoKitConfig({
    ...cfg,
    reviewApproval: {
      ...cfg.reviewApproval!,
      executorFreeze: {
        ...cfg.reviewApproval!.executorFreeze,
        entrypointSeeds: ["scripts/entry.ts", "tools/check.mjs"],
      },
    },
  });
  assert.deepEqual(valid.reviewApproval?.executorFreeze.entrypointSeeds, [
    "scripts/entry.ts",
    "tools/check.mjs",
  ]);
  assert.equal(Object.isFrozen(valid.reviewApproval?.executorFreeze.entrypointSeeds), true);

  for (const invalidSeeds of [
    [""],
    [" "],
    ["/abs/entry.ts"],
    ["../outside.ts"],
    ["tools/../entry.ts"],
    ["tools\\entry.ts"],
    ["tools/entry.ts\n"],
    ["tools/entry.ts", "tools/entry.ts"],
    ["tools/Entry.ts", "tools/entry.ts"],
  ]) {
    assert.throws(
      () =>
        defineRepoKitConfig({
          ...cfg,
          reviewApproval: {
            ...cfg.reviewApproval!,
            executorFreeze: {
              ...cfg.reviewApproval!.executorFreeze,
              entrypointSeeds: invalidSeeds,
            },
          },
        }),
      /entrypointSeeds/,
      `expected rejection for entrypointSeeds: ${JSON.stringify(invalidSeeds)}`,
    );
  }

  for (const [label, freezeOverrides] of [
    [
      "entrypointSeeds overlap",
      {
        entrypointSeeds: ["tools/check.ts"],
        entrypointPolicy: {
          "tools/check.ts": { kind: "reviewed-check" as const, reason: "Reviewed check" },
        },
      },
    ],
    [
      "entrypointSeeds case-folded overlap",
      {
        entrypointSeeds: ["Tools/Check.ts"],
        entrypointPolicy: {
          "tools/check.ts": { kind: "reviewed-check" as const, reason: "Reviewed check" },
        },
      },
    ],
    [
      "exactFiles overlap",
      {
        exactFiles: ["pnpm-lock.yaml", "tools/check.ts"],
        entrypointPolicy: {
          "tools/check.ts": { kind: "reviewed-check" as const, reason: "Reviewed check" },
        },
      },
    ],
    [
      "exactFiles case-folded overlap",
      {
        exactFiles: ["pnpm-lock.yaml", "Tools/Check.ts"],
        entrypointPolicy: {
          "tools/check.ts": { kind: "reviewed-check" as const, reason: "Reviewed check" },
        },
      },
    ],
  ] as const) {
    assert.throws(
      () =>
        defineRepoKitConfig({
          ...cfg,
          reviewApproval: {
            ...cfg.reviewApproval!,
            executorFreeze: {
              ...cfg.reviewApproval!.executorFreeze,
              ...freezeOverrides,
            },
          },
        }),
      /reviewed-check entrypointPolicy/,
      `expected conflict rejection for ${label}`,
    );
  }
});
