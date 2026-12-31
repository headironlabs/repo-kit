import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  toPosixRelative,
} from "./executor-validator.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["package.json"],
    prefixes: ["tools/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight"],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-validator-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function writeTextFile(canonicalRoot: string, relativePath: string, content = ""): string {
  const fullPath = path.join(canonicalRoot, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  return fullPath;
}

describe("transitive closure inspection", () => {
  it("walks JS, TS, declaration, and extensionless CJS modules while allowing allowlisted imports", () => {
    withTempRepository((root) => {
      const config = createConfig();
      writeTextFile(root, "package.json", "{}\n");
      const entry = writeTextFile(
        root,
        "tools/entry.ts",
        [
          'import { parse } from "yaml";',
          'import { helper } from "./helper.js";',
          'import type { Shape } from "./types.js";',
          "export const result: Shape = { value: parse(helper) };",
        ].join("\n"),
      );
      writeTextFile(
        root,
        "tools/helper.ts",
        'import { value } from "./legacy-mod";\nexport const helper = String(value);\n',
      );
      writeTextFile(root, "tools/types.d.ts", "export interface Shape { value: unknown; }\n");
      writeTextFile(root, "tools/legacy-mod", "module.exports = { value: 42 };\n");

      const problems: string[] = [];
      checkTransitiveClosure(root, config, [entry], problems);
      assert.deepEqual(problems, []);
    });
  });

  it("rejects NUL-byte binaries, .node/.wasm modules, symlinks, and unallowlisted packages", () => {
    withTempRepository((root) => {
      const config = createConfig();
      writeTextFile(root, "package.json", "{}\n");
      const entry = writeTextFile(
        root,
        "tools/entry.ts",
        [
          'import "left-pad";',
          'import "./nul-module.js";',
          'import "./addon.node";',
          'import "./module.wasm";',
          'import "./dangling.js";',
          'import "./parent-link/target.js";',
        ].join("\n"),
      );
      writeTextFile(root, "tools/nul-module.js", "export const bad = 1;\0");
      writeTextFile(root, "tools/addon.node", "binary-addon");
      writeTextFile(root, "tools/module.wasm", "wasm-bytes");
      writeTextFile(root, "tools/real/target.js", "export const ok = 1;\n");
      symlinkSync(path.join(root, "tools/missing.js"), path.join(root, "tools/dangling.js"));
      symlinkSync(path.join(root, "tools/real"), path.join(root, "tools/parent-link"));

      const problems: string[] = [];
      checkTransitiveClosure(root, config, [entry], problems);
      assert.ok(problems.some((item) => item.includes('unallowlisted package "left-pad"')));
      assert.ok(problems.some((item) => item.includes("contains binary NUL byte")));
      assert.ok(problems.some((item) => item.includes('binary module "tools/addon.node"')));
      assert.ok(problems.some((item) => item.includes('binary module "tools/module.wasm"')));
      assert.ok(problems.some((item) => item.includes("dangling.js")));
      assert.ok(problems.some((item) => item.includes("parent-link/target.js")));
    });
  });
});

describe("shebang detection and exactFiles classification", () => {
  it("recognizes env, env -S with assignments, and direct absolute node shebangs", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "scripts/env-node", "scripts/env-assign", "scripts/abs-node"],
        prefixes: [],
      });
      writeTextFile(root, "package.json", "{}\n");
      writeTextFile(root, "scripts/env-node", "#!/usr/bin/env node\nconsole.log(1);\n");
      writeTextFile(root, "scripts/env-assign", "#!/usr/bin/env -S FOO=1 node\nconsole.log(2);\n");
      writeTextFile(root, "scripts/abs-node", "#!/usr/local/bin/node\nconsole.log(3);\n");

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems).map((entry) =>
        toPosixRelative(root, entry),
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(roots, ["scripts/env-node", "scripts/env-assign", "scripts/abs-node"]);
    });
  });

  it("retains node shebang detection when a later line contains a NUL byte", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "scripts/nul-after-shebang"],
        prefixes: [],
      });
      writeTextFile(root, "package.json", "{}\n");
      const entry = writeTextFile(
        root,
        "scripts/nul-after-shebang",
        "#!/usr/bin/env node\nconsole.log(1);\0\n",
      );
      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems);
      assert.deepEqual(problems, []);
      assert.deepEqual(roots, [entry]);

      const closureProblems: string[] = [];
      checkTransitiveClosure(root, config, roots, closureProblems);
      assert.ok(closureProblems.some((item) => item.includes("contains binary NUL byte")));
    });
  });

  it("accepts known inert exactFiles entries and rejects unclassified extensionless entries", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: [
          "LICENSE",
          ".gitignore",
          "package.json",
          "scripts/helper.sh",
          "scripts/posix-hook",
          "scripts/unknown-runner",
        ],
        prefixes: [],
      });
      writeTextFile(root, "LICENSE", "MIT\n");
      writeTextFile(root, ".gitignore", "node_modules/\n");
      writeTextFile(root, "package.json", "{}\n");
      writeTextFile(root, "scripts/helper.sh", "echo helper\n");
      writeTextFile(root, "scripts/posix-hook", "#!/bin/sh\necho hook\n");
      writeTextFile(root, "scripts/unknown-runner", "console.log('mystery');\n");

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems);
      assert.deepEqual(roots, []);
      assert.equal(problems.length, 1);
      assert.match(problems[0]!, /scripts\/unknown-runner.*cannot be classified/);
    });
  });
});

describe("explicit workflow entrypoints", () => {
  it("validates and traverses an extensionless Node entrypoint without a shebang", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "tools/launched-cli"],
        prefixes: ["tools/"],
      });
      writeTextFile(root, "package.json", "{}\n");
      writeTextFile(
        root,
        "tools/launched-cli",
        'import { missing } from "not-allowed";\nconsole.log(missing);\n',
      );
      writeTextFile(root, "tools/ignored.test.ts", 'import "also-unallowlisted";\n');

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems, ["tools/launched-cli"]);
      assert.deepEqual(problems, []);
      assert.deepEqual(
        roots.map((entry) => toPosixRelative(root, entry)),
        ["tools/launched-cli"],
      );

      const closureProblems: string[] = [];
      checkTransitiveClosure(root, config, roots, closureProblems);
      assert.ok(
        closureProblems.some((item) => item.includes('unallowlisted package "not-allowed"')),
      );
    });
  });

  it("allows dynamic import only on frozen allowlisted files while still blocking unsafe loaders", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "tools/loader.ts", "tools/other.ts", "tools/eval-loader.ts"],
        prefixes: [],
        allowedDynamicImportFiles: ["tools/loader.ts", "tools/eval-loader.ts", "src/unfrozen.ts"],
      });
      writeTextFile(root, "package.json", "{}\n");
      const loader = writeTextFile(
        root,
        "tools/loader.ts",
        "export const load = (target: string) => import(target);\n",
      );
      const other = writeTextFile(
        root,
        "tools/other.ts",
        "export const load = (target: string) => import(target);\n",
      );
      const evalLoader = writeTextFile(
        root,
        "tools/eval-loader.ts",
        'export const load = (target: string) => { eval("1"); return import(target); };\n',
      );
      const problems: string[] = [];
      checkTransitiveClosure(root, config, [loader, other, evalLoader], problems);
      assert.ok(problems.some((item) => item.includes('src/unfrozen.ts" must reference a frozen')));
      assert.ok(!problems.some((item) => item.includes('"tools/loader.ts"')));
      assert.ok(
        problems.some((item) =>
          item.includes('"tools/other.ts" contains a dynamic or non-literal loader reference'),
        ),
      );
      assert.ok(
        problems.some((item) =>
          item.includes(
            '"tools/eval-loader.ts" contains a dynamic or non-literal loader reference',
          ),
        ),
      );
    });
  });
});
