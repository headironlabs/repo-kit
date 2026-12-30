import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkClippyThreshold, checkFileLineLimits, checkFunctionLineLimits } from "./index.ts";

test("checkFileLineLimits supports zero-debt and ignores generated files", () => {
  const ok = "export const value = 1;\n".repeat(500);
  const long = "export const value = 1;\n".repeat(501);
  assert.deepEqual(checkFileLineLimits([{ path: "src/ok.ts", content: ok }]), []);
  assert.equal(checkFileLineLimits([{ path: "src/long.ts", content: long }]).length, 1);
  assert.deepEqual(checkFileLineLimits([{ path: "src/generated/out.ts", content: long }]), []);
  assert.deepEqual(checkFileLineLimits([{ path: "docs/long.md", content: long }]), []);
  assert.deepEqual(
    checkFileLineLimits([{ path: "src/sample.test.ts", content: long }], {
      mode: "zero-debt",
      includeTestsInFileSize: false,
    }),
    [],
  );
});

test("checkFunctionLineLimits enforces zero-debt caps for TS and Rust including raw identifiers", () => {
  const tsBody = "  const x = 1;\n".repeat(151);
  const tsLong = `export function bigHelper() {\n${tsBody}  return x;\n}\n`;
  assert.equal(checkFunctionLineLimits([{ path: "src/a.ts", content: tsLong }]).length, 1);
  assert.deepEqual(
    checkFunctionLineLimits([{ path: "src/ok.ts", content: "export const ok = () => 1;\n" }]),
    [],
  );

  const rsLong = `pub trait T { fn decl(&self); }\npub fn huge(input: [u8; 4]) -> u8 {\n${"    let y = input[0];\n".repeat(151)}    y\n}\n`;
  const rsViolations = checkFunctionLineLimits([{ path: "src/lib.rs", content: rsLong }]);
  assert.equal(rsViolations.length, 1);
  assert.match(rsViolations[0]!.message, /\(huge\)/);

  const rsRaw = `pub fn r#match() -> u8 {\n${"    let y = 1;\n".repeat(151)}    y\n}\n`;
  const rsRawViolations = checkFunctionLineLimits([{ path: "src/raw.rs", content: rsRaw }]);
  assert.equal(rsRawViolations.length, 1);
  assert.match(rsRawViolations[0]!.message, /\(match\)/);

  const rsWithTest = `pub fn small() -> u8 { 1 }\n#[cfg(test)]\nmod tests {\n    fn big_test() {\n${"        let _ = 1;\n".repeat(160)}    }\n}\n`;
  assert.deepEqual(
    checkFunctionLineLimits([{ path: "src/lib.rs", content: rsWithTest }], {
      mode: "zero-debt",
      includeTestsInFileSize: false,
    }),
    [],
  );
});

test("checkFileLineLimits rejects escaping ratchet baseline paths", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-limits-"));
  try {
    assert.throws(
      () =>
        checkFileLineLimits(
          [],
          { mode: "ratchet", fileSizeBaselinePath: "../outside.json" },
          { repoRoot: root },
        ),
      /escapes repoRoot/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkFunctionLineLimits ratchet mode tracks named functions and flags anonymous overflow", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-fn-ratchet-"));
  try {
    const body = "  const v = 1;\n".repeat(152);
    const files = [
      { path: "src/service.ts", content: `export function bigNamed() {\n${body}  return v;\n}\n` },
      { path: "src/anon.ts", content: `export default (() => {\n${body}  return v;\n})();\n` },
    ];
    const initViolations = checkFunctionLineLimits(
      files,
      { mode: "ratchet", functionLengthBaselinePath: "tools/fn-baseline.json" },
      { repoRoot: root, initBaseline: true },
    );
    assert.equal(
      initViolations.some((v) => v.file === "src/service.ts"),
      false,
    );
    const checkViolations = checkFunctionLineLimits(
      [
        {
          path: "src/service.ts",
          content: `export function bigNamed() {\n${body}  const extra = 2;\n  return v + extra;\n}\n`,
        },
        { path: "src/other.ts", content: `export function another() {\n${body}  return v;\n}\n` },
      ],
      { mode: "ratchet", functionLengthBaselinePath: "tools/fn-baseline.json" },
      { repoRoot: root },
    );
    assert.ok(checkViolations.some((v) => v.rule === "ratchet-regressed"));
    assert.ok(checkViolations.some((v) => v.rule === "function-length-limit"));
    assert.ok(
      checkFunctionLineLimits(
        [{ path: "src/anon.ts", content: `run(() => {\n${body}  return v;\n});\n` }],
        { mode: "ratchet", functionLengthBaselinePath: "tools/fn-baseline.json" },
        { repoRoot: root },
      ).some((v) => v.rule === "anonymous-function-length"),
    );
    const testFile = {
      path: "src/sample.test.ts",
      content: `export function hugeTest() {\n${body}  return v;\n}\n`,
    };
    assert.equal(
      checkFunctionLineLimits(
        [testFile],
        {
          mode: "ratchet",
          functionLengthBaselinePath: "tools/fn-baseline.json",
          includeTestsInFileSize: false,
        },
        { repoRoot: root },
      ).some((v) => v.file.startsWith("src/sample.test.ts")),
      false,
    );
    assert.equal(
      checkFunctionLineLimits(
        [testFile],
        {
          mode: "ratchet",
          functionLengthBaselinePath: "tools/fn-baseline.json",
          includeTestsInFileSize: true,
        },
        { repoRoot: root },
      ).some((v) => v.file.startsWith("src/sample.test.ts#") && v.rule === "function-length-limit"),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkClippyThreshold validates clippy.toml with comments and CRLF only when Rust files are present", () => {
  assert.deepEqual(checkClippyThreshold([{ path: "src/index.ts", content: "" }]), []);
  assert.equal(checkClippyThreshold([{ path: "packages/core/src/lib.rs", content: "" }]).length, 1);
  assert.deepEqual(
    checkClippyThreshold([
      { path: "packages/core/src/lib.rs", content: "" },
      {
        path: "clippy.toml",
        content: "# comment\r\ntoo-many-lines-threshold = 1_50 # strict cap\r\n",
      },
    ]),
    [],
  );
  assert.equal(
    checkClippyThreshold([
      { path: "Cargo.toml", content: "[workspace]\n" },
      { path: "clippy.toml", content: "too-many-lines-threshold = 200\n" },
    ]).length,
    1,
  );
  assert.equal(
    checkClippyThreshold([
      { path: "Cargo.toml", content: "[workspace]\n" },
      { path: "clippy.toml", content: 'too-many-lines-threshold = "150"\n' },
    ]).length,
    1,
  );
});
