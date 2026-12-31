import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runGuardrailsCli, type CliIo } from "./cli.ts";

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

function configSource(limitsBody: string): string {
  return [
    "export default {",
    '  identity: { repository: "acme/ledger", repositoryId: 101, organizationId: 202, operatorActorIds: [303] },',
    `  guardrails: { limits: { ${limitsBody} } },`,
    "};",
    "",
  ].join("\n");
}

test("runGuardrailsCli prints soft warnings as advisories and exits 0 when violations are empty", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-cli-advisory-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(
      join(root, "repo-kit.config.ts"),
      configSource("mode: 'zero-debt', warnFileLines: 5, maxFileLines: 10"),
      "utf8",
    );
    writeFileSync(join(root, "sample.ts"), "export const value = 1;\n".repeat(7), "utf8");
    execFileSync("git", ["add", "."], { cwd: root });

    const captured = createMemoryIo();
    const exitCode = await runGuardrailsCli(["--workspace-root", root], captured.io);
    assert.equal(exitCode, 0);
    assert.match(captured.stdout.join(""), /\[advisory\] sample\.ts:6 \[file-size-warning\]/);
    assert.match(captured.stdout.join(""), /0 violations \(1 advisory warning\(s\)\)/);
    assert.equal(captured.stderr.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runGuardrailsCli exits 1 on hard violations while reporting advisories alongside", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-cli-hard-limit-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(
      join(root, "repo-kit.config.ts"),
      configSource("mode: 'zero-debt', warnFileLines: 5, maxFileLines: 8"),
      "utf8",
    );
    writeFileSync(join(root, "advisory.ts"), "export const value = 1;\n".repeat(7), "utf8");
    writeFileSync(join(root, "oversized.ts"), "export const value = 1;\n".repeat(9), "utf8");
    execFileSync("git", ["add", "."], { cwd: root });

    const captured = createMemoryIo();
    const exitCode = await runGuardrailsCli(["--workspace-root", root], captured.io);
    assert.equal(exitCode, 1);
    assert.match(captured.stdout.join(""), /\[advisory\] advisory\.ts:6 \[file-size-warning\]/);
    assert.match(captured.stdout.join(""), /oversized\.ts:9 \[file-size-limit\]/);
    assert.match(captured.stderr.join(""), /1 violation\(s\) and 1 advisory warning\(s\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
