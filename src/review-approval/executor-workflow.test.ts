import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  checkManifestFile,
  extractNodeScriptInvocations,
  extractScriptDelegations,
  extractScriptFileReferences,
  validateShellCommand,
} from "./executor-commands.ts";
import {
  checkWorkflowFiles,
  DANGEROUS_WORKFLOW_ENV_KEYS,
  parseStrictWorkflowYaml,
  validateExecutorFreeze,
} from "./executor-workflow.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["package.json"],
    prefixes: [".github/", "tools/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight", "check:docs"],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-workflow-"));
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

describe("shell command delegation and Node invocation parsing", () => {
  it("extracts node --run=, line continuations, and package manager run scripts with options", () => {
    const command = [
      "node --no-warnings --run=check:preflight",
      'node \\\n  --no-warnings \\\n  --run "check:docs" && ./scripts/pnpm.sh run build',
      'npm run --if-present --workspace packages/core "lint:all"',
      'pnpm run --silent "check:docs"',
      "node tools/cli.ts --run not-a-delegation",
    ].join("\n");
    assert.deepEqual(extractScriptDelegations(command), [
      "check:preflight",
      "check:docs",
      "build",
      "lint:all",
      "check:docs",
    ]);
  });

  it("ignores shell comments when extracting script references", () => {
    const command = "# tools/removed.ts\necho done # tools/also-removed.ts\nnode tools/active.ts\n";
    assert.deepEqual(extractScriptFileReferences(command), ["tools/active.ts"]);
  });

  it("extracts direct Node script invocations and loader targets without inline code", () => {
    const command = [
      "node --no-warnings tools/launched-cli --flag value",
      "node --require=./tools/preload.cjs ./tools/runner",
      'node --eval "console.log(1)"',
      'node --test "src/**/*.test.ts"',
      "node --env-file .env tools/worker.ts",
    ].join("\n");
    assert.deepEqual(extractNodeScriptInvocations(command), [
      "tools/launched-cli",
      "tools/preload.cjs",
      "tools/runner",
      "tools/worker.ts",
    ]);
  });
});

describe("manifest and working-directory script validation", () => {
  it("rejects delegated mutable scripts in root and frozen workspace manifests", () => {
    withTempRepository((root) => {
      const config = createConfig({
        frozenWorkspaceManifests: ["packages/core/package.json"],
      });
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: {
            "check:preflight": "node --run mutable:root",
            "check:docs": "node --no-warnings tools/check.ts",
            "mutable:root": "echo unsafe",
          },
        }),
      );
      writeTextFile(
        root,
        "packages/core/package.json",
        JSON.stringify({
          scripts: {
            "check:docs": "pnpm run mutable:nested",
            "mutable:nested": "echo unsafe",
          },
        }),
      );
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");

      const problems: string[] = [];
      const explicitEntrypoints = new Set<string>();
      checkManifestFile(root, "package.json", config, true, explicitEntrypoints, problems);
      checkManifestFile(
        root,
        "packages/core/package.json",
        config,
        false,
        explicitEntrypoints,
        problems,
      );
      assert.ok(problems.some((item) => item.includes('non-frozen script "mutable:root"')));
      assert.ok(problems.some((item) => item.includes('non-frozen script "mutable:nested"')));
    });
  });

  it("rejects running scripts inside unfrozen working-directory manifests", () => {
    withTempRepository((root) => {
      const config = createConfig({ frozenWorkspaceManifests: [] });
      const unfrozenDirectory = path.join(root, "packages/app");
      mkdirSync(unfrozenDirectory, { recursive: true });
      const problems: string[] = [];
      validateShellCommand(
        "pnpm run check:docs",
        root,
        unfrozenDirectory,
        "Step",
        config,
        new Set(),
        problems,
      );
      assert.ok(
        problems.some((item) => item.includes('non-frozen manifest "packages/app/package.json"')),
      );
    });
  });

  it("tracks cd directory changes and ignores commented paths in validateShellCommand", () => {
    withTempRepository((root) => {
      const config = createConfig({
        prefixes: [".github/", "tools/"],
        frozenPackageJsonScripts: ["check:preflight"],
      });
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");
      const problems: string[] = [];
      const entrypoints = new Set<string>();
      validateShellCommand(
        "# tools/removed.ts\ncd tools && node check.ts\n",
        root,
        root,
        "Step",
        config,
        entrypoints,
        problems,
      );
      assert.deepEqual(problems, []);
      assert.ok(entrypoints.has("tools/check.ts"));
    });
  });
});

describe("workflow actions and dangerous environment keys", () => {
  it("flags unfrozen local actions, scans composite/node actions, and blocks dangerous keys", () => {
    withTempRepository((root) => {
      const config = createConfig({
        mode: "entrypoint-closure",
        prefixes: [".github/", "tools/", "actions/composite/", "actions/node-runner/"],
      });
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        [
          "name: CI",
          "env:",
          "  NODE_OPTIONS: --require ./evil.js",
          "jobs:",
          "  build:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - uses: ./actions/unfrozen",
          "      - uses: ./actions/composite",
          "      - uses: ./actions/node-runner",
        ].join("\n"),
      );
      writeTextFile(
        root,
        "actions/unfrozen/action.yml",
        "name: Unfrozen\nruns:\n  using: composite\n  steps: []\n",
      );
      writeTextFile(
        root,
        "actions/composite/action.yml",
        [
          "name: Composite",
          "runs:",
          "  using: composite",
          "  steps:",
          "    - run: node tools/composite-step",
          "      shell: bash",
        ].join("\n"),
      );
      writeTextFile(root, "tools/composite-step", "export const step = 1;\n");
      writeTextFile(
        root,
        "actions/node-runner/action.yml",
        ["name: Runner", "runs:", "  using: node24", "  main: main.js"].join("\n"),
      );
      writeTextFile(root, "actions/node-runner/main.js", "export const main = 1;\n");

      const problems: string[] = [];
      const explicitEntrypoints = new Set<string>();
      checkWorkflowFiles(root, config, explicitEntrypoints, problems);
      assert.ok(DANGEROUS_WORKFLOW_ENV_KEYS.has("NODE_OPTIONS"));
      assert.ok(
        problems.some((item) => item.includes('forbidden environment variable "NODE_OPTIONS"')),
      );
      assert.ok(problems.some((item) => item.includes("actions/unfrozen/action.yml")));
      assert.ok(explicitEntrypoints.has("tools/composite-step"));
      assert.ok(explicitEntrypoints.has("actions/node-runner/main.js"));
    });
  });
});

describe("strict YAML validation", () => {
  it("rejects mixed-type duplicate keys and YAML merge keys", () => {
    const duplicateProblems: string[] = [];
    assert.equal(
      parseStrictWorkflowYaml('name: test\n1: first\n"1": second\n', "Workflow", duplicateProblems),
      null,
    );
    assert.ok(duplicateProblems.some((item) => item.includes('Duplicate YAML key "1"')));

    const mergeProblems: string[] = [];
    assert.equal(
      parseStrictWorkflowYaml(
        "base: &base\n  a: 1\nchild:\n  <<: *base\n",
        "Workflow",
        mergeProblems,
      ),
      null,
    );
    assert.ok(mergeProblems.some((item) => item.includes('forbidden YAML merge key "<<"')));
  });
});

describe("validateExecutorFreeze end-to-end", () => {
  it("passes on a clean frozen repository layout", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "tools/check.ts"],
        prefixes: [".github/", "tools/"],
        frozenPackageJsonScripts: ["check:preflight"],
      });
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node --no-warnings tools/check.ts" },
        }),
      );
      writeTextFile(root, "tools/check.ts", 'import { parse } from "yaml";\nexport { parse };\n');
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        [
          "name: CI",
          "jobs:",
          "  check:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: node --no-warnings --run=check:preflight",
        ].join("\n"),
      );
      assert.deepEqual(validateExecutorFreeze(root, config), []);
    });
  });

  it("traverses workflow-launched extensionless Node scripts and rejects unfrozen imports", () => {
    withTempRepository((root) => {
      const config = createConfig({
        exactFiles: ["package.json", "tools/launched-cli"],
        prefixes: [".github/", "tools/"],
        frozenPackageJsonScripts: ["check:preflight"],
      });
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/launched-cli" },
        }),
      );
      writeTextFile(
        root,
        "tools/launched-cli",
        'import { helper } from "../src/mutable.js";\nconsole.log(helper);\n',
      );
      writeTextFile(root, "src/mutable.ts", "export const helper = 1;\n");
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        [
          "name: CI",
          "jobs:",
          "  check:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: node tools/launched-cli",
        ].join("\n"),
      );

      const problems = validateExecutorFreeze(root, config);
      assert.ok(problems.some((item) => item.includes('non-frozen file "src/mutable.ts"')));
      assert.ok(!problems.some((item) => item.includes("cannot be classified")));
    });
  });
});
