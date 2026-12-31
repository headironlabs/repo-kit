import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  defineRepoKitConfig,
  loadRepoKitConfig,
  readStaticRepoKitConfig,
} from "./config-loader.ts";
import { runGuardrailsCli, type CliIo } from "./guardrails/cli.ts";

async function withTempDirectory(
  prefix: string,
  action: (root: string) => Promise<void>,
  initializeGit = false,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  if (initializeGit) execFileSync("git", ["init", "-q"], { cwd: root });
  try {
    await action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function validConfigSource(extraGuardrails = ""): string {
  return [
    "export default {",
    '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303] },',
    `  guardrails: { limits: { mode: "zero-debt" }, ${extraGuardrails} },`,
    "};",
    "",
  ].join("\n");
}

function createMemoryIo(): {
  readonly io: CliIo;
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

describe("loadRepoKitConfig", () => {
  it("loads default and nested configs and re-exports defineRepoKitConfig", () =>
    withTempDirectory("repo-kit-loader-ok-", async (root) => {
      mkdirSync(join(root, "config"), { recursive: true });
      writeFileSync(join(root, "repo-kit.config.ts"), validConfigSource(), "utf8");
      writeFileSync(join(root, "config/custom.config.ts"), validConfigSource(), "utf8");
      const loaded = await loadRepoKitConfig(root);
      const nested = await loadRepoKitConfig(root, "config/custom.config.ts");
      const direct = defineRepoKitConfig({
        identity: {
          repository: "acme/ledger",
          repositoryId: 101,
          organizationId: 202,
          operatorActorIds: [303],
        },
        guardrails: { limits: { mode: "zero-debt" } },
      });
      assert.deepEqual(loaded, direct);
      assert.deepEqual(nested, direct);
      assert.equal(Object.isFrozen(loaded), true);
      assert.equal(loaded.guardrails.limits.maxFileLines, 500);
      assert.equal(loaded.guardrails.limits.maxFunctionLines, 150);
    }));

  it("rejects traversal, absolute, backslash, dot, control, and whitespace paths", () =>
    withTempDirectory("repo-kit-loader-paths-", async (root) => {
      const invalidPaths = [
        "",
        "   ",
        "../outside.ts",
        "sub/../repo-kit.config.ts",
        "./repo-kit.config.ts",
        "/etc/passwd",
        "C:/repo-kit.config.ts",
        "sub\\repo-kit.config.ts",
        "repo-kit.config.ts\0.js",
        "dir/",
        " repo-kit.config.ts",
      ];
      for (const candidate of invalidPaths) {
        await assert.rejects(() => loadRepoKitConfig(root, candidate));
      }
    }));

  it("rejects symlinked configs, symlinked parents, and invalid workspace roots", () =>
    withTempDirectory("repo-kit-loader-links-", async (root) => {
      if (process.platform === "win32") return;
      await withTempDirectory("repo-kit-loader-outside-", async (outside) => {
        const workspaceAlias = join(outside, "workspace-link");
        const regularFile = join(outside, "not-a-directory.txt");
        writeFileSync(join(outside, "real.config.ts"), validConfigSource(), "utf8");
        writeFileSync(regularFile, "plain text\n", "utf8");
        symlinkSync(join(outside, "real.config.ts"), join(root, "repo-kit.config.ts"));
        symlinkSync(outside, join(root, "linked-dir"));
        symlinkSync(root, workspaceAlias);
        await assert.rejects(() => loadRepoKitConfig(root), /symlink/i);
        await assert.rejects(
          () => loadRepoKitConfig(root, "linked-dir/real.config.ts"),
          /symlink/i,
        );
        await assert.rejects(() => loadRepoKitConfig(workspaceAlias), /regular directory/i);
        await assert.rejects(() => loadRepoKitConfig(regularFile), /regular directory/i);
      });
    }));

  it("rejects missing or invalid default exports", () =>
    withTempDirectory("repo-kit-loader-exports-", async (root) => {
      writeFileSync(join(root, "missing.config.ts"), "export const sample = 1;\n", "utf8");
      writeFileSync(join(root, "primitive.config.ts"), "export default 42;\n", "utf8");
      writeFileSync(
        join(root, "incomplete.config.ts"),
        "export default { identity: {} };\n",
        "utf8",
      );
      await assert.rejects(
        () => loadRepoKitConfig(root, "missing.config.ts"),
        /must have a default export/,
      );
      await assert.rejects(
        () => loadRepoKitConfig(root, "primitive.config.ts"),
        /plain RepoKitConfig/,
      );
      await assert.rejects(
        () => loadRepoKitConfig(root, "incomplete.config.ts"),
        /identity, guardrails/,
      );
    }));

  it("supports static const bindings and rejects dynamic code execution and hard links", () =>
    withTempDirectory("repo-kit-loader-static-", async (root) => {
      const markerPath = join(root, "executed.marker");
      const constConfig = [
        'import { defineRepoKitConfig } from "@headironlabs/repo-kit/config";',
        'const terms = ["disallowed-term"] as const;',
        "const config = {",
        '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303] },',
        '  guardrails: { limits: { mode: "zero-debt" }, naming: { forbiddenRepoTerms: terms } },',
        "};",
        "export default defineRepoKitConfig(config);",
      ].join("\n");
      writeFileSync(join(root, "const.config.ts"), constConfig, "utf8");
      const syncLoaded = readStaticRepoKitConfig(root, "const.config.ts");
      const asyncLoaded = await loadRepoKitConfig(root, "const.config.ts");
      assert.deepEqual(asyncLoaded, syncLoaded);
      assert.deepEqual(syncLoaded.guardrails.naming?.forbiddenRepoTerms, ["disallowed-term"]);

      const sideEffect = [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(markerPath)}, "boom");`,
        "export default {};",
      ].join("\n");
      writeFileSync(join(root, "effect.config.ts"), sideEffect, "utf8");
      await assert.rejects(() => loadRepoKitConfig(root, "effect.config.ts"), /disallowed/i);
      assert.equal(readFileSync(join(root, "const.config.ts"), "utf8").length > 0, true);
      assert.throws(() => readFileSync(markerPath));

      linkSync(join(root, "const.config.ts"), join(root, "hardlink.config.ts"));
      await assert.rejects(
        () => loadRepoKitConfig(root, "hardlink.config.ts"),
        /regular unlinked file/i,
      );
    }));
});

describe("runGuardrailsCli", () => {
  it("exits 0 on a clean repository", () =>
    withTempDirectory(
      "repo-kit-cli-clean-",
      async (root) => {
        writeFileSync(join(root, "repo-kit.config.ts"), validConfigSource(), "utf8");
        writeFileSync(join(root, "index.ts"), "export const answer = 42;\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: root });
        const captured = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], captured.io), 0);
        assert.match(captured.stdout.join(""), /0 violations/);
        assert.equal(captured.stderr.length, 0);
      },
      true,
    ));

  it("exits 1 when guardrails report violations", () =>
    withTempDirectory(
      "repo-kit-cli-violation-",
      async (root) => {
        writeFileSync(
          join(root, "repo-kit.config.ts"),
          validConfigSource('naming: { forbiddenRepoTerms: ["disallowed-term"] }'),
          "utf8",
        );
        writeFileSync(join(root, "index.ts"), 'export const value = "disallowed-term";\n', "utf8");
        execFileSync("git", ["add", "index.ts"], { cwd: root });
        const captured = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], captured.io), 1);
        assert.match(captured.stdout.join(""), /index\.ts/);
        assert.match(captured.stderr.join(""), /1 violation/);
      },
      true,
    ));

  it("exits 2 on unknown, duplicate, positional, or incomplete arguments", async () => {
    const badArgumentSets = [
      ["--unknown"],
      ["--config"],
      ["--workspace-root", "--write-baseline"],
      ["--workspace-root", "--init-baseline"],
      ["--write-baseline", "--write-baseline"],
      ["--init-baseline", "--init-baseline"],
      ["unexpected-positional"],
    ];
    for (const argumentList of badArgumentSets) {
      const captured = createMemoryIo();
      assert.equal(await runGuardrailsCli(argumentList, captured.io), 2);
      assert.equal(captured.stdout.length, 0);
      assert.ok(captured.stderr.join("").trim().length > 0);
      assert.doesNotMatch(captured.stderr.join(""), /\n\s+at /);
    }
  });

  it("exits 2 when combining --init-baseline and --write-baseline", async () => {
    for (const argumentList of [
      ["--init-baseline", "--write-baseline"],
      ["--write-baseline", "--init-baseline"],
    ]) {
      const captured = createMemoryIo();
      assert.equal(await runGuardrailsCli(argumentList, captured.io), 2);
      assert.equal(captured.stdout.length, 0);
      assert.match(captured.stderr.join(""), /Cannot combine --init-baseline and --write-baseline/);
      assert.doesNotMatch(captured.stderr.join(""), /\n\s+at /);
    }
  });

  it("exits 2 on invalid config without stack traces", () =>
    withTempDirectory(
      "repo-kit-cli-bad-config-",
      async (root) => {
        writeFileSync(join(root, "broken.config.ts"), "export const notDefault = true;\n", "utf8");
        const captured = createMemoryIo();
        const exitCode = await runGuardrailsCli(
          ["--workspace-root", root, "--config", "broken.config.ts"],
          captured.io,
        );
        assert.equal(exitCode, 2);
        assert.equal(captured.stdout.length, 0);
        assert.match(captured.stderr.join(""), /must have a default export/);
        assert.doesNotMatch(captured.stderr.join(""), /\n\s+at /);
      },
      true,
    ));

  it("passes --init-baseline through to create a missing ratchet baseline", () =>
    withTempDirectory(
      "repo-kit-cli-init-baseline-",
      async (root) => {
        const configContent = validConfigSource().replace(
          'limits: { mode: "zero-debt" },',
          'limits: { mode: "ratchet", maxFileLines: 5, fileSizeBaselinePath: "baseline.json" },',
        );
        writeFileSync(join(root, "repo-kit.config.ts"), configContent, "utf8");
        writeFileSync(
          join(root, "sample.ts"),
          "export const first = 1;\nexport const second = 2;\nexport const third = 3;\nexport const fourth = 4;\nexport const fifth = 5;\nexport const sixth = 6;\n",
          "utf8",
        );
        execFileSync("git", ["add", "."], { cwd: root });
        const captured = createMemoryIo();
        assert.equal(
          await runGuardrailsCli(["--workspace-root", root, "--init-baseline"], captured.io),
          0,
        );
        assert.match(captured.stdout.join(""), /0 violations/);
        assert.equal(captured.stderr.length, 0);
        const created = JSON.parse(readFileSync(join(root, "baseline.json"), "utf8")) as {
          baseline: Record<string, number>;
          exempt: Record<string, unknown>;
        };
        assert.deepEqual(created, { baseline: { "sample.ts": 6 }, exempt: {} });
      },
      true,
    ));

  it("passes --write-baseline through to tighten ratchet baselines", () =>
    withTempDirectory(
      "repo-kit-cli-baseline-",
      async (root) => {
        const configContent = validConfigSource().replace(
          'limits: { mode: "zero-debt" },',
          'limits: { mode: "ratchet", maxFileLines: 5, fileSizeBaselinePath: "baseline.json" },',
        );
        writeFileSync(join(root, "repo-kit.config.ts"), configContent, "utf8");
        writeFileSync(
          join(root, "baseline.json"),
          '{"baseline":{"sample.ts":8},"exempt":{}}\n',
          "utf8",
        );
        writeFileSync(
          join(root, "sample.ts"),
          "export const first = 1;\nexport const second = 2;\nexport const third = 3;\nexport const fourth = 4;\nexport const fifth = 5;\nexport const sixth = 6;\n",
          "utf8",
        );
        execFileSync("git", ["add", "."], { cwd: root });
        const captured = createMemoryIo();
        assert.equal(
          await runGuardrailsCli(["--workspace-root", root, "--write-baseline"], captured.io),
          0,
        );
        const updated = JSON.parse(readFileSync(join(root, "baseline.json"), "utf8")) as {
          baseline: Record<string, number>;
        };
        assert.equal(updated.baseline["sample.ts"], 6);
      },
      true,
    ));
});

describe("runGuardrailsCli policy declarations and entrypoint", () => {
  it("exempts config forbiddenRepoTerms declarations while still scanning other content", () =>
    withTempDirectory(
      "repo-kit-cli-policy-exempt-",
      async (root) => {
        const configBody = validConfigSource('naming: { forbiddenRepoTerms: ["disallowed-term"] }');
        writeFileSync(join(root, "repo-kit.config.ts"), configBody, "utf8");
        writeFileSync(join(root, "index.ts"), "export const clean = 1;\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: root });

        const cleanCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], cleanCapture.io), 0);
        assert.match(cleanCapture.stdout.join(""), /0 violations/);

        writeFileSync(join(root, "index.ts"), 'export const bad = "disallowed-term";\n', "utf8");
        execFileSync("git", ["add", "index.ts"], { cwd: root });
        const dirtySourceCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], dirtySourceCapture.io), 1);
        assert.match(dirtySourceCapture.stdout.join(""), /index\.ts/);
        assert.doesNotMatch(dirtySourceCapture.stdout.join(""), /repo-kit\.config\.ts/);

        writeFileSync(join(root, "index.ts"), "export const clean = 1;\n", "utf8");
        writeFileSync(
          join(root, "repo-kit.config.ts"),
          `${configBody}// disallowed-term outside policy declaration\n`,
          "utf8",
        );
        execFileSync("git", ["add", "."], { cwd: root });
        const dirtyConfigCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], dirtyConfigCapture.io), 1);
        assert.match(dirtyConfigCapture.stdout.join(""), /repo-kit\.config\.ts/);
      },
      true,
    ));

  it("masks inline forbiddenRepoTerms on exported const config without masking other fields", () =>
    withTempDirectory(
      "repo-kit-cli-const-policy-",
      async (root) => {
        const cleanConstConfig = [
          "const config = {",
          '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303], app: { id: 1, slug: "bot", displayName: "clean", botLogin: "bot[bot]" } },',
          '  guardrails: { limits: { mode: "zero-debt" }, naming: { forbiddenRepoTerms: ["disallowed-term"] } },',
          "};",
          "export default config;",
          "",
        ].join("\n");
        writeFileSync(join(root, "repo-kit.config.ts"), cleanConstConfig, "utf8");
        writeFileSync(join(root, "index.ts"), "export const ok = 1;\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: root });

        const cleanCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], cleanCapture.io), 0);
        assert.match(cleanCapture.stdout.join(""), /0 violations/);

        const dirtyConstConfig = cleanConstConfig.replace(
          'displayName: "clean"',
          'displayName: "disallowed-term"',
        );
        writeFileSync(join(root, "repo-kit.config.ts"), dirtyConstConfig, "utf8");
        execFileSync("git", ["add", "repo-kit.config.ts"], { cwd: root });

        const dirtyCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], dirtyCapture.io), 1);
        assert.match(dirtyCapture.stdout.join(""), /repo-kit\.config\.ts/);
      },
      true,
    ));

  it("applies excludePaths to CLI forbiddenRepoTerms scanning", () =>
    withTempDirectory(
      "repo-kit-cli-exclude-terms-",
      async (root) => {
        mkdirSync(join(root, "fixture"), { recursive: true });
        writeFileSync(
          join(root, "repo-kit.config.ts"),
          validConfigSource(
            'excludePaths: ["fixture"], naming: { forbiddenRepoTerms: ["disallowed-term"] }',
          ),
          "utf8",
        );
        writeFileSync(
          join(root, "fixture/sample.ts"),
          'export const note = "disallowed-term";\n',
          "utf8",
        );
        execFileSync("git", ["add", "."], { cwd: root });

        const cleanCapture = createMemoryIo();
        assert.equal(await runGuardrailsCli(["--workspace-root", root], cleanCapture.io), 0);
        assert.match(cleanCapture.stdout.join(""), /0 violations/);
      },
      true,
    ));

  it("executes when invoked directly through a symlinked entrypoint", () =>
    withTempDirectory("repo-kit-cli-symlink-", async (root) => {
      if (process.platform === "win32") return;
      const realCliPath = fileURLToPath(new URL("./guardrails/cli.ts", import.meta.url));
      const symlinkPath = join(root, "guardrails-cli-link.ts");
      symlinkSync(realCliPath, symlinkPath);
      const outcome = spawnSync(process.execPath, [symlinkPath, "--unknown"], {
        encoding: "utf8",
      });
      assert.equal(outcome.status, 2);
      assert.match(outcome.stderr, /Unknown or unexpected argument/);
    }));
});
