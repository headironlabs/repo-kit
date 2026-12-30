import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateManifestsAndCollectEntrypoints } from "./executor-entrypoints.ts";

function withTempWorkspace(action: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-entrypoints-")));
  try {
    action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("executor-entrypoints", () => {
  it("supports two-tier frozen-executor and reviewed-check classification", () => {
    withTempWorkspace((root) => {
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      mkdirSync(path.join(root, "tools"), { recursive: true });
      writeFileSync(path.join(root, "scripts/core.ts"), "export const core = true;\n", "utf8");
      writeFileSync(path.join(root, "tools/lint-doc.ts"), "export const lint = true;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: {
            "check:core": "node scripts/core.ts",
            "check:docs": "node tools/lint-doc.ts",
            "check:all": "node --run check:core && node --run check:docs",
          },
        }),
        "utf8",
      );
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "scripts/core.ts"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
        entrypointPolicy: {
          "scripts/core.ts": { kind: "frozen-executor" },
          "tools/lint-doc.ts": {
            kind: "reviewed-check",
            reason: "Read-only documentation check reviewed in PR diff.",
          },
        },
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [{ label: "ci", workingDirectory: root, command: "node --run check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.frozenEntrypointFiles, [path.join(root, "scripts/core.ts")]);
      assert.deepEqual(result.classifiedEntrypoints, ["scripts/core.ts", "tools/lint-doc.ts"]);
    });
  });

  it("expands --run=<script> calls for node, pnpm, and npm", () => {
    withTempWorkspace((root) => {
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      writeFileSync(path.join(root, "scripts/a.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(path.join(root, "scripts/b.ts"), "export const b = 2;\n", "utf8");
      writeFileSync(path.join(root, "scripts/c.ts"), "export const c = 3;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: {
            "check:alpha": "node scripts/a.ts",
            "check:beta": "node scripts/b.ts",
            "check:gamma": "node scripts/c.ts",
          },
        }),
        "utf8",
      );
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ci",
            workingDirectory: root,
            command: "node --run=check:alpha && pnpm --run=check:beta && npm --run=check:gamma",
          },
        ],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.classifiedEntrypoints, [
        "scripts/a.ts",
        "scripts/b.ts",
        "scripts/c.ts",
      ]);
      assert.deepEqual(result.frozenEntrypointFiles, [
        path.join(root, "scripts/a.ts"),
        path.join(root, "scripts/b.ts"),
        path.join(root, "scripts/c.ts"),
      ]);
    });
  });

  it("matches entrypointPolicy keys using case-folded normalized paths and flags duplicates", () => {
    withTempWorkspace((root) => {
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      mkdirSync(path.join(root, "tools"), { recursive: true });
      writeFileSync(path.join(root, "scripts/core.ts"), "export const core = true;\n", "utf8");
      writeFileSync(path.join(root, "tools/lint-doc.ts"), "export const lint = true;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: {
            "check:all": "node scripts/core.ts && node tools/lint-doc.ts",
          },
        }),
        "utf8",
      );
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "scripts/core.ts"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
        entrypointPolicy: {
          "./Scripts/Core.ts": { kind: "frozen-executor" },
          "TOOLS//lint-doc.ts": {
            kind: "reviewed-check",
            reason: "Read-only documentation check reviewed in PR diff.",
          },
        },
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.frozenEntrypointFiles, [path.join(root, "scripts/core.ts")]);

      const duplicateProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          ...config,
          entrypointPolicy: {
            "scripts/core.ts": { kind: "frozen-executor" },
            "./Scripts/Core.ts": { kind: "frozen-executor" },
            "tools/lint-doc.ts": { kind: "reviewed-check", reason: "Check." },
          },
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        duplicateProblems,
      );
      assert.match(duplicateProblems.join("\n"), /Duplicate executorFreeze\.entrypointPolicy/);
    });
  });

  it("rejects unclassified, obsolete, missing scripts, lifecycle hooks, and inline eval", () => {
    withTempWorkspace((root) => {
      mkdirSync(path.join(root, "tools"), { recursive: true });
      writeFileSync(path.join(root, "tools/extra.ts"), "export const extra = 1;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: {
            postinstall: "echo bad",
            "check:all": "node tools/extra.ts",
            precheck: "echo hook",
          },
        }),
        "utf8",
      );
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
        entrypointPolicy: {
          "tools/stale.ts": { kind: "reviewed-check", reason: "No longer invoked." },
        },
      };
      const problems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ci",
            workingDirectory: root,
            command: 'node -e "console.log(1)" && node --run missing-script',
          },
        ],
        problems,
      );
      const joined = problems.join("\n");
      assert.match(joined, /forbids lifecycle script "postinstall"/);
      assert.match(joined, /disallowed inline script evaluation/);
      assert.match(joined, /unknown root package\.json script "missing-script"/);
      assert.match(joined, /missing from executorFreeze\.entrypointPolicy/);
      assert.match(joined, /Obsolete executorFreeze\.entrypointPolicy entry "tools\/stale\.ts"/);
    });
  });

  it("allows root package.json outside exactFiles in directory-lock mode while requiring frozen workspace manifests", () => {
    withTempWorkspace((root) => {
      mkdirSync(path.join(root, "scripts"), { recursive: true });
      mkdirSync(path.join(root, "apps/web"), { recursive: true });
      writeFileSync(path.join(root, "scripts/core.ts"), "export const core = true;\n", "utf8");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: { "check:all": "node scripts/core.ts" },
        }),
        "utf8",
      );
      writeFileSync(
        path.join(root, "apps/web/package.json"),
        JSON.stringify({ name: "web", scripts: {} }),
        "utf8",
      );
      const config: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["repo-kit.config.ts"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
        frozenWorkspaceManifests: ["apps/web/package.json"],
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.frozenEntrypointFiles, [path.join(root, "scripts/core.ts")]);
    });
  });
});
