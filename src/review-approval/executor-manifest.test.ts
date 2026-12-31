import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { checkManifestFile, readManifestObject } from "./executor-manifest.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["pnpm-lock.yaml"],
    prefixes: ["tools/", "scripts/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight"],
    frozenWorkspaceManifests: ["packages/sample/package.json"],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-manifest-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function writeTextFile(canonicalRoot: string, relativePath: string, content: string): string {
  const fullPath = path.join(canonicalRoot, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  return fullPath;
}

describe("manifest scripts and strict JSON validation", () => {
  it("accepts a valid root manifest and preserves frozen script checks", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          name: "acme-ledger",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: { "acme-cli": "./dist/cli.js" },
          scripts: { "check:preflight": "node tools/check.ts" },
        }),
      );
      const problems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), problems);
      assert.deepEqual(problems, []);
    });
  });

  it("rejects duplicate JSON keys, missing frozen fields, forbidden hooks, and non-object scripts", () => {
    withTempRepository((root) => {
      writeTextFile(root, "package.json", '{"scripts":{"a":"1","a":"2"}}');
      const duplicateProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), duplicateProblems);
      assert.ok(duplicateProblems.some((item) => item.includes('duplicate JSON key "a"')));

      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          name: "acme-ledger",
          scripts: {
            postinstall: "echo hijack",
            "precheck:preflight": "echo hook",
            "check:preflight": 42,
          },
        }),
      );
      const policyProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), policyProblems);
      assert.ok(
        policyProblems.some((item) => item.includes('missing frozen field "packageManager"')),
      );
      assert.ok(policyProblems.some((item) => item.includes('missing frozen field "engines"')));
      assert.ok(
        policyProblems.some((item) => item.includes('forbidden lifecycle script "postinstall"')),
      );
      assert.ok(
        policyProblems.some((item) => item.includes('forbidden hook "precheck:preflight"')),
      );
      assert.ok(policyProblems.some((item) => item.includes("must be a string")));

      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: "./dist/cli.js",
          scripts: [],
        }),
      );
      const badScriptsProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), badScriptsProblems);
      assert.ok(
        badScriptsProblems.some((item) => item.includes("scripts field must be an object")),
      );
    });
  });
});

describe("manifest workspace and root path guards", () => {
  it("checks pre/post hooks on workspace manifests and rejects mismatched root paths", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        "packages/sample/package.json",
        JSON.stringify({
          name: "acme-sample",
          scripts: { "postcheck:preflight": "echo bad" },
        }),
      );
      const workspaceProblems: string[] = [];
      checkManifestFile(
        root,
        "packages/sample/package.json",
        createConfig(),
        false,
        new Set(),
        workspaceProblems,
      );
      assert.ok(
        workspaceProblems.some((item) => item.includes('forbidden hook "postcheck:preflight"')),
      );
      assert.ok(!workspaceProblems.some((item) => item.includes("missing frozen script")));

      const mismatchedRootProblems: string[] = [];
      assert.equal(
        readManifestObject(
          root,
          "packages/sample/package.json",
          createConfig(),
          true,
          mismatchedRootProblems,
        ),
        null,
      );
      assert.ok(mismatchedRootProblems.some((item) => item.includes('must be "package.json"')));
    });
  });

  it("treats nested workspace manifests as frozen in entrypoint-closure mode and rejects unsafe paths and symlinks", () => {
    withTempRepository((root) => {
      writeTextFile(root, "packages/unlocked/package.json", '{"scripts":{}}');
      const closureConfig = createConfig({ mode: "entrypoint-closure" });
      assert.equal(isFrozenExecutorPath("packages/unlocked/package.json", closureConfig), true);
      const unlockedProblems: string[] = [];
      checkManifestFile(
        root,
        "packages/unlocked/package.json",
        closureConfig,
        false,
        new Set(),
        unlockedProblems,
      );
      assert.deepEqual(unlockedProblems, []);

      const traversalProblems: string[] = [];
      assert.equal(
        readManifestObject(
          root,
          "../outside/package.json",
          createConfig(),
          true,
          traversalProblems,
        ),
        null,
      );
      assert.ok(traversalProblems.some((item) => item.includes("invalid or unsafe relative path")));

      const target = writeTextFile(
        root,
        "tools/real-package.json",
        '{"scripts":{"lint":"echo ok"}}',
      );
      symlinkSync(target, path.join(root, "package.json"));
      const symlinkProblems: string[] = [];
      assert.equal(
        readManifestObject(root, "package.json", createConfig(), true, symlinkProblems),
        null,
      );
      assert.ok(symlinkProblems.some((item) => item.includes("not a regular file")));
    });
  });
});

describe("manifest bin lock modes and entrypoint registration", () => {
  it("restricts build-output bin exemption strictly to locked directory-lock manifests", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: "./build/run.js",
          scripts: { "check:preflight": "node tools/check.ts" },
        }),
      );
      const lockedProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), lockedProblems);
      assert.deepEqual(lockedProblems, []);

      const unlockedProblems: string[] = [];
      checkManifestFile(
        root,
        "package.json",
        createConfig({ mode: "entrypoint-closure", exactFiles: ["pnpm-lock.yaml"] }),
        true,
        new Set(),
        unlockedProblems,
      );
      assert.ok(unlockedProblems.some((item) => item.includes("non-script keys are not locked")));

      const closureLockedProblems: string[] = [];
      checkManifestFile(
        root,
        "package.json",
        createConfig({ mode: "entrypoint-closure", exactFiles: ["package.json"] }),
        true,
        new Set(),
        closureLockedProblems,
      );
      assert.ok(closureLockedProblems.some((item) => item.includes("missing")));

      const overrideProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), overrideProblems, {
        nonScriptKeysLocked: false,
      });
      assert.ok(overrideProblems.some((item) => item.includes("non-script keys are not locked")));
    });
  });

  it("requires JS/TS extension or explicit entrypointSeeds/entrypointPolicy for bin targets", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/cli.ts", "export const ok = true;\n");
      writeTextFile(root, "scripts/seeded-bin", "#!/usr/bin/env node\nconsole.log(1);\n");
      writeTextFile(root, "scripts/policy-bin", "#!/usr/bin/env node\nconsole.log(2);\n");
      writeTextFile(root, "scripts/no-shebang-bin", "console.log('missing shebang');\n");
      writeTextFile(root, "scripts/metadata.json", "{}\n");
      writeTextFile(root, "scripts/reviewed-bin", "#!/usr/bin/env node\nconsole.log(3);\n");
      writeTextFile(root, "scripts/undeclared-bin", "#!/bin/sh\necho ok\n");
      writeTextFile(root, "src/app.js", "console.log('unlocked');\n");
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: {
            "ts-cli": "./tools/cli.ts",
            "seeded-bin": "./scripts/seeded-bin",
            "policy-bin": "./scripts/policy-bin",
            "no-shebang-bin": "./scripts/no-shebang-bin",
            "json-bin": "./scripts/metadata.json",
            "reviewed-bin": "./scripts/reviewed-bin",
            "undeclared-bin": "./scripts/undeclared-bin",
            "unlocked-bin": "./src/app.js",
          },
          scripts: { "check:preflight": "node tools/cli.ts" },
        }),
      );
      const entrypoints = new Set<string>();
      const problems: string[] = [];
      checkManifestFile(
        root,
        "package.json",
        createConfig({
          entrypointSeeds: [
            "scripts/seeded-bin",
            "scripts/no-shebang-bin",
            "scripts/metadata.json",
          ],
          entrypointPolicy: {
            "scripts/policy-bin": { kind: "frozen-executor" },
            "scripts/reviewed-bin": { kind: "reviewed-check", reason: "Reviewed helper script" },
          },
        }),
        true,
        entrypoints,
        problems,
      );
      assert.equal(problems.length, 5);
      assert.ok(
        problems.some(
          (item) =>
            item.includes("no-shebang-bin") && item.includes("strict argument-free Node shebang"),
        ),
      );
      assert.ok(
        problems.some(
          (item) => item.includes("json-bin") && item.includes("must not reference a JSON file"),
        ),
      );
      assert.ok(
        problems.some(
          (item) =>
            item.includes("reviewed-bin") && item.includes("configured frozen-executor entrypoint"),
        ),
      );
      assert.ok(
        problems.some(
          (item) =>
            item.includes("undeclared-bin") &&
            item.includes("configured frozen-executor entrypoint"),
        ),
      );
      assert.ok(
        problems.some(
          (item) => item.includes("unlocked-bin") && item.includes('non-frozen file "src/app.js"'),
        ),
      );
      assert.deepEqual([...entrypoints].sort(), [
        "scripts/policy-bin",
        "scripts/seeded-bin",
        "tools/cli.ts",
      ]);
    });
  });
});

describe("manifest bin safety, casing, whitespace, and hardlink guards", () => {
  it("rejects traversal, whitespace, directories.bin, invalid names, and symlinked targets", () => {
    withTempRepository((root) => {
      const outsideDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-outside-"));
      try {
        const outsideFile = path.join(outsideDirectory, "evil.js");
        writeFileSync(outsideFile, "console.log('evil');\n");
        mkdirSync(path.join(root, "dist/nested"), { recursive: true });
        symlinkSync(outsideDirectory, path.join(root, "dist/linked"));
        symlinkSync(outsideFile, path.join(root, "build"));

        writeTextFile(
          root,
          "package.json",
          JSON.stringify({
            packageManager: "pnpm@12.25.1",
            engines: { node: ">=26 <27" },
            directories: { bin: "./tools" },
            bin: {
              traversal: "./dist/../src/evil.js",
              absolute: "/usr/bin/env",
              windows: "C:\\tools\\evil.js",
              "bad/name": "./dist/ok.js",
              " trailing-key": "./dist/ok.js",
              "nbsp-target": "./dist/cli.js\u00a0",
              "trailing-segment": "./dist /cli.js",
              "dot-segment": "./dist/./ok.js",
              "bare-dist": "./dist",
              "linked-parent": "./dist/linked/future.js",
              "linked-build": "./build/future.js",
              numeric: 123,
            },
            scripts: { "check:preflight": "echo ok" },
          }),
        );
        const problems: string[] = [];
        checkManifestFile(root, "package.json", createConfig(), true, new Set(), problems);
        for (const expected of [
          "directories.bin is not supported",
          'bin "traversal"',
          'bin "absolute"',
          'bin "windows"',
          'bin entry name "bad/name"',
          'bin entry name " trailing-key"',
          'bin "nbsp-target"',
          'bin "trailing-segment"',
          'bin "dot-segment"',
          'bin "bare-dist"',
          'bin "linked-parent"',
          'bin "linked-build"',
          'bin "numeric" must be a string',
        ]) {
          assert.ok(
            problems.some((item) => item.includes(expected)),
            `missing: ${expected}`,
          );
        }
      } finally {
        rmSync(outsideDirectory, { recursive: true, force: true });
      }
    });
  });

  it("handles uppercase DIST casing, rejects hardlinked outputs, and rejects symlinked leaves", () => {
    withTempRepository((root) => {
      const target = writeTextFile(root, "tools/real.js", "console.log(1);\n");
      mkdirSync(path.join(root, "dist"), { recursive: true });
      linkSync(target, path.join(root, "dist/hardlink.js"));
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: {
            hardlink: "./dist/hardlink.js",
            uppercase: "./DIST/future.js",
          },
          scripts: { "check:preflight": "echo ok" },
        }),
      );
      const problems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), problems);
      assert.ok(
        problems.some((item) => item.includes('bin "hardlink"') && item.includes("hardlinked")),
      );
      if (process.platform === "darwin") {
        assert.ok(
          problems.some(
            (item) => item.includes('bin "uppercase"') && item.includes("non-canonical"),
          ),
        );
      } else {
        assert.ok(!problems.some((item) => item.includes('bin "uppercase"')));
      }

      const uppercaseUnlockedProblems: string[] = [];
      checkManifestFile(
        root,
        "package.json",
        createConfig({ mode: "entrypoint-closure" }),
        true,
        new Set(),
        uppercaseUnlockedProblems,
      );
      assert.ok(
        uppercaseUnlockedProblems.some(
          (item) =>
            item.includes('bin "uppercase"') && item.includes("non-script keys are not locked"),
        ),
      );

      symlinkSync(target, path.join(root, "dist/cli.js"));
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: "./dist/cli.js",
          scripts: { "check:preflight": "echo ok" },
        }),
      );
      const leafProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), leafProblems);
      assert.ok(leafProblems.some((item) => item.includes("symbolic link")));

      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: ["./dist/cli.js"],
          scripts: { "check:preflight": "echo ok" },
        }),
      );
      const shapeProblems: string[] = [];
      checkManifestFile(root, "package.json", createConfig(), true, new Set(), shapeProblems);
      assert.ok(
        shapeProblems.some((item) => item.includes("bin field must be a string or object")),
      );
    });
  });
});
