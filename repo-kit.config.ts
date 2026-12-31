import { defineRepoKitConfig } from "./src/config.ts";

export default defineRepoKitConfig({
  identity: {
    repository: "headironlabs/repo-kit",
    repositoryId: 1511903853,
    organizationId: 373670002,
    operatorActorIds: [19648989],
    app: {
      id: 6397524,
      slug: "wardiron",
      displayName: "Wardiron",
      botLogin: "wardiron[bot]",
      clientIdEnv: "WARDIRON_CLIENT_ID",
      privateKeyEnv: "WARDIRON_PRIVATE_KEY",
    },
  },
  guardrails: {
    limits: {
      mode: "zero-debt",
      warnFileLines: 500,
      maxFileLines: 800,
      warnFunctionLines: 150,
      maxFunctionLines: 220,
      includeTestsInFileSize: false,
    },
    naming: {
      bannedTokens: ["admin", "auth", "db"],
    },
  },
  reviewApproval: {
    workflowFile: ".github/workflows/review-approval.yml",
    controlBranch: "dev",
    environment: "dev-admission",
    targetBranches: [
      {
        base: "dev",
        allowedHeads: {
          kind: "non-protected",
          forbiddenPrefixes: ["release/promote-"],
        },
      },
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
    reviewProviders: {
      accepted: ["cubic", "codex"],
      enforceSecurityReviewWhenPresent: true,
    },
    ciVerification: {
      kind: "ruleset-workflow",
      trustedWorkflows: [
        {
          path: ".github/workflows/ci.yml",
          workflowId: 468592284,
        },
      ],
    },
    executorFreeze: {
      mode: "directory-lock",
      allowedSubdirectoryRoots: [],
      exactFiles: [
        ".markdownlint.jsonc",
        ".prettierignore",
        ".prettierrc.json",
        ".tool-versions",
        "cubic.yaml",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "repo-kit.config.ts",
        "tsconfig.build.json",
        "tsconfig.json",
      ],
      prefixes: [".github/", "scripts/", "src/"],
      allowedBareImports: ["typescript", "yaml"],
      frozenPackageJsonScripts: [
        "build",
        "check:node",
        "check:typecheck",
        "check:build",
        "test",
        "check:secrets",
        "check:workflows",
        "check:shell",
        "check:links",
        "check:security",
        "check:format",
        "check:docs",
        "check:guardrails",
        "check:executor-freeze",
        "check:preflight",
      ],
      nonPullRequestWorkflows: [
        ".github/workflows/release.yml",
        ".github/workflows/review-approval.yml",
      ],
      privilegedWorkflowSecrets: {
        ".github/workflows/review-approval.yml": ["WARDIRON_PRIVATE_KEY"],
      },
    },
  },
});
