import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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

test("expandRustUsePaths handles leading ::, nested braces, self, and aliases", () => {
  const paths = expandRustUsePaths(
    "use ::std::{fs, io::{self, stdin as input_stream}, time::SystemTime};\n",
  );
  assert.deepEqual(paths, ["std::fs", "std::io", "std::io::stdin", "std::time::SystemTime"]);
});

test("countRustProductionLines excludes inline cfg(test) blocks", () => {
  const source = [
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
  assert.equal(countRustProductionLines(source), 4);
});

test("ratchet config rejects symlinks and supports init, tighten, regress, and stale checks", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-ratchet-"));
  try {
    const ratchetPath = join(root, "tools", "file-size-ratchet.json");
    const init = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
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

    const regressed = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 155]]),
    });
    assert.equal(regressed.violations[0]?.rule, "ratchet-regressed");

    const tightened = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 120]]),
      writeBaseline: true,
    });
    assert.equal(tightened.config.baseline["src/big.ts"], 120);

    const stale = evaluateRatchet({
      ratchetPath,
      ratchetRelPath: "tools/file-size-ratchet.json",
      threshold: 100,
      lineCounts: new Map([["src/big.ts", 90]]),
    });
    assert.equal(stale.violations[0]?.rule, "stale-baseline");

    const symlinkPath = join(root, "tools", "link.json");
    symlinkSync(ratchetPath, symlinkPath);
    assert.throws(() => readRatchetConfig(symlinkPath, "link.json", []), /non-symlink/);
    assert.throws(
      () => writeRatchetConfig(symlinkPath, { baseline: {}, exempt: {} }),
      /non-symlink/,
    );

    assert.ok(readFileSync(ratchetPath, "utf8").endsWith("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
