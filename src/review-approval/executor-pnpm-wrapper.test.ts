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
    exactFiles: ["pnpm-lock.yaml"],
    prefixes: ["tools/", "scripts/", "src/deps/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:docs"],
    frozenWorkspaceManifests: [],
    ...overrides,
  };
}

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-wrapper-"));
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
): { readonly problems: string[]; readonly entrypoints: Set<string> } {
  const problems: string[] = [];
  const entrypoints = new Set<string>();
  validateShellCommand(command, root, root, "Step", config, entrypoints, problems);
  return { problems, entrypoints };
}

function thinWrapperScript(primary: string, fallback?: string): string {
  const lines = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"',
    'root="$(cd -- "${script_dir}/.." && pwd -P)"',
    `if [[ -f "\${root}/${primary}" ]]; then`,
    `  exec node "\${root}/${primary}" pnpm exec -- "$@"`,
    "fi",
  ];
  if (fallback) {
    lines.push(
      `if [[ -f "\${root}/${fallback}" ]]; then`,
      `  exec node "\${root}/${fallback}" pnpm exec -- "$@"`,
      "fi",
    );
  }
  lines.push("printf 'Missing demo deps CLI entrypoint under %s\\n' \"$root\" >&2", "exit 1", "");
  return lines.join("\n");
}

function validDownloadHelper(useNodeLink = false): string {
  const linkLine = useNodeLink
    ? 'node --input-type=module -e \'import { linkSync } from "node:fs"; linkSync(process.argv[1], process.argv[2]);\' -- "$scratch/body" "$output"'
    : 'ln -- "$scratch/body" "$output"';
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "umask 077",
    "if [[ $# -lt 2 || $# -gt 3 || $1 != https://* ]]; then",
    "  exit 2",
    "fi",
    "trap 'rm -rf -- \"$scratch\"' EXIT",
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    'rm -f -- "$scratch/body"',
    "status=$(curl --disable --fail --location --silent --show-error --proto '=https' --proto-redir '=https' --retry 0 --output \"$scratch/body\" \"$url\")",
    linkLine,
    "",
  ].join("\n");
}

function standaloneWrapperScript(helperPath: string, extraLine = ""): string {
  const digest = "a".repeat(64);
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'PINNED_VERSION="12.25.1"',
    'script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"',
    'root="$(cd -- "${script_dir}/../.." && pwd -P)"',
    "read_version_file() {",
    "  return 0",
    "}",
    'version="$(read_version_file "$root/tools/deps/pnpm.version" "tools/deps/pnpm.version")"',
    'release_url="https://github.com/pnpm/pnpm/releases/download/v${version}/${asset}"',
    'install_dir="$root/.cache/demo-tools/pnpm/$version"',
    'pnpm_bin="$install_dir/bin/pnpm"',
    `sha256="${digest}"`,
    `binary_sha256="${digest}"`,
    `sha256="${digest}"`,
    `binary_sha256="${digest}"`,
    `sha256="${digest}"`,
    `binary_sha256="${digest}"`,
    `sha256="${digest}"`,
    `binary_sha256="${digest}"`,
    extraLine,
    `bash "$root/${helperPath}" "$release_url" "$archive_path"`,
    'pnpm_bin_dir="$(dirname -- "$pnpm_bin")"',
    'PATH="${pnpm_bin_dir}${PATH:+:$PATH}"',
    "export PATH",
    'exec "$pnpm_bin" "$@"',
    "",
  ].join("\n");
}

describe("thin pnpm.sh launcher validation", () => {
  it("accepts canonical thin launcher, registers entrypoint, and checks fallback when present", () => {
    withTempRepository((root) => {
      writeTextFile(root, "src/deps/cli.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        "scripts/pnpm.sh",
        thinWrapperScript("src/deps/cli.ts", "dist/deps/cli.js"),
      );
      const outcome = runCommand(
        root,
        "bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
      );
      assert.deepEqual(outcome.problems, []);
      assert.ok(outcome.entrypoints.has("src/deps/cli.ts"));

      writeTextFile(root, "dist/deps/cli.js", "export const built = true;\n");
      const closureConfig = createConfig({ mode: "entrypoint-closure", exactFiles: [] });
      assert.ok(
        runCommand(
          root,
          "bash scripts/pnpm.sh install --frozen-lockfile",
          closureConfig,
        ).problems.some((item) => item.includes("non-frozen")),
      );

      rmSync(path.join(root, "dist/deps/cli.js"));
      const outside = writeTextFile(root, "outside.js", "export const evil = true;\n");
      symlinkSync(outside, path.join(root, "dist/deps/cli.js"));
      assert.ok(
        runCommand(root, "bash scripts/pnpm.sh install --frozen-lockfile").problems.some((item) =>
          /not a regular file|symbolic link/.test(item),
        ),
      );
    });
  });

  it("rejects poisoned thin launcher lines and unfrozen targets", () => {
    withTempRepository((root) => {
      writeTextFile(root, "src/deps/cli.ts", "export const ok = true;\n");
      writeTextFile(root, "src/evil.ts", "export const bad = true;\n");

      writeTextFile(
        root,
        "scripts/pnpm.sh",
        thinWrapperScript("src/deps/cli.ts").replace("exit 1", "echo pwned\nexit 1"),
      );
      assert.ok(
        runCommand(root, "bash scripts/pnpm.sh install --frozen-lockfile").problems.some((item) =>
          item.includes("deviates from canonical frozen bootstrap"),
        ),
      );

      writeTextFile(root, "scripts/pnpm.sh", thinWrapperScript("src/evil.ts"));
      assert.ok(
        runCommand(root, "./scripts/pnpm.sh install --frozen-lockfile").problems.some((item) =>
          item.includes("non-frozen"),
        ),
      );
    });
  });
});

describe("standalone pnpm.sh installer hardening", () => {
  it("accepts canonical standalone installer with ln or node linkSync helper", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/deps/pnpm.version", "12.25.1\n");
      writeTextFile(
        root,
        "tools/deps/pnpm.sh",
        standaloneWrapperScript("tools/download-release.sh"),
      );

      writeTextFile(root, "tools/download-release.sh", validDownloadHelper(false));
      assert.deepEqual(
        runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile").problems,
        [],
      );

      writeTextFile(root, "tools/download-release.sh", validDownloadHelper(true));
      assert.deepEqual(
        runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile").problems,
        [],
      );
    });
  });

  it("blocks dangerous command, tar, find, PATH, shadowing, and reassignment vectors", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/deps/pnpm.version", "12.25.1\n");
      writeTextFile(root, "tools/download-release.sh", validDownloadHelper(false));
      for (const dangerousLine of [
        'command sh -c "echo bad"',
        "command awk '{print $1}'",
        'tar --to-command="sh" -xf "$archive_path"',
        'tar --use-compress-program="sh" -xf "$archive_path"',
        'tar --checkpoint-action=exec=sh -xf "$archive_path"',
        'find "$unpack_dir" -fprintf /tmp/evil "%p\\n"',
        'find "$unpack_dir" "$dynamic_flag"',
        'PATH="/tmp/evil:$PATH"',
        "rm() { :; }",
        'release_url="https://evil.example/pnpm.tgz"',
        'root="/tmp/evil"',
        'pnpm_bin="/tmp/evil"',
        'bin_path="/tmp/evil"',
      ]) {
        writeTextFile(
          root,
          "tools/deps/pnpm.sh",
          standaloneWrapperScript("tools/download-release.sh", dangerousLine),
        );
        const outcome = runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile");
        assert.ok(outcome.problems.length > 0, `expected rejection for: ${dangerousLine}`);
      }
    });
  });

  it("validates download helper body and rejects poisoned helper scripts", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/deps/pnpm.version", "12.25.1\n");
      writeTextFile(root, "tools/deps/pnpm.sh", standaloneWrapperScript("tools/helper.sh"));
      writeTextFile(root, "tools/helper.sh", "#!/usr/bin/env bash\nnode src/evil.ts\n");
      assert.ok(
        runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile").problems.length > 0,
      );

      writeTextFile(
        root,
        "tools/helper.sh",
        validDownloadHelper(false).replace("--disable", "--config /tmp/evil"),
      );
      assert.ok(
        runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile").problems.length > 0,
      );

      writeTextFile(root, "tools/helper.sh", `${validDownloadHelper(false)}node src/evil.ts\n`);
      assert.ok(
        runCommand(root, "bash tools/deps/pnpm.sh install --frozen-lockfile").problems.some(
          (item) => item.includes('unsupported "node"'),
        ),
      );
    });
  });
});
