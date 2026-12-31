import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  checkTransitiveClosure,
  collectFrozenClosureRoots,
  deriveExecutorFreezePaths,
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

describe("exactFiles classification without shebang header parsing", () => {
  it("accepts known inert extensions/dotfiles/root metadata and rejects unclassified extensionless entries", () => {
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
      assert.equal(problems.length, 2);
      assert.match(problems[0]!, /scripts\/posix-hook.*cannot be classified/);
      assert.match(problems[1]!, /scripts\/unknown-runner.*cannot be classified/);
    });
  });

  it("includes entrypointSeeds and frozen-executor entrypointPolicy roots including extensionless files", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "scripts/seed-cli", "scripts/policy-cli"],
        prefixes: [],
        entrypointSeeds: ["scripts/seed-cli"],
        entrypointPolicy: {
          "scripts/policy-cli": { kind: "frozen-executor" },
          "scripts/check.ts": { kind: "reviewed-check", reason: "Non-frozen reviewed check" },
        },
      });
      writeTextFile(root, "package.json", "{}\n");
      writeTextFile(root, "scripts/seed-cli", "console.log('seed');\n");
      writeTextFile(root, "scripts/policy-cli", "console.log('policy');\n");
      writeTextFile(root, "scripts/check.ts", "export const ok = true;\n");

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems).map((entry) =>
        toPosixRelative(root, entry),
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(roots, ["scripts/seed-cli", "scripts/policy-cli"]);
    });
  });

  it("rejects transitive imports from frozen modules into reviewed-check entrypointPolicy paths", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json"],
        prefixes: ["tools/"],
        entrypointPolicy: {
          "tools/reviewed-inside.ts": { kind: "reviewed-check", reason: "Reviewed inside prefix" },
          "checks/reviewed-outside.ts": { kind: "reviewed-check", reason: "Reviewed outside" },
        },
      });
      writeTextFile(root, "package.json", "{}\n");
      const entry = writeTextFile(root, "tools/entry.ts", 'import "./bridge.js";\n');
      writeTextFile(
        root,
        "tools/bridge.ts",
        'import "./reviewed-inside.js";\nimport "../checks/reviewed-outside.js";\n',
      );
      writeTextFile(root, "tools/reviewed-inside.ts", "export const inside = true;\n");
      writeTextFile(root, "checks/reviewed-outside.ts", "export const outside = true;\n");

      const problems: string[] = [];
      checkTransitiveClosure(root, config, [entry], problems);
      assert.ok(
        problems.some((item) =>
          item.includes('must not import reviewed-check path "tools/reviewed-inside.ts"'),
        ),
      );
      assert.ok(
        problems.some((item) =>
          item.includes('must not import reviewed-check path "checks/reviewed-outside.ts"'),
        ),
      );
    });
  });

  it("fails closed on unclassified extensionless files under prefixes and excludes reviewed-check entries", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json"],
        prefixes: ["tools/"],
        entrypointPolicy: {
          "tools/reviewed-check.ts": { kind: "reviewed-check", reason: "Reviewed check" },
        },
      });
      writeTextFile(root, "package.json", "{}\n");
      writeTextFile(root, "tools/main.ts", "export const ok = true;\n");
      writeTextFile(root, "tools/reviewed-check.ts", "export const checked = true;\n");
      writeTextFile(root, "tools/logo.png", "png");
      writeTextFile(root, "tools/font.woff2", "woff2");
      writeTextFile(root, "tools/unclassified-bin", "#!/bin/sh\necho hi\n");

      const problems: string[] = [];
      const roots = collectFrozenClosureRoots(root, config, problems).map((entry) =>
        toPosixRelative(root, entry),
      );
      assert.deepEqual(roots, ["tools/main.ts"]);
      assert.equal(problems.length, 1);
      assert.match(
        problems[0]!,
        /Frozen prefix entry "tools\/unclassified-bin".*cannot be classified/,
      );
    });
  });

  it("enforces strict argument-free node shebangs on inspected modules", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json"],
        prefixes: ["tools/"],
      });
      writeTextFile(root, "package.json", "{}\n");
      const valid = writeTextFile(
        root,
        "tools/ok.ts",
        "#!/usr/bin/env node\nexport const ok = 1;\n",
      );
      const bad = writeTextFile(
        root,
        "tools/bad.ts",
        "#!/usr/bin/env -S node --require ./evil.js\nexport const bad = 1;\n",
      );

      const problems: string[] = [];
      checkTransitiveClosure(root, config, [valid, bad], problems);
      assert.ok(!problems.some((item) => item.includes('"tools/ok.ts"')));
      assert.ok(
        problems.some(
          (item) =>
            item.includes('"tools/bad.ts"') &&
            item.includes("unsupported or parameterized shebang"),
        ),
      );
    });
  });
});

describe("deriveExecutorFreezePaths", () => {
  it("returns deterministic sorted paths for explicit existing imports and rejects non-exact specifiers", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        "tools/entry.ts",
        'import { b } from "./b.ts";\nimport data from "./meta.json";\nimport { pkg } from "./pkg/index.ts";\nexport const out = [b, data, pkg];\n',
      );
      writeTextFile(root, "tools/b.ts", 'import { a } from "./a.ts";\nexport const b = a;\n');
      writeTextFile(root, "tools/a.ts", "export const a = 1;\n");
      writeTextFile(root, "tools/meta.json", '{"ok":true}\n');
      writeTextFile(root, "tools/pkg/index.ts", "export const pkg = 2;\n");

      assert.deepEqual(deriveExecutorFreezePaths(root, ["tools/entry.ts"]), [
        "tools/a.ts",
        "tools/b.ts",
        "tools/entry.ts",
        "tools/meta.json",
        "tools/pkg/index.ts",
      ]);

      writeTextFile(
        root,
        "tools/remapped.ts",
        'import { b } from "./b.js";\nexport const r = b;\n',
      );
      writeTextFile(
        root,
        "tools/dir-entry.ts",
        'import { pkg } from "./pkg";\nexport const d = pkg;\n',
      );
      assert.throws(() => deriveExecutorFreezePaths(root, ["tools/remapped.ts"]), /non-exact/);
      assert.throws(() => deriveExecutorFreezePaths(root, ["tools/dir-entry.ts"]), /non-exact/);
    });
  });

  it("rejects unfrozen absent shadow candidates in entrypoint-closure exactFiles mode while allowing frozen prefixes", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/entry.cjs", 'require("./helper");\n');
      writeTextFile(root, "tools/helper/index.cjs", "module.exports = 1;\n");
      writeTextFile(root, "tools/esm-entry.ts", 'import "./foo.js";\n');
      writeTextFile(root, "tools/foo.ts", "export const foo = 1;\n");
      writeTextFile(root, "tools/existing-js-entry.ts", 'import "./existing.js";\n');
      writeTextFile(root, "tools/existing.js", "export const existing = 1;\n");
      writeTextFile(root, "tools/exact-entry.ts", 'import "./foo.ts";\nimport "./meta.json";\n');
      writeTextFile(root, "tools/meta.json", "{}\n");

      const exactOnlyConfig = createConfig({
        mode: "entrypoint-closure",
        exactFiles: [
          "package.json",
          "tools/entry.cjs",
          "tools/helper/index.cjs",
          "tools/esm-entry.ts",
          "tools/foo.ts",
          "tools/existing-js-entry.ts",
          "tools/existing.js",
          "tools/exact-entry.ts",
          "tools/meta.json",
        ],
        prefixes: [],
      });
      const prefixConfig = createConfig({
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: ["tools/"],
      });

      const exactHelperProblems: string[] = [];
      checkTransitiveClosure(
        root,
        exactOnlyConfig,
        [path.join(root, "tools/entry.cjs")],
        exactHelperProblems,
      );
      assert.ok(
        exactHelperProblems.some((item) =>
          item.includes('unfrozen local resolution candidate "tools/helper.js"'),
        ),
      );

      const exactEsmProblems: string[] = [];
      checkTransitiveClosure(
        root,
        exactOnlyConfig,
        [path.join(root, "tools/esm-entry.ts")],
        exactEsmProblems,
      );
      assert.ok(
        exactEsmProblems.some((item) =>
          item.includes('unfrozen local resolution candidate "tools/foo.js"'),
        ),
      );

      const exactExistingJsProblems: string[] = [];
      checkTransitiveClosure(
        root,
        exactOnlyConfig,
        [path.join(root, "tools/existing-js-entry.ts")],
        exactExistingJsProblems,
      );
      assert.ok(
        exactExistingJsProblems.some((item) =>
          item.includes('unfrozen local resolution candidate "tools/existing.ts"'),
        ),
      );
      assert.throws(
        () => deriveExecutorFreezePaths(root, ["tools/existing-js-entry.ts"]),
        /non-exact/,
      );

      const exactExplicitProblems: string[] = [];
      checkTransitiveClosure(
        root,
        exactOnlyConfig,
        [path.join(root, "tools/exact-entry.ts")],
        exactExplicitProblems,
      );
      assert.deepEqual(exactExplicitProblems, []);

      const prefixProblems: string[] = [];
      checkTransitiveClosure(
        root,
        prefixConfig,
        [
          path.join(root, "tools/entry.cjs"),
          path.join(root, "tools/esm-entry.ts"),
          path.join(root, "tools/existing-js-entry.ts"),
        ],
        prefixProblems,
      );
      assert.deepEqual(prefixProblems, []);

      const parentTemp = mkdtempSync(path.join(tmpdir(), "repo-kit-escape-parent-"));
      try {
        const canonicalParent = realpathSync(parentTemp);
        const repoRoot = path.join(canonicalParent, "repo");
        writeTextFile(repoRoot, "package.json", "{}\n");
        const rootShadowEntry = writeTextFile(
          repoRoot,
          "entry-root.cjs",
          'require("../outside");\n',
        );
        writeTextFile(canonicalParent, "outside/index.cjs", "module.exports = 1;\n");
        const escapeConfig = createConfig({
          mode: "entrypoint-closure",
          exactFiles: ["package.json", "entry-root.cjs"],
          prefixes: [],
        });
        const escapeProblems: string[] = [];
        checkTransitiveClosure(repoRoot, escapeConfig, [rootShadowEntry], escapeProblems);
        assert.ok(escapeProblems.some((item) => item.includes("escaping repository root")));
      } finally {
        rmSync(parentTemp, { recursive: true, force: true });
      }
    });
  });

  it("throws on dynamic loaders, non-literal specifiers, symlinks, and escaping paths", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/dynamic.ts", "export const load = (p: string) => import(p);\n");
      writeTextFile(root, "tools/unsafe.ts", 'export const run = () => eval("1");\n');
      writeTextFile(root, "tools/real.ts", "export const ok = 1;\n");
      writeTextFile(root, "tools/escape-entry.ts", 'import "../../outside.js";\n');
      symlinkSync(path.join(root, "tools/real.ts"), path.join(root, "tools/link.ts"));

      assert.throws(() => deriveExecutorFreezePaths(root, ["tools/dynamic.ts"]), /dynamic/);
      assert.throws(() => deriveExecutorFreezePaths(root, ["tools/unsafe.ts"]), /dynamic/);
      assert.throws(() => deriveExecutorFreezePaths(root, ["tools/link.ts"]), /invalid/);
      assert.throws(() => deriveExecutorFreezePaths(root, ["../outside.ts"]), /Invalid/);
      assert.throws(
        () => deriveExecutorFreezePaths(root, ["tools/escape-entry.ts"]),
        /unresolved|escapes/,
      );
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
