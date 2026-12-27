import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  evaluateExecutorChanges,
  evaluatePackageJsonPolicy,
  isFrozenExecutorPath,
} from "./executor-policy.ts";
import { extractModuleSpecifiers, validateExecutorFreeze } from "./executor-validator.ts";

const FREEZE_CONFIG: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml", "tsconfig.json"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
  allowedRootFiles: ["README.md", "package.json"],
  allowedSubdirectoryRoots: ["src", "docs"],
};

describe("executor-freeze change policy", () => {
  it("matches exact files, normalized prefixes, directory-lock rules, and unnormalized paths", () => {
    assert.equal(isFrozenExecutorPath("pnpm-lock.yaml", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath(".github", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath(".github/workflows/ci.yml", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("../escape.ts", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/app.ts", FREEZE_CONFIG), false);
    assert.equal(isFrozenExecutorPath("docs/guide.md", FREEZE_CONFIG), false);
    assert.equal(isFrozenExecutorPath("docs/script.sh", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/package.json", FREEZE_CONFIG), true);
  });

  it("enforces package.json top-level key lock, lifecycle bans, and frozen script hooks", () => {
    const base = JSON.stringify({
      name: "sample",
      engines: { node: ">=26 <27" },
      scripts: { "check:preflight": "node tools/check.ts", lint: "echo ok" },
    });
    const cleanHead = JSON.stringify({
      name: "sample",
      engines: { node: ">=26 <27" },
      scripts: { "check:preflight": "node tools/check.ts", lint: "echo updated" },
    });
    assert.deepEqual(
      evaluatePackageJsonPolicy(
        {
          changed: true,
          baseContent: base,
          headContent: cleanHead,
          baseIsRegularBlob: true,
          headIsRegularBlob: true,
        },
        FREEZE_CONFIG,
      ),
      [],
    );

    const badHead = JSON.stringify({
      name: "sample",
      engines: { node: ">=22" },
      scripts: {
        "check:preflight": "node tools/check.ts",
        "precheck:preflight": "echo hijack",
        postinstall: "echo bad",
      },
    });
    const reasons = evaluatePackageJsonPolicy(
      {
        changed: true,
        baseContent: base,
        headContent: badHead,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
      FREEZE_CONFIG,
    );
    assert.ok(reasons.some((reason) => reason.includes("engines")));
    assert.ok(reasons.some((reason) => reason.includes("postinstall")));
    assert.ok(reasons.some((reason) => reason.includes("precheck:preflight")));
  });

  it("fails closed on truncated diffs even when admitExecutor is true", () => {
    const reasons = evaluateExecutorChanges({
      policy: FREEZE_CONFIG,
      admitExecutor: true,
      baseRef: "dev",
      changedPaths: [],
      changedPathsTruncated: true,
      packageJson: {
        changed: false,
        baseContent: null,
        headContent: null,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
    });
    assert.match(reasons[0]!, /truncated/);
  });
});

describe("validateExecutorFreeze local closure checks", () => {
  it("extracts static, re-export, bare, import-attribute, and non-literal dynamic specifiers", () => {
    const extracted = extractModuleSpecifiers(
      "tools/check.ts",
      [
        'import fs from "node:fs";',
        'import YAML from "yaml";',
        'export { helper } from "./helper.ts";',
        'const data = await import("./data.json", { with: { type: "json" } });',
        "const mod = await import(dynamicPath);",
      ].join("\n"),
    );
    assert.deepEqual(extracted.localSpecifiers, ["./helper.ts", "./data.json"]);
    assert.deepEqual(extracted.bareSpecifiers, ["yaml"]);
    assert.equal(extracted.hasDynamicNonLiteralSpecifier, true);
  });

  it("ignores workflow path filters, preserves nested script paths, and skips directory entrypoints", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-freeze-edge-"));
    try {
      mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
      mkdirSync(path.join(root, "packages/worker/scripts"), { recursive: true });
      mkdirSync(path.join(root, "tools/dir-as-file.ts"), { recursive: true });
      writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(
        path.join(root, "packages/worker/scripts/check.ts"),
        "export const ok = true;\n",
      );
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node packages/worker/scripts/check.ts" },
        }),
      );
      writeFileSync(
        path.join(root, ".github/workflows/ci.yml"),
        [
          "on:",
          "  pull_request:",
          "    paths: [src/feature.ts]",
          "jobs:",
          "  check:",
          "    steps:",
          "      - run: node --run check:preflight",
        ].join("\n"),
      );
      const edgeConfig: ExecutorFreezeConfig = {
        ...FREEZE_CONFIG,
        exactFiles: ["pnpm-lock.yaml"],
        prefixes: [".github/", "packages/worker/scripts/"],
      };
      assert.deepEqual(validateExecutorFreeze(root, edgeConfig), []);

      const badEntrypoint = validateExecutorFreeze(root, {
        ...edgeConfig,
        exactFiles: ["pnpm-lock.yaml", "tools/dir-as-file.ts"],
      });
      assert.ok(badEntrypoint.some((problem) => problem.includes("tools/dir-as-file.ts")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes on clean frozen tree and catches non-frozen imports, unallowlisted packages, symlinks, and workflows", () => {
    const root = mkdtempSync(path.join(tmpdir(), "repo-kit-freeze-"));
    try {
      mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
      mkdirSync(path.join(root, "tools"), { recursive: true });
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      writeFileSync(path.join(root, "tsconfig.json"), "{}\n");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/check.ts" },
        }),
      );
      writeFileSync(
        path.join(root, ".github/workflows/ci.yml"),
        "jobs:\n  test:\n    steps:\n      - run: node --run check:preflight\n",
      );
      writeFileSync(path.join(root, "tools/check.ts"), 'import "yaml";\nexport const ok = true;\n');
      assert.deepEqual(validateExecutorFreeze(root, FREEZE_CONFIG), []);

      writeFileSync(path.join(root, "src/unfrozen.ts"), "export const x = 1;\n");
      writeFileSync(
        path.join(root, "tools/check.ts"),
        'import "unlisted-pkg";\nimport "../src/unfrozen.ts";\n',
      );
      writeFileSync(
        path.join(root, ".github/workflows/ci.yml"),
        "jobs:\n  test:\n    steps:\n      - run: node --run mutable-script\n",
      );
      symlinkSync(path.join(root, "src/unfrozen.ts"), path.join(root, "tools/link.ts"));

      const problems = validateExecutorFreeze(root, FREEZE_CONFIG);
      assert.ok(problems.some((problem) => problem.includes("unallowlisted package")));
      assert.ok(problems.some((problem) => problem.includes("non-frozen file")));
      assert.ok(problems.some((problem) => problem.includes("non-frozen script")));
      assert.ok(problems.some((problem) => problem.includes("symlink")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
