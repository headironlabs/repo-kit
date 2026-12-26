import assert from "node:assert/strict";
import test from "node:test";
import {
  checkRustCrateGraph,
  checkRustModuleLayout,
  checkRustTooManyLinesAllow,
  parseCargoLockPackages,
  parseCargoPackageAndDeps,
} from "./index.ts";

test("checkRustModuleLayout and checkRustTooManyLinesAllow catch layout and allow violations", () => {
  const layoutViolations = checkRustModuleLayout([
    { path: "packages/core/src/utils.rs", content: "pub fn x() {}\n" },
    { path: "packages/core/src/billing.rs", content: "pub mod sub;\n" },
    { path: "packages/core/src/billing/sub.rs", content: "pub fn s() {}\n" },
    {
      path: "packages/core/src/engine.rs",
      content: '#[cfg_attr(unix, path = "alt.rs")]\nmod alt;\n#[cfg(test)]\nmod tests;\n',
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
        "#[allow (clippy::too_many_lines)]\npub fn bad() {}\n#[cfg_attr(not(test), allow (clippy::too_many_lines))]\npub fn also_bad() {}\n#[cfg_attr(all(test), allow(clippy::too_many_lines))]\nfn ok_all_test() {}\n#[cfg(test)]\nmod t {\n    #[allow(clippy::too_many_lines)]\n    fn ok_test() {}\n}\n",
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
        path: "Cargo.toml",
        content: "[workspace.dependencies]\nruntime = { version = '1', package = 'tokio' }\n",
      },
      {
        path: "packages/leaf/Cargo.toml",
        content:
          "[package]\nname = 'acme-leaf'\n[dependencies]\nruntime.workspace = true\nacme-api = { path = '../api' }\n",
      },
      {
        path: "packages/leaf/src/lib.rs",
        content:
          '// line 1\nuse std as os;\nuse os::net::TcpStream;\nuse ::std::fs::read;\npub fn run() { os::fs::read("x"); println!("hi"); }\n',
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
  assert.ok(
    violations.some(
      (v) => v.rule === "zero-io-leaf" && v.message.includes("std::net") && v.line === 3,
    ),
  );
  assert.ok(
    violations.some(
      (v) => v.rule === "zero-io-leaf" && v.message.includes("std::fs") && v.line === 4,
    ),
  );
  assert.ok(violations.some((v) => v.rule === "zero-io-leaf" && v.message.includes('alias "os"')));
  assert.ok(violations.some((v) => v.rule === "zero-io-leaf" && v.message.includes("println")));
  assert.ok(violations.some((v) => v.rule === "rust-crate-dag" && v.message.includes("cycle")));
  assert.ok(violations.some((v) => v.rule === "forbidden-lock-package"));
});
