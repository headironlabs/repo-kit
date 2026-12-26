import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineRepoKitConfig } from "../config.ts";
import { collectTrackedRepositoryFiles, runCoreGuardrails } from "./index.ts";

test("collectTrackedRepositoryFiles skips symlinks, symlinked parents, and deleted files", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-runner-"));
  const outside = mkdtempSync(join(tmpdir(), "repo-kit-outside-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "real"), { recursive: true });
    writeFileSync(join(root, "ok.ts"), "export const answer = 42;\n", "utf8");
    writeFileSync(join(root, "deleted.ts"), "export const gone = 1;\n", "utf8");
    writeFileSync(join(outside, "escape.ts"), "export const escape = 1;\n", "utf8");
    symlinkSync(join(root, "ok.ts"), join(root, "link.ts"));
    symlinkSync(outside, join(root, "linked-dir"));
    execFileSync("git", ["add", "ok.ts", "deleted.ts", "link.ts"], { cwd: root });
    const emptyBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "",
    })
      .toString("utf8")
      .trim();
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `100644,${emptyBlob},linked-dir/escape.ts`],
      { cwd: root },
    );
    unlinkSync(join(root, "deleted.ts"));

    const tracked = collectTrackedRepositoryFiles(root);
    assert.deepEqual(
      tracked.textFiles.map((file) => file.path),
      ["ok.ts"],
    );

    const config = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1,
        organizationId: 2,
        operatorActorIds: [3],
      },
      guardrails: {
        limits: { mode: "zero-debt" },
        naming: { forbiddenRepoTerms: ["secret-word"] },
        rust: { enforceModuleLayout: true },
      },
    });
    assert.deepEqual(runCoreGuardrails({ repoRoot: root, config }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("collectTrackedRepositoryFiles rejects invalid UTF-8 tracked filenames fail-closed", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "repo-kit-utf8-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const emptyBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "",
    })
      .toString("utf8")
      .trim();
    const invalidEntry = Buffer.concat([
      Buffer.from(`100644 ${emptyBlob}\tbad-`),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(".ts\0"),
    ]);
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: root,
      input: invalidEntry,
    });
    assert.throws(() => collectTrackedRepositoryFiles(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectTrackedRepositoryFiles preserves BOM filenames and rejects unsafe backslash paths", () => {
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "repo-kit-bom-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    const bomName = "\uFEFFleading-bom.ts";
    writeFileSync(join(root, bomName), "export const ok = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    const tracked = collectTrackedRepositoryFiles(root);
    assert.deepEqual(
      tracked.textFiles.map((file) => file.path),
      [bomName],
    );

    const emptyBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "",
    })
      .toString("utf8")
      .trim();
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: root,
      input: Buffer.from(`100644 ${emptyBlob}\tdir\\unsafe.ts\0`),
    });
    assert.throws(() => collectTrackedRepositoryFiles(root), /Unsafe tracked repository path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCoreGuardrails rejects NUL-bearing files unless listed in binaryAssetPaths", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-nul-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets/fixture.bin"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(join(root, "payload.dat"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(join(root, "clippy.toml"), "too-many-lines-threshold = 150\n", "utf8");
    const nulLine = Buffer.concat([
      Buffer.from("// comment with "),
      Buffer.from([0x00]),
      Buffer.from("\n"),
    ]);
    writeFileSync(join(root, ".dockerignore"), nulLine);
    writeFileSync(join(root, "lib.rs"), nulLine);
    writeFileSync(join(root, "README.md"), nulLine);
    writeFileSync(join(root, "notes.txt"), nulLine);
    execFileSync("git", ["add", "."], { cwd: root });
    const config = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1,
        organizationId: 2,
        operatorActorIds: [3],
      },
      guardrails: {
        limits: { mode: "zero-debt" },
        naming: { forbiddenRepoTerms: ["secret-word"] },
      },
    });
    const defaultViolations = runCoreGuardrails({ repoRoot: root, config });
    assert.deepEqual(
      defaultViolations.map((item) => item.file),
      [".dockerignore", "README.md", "assets/fixture.bin", "lib.rs", "notes.txt", "payload.dat"],
    );
    assert.ok(defaultViolations.every((item) => item.rule === "nul-byte-in-source"));

    const exemptedViolations = runCoreGuardrails({
      repoRoot: root,
      config,
      binaryAssetPaths: ["assets/fixture.bin"],
    });
    assert.deepEqual(
      exemptedViolations.map((item) => item.file),
      [".dockerignore", "README.md", "lib.rs", "notes.txt", "payload.dat"],
    );
    assert.ok(exemptedViolations.every((item) => item.rule === "nul-byte-in-source"));

    assert.throws(
      () =>
        runCoreGuardrails({
          repoRoot: root,
          config,
          binaryAssetPaths: ["../escape.bin"],
        }),
      /Invalid binaryAssetPaths entry/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
