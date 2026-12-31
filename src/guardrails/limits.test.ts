import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkClippyThreshold,
  checkFileLineLimits,
  checkFunctionLineLimits,
  evaluateFileLineLimits,
  evaluateFunctionLineLimits,
} from "./index.ts";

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

test("checkFunctionLineLimits exempts describe/suite container callbacks only in test files", () => {
  const padding = "  const step = 1;\n".repeat(12);
  const suiteForms = [
    'describe("plain", () => {\n',
    'describe.only("only", function () {\n',
    'describe.skip("skip", () => {\n',
    'describe.todo("todo", () => {\n',
    'describe.concurrent("concurrent", () => {\n',
    'suite("suite", () => {\n',
    'suite.only("suiteOnly", () => {\n',
    'suite.skip("suiteSkip", () => {\n',
    'suite.todo("suiteTodo", () => {\n',
    'suite.concurrent("suiteConcurrent", () => {\n',
    'describe.skip.concurrent("chained", () => {\n',
  ];
  const testContent = suiteForms.map((head) => `${head}${padding}});\n`).join("\n");
  assert.deepEqual(
    checkFunctionLineLimits([{ path: "src/feature.test.ts", content: testContent }], {
      mode: "zero-debt",
      maxFunctionLines: 8,
      includeTestsInFileSize: true,
    }),
    [],
  );

  // Named helper functions and individual it/test callbacks inside describe stay enforced.
  const nestedContent = [
    'describe("outer", () => {',
    "  function localHelper() {",
    padding.trimEnd(),
    "  }",
    '  it("long case", () => {',
    padding.trimEnd(),
    "  });",
    '  test("short case", () => {',
    "    const ok = 1;",
    "    void ok;",
    "  });",
    "  void localHelper;",
    "});",
    "",
  ].join("\n");
  const nestedReport = evaluateFunctionLineLimits(
    [{ path: "src/feature.test.ts", content: nestedContent }],
    {
      mode: "zero-debt",
      warnFunctionLines: 5,
      maxFunctionLines: 8,
      includeTestsInFileSize: true,
    },
  );
  assert.deepEqual(
    nestedReport.violations.map((entry) => entry.line),
    [2, 16],
  );
  assert.equal(nestedReport.warnings.length, 0);

  // In non-test files, describe callbacks are NOT exempt.
  assert.equal(
    checkFunctionLineLimits(
      [{ path: "src/helper.ts", content: `describe("not a test", () => {\n${padding}});\n` }],
      { mode: "zero-debt", maxFunctionLines: 8, includeTestsInFileSize: true },
    ).length,
    1,
  );
});

test("evaluateFileLineLimits and evaluateFunctionLineLimits emit two-tier soft warnings", () => {
  const limits = {
    mode: "zero-debt" as const,
    warnFileLines: 5,
    maxFileLines: 8,
    warnFunctionLines: 5,
    maxFunctionLines: 8,
  };
  const fileReport = evaluateFileLineLimits(
    [
      { path: "src/silent.ts", content: "export const a = 1;\n".repeat(5) },
      { path: "src/warn.ts", content: "export const a = 1;\n".repeat(6) },
      { path: "src/exact-max.ts", content: "export const a = 1;\n".repeat(8) },
      { path: "src/fail.ts", content: "export const a = 1;\n".repeat(9) },
    ],
    limits,
  );
  assert.deepEqual(
    fileReport.violations.map((entry) => [entry.file, entry.rule]),
    [["src/fail.ts", "file-size-limit"]],
  );
  assert.deepEqual(
    fileReport.warnings.map((entry) => [entry.file, entry.rule]),
    [
      ["src/exact-max.ts", "file-size-warning"],
      ["src/warn.ts", "file-size-warning"],
    ],
  );

  const fnReport = evaluateFunctionLineLimits(
    [
      {
        path: "src/fn.ts",
        content: [
          "export function ok() {\n  const x = 1;\n  const y = 2;\n  return x + y;\n}",
          "export function advisory() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  return a + b + c + d;\n}",
          "export function blocked() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  const d = 4;\n  const e = 5;\n  const f = 6;\n  return a + b + c + d + e + f;\n}",
        ].join("\n"),
      },
      {
        path: "src/lib.rs",
        content: [
          "pub fn advisory_rust() -> u32 {\n    let a = 1;\n    let b = 2;\n    let c = 3;\n    let d = 4;\n    a + b + c + d\n}",
        ].join("\n"),
      },
    ],
    limits,
  );
  assert.deepEqual(
    fnReport.violations.map((entry) => [entry.file, entry.rule]),
    [["src/fn.ts", "function-length-limit"]],
  );
  assert.deepEqual(
    fnReport.warnings.map((entry) => [entry.file, entry.rule]),
    [
      ["src/fn.ts", "function-length-warning"],
      ["src/lib.rs", "function-length-warning"],
    ],
  );
});

test("ratchet mode skips soft warnings on exempt and baselined entries and preserves anonymous depth", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-soft-ratchet-"));
  try {
    const fileBaseline = "tools/file-baseline.json";
    const fnBaseline = "tools/fn-baseline.json";
    const seed = [
      { path: "src/warned.ts", content: "export const a = 1;\n".repeat(7) },
      { path: "src/exempt.ts", content: "export const a = 1;\n".repeat(7) },
      { path: "src/base.ts", content: "export const a = 1;\n".repeat(7) },
    ];
    evaluateFileLineLimits(
      seed,
      { mode: "ratchet", maxFileLines: 8, fileSizeBaselinePath: fileBaseline },
      { repoRoot: root, initBaseline: true },
    );
    writeFileSync(
      join(root, fileBaseline),
      JSON.stringify({
        baseline: { "src/base.ts": 10 },
        exempt: { "src/exempt.ts": { lines: 12, reason: "data-table" } },
      }),
    );
    const fileReport = evaluateFileLineLimits(
      seed,
      {
        mode: "ratchet",
        warnFileLines: 5,
        maxFileLines: 8,
        fileSizeBaselinePath: fileBaseline,
      },
      { repoRoot: root },
    );
    assert.deepEqual(
      fileReport.warnings.map((entry) => entry.file),
      ["src/warned.ts"],
    );
    assert.ok(fileReport.violations.some((entry) => entry.rule === "stale-baseline"));

    const fnBody = "  const x = 1;\n".repeat(5);
    const longBody = "  const x = 1;\n".repeat(9);
    const fnFiles = [
      {
        path: "src/suite.test.ts",
        content: [
          'describe("outer", () => {',
          `  it("warned", () => {\n${fnBody}  });`,
          `  it("blocked", () => {\n${longBody}  });`,
          "});",
        ].join("\n"),
      },
    ];
    evaluateFunctionLineLimits(
      [],
      {
        mode: "ratchet",
        maxFunctionLines: 8,
        functionLengthBaselinePath: fnBaseline,
      },
      { repoRoot: root, initBaseline: true },
    );
    const fnReport = evaluateFunctionLineLimits(
      fnFiles,
      {
        mode: "ratchet",
        warnFunctionLines: 5,
        maxFunctionLines: 8,
        functionLengthBaselinePath: fnBaseline,
        includeTestsInFileSize: true,
      },
      { repoRoot: root },
    );
    assert.deepEqual(
      fnReport.warnings.map((entry) => [entry.file, entry.rule]),
      [["src/suite.test.ts", "function-length-warning"]],
    );
    assert.deepEqual(
      fnReport.violations.map((entry) => [entry.file, entry.rule]),
      [["src/suite.test.ts", "anonymous-function-length"]],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
