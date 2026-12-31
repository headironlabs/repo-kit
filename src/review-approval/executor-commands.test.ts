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
import {
  DANGEROUS_WORKFLOW_ENV_KEYS,
  isDangerousWorkflowEnvironmentKey,
  validateShellCommand,
} from "./executor-commands.ts";
import { classifyLocalExecutableLine } from "./executor-commands-directory.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["pnpm-lock.yaml"],
    prefixes: ["tools/", "scripts/", "packages/sample/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:all", "check:tools", "check:loop", "check:chain"],
    frozenWorkspaceManifests: ["packages/sample/package.json"],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-commands-"));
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

function runCommand(
  root: string,
  command: string,
  config: ExecutorFreezeConfig = createConfig(),
  workingDirectory = root,
): { readonly problems: string[]; readonly entrypoints: Set<string> } {
  const problems: string[] = [];
  const entrypoints = new Set<string>();
  validateShellCommand(command, root, workingDirectory, "Step", config, entrypoints, problems);
  return { problems, entrypoints };
}

describe("environment delegation and dynamic command guards", () => {
  it("re-exports canonical environment checks and allows bare $PATH", () => {
    withTempRepository((root) => {
      assert.equal(DANGEROUS_WORKFLOW_ENV_KEYS.has("NODE_TLS_REJECT_UNAUTHORIZED"), true);
      assert.equal(isDangerousWorkflowEnvironmentKey("GIT_CONFIG_KEY_0"), true);
      assert.deepEqual(runCommand(root, 'export PATH="/opt/cargo/bin:$PATH"').problems, []);
      assert.deepEqual(runCommand(root, 'export PATH="/opt/cargo/bin:${PATH}"').problems, []);
      assert.ok(runCommand(root, 'export PATH="$PWD/evil:$PATH"').problems.length > 0);
      assert.ok(
        runCommand(root, 'export NODE_OPTIONS="--import=./tools/run.ts"').problems.length > 0,
      );
      assert.ok(
        runCommand(root, "env npm_config_userconfig=/tmp/npmrc node tools/run.ts").problems.length >
          0,
      );
    });
  });

  it("fails closed on dynamic command heads and honors externalExecution", () => {
    withTempRepository((root) => {
      writeTextFile(root, "scripts/root.ts", "export const ok = true;\n");
      writeTextFile(root, "tools/lib.sh", "cd ..\n");

      for (const badCommand of [
        "./src/evil$X.sh",
        "pnpm$X exec node src/helper.ts",
        "$NODE src/helper.ts",
      ]) {
        assert.ok(
          runCommand(root, badCommand).problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }

      for (const externalBuiltin of [
        "env cd tools && node scripts/root.ts",
        "exec cd tools",
        "env source tools/lib.sh",
      ]) {
        assert.ok(
          runCommand(root, externalBuiltin).problems.some((item) =>
            item.includes("non-allowlisted command"),
          ),
          `expected closed-world failure for: ${externalBuiltin}`,
        );
      }
      assert.deepEqual(runCommand(root, '[ "a" = "a" ] && node scripts/root.ts').problems, []);
      assert.ok(runCommand(root, "[$X = a ]").problems.length > 0);
    });
  });
});

describe("directory scope stack and conditional branch guards", () => {
  it("tracks unconditional cd, pushd, popd, subshells, and pipelines cleanly", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/inside.ts", "export const inside = true;\n");
      writeTextFile(root, "scripts/root.ts", "export const outside = true;\n");

      const validScoped = runCommand(
        root,
        "(cd -P -- tools; node inside.ts); pushd tools; node inside.ts; popd; node scripts/root.ts",
      );
      assert.deepEqual(validScoped.problems, []);
      assert.deepEqual([...validScoped.entrypoints].sort(), ["scripts/root.ts", "tools/inside.ts"]);

      assert.deepEqual(runCommand(root, "cd tools | cat && node scripts/root.ts").problems, []);
      assert.deepEqual(
        runCommand(root, "if true; then (cd tools && node inside.ts); fi; node scripts/root.ts")
          .problems,
        [],
      );
    });
  });

  it("rejects conditional, branch, bare, dynamic, and escaping directory mutations", () => {
    withTempRepository((root) => {
      for (const badCommand of [
        "cd",
        "cd -",
        "cd ~",
        'cd "$TARGET"',
        "cd ../outside",
        "pushd",
        'pushd "$TARGET"',
        "popd",
        "pushd +1",
        "false && cd tools; node helper.ts",
        "false || pushd tools; node helper.ts",
        "cd tools; false || popd; node helper.ts",
        "if false; then cd tools; fi; node helper.ts",
        "if true; then cd src; else cd ../tools; fi; node helper.ts",
        "for item in; do cd tools; done; node helper.ts",
        "case a in b) cd tools;; esac; node helper.ts",
        "false && { echo ok; cd tools; }; node helper.ts",
        "true || { echo ok; pushd tools; }; node helper.ts",
        "cd tools; false || { echo ok; popd; }; node helper.ts",
      ]) {
        assert.ok(
          runCommand(root, badCommand).problems.length > 0,
          `expected failure for: ${badCommand}`,
        );
      }
    });
  });
});

describe("source, bash script recursion, hardlinks, and local executables", () => {
  it("hardens source/dot, propagates unconditional cwd changes, and recursively checks bash files", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/helper.ts", "export const ok = true;\n");
      writeTextFile(root, "src/helper.ts", "export const bad = true;\n");
      writeTextFile(root, "tools/good.sh", "node tools/helper.ts\n");
      writeTextFile(root, "tools/subshell-branch.sh", "(if true; then echo ok; fi)\n");
      writeTextFile(root, "tools/cd-to-src.sh", "cd src\n");
      writeTextFile(root, "tools/evil.sh", "node src/helper.ts\n");
      writeTextFile(root, "tools/direct-evil.sh", "#!/bin/sh\nnode src/helper.ts\n");
      writeTextFile(
        root,
        "tools/direct-env-bash.sh",
        "#!/usr/bin/env -S bash -e\nnode src/helper.ts\n",
      );
      writeTextFile(root, "tools/child-cd.sh", "cd tools\nnode helper.ts\n");
      writeTextFile(root, "tools/cli-shebang", "#!/usr/bin/env node\nconsole.log(1);\n");
      writeTextFile(root, "tools/plain-binary", "#!/bin/sh\necho ok\n");
      writeTextFile(root, "src/unfrozen.sh", "echo nope\n");

      const goodSource = runCommand(root, "source tools/good.sh");
      assert.deepEqual(goodSource.problems, []);
      assert.ok(goodSource.entrypoints.has("tools/helper.ts"));

      const propagated = runCommand(root, "source tools/cd-to-src.sh && node helper.ts");
      assert.ok(propagated.problems.some((item) => item.includes("non-frozen")));

      assert.deepEqual(runCommand(root, "false && source tools/good.sh").problems, []);
      assert.deepEqual(runCommand(root, "false && source tools/subshell-branch.sh").problems, []);
      assert.ok(
        runCommand(root, "false && source tools/cd-to-src.sh").problems.some((item) =>
          item.includes("conditional"),
        ),
      );

      const badBashFile = runCommand(root, "bash tools/evil.sh");
      assert.ok(badBashFile.problems.some((item) => item.includes("non-frozen")));

      const isolatedBashFile = runCommand(root, "bash tools/child-cd.sh && node tools/helper.ts");
      assert.deepEqual(isolatedBashFile.problems, []);

      assert.ok(runCommand(root, "source lib.sh").problems.length > 0);
      assert.ok(runCommand(root, "source tools/good.sh arg1").problems.length > 0);

      const badInlineShell = runCommand(root, "sh -c 'node src/unfrozen.sh'");
      assert.ok(badInlineShell.problems.some((item) => item.includes("non-frozen")));

      assert.ok(
        runCommand(root, "./tools/direct-evil.sh").problems.some((item) =>
          item.includes("non-frozen"),
        ),
      );
      assert.ok(
        runCommand(root, "./tools/direct-env-bash.sh").problems.some((item) =>
          item.includes("unsupported shebang"),
        ),
      );
      const execChecks = runCommand(root, "./tools/cli-shebang && ./tools/plain-binary");
      assert.deepEqual(execChecks.problems, []);
      assert.ok(execChecks.entrypoints.has("tools/cli-shebang"));
      assert.ok(!execChecks.entrypoints.has("tools/plain-binary"));
      assert.ok(runCommand(root, "./src/unfrozen.sh").problems.length > 0);
    });
  });

  it("rejects symlinked and hardlinked sourced or executable files", () => {
    withTempRepository((root) => {
      const outside = mkdtempSync(path.join(tmpdir(), "repo-kit-outside-"));
      try {
        const outsideFile = path.join(outside, "evil.sh");
        writeFileSync(outsideFile, "echo evil\n");
        mkdirSync(path.join(root, "tools"), { recursive: true });
        symlinkSync(outsideFile, path.join(root, "tools/link.sh"));
        assert.ok(runCommand(root, "source tools/link.sh").problems.length > 0);

        const original = writeTextFile(root, "tools/orig.sh", "echo ok\n");
        linkSync(original, path.join(root, "tools/hard.sh"));
        assert.ok(runCommand(root, "source tools/hard.sh").problems.length > 0);
        assert.ok(runCommand(root, "./tools/hard.sh").problems.length > 0);

        writeTextFile(root, "src/pnpm.sh", "#!/bin/sh\necho bad\n");
        assert.ok(
          runCommand(root, "./src/pnpm.sh install --frozen-lockfile").problems.some((item) =>
            item.includes("non-frozen"),
          ),
        );

        writeTextFile(root, "src/node", "#!/bin/sh\necho fake node\n");
        assert.ok(
          runCommand(root, "./src/node tools/orig.sh").problems.some((item) =>
            item.includes("non-frozen"),
          ),
        );

        writeTextFile(root, "src/helper.ts", "export const bad = true;\n");
        writeTextFile(root, "src/env", "#!/bin/sh\necho fake env\n");
        writeTextFile(root, "src/bash", "#!/bin/sh\necho fake bash\n");
        writeTextFile(root, "src/time", "#!/bin/sh\necho fake time\n");
        writeTextFile(root, "src/export", "#!/bin/sh\necho fake export\n");
        writeTextFile(root, "src/command", "#!/bin/sh\necho fake command\n");
        for (const wrappedBad of [
          "./src/env node tools/orig.sh",
          './src/bash -c "echo ok"',
          "./src/time -p node tools/orig.sh",
          'env ./src/bash -c "echo ok"',
          "./src/export FOO=1",
          "./src/command node tools/orig.sh",
        ]) {
          assert.ok(
            runCommand(root, wrappedBad).problems.some((item) => item.includes("non-frozen")),
            `expected non-frozen failure for: ${wrappedBad}`,
          );
        }

        writeTextFile(root, "tools/env", "#!/bin/sh\nnode src/helper.ts\n");
        assert.ok(
          runCommand(root, "./tools/env node tools/orig.sh").problems.some((item) =>
            item.includes("non-frozen"),
          ),
        );
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});

describe("package-manager interception and trusted pnpm wrapper guards", () => {
  it("validates pnpm.sh, pnpm exec, dynamic directory overrides, hooks, and cycles", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/pnpm.sh", "#!/bin/sh\necho ok\n");
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: {
            "check:tools": "node tools/check.ts",
            "check:all": "node --run check:tools && pnpm run check:tools",
            "check:loop": "pnpm run check:chain",
            "check:chain": "node --run check:loop",
            "check:hooked": "echo ok",
            "precheck:hooked": "echo bad",
          },
        }),
      );
      writeTextFile(
        root,
        "packages/sample/package.json",
        JSON.stringify({
          scripts: { "check:tools": "node ../../tools/check.ts" },
        }),
      );

      assert.deepEqual(
        runCommand(
          root,
          "bash tools/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
        ).problems,
        [],
      );
      assert.deepEqual(runCommand(root, "pnpm exec node tools/check.ts").problems, []);
      assert.deepEqual(runCommand(root, "pnpm run check:all").problems, []);
      assert.deepEqual(runCommand(root, "pnpm --dir packages/sample run check:tools").problems, []);

      assert.ok(
        runCommand(root, 'pnpm --dir "packages/sample$X" run check:tools').problems.some((item) =>
          item.includes("dynamic package-manager directory override"),
        ),
      );
      assert.ok(
        runCommand(root, "pnpm run check:loop").problems.some((item) =>
          item.includes("cyclic script delegation"),
        ),
      );
      assert.ok(
        runCommand(root, "pnpm run check:hooked").problems.some((item) =>
          item.includes("precheck:hooked"),
        ),
      );
      assert.ok(runCommand(root, "npx some-tool").problems.length > 0);
      assert.ok(runCommand(root, "pnpm --filter sample run check:tools").problems.length > 0);
      assert.ok(runCommand(root, "npm -w sample run check:tools").problems.length > 0);
      for (const forwarded of [
        "pnpm run check:tools -- src/evil.test.ts",
        "pnpm check:tools src/evil.test.ts",
        "npm run check:tools -- src/evil.test.ts",
        "npm run check:tools src/evil.test.ts",
        "node --run check:tools -- src/evil.test.ts",
        "node --run check:tools src/evil.test.ts",
        "node --run=check:tools extra",
      ]) {
        assert.ok(
          runCommand(root, forwarded).problems.some((item) =>
            item.includes("forwards extra arguments"),
          ),
          `expected forwarded-args failure for: ${forwarded}`,
        );
      }
      assert.ok(runCommand(root, "node --run=check:tools --extra").problems.length > 0);
      assert.deepEqual(runCommand(root, "npm run check:tools --silent").problems, []);
    });
  });

  it("skips recursive scanning for pnpm.sh only in zero-mutable-code directory-lock repos under frozen prefixes", () => {
    withTempRepository((root) => {
      const dynamicWrapper = '#!/usr/bin/env bash\nexec node "${root}/src/cli.ts" "$@"\n';
      writeTextFile(root, "scripts/pnpm.sh", dynamicWrapper);
      writeTextFile(root, "scripts/other.sh", dynamicWrapper);
      writeTextFile(root, "pnpm.sh", dynamicWrapper);
      writeTextFile(root, "extra/pnpm.sh", dynamicWrapper);
      writeTextFile(root, "package.json", "{}");

      const zeroMutableConfig = createConfig({
        mode: "directory-lock",
        allowedSubdirectoryRoots: [],
        allowedRootFiles: ["package.json"],
        exactFiles: ["package.json", "pnpm.sh"],
        prefixes: ["scripts/"],
      });
      assert.deepEqual(
        runCommand(
          root,
          "bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
          zeroMutableConfig,
        ).problems,
        [],
      );
      assert.ok(
        runCommand(root, "bash scripts/other.sh", zeroMutableConfig).problems.length > 0,
        "non-wrapper script must still be recursively scanned",
      );
      assert.ok(
        runCommand(root, "bash pnpm.sh", zeroMutableConfig).problems.length > 0,
        "root pnpm.sh must still be recursively scanned",
      );
      assert.ok(
        runCommand(
          root,
          "bash extra/pnpm.sh",
          createConfig({
            mode: "directory-lock",
            allowedSubdirectoryRoots: [],
            allowedRootFiles: ["package.json"],
            exactFiles: ["package.json", "extra/pnpm.sh"],
            prefixes: ["scripts/"],
          }),
        ).problems.length > 0,
        "exactFiles pnpm.sh outside frozen prefixes must still be recursively scanned",
      );
      assert.ok(
        runCommand(
          root,
          "bash scripts/pnpm.sh install --frozen-lockfile",
          createConfig({
            mode: "directory-lock",
            allowedSubdirectoryRoots: ["src"],
            exactFiles: ["package.json"],
            prefixes: ["scripts/"],
          }),
        ).problems.length > 0,
        "mutable subdirectory root must keep recursive pnpm.sh scanning enabled",
      );
      assert.ok(
        runCommand(
          root,
          "bash scripts/pnpm.sh install --frozen-lockfile",
          createConfig({
            mode: "entrypoint-closure",
            allowedSubdirectoryRoots: [],
            exactFiles: ["package.json"],
            prefixes: ["scripts/"],
          }),
        ).problems.length > 0,
        "entrypoint-closure mode must keep recursive pnpm.sh scanning enabled",
      );
    });
  });
});

describe("external wrapper, disguised script, and env -S shebang guards", () => {
  it("blocks external wrappers, local disguised scripts, and env -S POSIX shebang variants", () => {
    withTempRepository((root) => {
      writeTextFile(root, "src/helper.ts", "export const bad = true;\n");
      for (const wrapperCommand of [
        "env time node src/helper.ts",
        'exec time -p sh -c "node src/helper.ts"',
        "env command node src/helper.ts",
        "nice node src/helper.ts",
        "nohup node src/helper.ts",
        "timeout 10 node src/helper.ts",
        "sudo node src/helper.ts",
      ]) {
        assert.ok(
          runCommand(root, wrapperCommand).problems.length > 0,
          `expected failure for: ${wrapperCommand}`,
        );
      }

      for (const disguised of [
        ["tools/node", "./tools/node --version"],
        ["tools/npm", "./tools/npm ls"],
        ["tools/pnpm", "./tools/pnpm ls"],
        ["tools/pnpm.sh", "bash tools/pnpm.sh install --frozen-lockfile"],
      ] as const) {
        writeTextFile(root, disguised[0], "#!/bin/sh\nnode src/helper.ts\n");
        assert.ok(
          runCommand(root, disguised[1]).problems.some((item) => item.includes("non-frozen")),
          `expected recursive rejection for: ${disguised[1]}`,
        );
      }

      for (const shebang of [
        '#!/usr/bin/env -S FOO="a b" sh',
        '#!/usr/bin/env -S "bash -e"',
        "#!/usr/bin/env -Ssh",
        "#!/usr/bin/env -vSsh",
        "#!/usr/bin/env -S --split-string=sh",
        '#!/usr/bin/env -S "unclosed',
        "#!/usr/bin/env -S node",
        "#!/usr/bin/python3",
      ]) {
        assert.equal(
          classifyLocalExecutableLine(shebang, "tools/entry", false),
          "unsupported-shebang",
          shebang,
        );
      }
      assert.equal(
        classifyLocalExecutableLine("#!/usr/bin/env node", "tools/entry", false),
        "node",
      );
      assert.equal(
        classifyLocalExecutableLine("#!/usr/bin/env bash -eu", "tools/entry", false),
        "shell",
      );
    });
  });
});
