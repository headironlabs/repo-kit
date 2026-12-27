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
  isInsideCanonicalRoot,
} from "./executor-validator.ts";

const BASE_FREEZE: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
};

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const root = mkdtempSync(path.join(tmpdir(), "repo-kit-closure-"));
  try {
    const canonicalRoot = realpathSync(root);
    mkdirSync(path.join(canonicalRoot, ".github"), { recursive: true });
    mkdirSync(path.join(canonicalRoot, "tools"), { recursive: true });
    writeFileSync(path.join(canonicalRoot, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    callback(canonicalRoot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("AST module specifier extraction", () => {
  it("extracts static forms, template literals, and rejects invalid specifiers", () => {
    const extracted = extractModuleSpecifiers(
      "tools/check.tsx",
      [
        'import { isBuiltin } from "node:module";',
        'const data = await import("./data.json", { with: { type: "json" } });',
        'type ValueType = import("./types.ts").Value;',
        "(require)(`../src/helper.ts`);",
        'require.resolve("./helper.js");',
        'import.meta.resolve("./meta.js");',
        'module.require("./other.ts");',
        'import "/etc/passwd";',
        'import "yaml/../escape";',
        'import "./query.ts?raw=1";',
        'import ".";',
        'import "..";',
      ].join("\n"),
    );
    assert.deepEqual(extracted.localSpecifiers, [
      "./data.json",
      "./types.ts",
      "../src/helper.ts",
      "./helper.js",
      "./meta.js",
      "./other.ts",
      ".",
      "..",
    ]);
    assert.deepEqual(extracted.invalidSpecifiers, [
      "/etc/passwd",
      "yaml/../escape",
      "./query.ts?raw=1",
    ]);
    assert.equal(extracted.hasDynamicNonLiteralSpecifier, false);
  });

  it("enforces single-argument resolve calls and rejects spread import options", () => {
    for (const source of [
      'require.resolve("./a.ts", { paths: ["x"] });',
      'import.meta.resolve("./a.ts", "file:///");',
      'import("./a.ts", ...options);',
      "import(`./${name}.ts`);",
    ]) {
      assert.equal(
        extractModuleSpecifiers("tools/args.ts", source).hasDynamicNonLiteralSpecifier,
        true,
        source,
      );
    }
  });
});

describe("loader bypass and dangerous builtin detection", () => {
  it("allows safe node:module exports, safe getBuiltinModule, and type-only require", () => {
    const safe = extractModuleSpecifiers(
      "tools/safe.ts",
      [
        'import { isBuiltin, type NodeModule } from "node:module";',
        'const fileSystem = process.getBuiltinModule("node:fs");',
        "const kind = typeof require;",
        "const cache = require.cache;",
        "const main = require.main;",
        "interface Custom { require: string; binding(): void; }",
        "export { isBuiltin, type NodeModule, fileSystem, kind, cache, main, type Custom };",
      ].join("\n"),
    );
    assert.equal(safe.hasDynamicNonLiteralSpecifier, false);
    assert.deepEqual(safe.invalidSpecifiers, []);
  });

  it("flags dangerous builtins, aliases, bracket access, destructuring, and references", () => {
    const flaggedCases = [
      'import * as moduleNamespace from "node:module"; moduleNamespace.createRequire(import.meta.url);',
      'import moduleDefault from "node:module";',
      'export { createRequire } from "node:module";',
      'import vm from "node:vm";',
      'process.getBuiltinModule("node:module");',
      "const alias = process.getBuiltinModule;",
      'const loader = process["dlopen"];',
      'const run = globalThis["eval"]("1");',
      'const built = new Function("return 1");',
      "const dynamicValue = import.meta[key];",
      "const leakedRequire = require;",
      "const { createRequire: makeLoader } = helper;",
      "const cachedResolve = require.resolve;",
      "const req = globalThis.require;",
    ];
    for (const source of flaggedCases) {
      assert.equal(
        extractModuleSpecifiers("tools/bad.ts", source).hasDynamicNonLiteralSpecifier,
        true,
        source,
      );
    }
    const referenced = extractModuleSpecifiers(
      "tools/ref.ts",
      '/// <reference path="types.d.ts" />\n/// <reference path="/etc/passwd" />\n',
    );
    assert.deepEqual(referenced.localSpecifiers, ["./types.d.ts"]);
    assert.deepEqual(referenced.invalidSpecifiers, ["/etc/passwd"]);
  });
});

describe("canonical executor module closure", () => {
  it("resolves TSX rewrites, JSON index files, and rejects symlinks and binary modules", () => {
    withTempRepository((canonicalRoot) => {
      mkdirSync(path.join(canonicalRoot, "tools/json-dir"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "src"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "src/escape.ts"), "export const x = 1;\n");
      writeFileSync(path.join(canonicalRoot, "tools/view.tsx"), "export const view = 1;\n");
      writeFileSync(path.join(canonicalRoot, "tools/json-dir/index.json"), '{"ok":true}\n');
      writeFileSync(
        path.join(canonicalRoot, "tools/entry.ts"),
        ['import "./view.js";', 'require("./json-dir");'].join("\n"),
      );
      const validProblems: string[] = [];
      const validRoots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, validProblems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, validRoots, validProblems);
      assert.deepEqual(validProblems, []);

      symlinkSync(
        path.join(canonicalRoot, "missing.ts"),
        path.join(canonicalRoot, "tools/dangling.ts"),
      );
      writeFileSync(path.join(canonicalRoot, "tools/native.node"), "binary");
      writeFileSync(path.join(canonicalRoot, "tools/raw-bin"), Buffer.from([1, 0, 2]));
      writeFileSync(path.join(canonicalRoot, "tools/extless"), 'require("../src/escape.ts");\n');
      writeFileSync(
        path.join(canonicalRoot, "tools/cli"),
        '#!/usr/bin/env node\nrequire("../src/escape.ts");\n',
      );
      writeFileSync(
        path.join(canonicalRoot, "tools/entry.ts"),
        [
          'import "./dangling.ts";',
          'require("./native.node");',
          'require("./raw-bin");',
          'require("./extless");',
        ].join("\n"),
      );
      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, problems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(problems.some((item) => item.includes("not a regular file")));
      assert.ok(!problems.some((item) => item.includes("unresolved local import")));
      assert.ok(problems.some((item) => item.includes("uninspectable binary module")));
      assert.ok(problems.some((item) => item.includes("binary NUL byte")));
      assert.ok(problems.some((item) => item.includes('tools/extless" references non-frozen')));
      assert.ok(problems.some((item) => item.includes('tools/cli" references non-frozen')));
    });
  });

  it("rejects non-canonical root directories and parent-directory symlinks", () => {
    withTempRepository((canonicalRoot) => {
      mkdirSync(path.join(canonicalRoot, "src/sub"), { recursive: true });
      writeFileSync(path.join(canonicalRoot, "src/evil.ts"), "export const evil = true;\n");
      symlinkSync(path.join(canonicalRoot, "src"), path.join(canonicalRoot, "tools/linked"));
      const rootProblems: string[] = [];
      checkTransitiveClosure(
        path.join(canonicalRoot, "tools/linked"),
        BASE_FREEZE,
        [],
        rootProblems,
      );
      checkTransitiveClosure(
        path.join(canonicalRoot, "tools/linked/sub"),
        BASE_FREEZE,
        [],
        rootProblems,
      );
      assert.ok(rootProblems.some((item) => item.includes("not a regular directory")));
      assert.ok(rootProblems.some((item) => item.includes("not canonical")));

      const symlinkProblems: string[] = [];
      collectFrozenClosureRoots(
        canonicalRoot,
        { ...BASE_FREEZE, exactFiles: ["pnpm-lock.yaml", "tools/linked/evil.ts"] },
        symlinkProblems,
      );
      assert.ok(symlinkProblems.some((item) => item.includes("symbolic link")));
      assert.equal(
        isInsideCanonicalRoot(canonicalRoot, path.join(canonicalRoot, "..helpers", "check.ts")),
        true,
      );
      assert.equal(isInsideCanonicalRoot(canonicalRoot, path.dirname(canonicalRoot)), false);
      assert.equal(
        isInsideCanonicalRoot(canonicalRoot, path.join(path.dirname(canonicalRoot), "outside.ts")),
        false,
      );
    });
  });
});

describe("package manifest and directory resolution", () => {
  it("validates directory-only specifiers, extensionless main, and ignores subpath exports", () => {
    withTempRepository((canonicalRoot) => {
      mkdirSync(path.join(canonicalRoot, "tools/helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/nonexistent-main"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/symlink-helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/dir-manifest/package.json"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "tools/missing-helper"), { recursive: true });
      mkdirSync(path.join(canonicalRoot, "src"), { recursive: true });
      writeFileSync(
        path.join(canonicalRoot, "tools/helper/package.json"),
        JSON.stringify({ main: "entry", exports: { "./*": "./*.cjs" } }),
      );
      writeFileSync(path.join(canonicalRoot, "tools/helper/entry.cjs"), "module.exports = 42;\n");
      writeFileSync(
        path.join(canonicalRoot, "tools/check.cjs"),
        'module.exports = require("./helper/");\n',
      );
      const validProblems: string[] = [];
      const validRoots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, validProblems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, validRoots, validProblems);
      assert.deepEqual(validProblems, []);

      const closureFreeze: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: [
          "pnpm-lock.yaml",
          "tools/check.cjs",
          "tools/helper/package.json",
          "tools/helper/entry.cjs",
        ],
        prefixes: [],
        allowedBareImports: ["yaml"],
        frozenPackageJsonScripts: ["check:preflight"],
      };
      const closureProblems: string[] = [];
      const closureRoots = collectFrozenClosureRoots(canonicalRoot, closureFreeze, closureProblems);
      checkTransitiveClosure(canonicalRoot, closureFreeze, closureRoots, closureProblems);
      assert.deepEqual(closureProblems, []);

      writeFileSync(
        path.join(canonicalRoot, "tools/nonexistent-main/package.json"),
        JSON.stringify({ main: "../../src/does-not-exist.cjs" }),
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
          'require("./nonexistent-main");',
          'require("./symlink-helper");',
          'require("./dir-manifest");',
          'require("./missing-helper");',
        ].join("\n"),
      );
      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(canonicalRoot, BASE_FREEZE, problems);
      checkTransitiveClosure(canonicalRoot, BASE_FREEZE, roots, problems);
      assert.ok(problems.some((item) => item.includes("references non-frozen path")));
      assert.ok(problems.some((item) => item.includes("symlink-helper/package.json")));
      assert.ok(problems.some((item) => item.includes("dir-manifest/package.json")));
      assert.ok(
        problems.some((item) => item.includes('unresolved local import "./missing-helper"')),
      );
    });
  });
});
