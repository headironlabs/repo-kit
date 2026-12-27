import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  extractModuleSpecifiers,
} from "./executor-validator.ts";

const BASE_FREEZE: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
};

describe("AST module specifier extraction", () => {
  it("extracts import attributes, import types, and catches bypass forms", () => {
    const extracted = extractModuleSpecifiers(
      "tools/check.tsx",
      [
        'import { createRequire } from "node:module";',
        'const data = await import("./data.json", { with: { type: "json" } });',
        'type T = import("./types.ts").Value;',
        '(require)("../src/evil.ts");',
        'require.resolve("./helper.js");',
        'module.require("./other.ts");',
        'import "/etc/passwd";',
      ].join("\n"),
    );
    assert.deepEqual(extracted.localSpecifiers, [
      "./data.json",
      "./types.ts",
      "../src/evil.ts",
      "./helper.js",
      "./other.ts",
    ]);
    assert.deepEqual(extracted.invalidSpecifiers, ["/etc/passwd"]);
    assert.equal(extracted.hasDynamicNonLiteralSpecifier, true);
  });

  it("flags namespace-imported createRequire calls as dynamic loader references", () => {
    const extracted = extractModuleSpecifiers(
      "tools/namespace-loader.ts",
      [
        'import * as moduleNamespace from "node:module";',
        "const loader = moduleNamespace.createRequire(import.meta.url);",
        'export const loaded = loader("./escape.ts");',
      ].join("\n"),
    );
    assert.equal(extracted.hasDynamicNonLiteralSpecifier, true);
  });
});

describe("canonical executor module closure", () => {
  it("rejects parent-directory symlinks, unallowlisted packages, and directory entrypoints", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-closure-bad-"));
    try {
      const canonicalRoot = realpathSync(root);
      mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/dir-as-file.ts"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "src"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(canonicalRoot, "src/evil.ts"), "export const evil = true;\n");
      writeFileSync(path.join(canonicalRoot, "tools/check.ts"), 'import "unlisted-package";\n');
      symlinkSync(path.join(canonicalRoot, "src"), path.join(canonicalRoot, "tools/linked"));

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(
        canonicalRoot,
        {
          ...BASE_FREEZE,
          exactFiles: ["pnpm-lock.yaml", "tools/linked/evil.ts", "tools/dir-as-file.ts"],
        },
        problems,
      );
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(problems.some((problem) => problem.includes("symbolic link")));
      assert.ok(problems.some((problem) => problem.includes("not a regular file")));
      assert.ok(problems.some((problem) => problem.includes("unallowlisted package")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks both .ts and .js siblings on rewritten local imports", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-closure-sib-"));
    try {
      const canonicalRoot = realpathSync(root);
      mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "src"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(canonicalRoot, "tools/check.ts"), 'import "./helper.js";\n');
      writeFileSync(path.join(canonicalRoot, "tools/helper.ts"), "export const ts = 1;\n");
      writeFileSync(path.join(canonicalRoot, "tools/helper.js"), 'import "../src/escape.ts";\n');
      writeFileSync(path.join(canonicalRoot, "src/escape.ts"), "export const x = 2;\n");

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, problems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(problems.some((problem) => problem.includes("src/escape.ts")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects dangling symlink local imports as not a regular file", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-closure-dangling-"));
    try {
      const canonicalRoot = realpathSync(root);
      mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(canonicalRoot, "tools/check.ts"), 'import "./missing-link.ts";\n');
      symlinkSync(
        path.join(canonicalRoot, "nonexistent-target.ts"),
        path.join(canonicalRoot, "tools/missing-link.ts"),
      );

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, problems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(problems.some((problem) => problem.includes("not a regular file")));
      assert.ok(!problems.some((problem) => problem.includes("unresolved local import")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves and validates package.json main entrypoints for local directory imports", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-closure-package-main-"));
    try {
      const canonicalRoot = realpathSync(root);
      mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/bad-helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/symlink-helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/missing-helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "src"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(canonicalRoot, "src/escape.cjs"), "module.exports = 1;\n");
      writeFileSync(
        path.join(canonicalRoot, "tools/helper/package.json"),
        JSON.stringify({ main: "entry.cjs" }),
      );
      writeFileSync(path.join(canonicalRoot, "tools/helper/entry.cjs"), "module.exports = 42;\n");
      writeFileSync(
        path.join(canonicalRoot, "tools/check.cjs"),
        'module.exports = require("./helper");\n',
      );
      const validProblems: string[] = [];
      const validRoots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, validProblems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, validRoots, validProblems);
      assert.deepEqual(validProblems, []);

      writeFileSync(
        path.join(canonicalRoot, "tools/helper/entry.cjs"),
        'module.exports = require("../../src/escape.cjs");\n',
      );
      writeFileSync(
        path.join(canonicalRoot, "tools/bad-helper/package.json"),
        JSON.stringify({ main: "../../src/escape.cjs" }),
      );
      symlinkSync(
        path.join(canonicalRoot, "tools/helper/package.json"),
        path.join(canonicalRoot, "tools/symlink-helper/package.json"),
      );
      writeFileSync(
        path.join(canonicalRoot, "tools/missing-helper/package.json"),
        JSON.stringify({ main: "missing.cjs" }),
      );
      writeFileSync(
        path.join(canonicalRoot, "tools/check.cjs"),
        [
          'require("./helper");',
          'require("./bad-helper");',
          'require("./symlink-helper");',
          'require("./missing-helper");',
        ].join("\n"),
      );
      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, problems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(
        problems.some((problem) =>
          problem.includes('Frozen module "tools/helper/entry.cjs" references non-frozen file'),
        ),
      );
      assert.ok(
        problems.some((problem) =>
          problem.includes('Frozen module "tools/check.cjs" references non-frozen file'),
        ),
      );
      assert.ok(problems.some((problem) => problem.includes("symlink-helper/package.json")));
      assert.ok(
        problems.some((problem) => problem.includes('unresolved local import "./missing-helper"')),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
