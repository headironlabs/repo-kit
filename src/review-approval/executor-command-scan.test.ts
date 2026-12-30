import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateManifestsAndCollectEntrypoints } from "./executor-entrypoints.ts";
import { checkWorkflowFiles, validateExecutorFreeze } from "./executor-workflow.ts";

function withTempWorkspace(action: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-cmd-scan-")));
  try {
    action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(root: string, relativePath: string, content: string): void {
  const fullPath = path.join(root, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function scanCommand(
  root: string,
  command: string,
  allowedBareImports: readonly string[] = ["yaml"],
): { readonly problems: string[]; readonly entrypoints: readonly string[] } {
  const problems: string[] = [];
  const config: ExecutorFreezeConfig = {
    mode: "entrypoint-closure",
    exactFiles: ["package.json"],
    prefixes: ["scripts/"],
    allowedBareImports,
    frozenPackageJsonScripts: ["check:all"],
  };
  const result = validateManifestsAndCollectEntrypoints(
    root,
    config,
    [{ label: "ci", workingDirectory: root, command }],
    problems,
  );
  return { problems, entrypoints: result.classifiedEntrypoints };
}

describe("executor-command-scan closed allowlist", () => {
  it("distinguishes builtins, allowlisted bare preloads, and disallowed loaders", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/core.ts", "export const ok = true;\n");
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "sample",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:all": "node scripts/core.ts" },
        }),
      );
      assert.deepEqual(
        scanCommand(root, "node --import=yaml --import=node:fs -rnode:path scripts/core.ts")
          .problems,
        [],
      );
      assert.match(
        scanCommand(root, "node --import=yaml scripts/core.ts", []).problems.join("\n"),
        /disallowed bare preload module "yaml"/,
      );
      assert.match(
        scanCommand(root, "node --import=node:nonexistent scripts/core.ts").problems.join("\n"),
        /unknown node builtin loader/,
      );
      assert.match(
        scanCommand(root, "node --env-file=check.env scripts/core.ts").problems.join("\n"),
        /disallowed node flag "--env-file=check\.env"/,
      );
      assert.match(
        scanCommand(root, "node --env-file-if-exists=check.env scripts/core.ts").problems.join(
          "\n",
        ),
        /disallowed node flag "--env-file-if-exists=check\.env"/,
      );
      assert.match(
        scanCommand(root, "node node_modules/evil/cli.js").problems.join("\n"),
        /disallowed external cache target/,
      );
      assert.match(
        scanCommand(root, "node --import=./node_modules/evil/x.js scripts/core.ts").problems.join(
          "\n",
        ),
        /disallowed external cache target/,
      );
      assert.match(
        scanCommand(root, "node --import=yaml/../evil.js scripts/core.ts").problems.join("\n"),
        /disallowed module loader target/,
      );
    });
  });

  it("enforces strict shell option parsing including clustered -euo pipefail", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/check.sh", "echo ok\n");
      writeFile(root, "scripts/pnpm.sh", "echo pnpm\n");
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "sample",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:all": "bash -euo pipefail scripts/check.sh" },
        }),
      );
      const ok = scanCommand(root, "bash -euo pipefail scripts/check.sh");
      assert.deepEqual(ok.problems, []);
      assert.deepEqual(ok.entrypoints, ["scripts/check.sh"]);

      for (const bad of [
        "bash -oeu pipefail scripts/check.sh",
        "bash --rcfile /tmp/rc scripts/check.sh",
        "bash -eu scripts/check.sh && python3 scripts/check.sh",
        "find . -exec sh -c id \\;",
        "pnpm exec --call 'node -e 1'",
        "pnpm exec --package=evil node -e 1",
        "npm exec --yes evil",
        "pnpm exec",
        "bash scripts/pnpm.sh exec node -e 1",
        "bash scripts/pnpm.sh --run=check:evil",
        "bash scripts/pnpm.sh check:evil",
        "builtin echo ok",
        "command -p echo ok",
        "bash -eu",
      ]) {
        assert.ok(scanCommand(root, bad).problems.length > 0, `expected failure for: ${bad}`);
      }
    });
  });

  it("includes extensionless Node shebang binaries in directory-lock transitive closure", () => {
    withTempWorkspace((root) => {
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "sample",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          bin: { cli: "./bin/check" },
          scripts: { "check:all": "echo ok" },
        }),
      );
      writeFile(
        root,
        "bin/check",
        '#!/usr/bin/env node\nimport { bad } from "not-allowlisted";\nconsole.log(bad);\n',
      );
      writeFile(
        root,
        ".github/workflows/ci.yml",
        "name: CI\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
      );
      const config: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: [],
        prefixes: [".github/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
      };
      const problems = validateExecutorFreeze(root, config);
      assert.match(problems.join("\n"), /unallowlisted package "not-allowlisted"/);
    });
  });
});

describe("executor-command-scan local interpreters and standalone workflow check", () => {
  it("validates local interpreter paths, consumed operands, targetless tests, and standalone checkWorkflowFiles", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/suite.test.js", "export const ok = 1;\n");
      writeFile(root, "src/node", "#!/bin/sh\necho fake\n");
      writeFile(root, "scripts/pnpm", "#!/bin/sh\necho fake\n");
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "sample",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:all": "echo ok" },
        }),
      );
      const localNodeProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["package.json"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
        },
        [
          { label: "a", workingDirectory: root, command: "./src/node scripts/suite.test.js" },
          { label: "b", workingDirectory: root, command: "./src/node -e 1" },
          { label: "c", workingDirectory: root, command: "./scripts/pnpm run check:all" },
        ],
        localNodeProblems,
      );
      const localJoined = localNodeProblems.join("\n");
      assert.match(localJoined, /non-frozen file "src\/node"/);
      assert.match(localJoined, /disallowed node flag "-e"/);
      assert.doesNotMatch(localJoined, /non-frozen file "scripts\/pnpm"/);

      const consumedProblems: string[] = [];
      const consumedResult = validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "entrypoint-closure",
          exactFiles: ["package.json"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
        },
        [
          {
            label: "t",
            workingDirectory: root,
            command: "node --test --test-name-pattern check.test.js scripts/suite.test.js",
          },
        ],
        consumedProblems,
      );
      assert.deepEqual(consumedProblems, []);
      assert.deepEqual(consumedResult.classifiedEntrypoints, ["scripts/suite.test.js"]);

      const targetlessOk: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["package.json"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
        },
        [{ label: "ok", workingDirectory: path.join(root, "scripts"), command: "node --test" }],
        targetlessOk,
      );
      assert.deepEqual(targetlessOk, []);

      const targetlessFail: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "entrypoint-closure",
          exactFiles: ["package.json"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
        },
        [{ label: "bad", workingDirectory: path.join(root, "scripts"), command: "node --test" }],
        targetlessFail,
      );
      assert.match(targetlessFail.join("\n"), /without targets in non-frozen directory/);

      writeFile(
        root,
        ".github/workflows/ci.yml",
        "name: CI\non: pull_request\njobs:\n  c:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node -e 1 && node src/unfrozen.ts\n",
      );
      writeFile(root, "src/unfrozen.ts", "export const u = 1;\n");
      const standaloneProblems: string[] = [];
      checkWorkflowFiles(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["package.json"],
          prefixes: [".github/", "scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
        },
        new Set(),
        standaloneProblems,
      );
      assert.match(standaloneProblems.join("\n"), /disallowed node flag "-e"/);
      assert.match(standaloneProblems.join("\n"), /src\/unfrozen\.ts/);
    });
  });
});
