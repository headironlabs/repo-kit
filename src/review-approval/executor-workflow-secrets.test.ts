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

describe("secret propagation, trigger allowlist, and action cache isolation", () => {
  it("blocks secrets: inherit, merge_group, workflow_run, bare push, and hyphenated secret bypasses", () => {
    const config = makeConfig({
      privilegedWorkflowSecrets: { ".github/workflows/release.yml": ["SIGNING_KEY"] },
    });
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      [
        `on:\n  workflow_dispatch:\njobs:\n  call:\n    uses: org/repo/.github/workflows/sub.yml@main\n    secrets: inherit`,
        /must not use "secrets: inherit"/,
      ],
      [
        `on:\n  merge_group:\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /untrusted trigger "merge_group"/,
      ],
      [
        `on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /untrusted trigger "workflow_run"/,
      ],
      [
        `on: push\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /must restrict "push" triggers to explicit branch names/,
      ],
      [
        `on:\n  push:\n    branches: ["release/*"]\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /exact non-glob branch names/,
      ],
      [
        `on:\n  push:\n    branches: ["!main"]\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /exact non-glob branch names/,
      ],
      [
        `on:\n  Push:\n    branches: [dev]\n  push: null\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`,
        /duplicate "on" trigger key/,
      ],
      [
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ secrets.GITHUB_TOKEN-extra }}`,
        /unauthorized or undeclared secret "GITHUB_TOKEN-EXTRA"/,
      ],
      [
        `on:\n  workflow_dispatch:\nenv:\n  K: \${{ secrets.SIGNING_KEY-extra }}`,
        /unauthorized or undeclared secret "SIGNING_KEY-EXTRA"/,
      ],
    ];
    for (const [yaml, pattern] of cases) {
      const problems: string[] = [];
      validateWorkflowPrivilegedSecrets(
        parseWorkflow(yaml),
        ".github/workflows/release.yml",
        config,
        problems,
      );
      assert.ok(
        problems.some((problem) => pattern.test(problem)),
        `expected ${pattern} in ${JSON.stringify(problems)}`,
      );
    }

    const okStepName: string[] = [];
    validateWorkflowPrivilegedSecrets(
      parseWorkflow(`on:\n  pull_request:\nenv:\n  OK: \${{ steps.check-secrets.outputs.ok }}`),
      ".github/workflows/ci.yml",
      config,
      okStepName,
    );
    assert.deepEqual(okStepName, []);

    const scopedPush: string[] = [];
    validateWorkflowPrivilegedSecrets(
      parseWorkflow(`on:\n  push:\n    branches: [dev]\nenv:\n  K: \${{ secrets.SIGNING_KEY }}`),
      ".github/workflows/release.yml",
      config,
      scopedPush,
    );
    assert.deepEqual(scopedPush, []);
  });

  it("blocks calling a nonPullRequestWorkflow even when sorted before its caller", () => {
    withTempWorkflowRepo(
      {
        "a-deploy.yml": `
on:
  workflow_dispatch:
jobs:
  ship:
    runs-on: ubuntu-24.04
    steps:
      - run: echo deploy
`,
        "z-caller.yml": `
on:
  pull_request:
jobs:
  call:
    uses: ./.github/workflows/a-deploy.yml
`,
      },
      (root) => {
        const problems = validateExecutorFreeze(
          root,
          makeConfig({ nonPullRequestWorkflows: [".github/workflows/a-deploy.yml"] }),
        );
        assert.ok(
          problems.some((problem) =>
            problem.includes("must not be invoked as a local reusable workflow"),
          ),
        );
      },
    );
  });

  it("isolates composite action scan cache across non-PR and PR workflows", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-action-cache-"));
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
      mkdirSync(path.join(root, ".github", "actions", "shared"), { recursive: true });
      writeFileSync(
        path.join(root, ".github", "actions", "shared", "action.yml"),
        `name: shared\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: curl https://example.invalid\n`,
      );
      writeFileSync(
        path.join(root, ".github", "workflows", "a-non-pr.yml"),
        `on:\n  workflow_dispatch:\njobs:\n  d:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: ./.github/actions/shared\n`,
      );
      writeFileSync(
        path.join(root, ".github", "workflows", "z-pr.yml"),
        `on:\n  pull_request:\njobs:\n  c:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: ./.github/actions/shared\n`,
      );
      const problems = validateExecutorFreeze(
        root,
        makeConfig({ nonPullRequestWorkflows: [".github/workflows/a-non-pr.yml"] }),
      );
      assert.ok(problems.some((problem) => problem.includes('non-allowlisted command "curl"')));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
