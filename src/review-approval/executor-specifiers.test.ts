import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractBarePackageName,
  extractModuleSpecifiers,
  UNSAFE_SPECIFIER_PATTERN,
} from "./executor-specifiers.ts";

describe("executor module specifiers: syntax forms", () => {
  it("extracts static imports, re-exports, import type, and reference paths", () => {
    const source = [
      '/// <reference path="types/ambient.d.ts" />',
      '/// <reference path="../shared/global.d.ts" />',
      'import { helper } from "./helper.ts";',
      'import type { Config } from "./types.ts";',
      'import type { Script } from "node:vm";',
      'export { format } from "./format.ts";',
      'export type { Entry } from "yaml";',
      'import equalsModule = require("./legacy.cts");',
      'type InlineType = import("./inline-type.ts").Shape;',
      'import "package-side-effect";',
    ].join("\n");
    const result = extractModuleSpecifiers("tools/entry.ts", source);
    assert.deepEqual(result.localSpecifiers, [
      "./types/ambient.d.ts",
      "../shared/global.d.ts",
      "./helper.ts",
      "./types.ts",
      "./format.ts",
      "./legacy.cts",
      "./inline-type.ts",
    ]);
    assert.deepEqual(result.bareSpecifiers, ["yaml", "package-side-effect"]);
    assert.deepEqual(result.invalidSpecifiers, []);
    assert.equal(result.hasDynamicNonLiteralSpecifier, false);
  });

  it("accepts zero-substitution backtick literals and flags template expressions", () => {
    const literalResult = extractModuleSpecifiers(
      "tools/dynamic.ts",
      "const first = import(`./static-child.ts`);\nconst second = require(`./cjs-child.cjs`);\n",
    );
    assert.deepEqual(literalResult.localSpecifiers, ["./static-child.ts", "./cjs-child.cjs"]);
    assert.equal(literalResult.hasDynamicNonLiteralSpecifier, false);

    const templateResult = extractModuleSpecifiers(
      "tools/dynamic.ts",
      "const target = 'child';\nconst loaded = import(`./${target}.ts`);\n",
    );
    assert.deepEqual(templateResult.localSpecifiers, []);
    assert.equal(templateResult.hasDynamicNonLiteralSpecifier, true);
  });

  it("handles dynamic import options and rejects non-literal import type arguments", () => {
    const withOptions = extractModuleSpecifiers(
      "tools/options.ts",
      'import("./data.json", { with: { type: "json" } });',
    );
    assert.deepEqual(withOptions.localSpecifiers, ["./data.json"]);
    assert.equal(withOptions.hasDynamicNonLiteralSpecifier, false);
    assert.equal(withOptions.hasUnsafeLoaderReference, false);

    const dynamicImportOnly = extractModuleSpecifiers(
      "tools/options.ts",
      "const loaded = import(dynamicUrl);",
    );
    assert.equal(dynamicImportOnly.hasDynamicNonLiteralSpecifier, true);
    assert.equal(dynamicImportOnly.hasUnsafeLoaderReference, false);

    const spreadImport = extractModuleSpecifiers(
      "tools/options.ts",
      "const loaded = import(dynamicUrl, ...extraOptions);",
    );
    assert.equal(spreadImport.hasDynamicNonLiteralSpecifier, true);
    assert.equal(spreadImport.hasUnsafeLoaderReference, true);

    const dynamicType = extractModuleSpecifiers(
      "tools/options.ts",
      "type Broken = import(typeof variableName);",
    );
    assert.equal(dynamicType.hasDynamicNonLiteralSpecifier, true);
    assert.equal(dynamicType.hasUnsafeLoaderReference, true);
  });
});

describe("executor module specifiers: resolve and spread enforcement", () => {
  it("accepts single literal argument for require.resolve and import.meta.resolve", () => {
    const source = [
      'const localPath = require.resolve("./local.ts");',
      'const metaPath = import.meta.resolve("./meta.ts");',
      'const packagePath = require.resolve("yaml");',
    ].join("\n");
    const result = extractModuleSpecifiers("tools/resolve.ts", source);
    assert.deepEqual(result.localSpecifiers, ["./local.ts", "./meta.ts"]);
    assert.deepEqual(result.bareSpecifiers, ["yaml"]);
    assert.deepEqual(result.invalidSpecifiers, []);
    assert.equal(result.hasDynamicNonLiteralSpecifier, false);
  });

  it("flags multi-argument require.resolve and import.meta.resolve calls", () => {
    const requireWithOptions = extractModuleSpecifiers(
      "tools/resolve.ts",
      'require.resolve("./local.ts", { paths: ["/other"] });',
    );
    assert.equal(requireWithOptions.hasDynamicNonLiteralSpecifier, true);

    const metaWithBase = extractModuleSpecifiers(
      "tools/resolve.ts",
      'import.meta.resolve("./local.ts", "file:///other/");',
    );
    assert.equal(metaWithBase.hasDynamicNonLiteralSpecifier, true);

    const dynamicResolve = extractModuleSpecifiers(
      "tools/resolve.ts",
      "require.resolve(moduleName);",
    );
    assert.equal(dynamicResolve.hasDynamicNonLiteralSpecifier, true);
  });

  it("flags spread elements and excess arguments in dynamic import()", () => {
    const spreadOptions = extractModuleSpecifiers(
      "tools/spread.ts",
      'import("./local.ts", ...extraOptions);',
    );
    assert.equal(spreadOptions.hasDynamicNonLiteralSpecifier, true);

    const spreadSpecifier = extractModuleSpecifiers("tools/spread.ts", "import(...arguments);");
    assert.equal(spreadSpecifier.hasDynamicNonLiteralSpecifier, true);

    const tooManyArguments = extractModuleSpecifiers(
      "tools/spread.ts",
      'import("./local.ts", {}, extraValue);',
    );
    assert.equal(tooManyArguments.hasDynamicNonLiteralSpecifier, true);
  });
});

describe("executor module specifiers: loader aliasing and dangerous builtins", () => {
  it("flags bracket access, loader aliasing, and globalThis.require abuse", () => {
    const bracketLiteralCall = extractModuleSpecifiers(
      "tools/unsafe.ts",
      'module["require"]("./x.ts");',
    );
    assert.deepEqual(bracketLiteralCall.localSpecifiers, ["./x.ts"]);
    assert.equal(bracketLiteralCall.hasDynamicNonLiteralSpecifier, false);

    const cases = [
      'module["require"](dynamicTarget);',
      'const aliasRequire = module["require"];',
      'process["dlopen"](moduleObject, "addon.node");',
      "const resolver = require.resolve;",
      "const metaResolver = import.meta.resolve;",
      "const globalLoader = globalThis.require;",
      'globalThis["require"](dynamicTarget);',
      "const { createRequire } = nodeModule;",
      "const { getBuiltinModule } = process;",
      'process[dynamicKey]("node:fs");',
      "const copiedRequire = require;",
      "const object = { require };",
      "require.main.require(target);",
      'require.main["require"](target);',
      "require.main?.require(target);",
      "(0, eval)(source);",
      "const { eval: runEval } = globalThis;",
      "const { Function: DynamicFunction } = globalThis;",
      "const { require: loadModule } = globalThis;",
      'globalThis["Function"];',
      "Reflect.apply(eval, null, [source]);",
      'Reflect.construct(Function, ["return 1"]);',
    ];
    for (const source of cases) {
      const result = extractModuleSpecifiers("tools/unsafe.ts", source);
      assert.equal(result.hasDynamicNonLiteralSpecifier, true, `expected unsafe: ${source}`);
      assert.equal(result.hasUnsafeLoaderReference, true, `expected unsafe loader: ${source}`);
    }
  });

  it("permits safe globalThis.require call with literal and safe property references", () => {
    const safeCall = extractModuleSpecifiers(
      "tools/safe.ts",
      'globalThis.require("./local.cjs");\nconst entry = { require: 1 };\ntype Shape = { require: string };\n',
    );
    assert.deepEqual(safeCall.localSpecifiers, ["./local.cjs"]);
    assert.equal(safeCall.hasDynamicNonLiteralSpecifier, false);
  });

  it("distinguishes safe and unsafe node:module exports", () => {
    const safeImport = extractModuleSpecifiers(
      "tools/module.ts",
      'import { isBuiltin, stripTypeScriptTypes } from "node:module";\nexport { isBuiltin as checkBuiltin } from "node:module";',
    );
    assert.equal(safeImport.hasDynamicNonLiteralSpecifier, false);

    const unsafeClauses = [
      'import nodeModule from "node:module";',
      'import * as nodeModule from "node:module";',
      'import { createRequire } from "node:module";',
      'import { createRequire as makeLoader } from "node:module";',
      'import "node:module";',
      'export * from "node:module";',
      'export * as nodeModule from "node:module";',
      'export { registerHooks } from "node:module";',
    ];
    for (const source of unsafeClauses) {
      const result = extractModuleSpecifiers("tools/module.ts", source);
      assert.equal(result.hasDynamicNonLiteralSpecifier, true, `expected unsafe: ${source}`);
    }
  });

  it("flags node:vm, unsafe process.getBuiltinModule, eval, and Function", () => {
    const safeBuiltin = extractModuleSpecifiers(
      "tools/builtin.ts",
      'const filesystem = process.getBuiltinModule("node:fs");',
    );
    assert.equal(safeBuiltin.hasDynamicNonLiteralSpecifier, false);

    const unsafeCases = [
      'import { runInNewContext } from "node:vm";',
      'import vm from "vm";',
      'process.getBuiltinModule("node:module");',
      'process.getBuiltinModule("node:vm");',
      "process.getBuiltinModule(targetName);",
      'process.getBuiltinModule("node:fs", extraArgument);',
      "const getter = process.getBuiltinModule;",
      'eval("1 + 1");',
      'Function("return 1");',
      'new globalThis.Function("return 1");',
    ];
    for (const source of unsafeCases) {
      const result = extractModuleSpecifiers("tools/unsafe-builtin.ts", source);
      assert.equal(result.hasDynamicNonLiteralSpecifier, true, `expected unsafe: ${source}`);
    }
  });
});

describe("executor module specifiers: validation and routing", () => {
  it("routes bare package names and rejects subpath traversal", () => {
    assert.equal(extractBarePackageName("yaml"), "yaml");
    assert.equal(extractBarePackageName("@scope/package/sub/path"), "@scope/package");
    assert.equal(extractBarePackageName("package/../escape"), null);
    assert.equal(extractBarePackageName("@scope/package/./entry"), null);
    assert.equal(extractBarePackageName("@scope/package/"), null);
    assert.equal(extractBarePackageName("/absolute/path"), null);
    assert.equal(extractBarePackageName("file:///etc/passwd"), null);
    assert.equal(extractBarePackageName("@only-scope"), null);

    const traversal = extractModuleSpecifiers(
      "tools/route.ts",
      'import escape from "yaml/../secret.ts";',
    );
    assert.deepEqual(traversal.invalidSpecifiers, ["yaml/../secret.ts"]);
    assert.deepEqual(traversal.bareSpecifiers, []);
  });

  it("rejects backslashes, control characters, query, fragment, and percent encoding", () => {
    const invalidInputs = [
      "./bad\\path.ts",
      "./bad\0path.ts",
      "./bad\npath.ts",
      "./bad?query=1",
      "./bad#fragment",
      "./bad%2e%2e.ts",
    ];
    for (const specifier of invalidInputs) {
      assert.equal(
        UNSAFE_SPECIFIER_PATTERN.test(specifier),
        true,
        `expected unsafe pattern: ${JSON.stringify(specifier)}`,
      );
      const literal = JSON.stringify(specifier);
      const result = extractModuleSpecifiers("tools/invalid.ts", `import value from ${literal};`);
      assert.deepEqual(result.invalidSpecifiers, [specifier]);
      assert.deepEqual(result.localSpecifiers, []);
      assert.deepEqual(result.bareSpecifiers, []);
    }
  });

  it("routes dot and double-dot specifiers as local specifiers", () => {
    const source = [
      'import current from ".";',
      'import parent from "..";',
      'import sibling from "./sibling.ts";',
      'import upper from "../upper.ts";',
    ].join("\n");
    const result = extractModuleSpecifiers("tools/local.ts", source);
    assert.deepEqual(result.localSpecifiers, [".", "..", "./sibling.ts", "../upper.ts"]);
    assert.deepEqual(result.bareSpecifiers, []);
    assert.deepEqual(result.invalidSpecifiers, []);
    assert.equal(result.hasDynamicNonLiteralSpecifier, false);
  });
});
