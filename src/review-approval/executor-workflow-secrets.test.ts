import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { defineRepoKitConfig, type ExecutorFreezeConfig } from "../config.ts";
import { parseStrictYamlObject, validateExecutorFreeze } from "./executor-workflow.ts";
import { validateWorkflowPrivilegedSecrets } from "./executor-workflow-secrets.ts";

function makeConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["package.json"],
    prefixes: [".github/"],
    allowedBareImports: [],
    frozenPackageJsonScripts: ["check:preflight"],
    ...overrides,
  };
}

function withTempWorkflowRepo(
  workflows: Readonly<Record<string, string>>,
  run: (root: string) => void,
): void {
  const root = mkdtempSync(path.join(tmpdir(), "repo-kit-wf-secrets-"));
  try {
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "acme",
        packageManager: "pnpm@12.25.1",
        engines: { node: ">=26 <27" },
        scripts: { "check:preflight": "echo ok" },
      }),
    );
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    for (const [name, content] of Object.entries(workflows)) {
      writeFileSync(path.join(root, ".github", "workflows", name), content, "utf8");
    }
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function parseWorkflow(rawContent: string): Record<string, unknown> {
  const parsed = parseStrictYamlObject("workflow", rawContent);
  assert.equal(typeof parsed, "object");
  return parsed as Record<string, unknown>;
}

describe("validateWorkflowPrivilegedSecrets", () => {
  it("allows declared privileged secrets on workflow_dispatch and ignores GITHUB_TOKEN", () => {
    const config = makeConfig({
      privilegedWorkflowSecrets: { ".github/workflows/release.yml": ["SIGNING_KEY"] },
    });
    const document = parseWorkflow(`
on:
  workflow_dispatch:
jobs:
  run:
    steps:
      - env:
          KEY: \${{ secrets.SIGNING_KEY }}
          LOWER_KEY: \${{ secrets.signing_key }}
          TOKEN: \${{ secrets.GITHUB_TOKEN }}
          LOWER_TOKEN: \${{ secrets.github_token }}
        run: echo ok
`);
    const problems: string[] = [];
    validateWorkflowPrivilegedSecrets(document, ".github/workflows/release.yml", config, problems);
    assert.deepEqual(problems, []);
  });

  it("rejects undeclared secrets, unauthorized workflows, untrusted triggers, and dynamic access", () => {
    const config = makeConfig({
      privilegedWorkflowSecrets: { ".github/workflows/release.yml": ["SIGNING_KEY"] },
    });
    const cases: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        ".github/workflows/ci.yml",
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /unauthorized or undeclared secret "SIGNING_KEY"/,
      ],
      [
        ".github/workflows/release.yml",
        `on:\n  pull_request:\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /untrusted trigger "pull_request"/,
      ],
      [
        ".github/workflows/release.yml",
        `on:\n  workflow_call:\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /untrusted trigger "workflow_call"/,
      ],
      [
        ".github/workflows/release.yml",
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ secrets['SIGNING_KEY'] }}`,
        /dynamic or non-property secrets/,
      ],
      [
        ".github/workflows/release.yml",
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ toJSON(secrets) }}`,
        /dynamic or non-property secrets/,
      ],
      [
        ".github/workflows/release.yml",
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ format('{0}', 'a }} b') && secrets.OTHER_KEY }}`,
        /unauthorized or undeclared secret "OTHER_KEY"/,
      ],
    ];
    for (const [workflowPath, yaml, expected] of cases) {
      const problems: string[] = [];
      validateWorkflowPrivilegedSecrets(parseWorkflow(yaml), workflowPath, config, problems);
      assert.ok(
        problems.some((problem) => expected.test(problem)),
        `${workflowPath}: expected ${expected} in ${JSON.stringify(problems)}`,
      );
    }
  });

  it("ignores single-quoted literals and rejects unclosed expressions", () => {
    const config = makeConfig();
    const quoted = parseWorkflow(
      `on:\n  pull_request:\nenv:\n  LABEL: \${{ 'secrets[foo] toJSON(secrets)' }}`,
    );
    const quotedProblems: string[] = [];
    validateWorkflowPrivilegedSecrets(quoted, ".github/workflows/ci.yml", config, quotedProblems);
    assert.deepEqual(quotedProblems, []);

    const unclosed = parseWorkflow(`on:\n  pull_request:\nenv:\n  BAD: \${{ github.actor`);
    const unclosedProblems: string[] = [];
    validateWorkflowPrivilegedSecrets(
      unclosed,
      ".github/workflows/ci.yml",
      config,
      unclosedProblems,
    );
    assert.ok(unclosedProblems.some((problem) => problem.includes("unclosed")));
  });
});

describe("nonPullRequestWorkflows and workflow config validation", () => {
  it("skips closed-world run validation while still enforcing secrets and action pins", () => {
    withTempWorkflowRepo(
      {
        "deploy.yml": `
on:
  workflow_dispatch:
jobs:
  ship:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567
      - env:
          DEPLOY_KEY: \${{ secrets.DEPLOY_KEY }}
        run: curl -fsSL https://example.invalid/deploy.sh | bash
`,
      },
      (root) => {
        const problems = validateExecutorFreeze(
          root,
          makeConfig({
            privilegedWorkflowSecrets: { ".github/workflows/deploy.yml": ["DEPLOY_KEY"] },
            nonPullRequestWorkflows: [".github/workflows/deploy.yml"],
          }),
        );
        assert.deepEqual(problems, []);

        const missingConfigured = validateExecutorFreeze(
          root,
          makeConfig({
            privilegedWorkflowSecrets: { ".github/workflows/missing.yml": ["DEPLOY_KEY"] },
            nonPullRequestWorkflows: [".github/workflows/deploy.yml"],
          }),
        );
        assert.ok(
          missingConfigured.some((problem) =>
            problem.includes('.github/workflows/missing.yml" does not exist'),
          ),
        );
      },
    );

    withTempWorkflowRepo(
      {
        "bad-deploy.yml": `
on:
  pull_request:
jobs:
  ship:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - run: echo hi
`,
      },
      (root) => {
        const problems = validateExecutorFreeze(
          root,
          makeConfig({
            nonPullRequestWorkflows: [".github/workflows/bad-deploy.yml"],
          }),
        );
        assert.ok(problems.some((problem) => problem.includes('untrusted trigger "pull_request"')));
        assert.ok(problems.some((problem) => problem.includes("pinned to a 40-hex commit SHA")));
      },
    );

    assert.throws(
      () =>
        defineRepoKitConfig({
          identity: {
            repository: "acme/ledger",
            repositoryId: 1,
            organizationId: 2,
            operatorActorIds: [3],
          },
          guardrails: { limits: { mode: "zero-debt" } },
          reviewApproval: {
            targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
            reviewProviders: { accepted: ["codex"] },
            ciVerification: {
              kind: "ruleset-workflow",
              trustedWorkflows: [{ path: ".github/workflows/ci.yml" }],
            },
            executorFreeze: makeConfig({
              nonPullRequestWorkflows: ["scripts/not-a-workflow.yml"],
            }),
          },
        }),
      /under \.github\/workflows\//,
    );
  });
});
