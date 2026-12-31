import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCheckExecutorFreezeCli, type ExecutorFreezeCliIo } from "./cli.ts";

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
  readonly io: ExecutorFreezeCliIo;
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

function configSourceWithFreeze(options?: { readonly includeReviewApproval?: boolean }): string {
  const includeReviewApproval = options?.includeReviewApproval ?? true;
  const reviewBlock = includeReviewApproval
    ? [
        "  reviewApproval: {",
        '    workflowFile: ".github/workflows/approve.yml",',
        '    targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],',
        '    reviewProviders: { accepted: ["codex"] },',
        '    ciVerification: { kind: "ruleset-workflow", trustedWorkflows: [{ path: ".github/workflows/ci.yml" }] },',
        "    executorFreeze: {",
        '      mode: "directory-lock",',
        '      exactFiles: ["package.json", "tools/check.ts"],',
        '      prefixes: [".github/", "tools/"],',
        '      allowedBareImports: ["yaml"],',
        '      frozenPackageJsonScripts: ["check:preflight"],',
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
      const realCliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
      const symlinkPath = join(root, "check-executor-freeze-link.ts");
      symlinkSync(realCliPath, symlinkPath);
      const outcome = spawnSync(process.execPath, [symlinkPath, "--unknown"], {
        encoding: "utf8",
      });
      assert.equal(outcome.status, 2);
      assert.match(outcome.stderr, /Unknown or unexpected argument/);
    }));
});
