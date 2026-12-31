import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateExecutorFreeze } from "./executor-workflow.ts";
import {
  evaluateWorkflowSecurityPolicy,
  validateConfiguredWorkflowInventory,
} from "./executor-workflow-secrets.ts";

const BASE_CONFIG: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["repo-kit.config.ts"],
  prefixes: [".github/", "src/"],
  allowedBareImports: ["typescript", "yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
  nonPullRequestWorkflows: [".github/workflows/release.yml", ".github/workflows/admission.yml"],
  privilegedWorkflowSecrets: {
    ".github/workflows/admission.yml": ["BOT_PRIVATE_KEY"],
  },
};

function scan(
  document: Record<string, unknown>,
  relativePath: string,
  callerLabel?: string,
  config: ExecutorFreezeConfig = BASE_CONFIG,
): { readonly isNonPullRequest: boolean; readonly problems: string[] } {
  const problems: string[] = [];
  const isNonPullRequest = evaluateWorkflowSecurityPolicy(
    document,
    relativePath,
    callerLabel,
    config,
    `Workflow "${relativePath}"`,
    problems,
  );
  return { isNonPullRequest, problems };
}

describe("executor-workflow-secrets", () => {
  it("accepts environment-bound declared secrets and rejects missing environments", () => {
    const validDoc = {
      on: { workflow_dispatch: {} },
      jobs: {
        verify: { steps: [{ env: { TOKEN: "${{ github.token }}" }, run: "echo ok" }] },
        approve: {
          environment: "dev-admission",
          steps: [{ env: { KEY: "${{ secrets.BOT_PRIVATE_KEY }}" }, run: "echo ok" }],
        },
      },
    };
    const valid = scan(validDoc, ".github/workflows/admission.yml");
    assert.equal(valid.isNonPullRequest, true);
    assert.deepEqual(valid.problems, []);

    const objectEnv = {
      on: { workflow_dispatch: {} },
      jobs: {
        approve: {
          environment: { name: "production", url: "https://example.invalid" },
          steps: [{ env: { KEY: "${{ secrets.BOT_PRIVATE_KEY }}" }, run: "echo ok" }],
        },
      },
    };
    assert.deepEqual(scan(objectEnv, ".github/workflows/admission.yml").problems, []);

    const missingEnv = {
      on: { workflow_dispatch: {} },
      jobs: {
        approve: {
          steps: [{ env: { KEY: "${{ secrets.BOT_PRIVATE_KEY }}" }, run: "echo ok" }],
        },
      },
    };
    assert.match(
      scan(missingEnv, ".github/workflows/admission.yml").problems.join("\n"),
      /without a static GitHub environment/,
    );

    const dynamicEnv = {
      on: { workflow_dispatch: {} },
      jobs: {
        approve: {
          environment: "${{ inputs.target_env }}",
          steps: [{ env: { KEY: "${{ secrets.BOT_PRIVATE_KEY }}" }, run: "echo ok" }],
        },
      },
    };
    assert.match(
      scan(dynamicEnv, ".github/workflows/admission.yml").problems.join("\n"),
      /without a static GitHub environment/,
    );
  });

  it("rejects top-level secrets, undeclared secrets, inherit, dynamic lookup, and untrusted triggers", () => {
    const topLevelSecret = {
      on: { workflow_dispatch: {} },
      env: { KEY: "${{ secrets.BOT_PRIVATE_KEY }}" },
      jobs: { approve: { environment: "dev-admission", steps: [{ run: "echo ok" }] } },
    };
    assert.match(
      scan(topLevelSecret, ".github/workflows/admission.yml").problems.join("\n"),
      /outside a job with a static GitHub environment/,
    );

    const undeclared = {
      on: { workflow_dispatch: {} },
      jobs: {
        approve: {
          environment: "dev-admission",
          steps: [{ env: { KEY: "${{ secrets.EXTRA_KEY }}" }, run: "echo ok" }],
        },
      },
    };
    assert.match(
      scan(undeclared, ".github/workflows/admission.yml").problems.join("\n"),
      /undeclared secret "EXTRA_KEY"/,
    );

    const inherited = {
      on: { workflow_dispatch: {} },
      jobs: { call: { uses: "./.github/workflows/other.yml", secrets: "inherit" } },
    };
    assert.match(
      scan(inherited, ".github/workflows/admission.yml").problems.join("\n"),
      /secrets: inherit/,
    );

    const dynamicLookup = {
      on: { workflow_dispatch: {} },
      jobs: {
        approve: {
          environment: "dev-admission",
          steps: [{ env: { KEY: "${{ secrets[inputs.name] }}" }, run: "echo ok" }],
        },
      },
    };
    assert.match(
      scan(dynamicLookup, ".github/workflows/admission.yml").problems.join("\n"),
      /dynamic or non-property secrets expression/,
    );

    const prWithDispatch = { on: { pull_request: {}, workflow_dispatch: {} }, jobs: {} };
    assert.match(
      scan(prWithDispatch, ".github/workflows/ci.yml").problems.join("\n"),
      /nonPullRequestWorkflows/,
    );

    const badPush = {
      on: { push: { branches: ["release-*"], tags: ["v*"] } },
      jobs: {},
    };
    const pushProblems = scan(badPush, ".github/workflows/release.yml").problems.join("\n");
    assert.match(pushProblems, /must not use "tags"/);
    assert.match(pushProblems, /exact non-glob branch names/);
  });

  it("validates configured workflow inventory for missing and case-colliding entries", () => {
    const problems: string[] = [];
    validateConfiguredWorkflowInventory(
      new Set([".github/workflows/release.yml", ".github/workflows/Release.yml"]),
      BASE_CONFIG,
      problems,
    );
    assert.match(problems.join("\n"), /case-colliding/);
    assert.match(problems.join("\n"), /admission\.yml.*does not exist/);
  });
});

describe("executor-workflow-secrets sort-order independence", () => {
  it("validates reusable and non-PR workflow calls independently of filename sort order", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-wf-order-")));
    try {
      mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
      mkdirSync(path.join(root, "tools"), { recursive: true });
      writeFileSync(path.join(root, "tools/noop.ts"), "export const ok = true;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/noop.ts" },
        }),
        "utf8",
      );
      writeFileSync(
        path.join(root, ".github/workflows/a-reusable.yml"),
        "name: Reusable\non: workflow_call\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node tools/noop.ts\n",
        "utf8",
      );
      writeFileSync(
        path.join(root, ".github/workflows/z-caller.yml"),
        "name: Caller\non: pull_request\njobs:\n  call:\n    uses: ./.github/workflows/a-reusable.yml\n",
        "utf8",
      );
      const okConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json"],
        prefixes: [".github/", "tools/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:preflight"],
      };
      assert.deepEqual(validateExecutorFreeze(root, okConfig), []);

      writeFileSync(
        path.join(root, ".github/workflows/a-release.yml"),
        "name: Release\non: workflow_dispatch\njobs:\n  pub:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node tools/noop.ts\n",
        "utf8",
      );
      writeFileSync(
        path.join(root, ".github/workflows/z-caller.yml"),
        "name: Caller\non: pull_request\njobs:\n  call:\n    uses: ./.github/workflows/a-release.yml\n",
        "utf8",
      );
      const restrictedConfig: ExecutorFreezeConfig = {
        ...okConfig,
        nonPullRequestWorkflows: [".github/workflows/a-release.yml"],
      };
      assert.match(
        validateExecutorFreeze(root, restrictedConfig).join("\n"),
        /must not be invoked as a local reusable workflow/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
