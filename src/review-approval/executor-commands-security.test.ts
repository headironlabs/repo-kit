import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateShellCommand } from "./executor-commands.ts";

function createConfig(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["pnpm-lock.yaml", "tsconfig.json"],
    prefixes: ["tools/", "scripts/"],
    allowedBareImports: [],
    frozenPackageJsonScripts: ["check:tools"],
    frozenWorkspaceManifests: [],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-closed-world-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function writeTextFile(canonicalRoot: string, relativePath: string, content: string): void {
  const fullPath = path.join(canonicalRoot, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function runCommand(
  root: string,
  command: string,
  config: ExecutorFreezeConfig = createConfig(),
): readonly string[] {
  const problems: string[] = [];
  validateShellCommand(command, root, root, "Step", config, new Set(), problems);
  return problems;
}

describe("closed-world default-deny command validation", () => {
  it("rejects non-allowlisted bare commands and external slash paths", () => {
    withTempRepository((root) => {
      for (const blocked of [
        "trap 'node src/cleanup.js' 0",
        "hash -p /bin/echo ls",
        "find . -exec node src/task.js {} +",
        "python3 src/task.py",
        "tsx src/task.ts",
        "ruby src/task.rb",
        "perl src/task.pl",
        "deno run src/task.ts",
        "awk '{ print $1 }'",
        "make check",
        "sed -n '1p' README.md",
        "tar -xf archive.tar",
        "git status",
        "rg pattern src",
        "curl https://example.com",
        "sort --compress-program=sh",
        "unknown-command --help",
        "env cd src && node helper.ts",
        "env python3 src/task.py",
      ]) {
        assert.ok(
          runCommand(root, blocked).some((item) => item.includes("non-allowlisted command")),
          `expected non-allowlisted rejection for: ${blocked}`,
        );
      }

      for (const externalPath of [
        "/usr/bin/python3 src/task.py",
        "/usr/bin/find . -name '*.ts'",
        "env /tmp/custom-bash -c 'echo ok'",
      ]) {
        assert.ok(
          runCommand(root, externalPath).some((item) =>
            item.includes("non-allowlisted external executable"),
          ),
          `expected external slash-path rejection for: ${externalPath}`,
        );
      }

      assert.ok(
        runCommand(root, "eval 'echo ok'").some((item) =>
          item.includes("unsupported shell command"),
        ),
      );
      assert.deepEqual(runCommand(root, "command -v python3"), []);
      assert.deepEqual(runCommand(root, "echo python3"), []);
      assert.deepEqual(runCommand(root, "/usr/bin/env echo ok"), []);
    });
  });

  it("rejects dangerous flags on allowlisted builtins and toolchain binaries", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tsconfig.json", "{}\n");
      writeTextFile(root, "src/custom-config.json", "{}\n");

      assert.deepEqual(runCommand(root, "set -euo pipefail"), []);
      assert.deepEqual(runCommand(root, "printf '%s\\n' ok"), []);
      assert.deepEqual(runCommand(root, "printf -- '-v\\n'"), []);
      assert.deepEqual(runCommand(root, "tsc -p tsconfig.json --noEmit"), []);
      assert.deepEqual(runCommand(root, "prettier --check README.md"), []);
      assert.deepEqual(runCommand(root, "prettier -c README.md"), []);
      assert.deepEqual(runCommand(root, "markdownlint-cli2 README.md"), []);
      assert.deepEqual(runCommand(root, "cargo test --workspace --locked"), []);
      assert.deepEqual(runCommand(root, "rustc --version"), []);
      assert.deepEqual(runCommand(root, "rustfmt --version"), []);
      assert.deepEqual(
        runCommand(root, "rustup toolchain install 1.90.0 --profile minimal --component clippy"),
        [],
      );

      for (const dangerous of [
        "printf -v TARGET '%s' evil",
        "printf -nv TARGET '%s' evil",
        "set -- foo",
        "set foo",
        "set",
        "rustup run stable sh",
        "rustup override set nightly",
        "rustc -C linker=/tmp/evil",
        "rustc @args.txt",
        "rustfmt --config-path src/rustfmt.toml",
        "prettier --config src/evil.mjs --check README.md",
        "prettier --plugin evil --check README.md",
        "markdownlint-cli2 --config src/evil.json README.md",
        "markdownlint-cli2 --configPointer /x README.md",
        "cargo --config 'target.x.runner=\"evil\"' test",
        "cargo -Z unstable-options test",
        "cargo -qZ unstable-options test",
        "cargo +nightly test",
        "cargo -C src test",
        "cargo --manifest-path src/Cargo.toml test",
        "cargo run --bin evil",
        "tsc -b src",
        "tsc --init",
      ]) {
        assert.ok(
          runCommand(root, dangerous).length > 0,
          `expected dangerous-flag rejection for: ${dangerous}`,
        );
      }

      assert.ok(
        runCommand(root, "tsc -p src/custom-config.json --noEmit").some((item) =>
          item.includes("non-frozen"),
        ),
      );
      assert.ok(runCommand(root, "tsc -p src").some((item) => item.includes("tsconfig.json")));
    });
  });

  it("fails closed on unsupported shebangs and non-shebang extensionless local executables", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/env-vs", "#!/usr/bin/env -vSsh\necho hi\n");
      writeTextFile(root, "tools/env-s-node", "#!/usr/bin/env -S node\nconsole.log(1);\n");
      writeTextFile(
        root,
        "tools/node-import-flag",
        "#!/usr/bin/node --import=./src/evil.ts\nconsole.log(1);\n",
      );
      writeTextFile(root, "tools/py-tool", "#!/usr/bin/python3\nprint(1)\n");
      writeTextFile(root, "tools/env-tsx", "#!/usr/bin/env tsx\nconsole.log(1);\n");
      writeTextFile(root, "tools/long-shebang", `#!${" ".repeat(590)}/bin/sh\necho hi\n`);
      writeTextFile(root, "tools/raw-binary", "not a script\n");

      for (const badShebang of [
        "./tools/env-vs",
        "./tools/env-s-node",
        "./tools/node-import-flag",
        "./tools/py-tool",
        "./tools/env-tsx",
        "./tools/long-shebang",
      ]) {
        assert.ok(
          runCommand(root, badShebang).some((item) => item.includes("unsupported shebang")),
          `expected unsupported-shebang rejection for: ${badShebang}`,
        );
      }

      assert.ok(
        runCommand(root, "./tools/raw-binary").some((item) =>
          item.includes("without supported shebang"),
        ),
      );
    });
  });
});

describe("dynamic argument rejection before and after option separators", () => {
  it("rejects dynamic arguments across tools, Node globs, cargo --, rustup --, and package managers", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/check.mjs", "export const ok = true;\n");
      writeTextFile(root, "tools/unit.test.ts", "export const ok = true;\n");
      writeTextFile(root, "README.md", "# Demo\n");

      for (const safeCommand of [
        'prettier --no-config --check -- "$FILE"',
        'printf "%s\\n" "$VALUE"',
        "node --test tools/*.test.ts",
        "cargo clippy -- -D warnings",
        "cargo fmt -- --check",
        'rustup toolchain install --profile minimal --component clippy --component rustfmt -- "$CHANNEL"',
      ]) {
        assert.deepEqual(runCommand(root, safeCommand), [], `expected allowed: ${safeCommand}`);
      }

      for (const [unsafeCommand, expectedFragment] of [
        ['prettier "$ARG" README.md', 'dynamic "prettier" argument'],
        ['tsc "$ARG"', 'dynamic "tsc" argument'],
        ['cargo "$ARG" test', 'unsupported "cargo" subcommand'],
        ['printf "$ARG" ok', 'dynamic or option "printf" format string'],
        ['node "$ARG" tools/check.mjs', "Unsupported dynamic Node argument"],
        ['node --test "$ARG"', "Unsupported dynamic Node argument"],
        ["node --test $ARG*", "Unsupported dynamic Node argument"],
        ["node --test tools/*$ARG.test.ts", "Unsupported dynamic Node argument"],
        ['pnpm "$ARG" run check', "Unsupported dynamic package manager subcommand"],
        ['npm run check "$ARG"', "Unsupported dynamic package manager argument"],
        ['pnpm install -- "$ARG"', "Unsupported dynamic package manager argument"],
        ['npm install -- "$ARG"', "Unsupported dynamic package manager argument"],
        ["cargo clippy -- -C link-arg=-Wl", 'unsupported "cargo" flag "-C" after "--"'],
        ["cargo test -- --logfile=out.log", 'unsupported "cargo" flag "--logfile" after "--"'],
        ['cargo test -- "$ARG"', 'dynamic "cargo" argument'],
        [
          'rustup toolchain install "$CHANNEL" --profile minimal',
          'dynamic "rustup" argument before "--"',
        ],
      ] as const) {
        const problems = runCommand(root, unsafeCommand);
        assert.ok(
          problems.some((item) => item.includes(expectedFragment)),
          `expected "${expectedFragment}" for ${unsafeCommand}; got ${problems.join(" | ")}`,
        );
      }
    });
  });
});

describe("shell write, rm target, and redirection guards", () => {
  it("rejects removed file-mutating commands", () => {
    withTempRepository((root) => {
      for (const command of [
        "cp a b",
        "mv a b",
        "tee out.txt",
        "chmod +x tools/check.mjs",
        "touch out.txt",
        "mktemp",
        "mkdir dist",
      ]) {
        assert.ok(
          runCommand(root, command).some((item) => item.includes("non-allowlisted command")),
          `expected rejection for removed command: ${command}`,
        );
      }
    });
  });

  it("allows removing dist while rejecting dynamic, root, frozen, ancestor, and symlink rm targets", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/check.mjs", "export const ok = true;\n");
      writeTextFile(root, "packages/app/package.json", "{}\n");
      symlinkSync(path.join(root, "tools"), path.join(root, "dist-link"));
      const config = createConfig({
        exactFiles: ["pnpm-lock.yaml", "tsconfig.json", "packages/app/package.json"],
      });

      assert.deepEqual(runCommand(root, "rm -rf dist", config), []);
      for (const blocked of [
        "rm -rf .",
        "rm -rf ./",
        "rm -rf tools",
        "rm -rf TOOLS",
        "rm -rf DIST",
        "rm -rf PACKAGE.JSON",
        "rm tools/check.mjs",
        "rm -rf packages",
        "rm -rf dist/esc/../victim",
        "rm -rf dist-link/check.mjs",
        "rm -rf dist-link/",
        'rm -rf -- "$DIR"',
        "rm -rf ../outside",
      ]) {
        assert.ok(
          runCommand(root, blocked, config).length > 0,
          `expected rm rejection: ${blocked}`,
        );
      }
    });
  });

  it("allows pure descriptor duplications, input redirections, and /dev/null while rejecting file writes", () => {
    withTempRepository((root) => {
      for (const allowed of [
        "echo ok 2>&1",
        "echo ok >&2",
        "echo ok 1>&2",
        "echo ok >&-",
        "cat <&-",
        "cat < input.txt",
        "cat <<< hello",
        "cat <<EOF\nhi\nEOF",
        "echo ok >/dev/null",
        "echo ok 2>/dev/null",
        "echo ok &>/dev/null",
      ]) {
        assert.deepEqual(runCommand(root, allowed), [], `expected allowed redirect: ${allowed}`);
      }

      for (const blocked of [
        "echo ok > tools/check.mjs",
        'printf "X=1\\n" >> "$GITHUB_ENV"',
        'printf "/bin\\n" >> "$GITHUB_PATH"',
        'printf "a=b\\n" >> "$GITHUB_OUTPUT"',
        'echo ok > "$TARGET"',
        "echo ok <> tools/check.mjs",
        "echo ok >| tools/check.mjs",
        "echo ok &> tools/check.mjs",
        "echo ok &>> tools/check.mjs",
        "echo ok >&tools/check.mjs",
      ]) {
        assert.ok(
          runCommand(root, blocked).some((item) => item.includes("disallowed redirection")),
          `expected redirect rejection: ${blocked}`,
        );
      }
      assert.ok(
        runCommand(root, 'printf "X=1\\n" >> "$GITHUB_ENV"').some((item) =>
          item.includes('disallowed redirection ">> <dynamic>"'),
        ),
      );
    });
  });
});

describe("workspace filter commands and cargo build subcommands", () => {
  it("allows cargo check, build, and fetch while keeping forbidden flags blocked", () => {
    withTempRepository((root) => {
      for (const allowed of [
        "cargo check --workspace --locked",
        "cargo build --release --locked",
        "cargo fetch --locked",
      ]) {
        assert.deepEqual(runCommand(root, allowed), [], `expected allowed cargo: ${allowed}`);
      }
      for (const blocked of [
        "cargo build --manifest-path ../other/Cargo.toml",
        "cargo build --out-dir dist",
        "cargo build --artifact-dir dist",
        "cargo build --target-dir dist",
        "cargo build --lockfile-path /tmp/Cargo.lock",
        "cargo build -qC ../other",
        "cargo clippy -- -vC linker=/tmp/evil",
        "cargo clippy -- -qo /tmp/evil",
        "cargo clippy -- -qo/tmp/evil",
      ]) {
        assert.ok(
          runCommand(root, blocked).some((item) => item.includes('unsupported "cargo" flag')),
          `expected cargo rejection: ${blocked}`,
        );
      }
      assert.deepEqual(runCommand(root, "cargo clippy -- -Dwarnings"), []);
    });
  });

  it("validates pnpm --filter against frozenWorkspaceManifests and rejects unsafe selectors", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        "packages/web/package.json",
        JSON.stringify({ name: "web", scripts: { "check:preflight": "echo ok" } }),
      );
      writeTextFile(
        root,
        "packages/other/package.json",
        JSON.stringify({ name: "other", scripts: { "check:preflight": "echo ok" } }),
      );
      const config = createConfig({
        exactFiles: ["pnpm-lock.yaml", "tsconfig.json", "packages/web/package.json"],
        frozenWorkspaceManifests: ["packages/web/package.json"],
        frozenPackageJsonScripts: ["check:preflight"],
      });

      assert.deepEqual(
        runCommand(root, "pnpm --filter ./packages/web run check:preflight", config),
        [],
      );
      assert.deepEqual(
        runCommand(
          root,
          "pnpm install --filter web... --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
          config,
        ),
        [],
      );
      assert.deepEqual(runCommand(root, "pnpm list --filter ./packages/web", config), []);
      for (const blocked of [
        "pnpm --filter web run check:preflight",
        "pnpm --filter web exec tsc --noEmit",
        "pnpm --filter packages/web run check:preflight",
        "pnpm --filter packages/other run check:preflight",
        "pnpm --filter ./packages/other run check:preflight",
        "pnpm --filter other run check:preflight",
        "pnpm --filter web... run check:preflight",
        "pnpm install --filter web...",
        "pnpm install --filter web... --frozen-lockfile=false --ignore-scripts=false",
        "pnpm install --filter web --frozen-lockfile --no-frozen-lockfile --ignore-scripts",
        "pnpm install --filter web --store-dir --frozen-lockfile --ignore-scripts",
        "pnpm audit --filter web --fix",
        "pnpm pack --filter web",
        "pnpm install --filter other... --frozen-lockfile --ignore-scripts",
        "pnpm install --filter a...b --frozen-lockfile --ignore-scripts",
        "pnpm --filter web rum extra_arg",
        "pnpm rum extra_arg",
        'pnpm --filter "$PKG" run check:preflight',
        "pnpm --filter !./packages/web run check:preflight",
        "pnpm --filter {packages/*} run check:preflight",
        "pnpm -C packages/web --filter ./packages/web run check:preflight",
        "npm -w web run check:preflight",
      ]) {
        assert.ok(
          runCommand(root, blocked, config).length > 0,
          `expected workspace filter rejection: ${blocked}`,
        );
      }
    });
  });
});
