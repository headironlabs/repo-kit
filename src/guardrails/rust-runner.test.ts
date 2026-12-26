import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineRepoKitConfig } from "../config.ts";
import {
  checkRustCrateGraph,
  checkRustModuleLayout,
  checkRustTooManyLinesAllow,
  collectTrackedRepositoryFiles,
  parseCargoLockPackages,
  parseCargoPackageAndDeps,
  runCoreGuardrails,
} from "./index.ts";

test("checkRustModuleLayout and checkRustTooManyLinesAllow catch layout and allow violations", () => {
  const layoutViolations = checkRustModuleLayout([
    { path: "packages/core/src/utils.rs", content: "pub fn x() {}\n" },
    { path: "packages/core/src/billing.rs", content: "pub mod sub;\n" },
    { path: "packages/core/src/billing/sub.rs", content: "pub fn s() {}\n" },
    {
      path: "packages/core/src/engine.rs",
      content: '#[path = "alt.rs"]\nmod alt;\n#[cfg(test)]\nmod tests;\n',
    },
    {
      path: "packages/core/src/parser.rs",
      content: '#[cfg(test)]\nmod tests {\n    include!("extra.rs");\n}\n',
    },
  ]);
  assert.ok(layoutViolations.length >= 5);

  const allowViolations = checkRustTooManyLinesAllow([
    {
      path: "packages/core/src/a.rs",
      content:
        "#[allow(clippy::too_many_lines)]\npub fn bad() {}\n#[cfg_attr(not(test), allow(clippy::too_many_lines))]\npub fn also_bad() {}\n#[cfg(test)]\nmod t {\n    #[allow(clippy::too_many_lines)]\n    fn ok_test() {}\n}\n",
    },
  ]);
  assert.equal(allowViolations.length, 2);
});

test("parseCargoPackageAndDeps, parseCargoLockPackages, and checkRustCrateGraph enforce zero-IO and DAG", () => {
  const parsed = parseCargoPackageAndDeps(
    [
      "[package]",
      'name = "acme-core"',
      "[dependencies]",
      'renamed = { version = "1", package = "tokio" }',
      "[target.'cfg(unix)'.dependencies.net_alias]",
      'package = "socket2"',
    ].join("\n"),
  );
  assert.equal(parsed.name, "acme-core");
  assert.deepEqual(parsed.dependencies.sort(), ["socket2", "tokio"]);
  assert.deepEqual(parseCargoLockPackages('[[package]]\nname = "acme-core"\nversion = "0.1.0"\n'), [
    "acme-core",
  ]);

  const violations = checkRustCrateGraph(
    [
      {
        path: "packages/leaf/Cargo.toml",
        content:
          '[package]\nname = "acme-leaf"\n[dependencies]\ntokio = "1"\nacme-api = { path = "../api" }\n',
      },
      {
        path: "packages/leaf/src/lib.rs",
        content: 'use ::std::fs::read;\npub fn run() { println!("hi"); }\n',
      },
      {
        path: "packages/api/Cargo.toml",
        content: '[package]\nname = "acme-api"\n[dependencies]\nacme-leaf = { path = "../leaf" }\n',
      },
      { path: "Cargo.lock", content: '[[package]]\nname = "aws-lc-rs"\nversion = "1.0.0"\n' },
    ],
    {
      enforceModuleLayout: true,
      zeroIoLeafCrates: ["acme-leaf"],
      crateDependencyAllowlist: { "acme-api": [] },
      forbiddenLockPackages: ["aws-lc-rs"],
    },
  );
  assert.ok(violations.some((v) => v.rule === "zero-io-leaf" && v.message.includes("tokio")));
  assert.ok(violations.some((v) => v.rule === "zero-io-leaf" && v.message.includes("std::fs")));
  assert.ok(violations.some((v) => v.rule === "zero-io-leaf" && v.message.includes("println")));
  assert.ok(violations.some((v) => v.rule === "rust-crate-dag" && v.message.includes("cycle")));
  assert.ok(violations.some((v) => v.rule === "forbidden-lock-package"));
});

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
    execFileSync(
      "git",
      [
        "update-index",
        "--add",
        "--cacheinfo",
        "100644,e69de29bb2d1d6434b8b29ae775ad8c2e48c5391,linked-dir/escape.ts",
      ],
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
