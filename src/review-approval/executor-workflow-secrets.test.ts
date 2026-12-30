import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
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
