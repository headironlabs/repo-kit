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
import { parseNodeInvocation } from "./executor-cli-parser.ts";
import {
  validateNodeInvocation,
  verifyFrozenReference,
  type CommandValidationState,
} from "./executor-node-commands.ts";
import { tokenizeShellEvents } from "./executor-shell.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["pnpm-lock.yaml"],
    prefixes: ["tools/", "scripts/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:tools"],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-node-commands-"));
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

function createState(
  root: string,
  config: ExecutorFreezeConfig = createConfig(),
): CommandValidationState {
  return {
    canonicalRoot: root,
    config,
    allowedBareImports: new Set(config.allowedBareImports),
    explicitEntrypoints: new Set(),
    problems: [],
    verifiedByKey: new Map(),
    activeScripts: new Set(),
    validatedScripts: new Set(),
    visitedFiles: new Set(),
  };
}

function runNode(
  root: string,
  command: string,
  workingDirectory = root,
  config: ExecutorFreezeConfig = createConfig(),
): {
  readonly state: CommandValidationState;
  readonly delegated: string[];
} {
  const state = createState(root, config);
  const delegated: string[] = [];
  const segment = tokenizeShellEvents(command).find((event) => event.kind === "segment");
  assert.ok(segment && segment.kind === "segment", `missing segment for: ${command}`);
  const parsedNode = parseNodeInvocation(segment.tokens);
  assert.ok(parsedNode, `expected Node invocation for: ${command}`);
  validateNodeInvocation(state, workingDirectory, "NodeStep", parsedNode, (scriptName) => {
    delegated.push(scriptName);
  });
  return { state, delegated };
}

describe("Node CLI preload, reporter, and flag safety", () => {
  it("fails closed on stdin, unrecognized flags, unsupported flags, and forwards --run", () => {
    withTempRepository((root) => {
      for (const badCommand of [
        "node -",
        "node --nonexistent-flag tools/run.ts",
        "node --interactive",
        "node inspect tools/run.ts",
        "node --config-file=tools/config.json",
      ]) {
        assert.ok(
          runNode(root, badCommand).state.problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }
      const delegatedRun = runNode(root, "node --run check:tools");
      assert.deepEqual(delegatedRun.state.problems, []);
      assert.deepEqual(delegatedRun.delegated, ["check:tools"]);
    });
  });

  it("validates local preloads, custom reporters, dangerous builtins, and bare packages", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/preload.ts", "export const ready = true;\n");
      writeTextFile(root, "tools/reporter.ts", "export default function () {}\n");
      writeTextFile(root, "tools/entry.ts", "export const ok = true;\n");
      writeTextFile(root, "src/evil.ts", "export const bad = true;\n");

      const allowedLocal = runNode(
        root,
        "node --import=./tools/preload.ts --test-reporter=./tools/reporter.ts --test tools/*.test.ts",
      );
      assert.deepEqual(allowedLocal.state.problems, []);
      assert.ok(allowedLocal.state.explicitEntrypoints.has("tools/preload.ts"));
      assert.ok(allowedLocal.state.explicitEntrypoints.has("tools/reporter.ts"));

      const allowedBuiltinAndPackage = runNode(
        root,
        "node --import=node:fs --import=yaml --test-reporter=spec --test tools/*.test.ts",
      );
      assert.deepEqual(allowedBuiltinAndPackage.state.problems, []);

      for (const badCommand of [
        "node --import=node:module tools/entry.ts",
        "node --import=module tools/entry.ts",
        "node --import=vm tools/entry.ts",
        "node --import=node:vm tools/entry.ts",
        "node --import=unlisted-package tools/entry.ts",
        "node --import=./src/evil.ts tools/entry.ts",
        "node --import=data:text/javascript,1 tools/entry.ts",
        "node --test-reporter=unlisted-reporter --test tools/*.test.ts",
      ]) {
        assert.ok(
          runNode(root, badCommand).state.problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }
    });
  });
});

describe("Node CLI test targets, extensionless entrypoints, and cache safety", () => {
  it("validates test/bench globs and blocks brackets, braces, traversal, and unfrozen bases", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/unit.test.ts", "export const ok = true;\n");
      writeTextFile(root, "src/escape.test.ts", "export const bad = true;\n");

      assert.deepEqual(runNode(root, 'node --test "tools/**/*.test.ts"').state.problems, []);
      assert.deepEqual(runNode(root, "node --test tools/*.test.ts").state.problems, []);
      assert.deepEqual(runNode(root, "node --bench tools/unit.test.ts").state.problems, []);
      assert.deepEqual(runNode(root, "node --test", path.join(root, "tools")).state.problems, []);

      for (const badCommand of [
        "node --test",
        'node --test "src/**/*.test.ts"',
        'node --test "tools/**/../*.test.ts"',
        'node --test "tools/[.][.]/src/*.test.ts"',
        'node --test "tools/{sub,..}/src/*.test.ts"',
        'node --test "*.test.ts"',
        "node --test src/escape.test.ts",
      ]) {
        assert.ok(
          runNode(root, badCommand).state.problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }
    });
  });

  it("registers extensionless entrypoints even after cached non-Node verification", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/runner", "console.log('extensionless');\n");
      writeTextFile(root, "tools/cli.ts", "export const ok = true;\n");
      writeTextFile(root, "tools/broken/package.json", JSON.stringify({ main: "./missing.js" }));

      const state = createState(root);
      verifyFrozenReference(state, root, "./tools/runner", "FirstCheck", "source-or-shebang");
      assert.equal(state.explicitEntrypoints.has("tools/runner"), false);
      verifyFrozenReference(state, root, "./tools/runner", "NodeRun", "node-file");
      assert.deepEqual(state.problems, []);
      assert.ok(state.explicitEntrypoints.has("tools/runner"));

      const resolved = runNode(root, "node tools/cli");
      assert.deepEqual(resolved.state.problems, []);
      assert.ok(resolved.state.explicitEntrypoints.has("tools/cli.ts"));

      const broken = runNode(root, "node tools/broken");
      assert.ok(broken.state.problems.some((item) => item.includes("unresolved")));
    });
  });
});

describe("Node CLI inline evaluation and optional frozen path guards", () => {
  it("validates inline eval syntax, forbids dangerous builtins, and allows child_process probes", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/helper.ts", "export const value = 1;\n");

      const allowedStatic = runNode(
        root,
        'node --input-type=module -e \'import { readFileSync } from "node:fs"; import { spawnSync } from "node:child_process"; import "./tools/helper.ts"; console.log(typeof readFileSync, typeof spawnSync);\'',
      );
      assert.deepEqual(allowedStatic.state.problems, []);
      assert.ok(allowedStatic.state.explicitEntrypoints.has("tools/helper.ts"));

      for (const badCommand of [
        'node -e "console.log($DYNAMIC)"',
        "node -e 'function broken( { return 1;'",
        "node -e 'import(\"node:worker_threads\")'",
        "node -e 'import(\"node:inspector\")'",
        "node -e 'import(\"node:repl\")'",
        "node -e 'import(\"unlisted-package\")'",
        "node -e 'import(\"../outside.ts\")'",
        "node -e 'import { createRequire } from \"node:module\"; createRequire(import.meta.url);'",
        "node -p 'eval(\"1\")'",
      ]) {
        assert.ok(
          runNode(root, badCommand).state.problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }
    });
  });

  it("rejects hardlinks, trailing slashes, and absolute symlink-collapsed optional paths", () => {
    withTempRepository((root) => {
      const outside = mkdtempSync(path.join(tmpdir(), "repo-kit-env-outside-"));
      try {
        writeTextFile(root, "tools/entry.ts", "export const ok = true;\n");
        writeTextFile(root, "tools/clean.env", "KEY=clean\n");
        const environmentFile = writeTextFile(root, "tools/app.env", "KEY=value\n");
        const hardlinkCopy = path.join(root, "tools/app-hardlink.env");
        linkSync(environmentFile, hardlinkCopy);
        writeTextFile(root, "src/unfrozen.env", "KEY=value\n");
        symlinkSync(outside, path.join(root, "tools/linked"));

        assert.deepEqual(
          runNode(root, "node --env-file=tools/clean.env tools/entry.ts").state.problems,
          [],
        );
        assert.deepEqual(
          runNode(root, "node --env-file-if-exists=tools/missing.env tools/entry.ts").state
            .problems,
          [],
        );

        for (const badCommand of [
          "node --env-file=tools/app.env tools/entry.ts",
          "node --env-file=tools/app-hardlink.env tools/entry.ts",
          "node --env-file=src/unfrozen.env tools/entry.ts",
          "node --env-file=tools/missing.env tools/entry.ts",
          "node --env-file-if-exists=tools/app-hardlink.env tools/entry.ts",
          "node --env-file-if-exists=tools/sub/ tools/entry.ts",
          "node --env-file-if-exists=tools/sub/. tools/entry.ts",
          "node --env-file-if-exists=src/missing.env tools/entry.ts",
          "node --env-file-if-exists=tools/linked/missing.env tools/entry.ts",
          "node --env-file-if-exists=tools/linked/../missing.env tools/entry.ts",
          `node --env-file-if-exists=${root}/tools/linked/../missing.env tools/entry.ts`,
        ]) {
          assert.ok(
            runNode(root, badCommand).state.problems.length > 0,
            `expected failure for: ${badCommand}`,
          );
        }
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});
