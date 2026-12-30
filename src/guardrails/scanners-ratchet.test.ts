import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  countRustProductionLines,
  evaluateRatchet,
  expandRustUsePaths,
  readRatchetConfig,
  stripRustCommentsAndStrings,
  writeRatchetConfig,
} from "./index.ts";

test("stripRustCommentsAndStrings preserves lifetimes and strips nested comments and raw/byte/c strings", () => {
  const source = [
    "pub fn parse<'a>(input: &'a str) -> &'a str {",
    '    // std::fs::read("x")',
    "    /* outer /* std::net::TcpStream */ still comment */",
    '    let a = c"std::thread";',
    '    let b = cr#"std::process"#;',
    '    let c = br##"nested "# std::env"##;',
    "    let d = b'\\n';",
    '    let e = bar"x";',
    "    let _ = std::io::stdin();",
    "    input",
    "}",
  ].join("\n");
  const stripped = stripRustCommentsAndStrings(source);
  for (const hidden of ["std::fs", "TcpStream", "std::thread", "std::process", "std::env"]) {
    assert.ok(!stripped.includes(hidden), `expected ${hidden} to be stripped`);
  }
  assert.ok(stripped.includes("<'a>"));
  assert.ok(stripped.includes("&'a str"));
  assert.ok(stripped.includes("bar"));
  assert.ok(stripped.includes("std::io::stdin"));
});

test("expandRustUsePaths handles leading ::, nested braces, self, aliases, and missing semicolons", () => {
  const paths = expandRustUsePaths(
    "use ::std::{fs, io::{self, stdin as input_stream}, time::SystemTime};\n",
  );
  assert.deepEqual(paths, ["std::fs", "std::io", "std::io::stdin", "std::time::SystemTime"]);
  assert.deepEqual(expandRustUsePaths("use::std::fs;\nuse{std::net, std::env};\n"), [
    "std::fs",
    "std::net",
    "std::env",
  ]);
  assert.deepEqual(expandRustUsePaths("pub(crate)use std::process;\n"), ["std::process"]);
  assert.deepEqual(expandRustUsePaths("let r#use = 1; mod::use std::fs;\n"), []);
  assert.deepEqual(
    expandRustUsePaths(
      "fn f<'a>(x: &'a str) -> impl Sized + use<'a> { x } use std::fs::File as r#type;\n",
    ),
    ["std::fs::File"],
  );
  assert.deepEqual(expandRustUsePaths("use *;\nuse*;\n"), ["*", "*"]);
  assert.deepEqual(expandRustUsePaths("use " + " ".repeat(5000) + "std::fs"), []);
  assert.deepEqual(expandRustUsePaths("use std::fs" + " ".repeat(5000) + "not_an_alias;"), [
    "std::fsnot_an_alias",
  ]);
});

test("countRustProductionLines excludes inline cfg(test) blocks including CRLF and indented attributes", () => {
  const lfSource = [
    "pub fn add(a: u32, b: u32) -> u32 {",
    "    a + b",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    #[test]",
    "    fn adds() {",
    "        assert_eq!(super::add(1, 2), 3);",
    "    }",
    "}",
  ].join("\n");
  assert.equal(countRustProductionLines(lfSource), 4);

  const crlfIndented = [
    "mod inner {",
    "    pub fn ok() -> u32 { 1 }",
    "    #[cfg(test)]",
    "    mod tests {",
    "        #[test]",
    "        fn works() {}",
    "    }",
    "}",
  ].join("\r\n");
  assert.equal(countRustProductionLines(crlfIndented), 3);
});

function withTempRatchetRoot(run: (root: string, ratchetPath: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-ratchet-"));
  try {
    const ratchetPath = join(root, "tools", "file-size-ratchet.json");
    run(root, ratchetPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("ratchet config initializes baseline, rejects duplicates, and enforces monotonic updates", () => {
  withTempRatchetRoot((root, ratchetPath) => {
    const init = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      workspaceRoot: root,
      threshold: 100,
      lineCounts: new Map([
        ["src/big.ts", 140],
        ["src/small.ts", 50],
      ]),
      initBaseline: true,
    });
    assert.equal(init.baselineUpdated, true);
    assert.equal(init.baselineCount, 1);
    assert.deepEqual(init.violations, []);

    assert.throws(
      () =>
        evaluateRatchet({
          ratchetPath,
          ratchetRelPath: "tools/file-size-ratchet.json",
          workspaceRoot: root,
          threshold: 100,
          lineCounts: new Map([["src/big.ts", 200]]),
          initBaseline: true,
        }),
      /already exists/,
    );

    const regressed = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      workspaceRoot: root,
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 155]]),
    });
    assert.equal(regressed.violations[0]?.rule, "ratchet-regressed");

    const tightened = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      workspaceRoot: root,
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 120]]),
      writeBaseline: true,
    });
    assert.equal(tightened.config.baseline["src/big.ts"], 120);

    const stale = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      workspaceRoot: root,
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 90]]),
    });
    assert.equal(stale.violations[0]?.rule, "stale-baseline");
    assert.ok(readFileSync(ratchetPath, "utf8").endsWith("\n"));
  });
});

test("ratchet config rejects symlinks, symlinked parents, prototype keys, and FIFOs", () => {
  withTempRatchetRoot((root, ratchetPath) => {
    evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      workspaceRoot: root,
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 140]]),
      initBaseline: true,
    });

    const symlinkPath = join(root, "tools", "link.json");
    symlinkSync(ratchetPath, symlinkPath);
    assert.throws(
      () => readRatchetConfig(symlinkPath, "link.json", [], undefined, root),
      /ELOOP|non-symlink/,
    );
    assert.throws(
      () => writeRatchetConfig(symlinkPath, { baseline: {}, exempt: {} }, root),
      /ELOOP|non-symlink/,
    );

    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const symlinkParent = join(root, "tools", "linked-dir");
    symlinkSync(outside, symlinkParent);
    assert.throws(
      () =>
        writeRatchetConfig(join(symlinkParent, "ratchet.json"), { baseline: {}, exempt: {} }, root),
      /symlink|regular directory/i,
    );

    const danglingLink = join(root, "tools", "dangling.json");
    symlinkSync(join(root, "tools", "does-not-exist.json"), danglingLink);
    assert.throws(
      () =>
        evaluateRatchet({
          ratchetPath: danglingLink,
          ratchetRelPath: "tools/dangling.json",
          workspaceRoot: root,
          threshold: 100,
          lineCounts: new Map([["src/big.ts", 140]]),
          initBaseline: true,
        }),
      /already exists/,
    );
    assert.throws(
      () =>
        evaluateRatchet({
          ratchetPath: danglingLink,
          ratchetRelPath: "tools/dangling.json",
          workspaceRoot: root,
          threshold: 100,
          lineCounts: new Map([["src/big.ts", 140]]),
        }),
      /non-symlink/,
    );

    const protoPath = join(root, "tools", "proto.json");
    writeFileSync(protoPath, '{"baseline":{"__proto__":120},"exempt":{}}\n', "utf8");
    assert.throws(
      () => readRatchetConfig(protoPath, "tools/proto.json", [], undefined, root),
      /Invalid ratchet key/,
    );
    assert.throws(
      () =>
        evaluateRatchet({
          ratchetPath: join(root, "tools", "proto-init.json"),
          ratchetRelPath: "tools/proto-init.json",
          workspaceRoot: root,
          threshold: 100,
          lineCounts: new Map([["__proto__", 140]]),
          initBaseline: true,
        }),
      /Invalid ratchet key/,
    );
    assert.throws(
      () =>
        writeRatchetConfig(
          join(root, "tools", "proto-write.json"),
          { baseline: JSON.parse('{"__proto__":140}') as Record<string, number>, exempt: {} },
          root,
        ),
      /Invalid ratchet key/,
    );

    if (process.platform !== "win32") {
      const fifoPath = join(root, "tools", "ratchet.fifo");
      execFileSync("mkfifo", [fifoPath]);
      assert.throws(
        () => readRatchetConfig(fifoPath, "tools/ratchet.fifo", [], undefined, root),
        /non-symlink/,
      );
      assert.throws(
        () => writeRatchetConfig(fifoPath, { baseline: {}, exempt: {} }, root),
        /non-symlink/,
      );
    }
  });
});
