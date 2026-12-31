import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineRepoKitConfig } from "../config.ts";
import {
  collectTrackedRepositoryFiles,
  runCoreGuardrails,
  runCoreGuardrailsReport,
} from "./index.ts";

function makeConfig() {
  return defineRepoKitConfig({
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
}

function initTempGitRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

function writeBlob(root: string, content: string): string {
  return execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: content })
    .toString("utf8")
    .trim();
}

test("collectTrackedRepositoryFiles accepts symlinked repoRoot and rejects subdirectories", () => {
  const root = initTempGitRepo("repo-kit-root-");
  const aliasParent = mkdtempSync(join(tmpdir(), "repo-kit-alias-"));
  const rootAlias = join(aliasParent, "repo-alias");
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "ok.ts"), "export const answer = 42;\n", "utf8");
    writeFileSync(join(root, "sub/helper.ts"), "export const helper = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    symlinkSync(root, rootAlias);

    const tracked = collectTrackedRepositoryFiles(rootAlias);
    assert.deepEqual(
      tracked.textFiles.map((file) => file.path),
      ["ok.ts", "sub/helper.ts"],
    );
    assert.deepEqual(runCoreGuardrails({ repoRoot: rootAlias, config: makeConfig() }), []);
    assert.throws(
      () => collectTrackedRepositoryFiles(join(root, "sub")),
      /Repository root must match Git worktree top-level/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(aliasParent, { recursive: true, force: true });
  }
});

test("collectTrackedRepositoryFiles rejects tracked symlinks, gitlinks, and unmerged entries", () => {
  const symlinkRepo = initTempGitRepo("repo-kit-symlink-mode-");
  const gitlinkRepo = initTempGitRepo("repo-kit-gitlink-");
  const unmergedRepo = initTempGitRepo("repo-kit-unmerged-");
  try {
    const targetOid = writeBlob(symlinkRepo, "payload.dat");
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `120000,${targetOid},crates/leaf/src/lib.rs`],
      { cwd: symlinkRepo },
    );
    if (process.platform !== "win32") {
      mkdirSync(join(symlinkRepo, "real"), { recursive: true });
      writeFileSync(join(symlinkRepo, "real/payload.dat"), "fn f() {}\n", "utf8");
      symlinkSync("real/payload.dat", join(symlinkRepo, "link.rs"));
      execFileSync("git", ["add", "real/payload.dat", "link.rs"], { cwd: symlinkRepo });
    }
    assert.throws(
      () => collectTrackedRepositoryFiles(symlinkRepo),
      /Unsupported git index entry mode 120000/,
    );

    const commitOid = writeBlob(gitlinkRepo, "sub\n");
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `160000,${commitOid},vendor/sub`],
      { cwd: gitlinkRepo },
    );
    assert.throws(
      () => collectTrackedRepositoryFiles(gitlinkRepo),
      /Unsupported git index entry mode 160000/,
    );

    const conflictOid = writeBlob(unmergedRepo, "export const conflict = 1;\n");
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: unmergedRepo,
      input: Buffer.from(`100644 ${conflictOid} 1\tconflict.ts\0`),
    });
    assert.throws(
      () => collectTrackedRepositoryFiles(unmergedRepo),
      /Unmerged git index entry \(stage 1\)/,
    );
  } finally {
    rmSync(symlinkRepo, { recursive: true, force: true });
    rmSync(gitlinkRepo, { recursive: true, force: true });
    rmSync(unmergedRepo, { recursive: true, force: true });
  }
});

test("collectTrackedRepositoryFiles rejects symlinked parents, replaced files, and deletions", () => {
  const outside = mkdtempSync(join(tmpdir(), "repo-kit-outside-"));
  const parentLinkRepo = initTempGitRepo("repo-kit-parent-link-");
  const replacedRepo = initTempGitRepo("repo-kit-replaced-");
  const deletedRepo = initTempGitRepo("repo-kit-deleted-");
  try {
    writeFileSync(join(outside, "escape.ts"), "export const escape = 1;\n", "utf8");
    symlinkSync(outside, join(parentLinkRepo, "linked-dir"));
    const escapeOid = writeBlob(parentLinkRepo, "");
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", `100644,${escapeOid},linked-dir/escape.ts`],
      { cwd: parentLinkRepo },
    );
    assert.throws(
      () => collectTrackedRepositoryFiles(parentLinkRepo),
      /symlink|regular directory/i,
    );

    if (process.platform !== "win32") {
      writeFileSync(join(replacedRepo, "ok.ts"), "export const ok = 1;\n", "utf8");
      writeFileSync(join(replacedRepo, "other.ts"), "export const other = 2;\n", "utf8");
      execFileSync("git", ["add", "ok.ts", "other.ts"], { cwd: replacedRepo });
      unlinkSync(join(replacedRepo, "ok.ts"));
      symlinkSync(join(replacedRepo, "other.ts"), join(replacedRepo, "ok.ts"));
      assert.throws(
        () => collectTrackedRepositoryFiles(replacedRepo),
        /not a regular file on disk/,
      );
    }

    writeFileSync(join(deletedRepo, "deleted.ts"), "export const gone = 1;\n", "utf8");
    execFileSync("git", ["add", "deleted.ts"], { cwd: deletedRepo });
    unlinkSync(join(deletedRepo, "deleted.ts"));
    assert.throws(() => collectTrackedRepositoryFiles(deletedRepo), /ENOENT/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(parentLinkRepo, { recursive: true, force: true });
    rmSync(replacedRepo, { recursive: true, force: true });
    rmSync(deletedRepo, { recursive: true, force: true });
  }
});

test("collectTrackedRepositoryFiles rejects invalid UTF-8, unsafe paths, and path collisions", () => {
  if (process.platform === "win32") return;
  const utf8Repo = initTempGitRepo("repo-kit-utf8-");
  const pathRepo = initTempGitRepo("repo-kit-paths-");
  const caseRepo = initTempGitRepo("repo-kit-case-");
  const nfcRepo = initTempGitRepo("repo-kit-nfc-");
  try {
    const utf8Oid = writeBlob(utf8Repo, "");
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: utf8Repo,
      input: Buffer.concat([
        Buffer.from(`100644 ${utf8Oid} 0\tbad-`),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(".ts\0"),
      ]),
    });
    assert.throws(() => collectTrackedRepositoryFiles(utf8Repo), TypeError);

    const bomName = "\uFEFFleading-bom.ts";
    writeFileSync(join(pathRepo, bomName), "export const ok = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: pathRepo });
    assert.deepEqual(
      collectTrackedRepositoryFiles(pathRepo).textFiles.map((file) => file.path),
      [bomName],
    );
    const pathOid = writeBlob(pathRepo, "");
    for (const unsafe of ["dir\\unsafe.ts", "dir/bad\nname.ts"]) {
      execFileSync("git", ["update-index", "-z", "--index-info"], {
        cwd: pathRepo,
        input: Buffer.from(`100644 ${pathOid} 0\t${unsafe}\0`),
      });
      assert.throws(
        () => collectTrackedRepositoryFiles(pathRepo),
        /Unsafe tracked repository path/,
      );
      execFileSync("git", ["update-index", "--force-remove", "--", unsafe], { cwd: pathRepo });
    }

    const caseOid = writeBlob(caseRepo, "export const x = 1;\n");
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: caseRepo,
      input: Buffer.from(
        `100644 ${caseOid} 0\tsrc/Evil.ts\x00100644 ${caseOid} 0\tsrc/evil.ts\x00`,
      ),
    });
    assert.throws(
      () => collectTrackedRepositoryFiles(caseRepo),
      /Colliding tracked repository paths/,
    );

    const nfcOid = writeBlob(nfcRepo, "export const x = 1;\n");
    execFileSync("git", ["update-index", "-z", "--index-info"], {
      cwd: nfcRepo,
      input: Buffer.from(
        `100644 ${nfcOid} 0\tcaf\u00e9.ts\x00100644 ${nfcOid} 0\tcafe\u0301.ts\x00`,
      ),
    });
    assert.throws(
      () => collectTrackedRepositoryFiles(nfcRepo),
      /Colliding tracked repository paths/,
    );
  } finally {
    rmSync(utf8Repo, { recursive: true, force: true });
    rmSync(pathRepo, { recursive: true, force: true });
    rmSync(caseRepo, { recursive: true, force: true });
    rmSync(nfcRepo, { recursive: true, force: true });
  }
});

test("runCoreGuardrails enforces NUL/UTF-8 checks and rejects source paths in binaryAssetPaths", () => {
  const root = initTempGitRepo("repo-kit-nul-");
  try {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets/fixture.bin"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(join(root, "assets/non-utf8.bin"), Buffer.from([0x80, 0xfe, 0xff]));
    writeFileSync(join(root, "payload.dat"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(join(root, "bad-encoding.ts"), Buffer.from([0xff, 0xfe]));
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

    const config = makeConfig();
    const defaultViolations = runCoreGuardrails({ repoRoot: root, config });
    assert.deepEqual(
      defaultViolations.map((item) => [item.file, item.rule]),
      [
        [".dockerignore", "nul-byte-in-source"],
        ["README.md", "nul-byte-in-source"],
        ["assets/fixture.bin", "nul-byte-in-source"],
        ["assets/non-utf8.bin", "invalid-utf8-in-source"],
        ["bad-encoding.ts", "invalid-utf8-in-source"],
        ["lib.rs", "nul-byte-in-source"],
        ["notes.txt", "nul-byte-in-source"],
        ["payload.dat", "nul-byte-in-source"],
      ],
    );

    const exemptedViolations = runCoreGuardrails({
      repoRoot: root,
      config,
      binaryAssetPaths: ["assets/fixture.bin", "assets/non-utf8.bin"],
    });
    assert.deepEqual(
      exemptedViolations.map((item) => [item.file, item.rule]),
      [
        [".dockerignore", "nul-byte-in-source"],
        ["README.md", "nul-byte-in-source"],
        ["bad-encoding.ts", "invalid-utf8-in-source"],
        ["lib.rs", "nul-byte-in-source"],
        ["notes.txt", "nul-byte-in-source"],
        ["payload.dat", "nul-byte-in-source"],
      ],
    );

    const configWithAssets = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1,
        organizationId: 2,
        operatorActorIds: [3],
      },
      guardrails: {
        limits: { mode: "zero-debt" },
        binaryAssetPaths: ["assets/fixture.bin"],
        naming: { forbiddenRepoTerms: ["secret-word"] },
        rust: { enforceModuleLayout: true },
      },
    });
    const combinedViolations = runCoreGuardrails({
      repoRoot: root,
      config: configWithAssets,
      binaryAssetPaths: ["assets/non-utf8.bin"],
    });
    assert.deepEqual(
      combinedViolations.map((item) => [item.file, item.rule]),
      [
        [".dockerignore", "nul-byte-in-source"],
        ["README.md", "nul-byte-in-source"],
        ["bad-encoding.ts", "invalid-utf8-in-source"],
        ["lib.rs", "nul-byte-in-source"],
        ["notes.txt", "nul-byte-in-source"],
        ["payload.dat", "nul-byte-in-source"],
      ],
    );

    for (const invalid of ["../escape.bin", "lib.rs", ".dockerignore"]) {
      assert.throws(
        () => runCoreGuardrails({ repoRoot: root, config, binaryAssetPaths: [invalid] }),
        /Invalid binaryAssetPaths entry/,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCoreGuardrails applies scanRoots to code checks and excludePaths uniformly", () => {
  const root = initTempGitRepo("repo-kit-scope-");
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "fixture"), { recursive: true });
    mkdirSync(join(root, "migrations"), { recursive: true });
    writeFileSync(join(root, "src/big.ts"), "export const value = 1;\n".repeat(12), "utf8");
    writeFileSync(join(root, "src/lib.rs"), "pub fn ready() -> bool { true }\n", "utf8");
    writeFileSync(join(root, "clippy.toml"), "too-many-lines-threshold = 150\n", "utf8");
    writeFileSync(join(root, "fixture/big.ts"), "export const value = 1;\n".repeat(12), "utf8");
    writeFileSync(join(root, "fixture/binary.dat"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(
      join(root, "migrations/init.sql"),
      "CREATE TABLE public.items (id integer);\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: root });

    const config = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1,
        organizationId: 2,
        operatorActorIds: [3],
      },
      guardrails: {
        limits: { mode: "zero-debt", maxFileLines: 5 },
        scanRoots: ["src"],
        excludePaths: ["fixture"],
        sql: { allowedSchemas: ["ledger"], runtimeGrantees: [] },
      },
    });
    const violations = runCoreGuardrails({ repoRoot: root, config });
    assert.deepEqual(
      violations.map((item) => [item.file, item.rule]),
      [
        ["migrations/init.sql", "sql-schema"],
        ["src/big.ts", "file-size-limit"],
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCoreGuardrailsReport separates soft warnings from blocking violations", () => {
  const root = initTempGitRepo("repo-kit-soft-warnings-");
  try {
    writeFileSync(join(root, "advisory.ts"), "export const value = 1;\n".repeat(7), "utf8");
    execFileSync("git", ["add", "."], { cwd: root });
    const config = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1,
        organizationId: 2,
        operatorActorIds: [3],
      },
      guardrails: {
        limits: {
          mode: "zero-debt",
          warnFileLines: 5,
          maxFileLines: 10,
          warnFunctionLines: 5,
          maxFunctionLines: 10,
        },
      },
    });
    const report = runCoreGuardrailsReport({ repoRoot: root, config });
    assert.deepEqual(report.violations, []);
    assert.deepEqual(
      report.warnings.map((entry) => [entry.file, entry.rule]),
      [["advisory.ts", "file-size-warning"]],
    );
    assert.deepEqual(runCoreGuardrails({ repoRoot: root, config }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
