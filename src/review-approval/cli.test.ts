import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defineRepoKitConfig } from "../config.ts";
import { runApprovePullRequestCli, type ApprovePullRequestCliIo } from "./approve-pr-cli.ts";
import {
  runCheckExecutorFreezeCli,
  type ExecutorFreezeCliIo,
} from "./check-executor-freeze-cli.ts";
import { readStaticRepoKitConfig } from "../config-loader.ts";

const PINNED_HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

async function withTemporaryDirectory(
  prefix: string,
  action: (root: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    await action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function createMemoryIo(): {
  readonly io: ExecutorFreezeCliIo & ApprovePullRequestCliIo;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      writeStdout: (text) => stdout.push(text),
      writeStderr: (text) => stderr.push(text),
    },
  };
}

function configSourceWithFreeze(options?: {
  readonly includeReviewApproval?: boolean;
  readonly exactFiles?: readonly string[];
  readonly prefixes?: readonly string[];
  readonly allowedDynamicImportFiles?: readonly string[];
}): string {
  const includeReviewApproval = options?.includeReviewApproval ?? true;
  const exactFiles = options?.exactFiles ?? ["package.json", "tools/check.ts"];
  const prefixes = options?.prefixes ?? [".github/", "tools/"];
  const dynamicLine = options?.allowedDynamicImportFiles
    ? `      allowedDynamicImportFiles: ${JSON.stringify(options.allowedDynamicImportFiles)},`
    : "";
  const reviewBlock = includeReviewApproval
    ? [
        "  reviewApproval: {",
        '    workflowFile: ".github/workflows/approve.yml",',
        '    targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],',
        '    reviewProviders: { accepted: ["codex"] },',
        '    ciVerification: { kind: "ruleset-workflow", trustedWorkflows: [{ path: ".github/workflows/ci.yml" }] },',
        "    executorFreeze: {",
        '      mode: "directory-lock",',
        `      exactFiles: ${JSON.stringify(exactFiles)},`,
        `      prefixes: ${JSON.stringify(prefixes)},`,
        '      allowedBareImports: ["yaml"],',
        '      frozenPackageJsonScripts: ["check:preflight"],',
        dynamicLine,
        "    },",
        "  },",
      ].join("\n")
    : "";
  return [
    "export default {",
    "  identity: {",
    '    repository: "acme/ledger",',
    "    repositoryId: 101,",
    "    organizationId: 202,",
    "    operatorActorIds: [303],",
    '    app: { id: 404, slug: "gatekeeper", botLogin: "gatekeeper[bot]" },',
    "  },",
    '  guardrails: { limits: { mode: "zero-debt" } },',
    reviewBlock,
    "};",
    "",
  ].join("\n");
}

function writeMinimalFreezeRepository(root: string, toolSource: string): void {
  mkdirSync(join(root, "tools"), { recursive: true });
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      packageManager: "pnpm@12.25.1",
      engines: { node: ">=26 <27" },
      scripts: { "check:preflight": "node tools/check.ts" },
    }),
    "utf8",
  );
  writeFileSync(join(root, "tools/check.ts"), toolSource, "utf8");
  writeFileSync(
    join(root, ".github/workflows/ci.yml"),
    "name: CI\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --run=check:preflight\n",
    "utf8",
  );
}

describe("defineRepoKitConfig allowedDynamicImportFiles validation", () => {
  it("accepts unique normalized paths and rejects duplicates or traversal", () => {
    const baseReview = {
      targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" as const } }],
      reviewProviders: { accepted: ["codex" as const] },
      ciVerification: {
        kind: "ruleset-workflow" as const,
        trustedWorkflows: [{ path: ".github/workflows/ci.yml" }],
      },
      executorFreeze: {
        mode: "directory-lock" as const,
        exactFiles: ["package.json", "src/loader.ts"],
        prefixes: [".github/"],
        allowedBareImports: ["yaml"],
        frozenPackageJsonScripts: ["check:preflight"],
      },
    };
    const valid = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 101,
        organizationId: 202,
        operatorActorIds: [303],
      },
      guardrails: { limits: { mode: "zero-debt" } },
      reviewApproval: {
        ...baseReview,
        executorFreeze: {
          ...baseReview.executorFreeze,
          allowedDynamicImportFiles: ["src/loader.ts"],
        },
      },
    });
    assert.deepEqual(valid.reviewApproval?.executorFreeze.allowedDynamicImportFiles, [
      "src/loader.ts",
    ]);

    for (const invalidEntries of [
      ["src/loader.ts", "src/loader.ts"],
      ["src/Loader.ts", "src/loader.ts"],
      ["../outside.ts"],
      ["/abs/path.ts"],
    ]) {
      assert.throws(() =>
        defineRepoKitConfig({
          ...valid,
          reviewApproval: {
            ...baseReview,
            executorFreeze: {
              ...baseReview.executorFreeze,
              allowedDynamicImportFiles: invalidEntries,
            },
          },
        }),
      );
    }
  });
});

describe("runCheckExecutorFreezeCli", () => {
  it("exits 0 on a clean repository and respects custom --config", () =>
    withTemporaryDirectory("repo-kit-freeze-cli-ok-", async (root) => {
      writeMinimalFreezeRepository(root, 'import { parse } from "yaml";\nexport { parse };\n');
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "repo-kit.config.ts"), configSourceWithFreeze(), "utf8");
      writeFileSync(join(root, "config/custom.config.ts"), configSourceWithFreeze(), "utf8");

      const defaultCapture = createMemoryIo();
      assert.equal(await runCheckExecutorFreezeCli(["--root", root], defaultCapture.io), 0);
      assert.match(defaultCapture.stdout.join(""), /0 problems/);
      assert.equal(defaultCapture.stderr.length, 0);

      const customCapture = createMemoryIo();
      assert.equal(
        await runCheckExecutorFreezeCli(
          ["--root", root, "--config", "config/custom.config.ts"],
          customCapture.io,
        ),
        0,
      );
      assert.match(customCapture.stdout.join(""), /0 problems/);

      writeFileSync(join(root, "tools/helper.ts"), "export const helper = 1;\n", "utf8");
      writeFileSync(
        join(root, "tools/check.ts"),
        'import { helper } from "./helper.js";\nexport { helper };\n',
        "utf8",
      );
      const closureCapture = createMemoryIo();
      assert.equal(
        await runCheckExecutorFreezeCli(["--root", root, "--print-closure"], closureCapture.io),
        0,
      );
      assert.deepEqual(JSON.parse(closureCapture.stdout.join("")), [
        "tools/check.ts",
        "tools/helper.ts",
      ]);
      assert.equal(closureCapture.stderr.length, 0);

      writeFileSync(
        join(root, "tools/runner"),
        'import { helper } from "./helper.js";\nconsole.log(helper);\n',
        "utf8",
      );
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/runner" },
        }),
        "utf8",
      );
      const extensionlessClosure = createMemoryIo();
      assert.equal(
        await runCheckExecutorFreezeCli(
          ["--root", root, "--print-closure"],
          extensionlessClosure.io,
        ),
        0,
      );
      assert.deepEqual(JSON.parse(extensionlessClosure.stdout.join("")), [
        "tools/check.ts",
        "tools/helper.ts",
        "tools/runner",
      ]);
      assert.equal(extensionlessClosure.stderr.length, 0);

      writeFileSync(join(root, "tools/meta.json"), '{"ok":true}\n', "utf8");
      writeFileSync(
        join(root, "tools/check.ts"),
        'import { helper } from "./helper.js";\nimport meta from "./meta.json";\nexport const load = (p: string) => import(p);\nexport { helper, meta };\n',
        "utf8",
      );
      writeFileSync(
        join(root, "repo-kit.config.ts"),
        configSourceWithFreeze({ allowedDynamicImportFiles: ["tools/check.ts"] }),
        "utf8",
      );
      const dynamicClosure = createMemoryIo();
      assert.equal(
        await runCheckExecutorFreezeCli(["--root", root, "--print-closure"], dynamicClosure.io),
        0,
      );
      assert.deepEqual(JSON.parse(dynamicClosure.stdout.join("")), [
        "tools/check.ts",
        "tools/helper.ts",
        "tools/meta.json",
        "tools/runner",
      ]);
      assert.equal(dynamicClosure.stderr.length, 0);

      writeFileSync(join(root, "tools/check.ts"), 'import "unallowlisted-package";\n', "utf8");
      const bareFailure = createMemoryIo();
      assert.equal(
        await runCheckExecutorFreezeCli(["--root", root, "--print-closure"], bareFailure.io),
        1,
      );
      assert.match(bareFailure.stdout.join(""), /unallowlisted package "unallowlisted-package"/);
    }));

  it("exits 1 and prints deterministic diagnostics on freeze problems", () =>
    withTemporaryDirectory("repo-kit-freeze-cli-fail-", async (root) => {
      writeMinimalFreezeRepository(root, 'import "unallowlisted-package";\n');
      writeFileSync(join(root, "repo-kit.config.ts"), configSourceWithFreeze(), "utf8");

      const capture = createMemoryIo();
      assert.equal(await runCheckExecutorFreezeCli(["--root", root], capture.io), 1);
      assert.match(capture.stdout.join(""), /unallowlisted package "unallowlisted-package"/);
      assert.match(capture.stderr.join(""), /1 problem/);
    }));

  it("exits 2 when executorFreeze config is missing or arguments are invalid", () =>
    withTemporaryDirectory("repo-kit-freeze-cli-config-", async (root) => {
      writeFileSync(
        join(root, "repo-kit.config.ts"),
        configSourceWithFreeze({ includeReviewApproval: false }),
        "utf8",
      );
      const missingCapture = createMemoryIo();
      assert.equal(await runCheckExecutorFreezeCli(["--root", root], missingCapture.io), 2);
      assert.match(missingCapture.stderr.join(""), /missing reviewApproval\.executorFreeze/);

      for (const badArgs of [
        ["--unknown"],
        ["--root"],
        ["--config", "--root"],
        ["--root", root, "--root", root],
        ["--config", "a.ts", "--config", "b.ts"],
        ["--print-closure", "--print-closure"],
        ["--root", "bad\0root"],
        ["unexpected-positional"],
      ]) {
        const capture = createMemoryIo();
        assert.equal(await runCheckExecutorFreezeCli(badArgs, capture.io), 2);
        assert.equal(capture.stdout.length, 0);
        assert.ok(capture.stderr.join("").trim().length > 0);
      }
    }));

  it("executes directly through a symlinked entrypoint", () =>
    withTemporaryDirectory("repo-kit-freeze-cli-link-", async (root) => {
      if (process.platform === "win32") return;
      const realCliPath = fileURLToPath(new URL("./check-executor-freeze-cli.ts", import.meta.url));
      const symlinkPath = join(root, "check-executor-freeze-link.ts");
      symlinkSync(realCliPath, symlinkPath);
      const outcome = spawnSync(process.execPath, [symlinkPath, "--unknown"], {
        encoding: "utf8",
      });
      assert.equal(outcome.status, 2);
      assert.match(outcome.stderr, /Unknown or unexpected argument/);
    }));
});

describe("runApprovePullRequestCli", () => {
  it("loads config, passes parsed flags and resolved token, and writes JSON on success", () =>
    withTemporaryDirectory("repo-kit-approve-cli-ok-", async (root) => {
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "config/review.config.ts"), configSourceWithFreeze(), "utf8");
      const received: {
        repository?: string;
        pullRequestNumber?: number;
        head?: string;
        token?: string;
        repositoryRoot?: string;
        admitExecutor?: boolean;
      } = {};
      const capture = createMemoryIo();
      const exitCode = await runApprovePullRequestCli(
        [
          "--pr",
          "42",
          "--config",
          "config/review.config.ts",
          "--head",
          PINNED_HEAD_SHA,
          "--admit-executor",
        ],
        capture.io,
        {
          environment: { REPO_KIT_WORKSPACE_ROOT: root },
          resolveToken: () => ["ghs", "test", "secret", "token"].join("_"),
          runApprove: async (config, options) => {
            received.repository = config.identity.repository;
            received.pullRequestNumber = options.pullRequestNumber;
            received.head = options.head;
            received.token = options.token;
            received.repositoryRoot = options.repositoryRoot;
            received.admitExecutor = options.admitExecutor;
            return {
              mode: "approve",
              pullRequestNumber: options.pullRequestNumber,
              headSha: PINNED_HEAD_SHA,
              correlationId: "corr-123",
              workflowRunId: 77,
              reviewId: 88,
            };
          },
        },
      );
      assert.equal(exitCode, 0);
      assert.deepEqual(received, {
        repository: "acme/ledger",
        pullRequestNumber: 42,
        head: PINNED_HEAD_SHA,
        token: ["ghs", "test", "secret", "token"].join("_"),
        repositoryRoot: root,
        admitExecutor: true,
      });
      const output = JSON.parse(capture.stdout.join("")) as { workflowRunId: number };
      assert.equal(output.workflowRunId, 77);
      assert.equal(capture.stderr.length, 0);
    }));

  it("redacts secrets and collapses newlines on token or runner failures", () =>
    withTemporaryDirectory("repo-kit-approve-cli-redact-", async (root) => {
      writeFileSync(join(root, "repo-kit.config.ts"), configSourceWithFreeze(), "utf8");
      const tokenValue = ["ghp", "super", "secret", "value", "12345"].join("_");
      const capture = createMemoryIo();
      const exitCode = await runApprovePullRequestCli(["--pr", "7"], capture.io, {
        environment: { REPO_KIT_WORKSPACE_ROOT: root, GH_TOKEN: tokenValue },
        resolveToken: () => tokenValue,
        runApprove: async () => {
          throw new Error(`request failed with ${tokenValue}\nsecond line`);
        },
      });
      assert.equal(exitCode, 1);
      assert.equal(capture.stdout.length, 0);
      const stderrText = capture.stderr.join("");
      assert.ok(!stderrText.includes(tokenValue));
      assert.equal(stderrText.trim().includes("\n"), false);
      assert.match(stderrText, /\[redacted\]/i);

      const tokenErrorCapture = createMemoryIo();
      const tokenExitCode = await runApprovePullRequestCli(["--pr", "7"], tokenErrorCapture.io, {
        environment: { REPO_KIT_WORKSPACE_ROOT: root, GITHUB_TOKEN: tokenValue },
        resolveToken: () => {
          throw new Error(`token error: ${tokenValue}`);
        },
      });
      assert.equal(tokenExitCode, 1);
      assert.ok(!tokenErrorCapture.stderr.join("").includes(tokenValue));
    }));

  it("exits 1 on invalid, duplicate, or missing --config and --pr arguments", () =>
    withTemporaryDirectory("repo-kit-approve-cli-args-", async (root) => {
      for (const badArgs of [
        [],
        ["--config"],
        ["--config", "--pr", "1"],
        ["--config", "a.ts", "--config", "b.ts", "--pr", "1"],
        ["--pr", "--config", "a.ts"],
        ["--pr", "abc"],
        ["--unknown", "1", "--pr", "1"],
      ]) {
        const capture = createMemoryIo();
        const exitCode = await runApprovePullRequestCli(badArgs, capture.io, {
          environment: { REPO_KIT_WORKSPACE_ROOT: root },
          resolveToken: () => "unused",
        });
        assert.equal(exitCode, 1);
        assert.equal(capture.stdout.length, 0);
        assert.ok(capture.stderr.join("").trim().length > 0);
      }
    }));

  it("executes directly through a symlinked entrypoint", () =>
    withTemporaryDirectory("repo-kit-approve-cli-link-", async (root) => {
      if (process.platform === "win32") return;
      const realCliPath = fileURLToPath(new URL("./approve-pr-cli.ts", import.meta.url));
      const symlinkPath = join(root, "approve-pr-link.ts");
      symlinkSync(realCliPath, symlinkPath);
      const outcome = spawnSync(process.execPath, [symlinkPath], { encoding: "utf8" });
      assert.equal(outcome.status, 1);
      assert.match(outcome.stderr, /Missing required flag --pr/);
    }));
});

describe("readStaticRepoKitConfig", () => {
  it("loads pure defineRepoKitConfig and satisfies RepoKitConfig forms without import()", () =>
    withTemporaryDirectory("repo-kit-static-cfg-ok-", async (root) => {
      const wrappedSource = [
        'import { defineRepoKitConfig } from "@headironlabs/repo-kit/config";',
        "export default defineRepoKitConfig({",
        '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303] },',
        '  guardrails: { limits: { mode: "zero-debt", maxFileLines: 450 } },',
        "});",
        "",
      ].join("\n");
      const satisfiedSource = [
        'import type { RepoKitConfig } from "@headironlabs/repo-kit/config";',
        "export default {",
        '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303] },',
        '  guardrails: { limits: { mode: "zero-debt" } },',
        "} satisfies RepoKitConfig as RepoKitConfig;",
        "",
      ].join("\n");
      writeFileSync(join(root, "wrapped.config.ts"), wrappedSource, "utf8");
      writeFileSync(join(root, "satisfied.config.ts"), satisfiedSource, "utf8");
      const wrapped = readStaticRepoKitConfig(root, "wrapped.config.ts");
      const satisfied = readStaticRepoKitConfig(root, "satisfied.config.ts");
      assert.equal(wrapped.guardrails.limits.maxFileLines, 450);
      assert.equal(satisfied.identity.repository, "acme/ledger");
    }));

  it("rejects side effects, extra imports, unsafe AST syntax, and symlinks without executing", () =>
    withTemporaryDirectory("repo-kit-static-cfg-bad-", async (root) => {
      const markerPath = join(root, "pwned.marker");
      const sideEffectSource = [
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(markerPath)}, "executed");`,
        "export default {",
        '  identity: { repository: "acme/ledger", repositoryId: 1, organizationId: 1, operatorActorIds: [1] },',
        '  guardrails: { limits: { mode: "zero-debt" } },',
        "};",
      ].join("\n");
      const invalidCases: ReadonlyArray<readonly [string, string]> = [
        ["side-effect.ts", sideEffectSource],
        ["runtime-import.ts", 'import "node:fs";\nexport default {};\n'],
        ["computed-key.ts", 'export default { ["identity"]: {} };\n'],
        ["spread.ts", "export default { ...({}) };\n"],
        ["getter.ts", "export default { get identity() { return {}; } };\n"],
        ["eval-call.ts", 'export default eval("({})");\n'],
        ["satisfies-call.ts", "export default (() => ({}))() satisfies unknown;\n"],
        ["proto.ts", 'export default { "__proto__": { polluted: true } };\n'],
      ];
      for (const [name, content] of invalidCases) {
        writeFileSync(join(root, name), content, "utf8");
        assert.throws(() => readStaticRepoKitConfig(root, name), `expected rejection for ${name}`);
      }
      assert.equal(existsSync(markerPath), false);
      assert.throws(() => readStaticRepoKitConfig(root, "../outside.ts"));
      if (process.platform !== "win32") {
        symlinkSync(join(root, "wrapped-missing.ts"), join(root, "link.config.ts"));
        assert.throws(() => readStaticRepoKitConfig(root, "link.config.ts"), /symlink/i);
      }
    }));
});
