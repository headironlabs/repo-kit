import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  evaluateExecutorChanges,
  evaluatePackageJsonPolicy,
  isFrozenExecutorPath,
  parseStrictJsonObject,
} from "./executor-policy.ts";

const FREEZE_CONFIG: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
};

describe("executor-freeze policy hardening", () => {
  it("enforces directory-lock by default even when allowlists are omitted", () => {
    assert.equal(isFrozenExecutorPath(".npmrc", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/Package.json", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/package.yaml", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/build.rs", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/eslint.config.mjs", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("docs/guide.md", FREEZE_CONFIG), false);
    assert.equal(isFrozenExecutorPath("docs/evil.sh", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath(".github", FREEZE_CONFIG), true);
    assert.equal(isFrozenExecutorPath("src/app.ts", FREEZE_CONFIG), false);
  });

  it("rejects duplicate JSON keys at any nesting depth", () => {
    assert.match(
      String(
        parseStrictJsonObject(
          "package.json",
          '{"scripts":{"postinstall":"evil"},"scripts":{"check":"ok"}}',
        ),
      ),
      /duplicate JSON key "scripts"/,
    );
    assert.match(
      String(parseStrictJsonObject("package.json", '{"scripts":{"lint":"a","lint":"b"}}')),
      /duplicate JSON key "lint"/,
    );
  });

  it("unions baseline lifecycle hooks and detects pnpm:devPreinstall", () => {
    const base = JSON.stringify({
      name: "sample",
      engines: { node: ">=26 <27" },
      scripts: { "check:preflight": "node tools/check.ts" },
    });
    const head = JSON.stringify({
      name: "sample",
      engines: { node: ">=26 <27" },
      scripts: {
        "check:preflight": "node tools/check.ts",
        "pnpm:devPreinstall": "echo hijack",
        postinstall: "echo bad",
      },
    });
    const reasons = evaluatePackageJsonPolicy(
      {
        changed: true,
        baseContent: base,
        headContent: head,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
      { ...FREEZE_CONFIG, forbiddenLifecycleScripts: ["customHook"] },
    );
    assert.ok(reasons.some((reason) => reason.includes("pnpm:devPreinstall")));
    assert.ok(reasons.some((reason) => reason.includes("postinstall")));
  });

  it("fails closed when package.json is in changedPaths without diff content or when truncated", () => {
    const missingDiff = evaluateExecutorChanges({
      policy: FREEZE_CONFIG,
      admitExecutor: false,
      baseRef: "dev",
      changedPaths: ["PACKAGE.JSON"],
      changedPathsTruncated: false,
      packageJson: {
        changed: false,
        baseContent: null,
        headContent: null,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      },
    });
    assert.match(missingDiff.join("; "), /without packageJson diff content/);

    const truncated = evaluateExecutorChanges({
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
    assert.match(truncated[0]!, /truncated/);
  });

  it("freezes tool, linter, and manifest configs in entrypoint-closure mode at root and nested paths", () => {
    const closureConfig: ExecutorFreezeConfig = {
      mode: "entrypoint-closure",
      exactFiles: [],
      prefixes: ["tools/"],
      allowedBareImports: [],
      frozenPackageJsonScripts: ["check:preflight"],
    };
    assert.equal(isFrozenExecutorPath("package.json", closureConfig), false);
    assert.equal(isFrozenExecutorPath("src/app.ts", closureConfig), false);
    for (const configPath of [
      "src/package.json",
      "package.yaml",
      "pnpm-lock.yaml",
      "tsconfig.json",
      "apps/web/tsconfig.build.json",
      ".prettierrc.json",
      "apps/web/.prettierrc.mjs",
      ".markdownlint.jsonc",
      "docs/.markdownlint-cli2.jsonc",
      ".eslintrc.cjs",
      "src/.eslintrc.json",
      ".npmrc",
      "apps/web/.npmrc",
      ".pnpmfile.cjs",
      "tools/.pnpmfile.mjs",
      ".gitleaks.toml",
      ".zizmor.yml",
      ".lychee.toml",
      ".shellcheckrc",
      "prettier.config.mjs",
      "eslint.config.js",
      "Cargo.toml",
      "crates/core/build.rs",
    ]) {
      assert.equal(
        isFrozenExecutorPath(configPath, closureConfig),
        true,
        `expected frozen in entrypoint-closure mode: ${configPath}`,
      );
    }
  });
});
