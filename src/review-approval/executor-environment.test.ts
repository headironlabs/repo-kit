import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  checkContainerOptions,
  DANGEROUS_CONFIG_ENVIRONMENT_PATTERN,
  DANGEROUS_ENVIRONMENT_PREFIX_PATTERNS,
  DANGEROUS_WORKFLOW_ENV_KEYS,
  isDangerousWorkflowEnvironmentKey,
  validateEnvironmentAssignments,
  type ShellEnvironmentAssignment,
} from "./executor-environment.ts";

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-environment-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function checkAssignments(
  root: string,
  assignments: readonly ShellEnvironmentAssignment[],
): string[] {
  const problems: string[] = [];
  validateEnvironmentAssignments(assignments, root, "Step", problems);
  return problems;
}

describe("dangerous workflow environment key classification", () => {
  it("classifies expanded dangerous keys, config keys, and prefix patterns", () => {
    for (const key of [
      "NODE_OPTIONS",
      "NODE_PATH",
      "NODE_REPL_EXTERNAL_MODULE",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "NODE_COMPILE_CACHE",
      "NODE_V8_COVERAGE",
      "NODE_REDIRECT_WARNINGS",
      "NODE_DEBUG",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "PATH",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "BASH_ENV",
      "ENV",
      "SHELLOPTS",
      "BASHOPTS",
      "CDPATH",
      "IFS",
      "PS4",
      "PROMPT_COMMAND",
      "GLOBIGNORE",
      "SHELL",
      "PAGER",
      "EDITOR",
      "VISUAL",
      "GIT_SSH_COMMAND",
      "GIT_EXEC_PATH",
      "GIT_EXTERNAL_DIFF",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "GIT_CONFIG",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_COUNT",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_PAGER",
      "GIT_EDITOR",
      "GIT_SEQUENCE_EDITOR",
      "GIT_TEMPLATE_DIR",
      "GIT_HOOKS_PATH",
      "PNPM_HOME",
      "COREPACK_HOME",
      "XDG_CONFIG_HOME",
      "HOME",
      "CARGO_HOME",
      "RUSTC_WRAPPER",
      "RUSTFLAGS",
      "UV_INDEX_URL",
      "PIP_INDEX_URL",
      "PERL5OPT",
      "PERL5LIB",
      "PYTHONSTARTUP",
      "PYTHONPATH",
      "RUBYOPT",
      "RUBYLIB",
    ]) {
      assert.equal(DANGEROUS_WORKFLOW_ENV_KEYS.has(key), true, `missing key: ${key}`);
      assert.equal(isDangerousWorkflowEnvironmentKey(key), true, `not flagged: ${key}`);
    }

    for (const patternKey of [
      "npm_config_cafile",
      "NPM_CONFIG_REGISTRY",
      "NPM_CONFIG_NODE_GYP",
      "PNPM_CONFIG_STORE_DIR",
      "pnpm_config_script-shell",
      "NPM_CONFIG_GLOBAL_PNPMFILE",
      "PNPM_CONFIG_GLOBAL_BIN_DIR",
    ]) {
      assert.equal(
        DANGEROUS_CONFIG_ENVIRONMENT_PATTERN.test(patternKey.toUpperCase().replaceAll("-", "_")),
        true,
        patternKey,
      );
      assert.equal(isDangerousWorkflowEnvironmentKey(patternKey), true, patternKey);
    }

    for (const prefixKey of ["GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_12", "BASH_FUNC_node%%"]) {
      assert.equal(
        DANGEROUS_ENVIRONMENT_PREFIX_PATTERNS.some((pattern) =>
          pattern.test(prefixKey.toUpperCase()),
        ),
        true,
        prefixKey,
      );
      assert.equal(isDangerousWorkflowEnvironmentKey(prefixKey), true, prefixKey);
    }

    for (const safeKey of ["CI", "GITHUB_TOKEN", "CI_RUNNER_ENVIRONMENT", "TIER"]) {
      assert.equal(isDangerousWorkflowEnvironmentKey(safeKey), false, safeKey);
    }
  });
});

describe("PATH assignment validation and dangerous assignments", () => {
  it("allows bare $PATH with external absolute segments only", () => {
    withTempRepository((root) => {
      for (const safeAssignment of [
        {
          name: "PATH",
          value: "/opt/cargo/bin:$PATH",
          hadDynamicExpansion: true,
          pathSafeValue: "/opt/cargo/bin:$PATH",
        },
        {
          name: "PATH",
          value: "$PATH:/usr/local/bin",
          hadDynamicExpansion: true,
          pathSafeValue: "$PATH:/usr/local/bin",
        },
        {
          name: "PATH",
          value: "/usr/local/bin:/usr/bin",
          hadDynamicExpansion: false,
        },
        {
          name: "CI",
          value: "true",
          hadDynamicExpansion: false,
        },
      ] satisfies readonly ShellEnvironmentAssignment[]) {
        assert.deepEqual(checkAssignments(root, [safeAssignment]), [], safeAssignment.value);
      }
    });
  });

  it("rejects concatenated, dynamic, relative, empty, append, and repo-local PATH entries", () => {
    withTempRepository((root) => {
      const symlinkParent = mkdtempSync(path.join(tmpdir(), "repo-kit-path-link-"));
      try {
        const repoSymlink = path.join(symlinkParent, "linked-repo");
        symlinkSync(root, repoSymlink);
        const regularFile = path.join(symlinkParent, "not-a-directory");
        writeFileSync(regularFile, "file");

        for (const badAssignment of [
          { name: "PATH", value: "/opt/cargo/bin$PATH", hadDynamicExpansion: true },
          {
            name: "PATH",
            value: "/opt/cargo/bin/$PATH",
            hadDynamicExpansion: true,
            pathSafeValue: "/opt/cargo/bin/$PATH",
          },
          {
            name: "PATH",
            value: "$PWD/evil:$PATH",
            hadDynamicExpansion: true,
            hasNonPathDynamicExpansion: true,
          },
          { name: "PATH", value: "/bin::/usr/bin", hadDynamicExpansion: false },
          { name: "PATH", value: ":/usr/bin", hadDynamicExpansion: false },
          { name: "PATH", value: "/usr/bin:", hadDynamicExpansion: false },
          { name: "PATH", value: "relative:$PATH", hadDynamicExpansion: false },
          { name: "PATH", value: "/opt/../usr/bin:$PATH", hadDynamicExpansion: false },
          { name: "PATH", value: "", hadDynamicExpansion: false },
          { name: "PATH", value: ":/opt/bin", hadDynamicExpansion: false, isAppend: true },
          { name: "PATH", value: `${root}/tools`, hadDynamicExpansion: false },
          { name: "PATH", value: `${repoSymlink}/tools`, hadDynamicExpansion: false },
          { name: "PATH", value: `${repoSymlink}/future-bin`, hadDynamicExpansion: false },
          { name: "PATH", value: `${regularFile}/bin`, hadDynamicExpansion: false },
        ] satisfies readonly ShellEnvironmentAssignment[]) {
          assert.ok(
            checkAssignments(root, [badAssignment]).length > 0,
            `expected failure for: ${JSON.stringify(badAssignment)}`,
          );
        }
      } finally {
        rmSync(symlinkParent, { recursive: true, force: true });
      }
    });
  });

  it("rejects dangerous environment variables", () => {
    withTempRepository((root) => {
      for (const name of [
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "GIT_CONFIG_KEY_0",
        "PYTHONSTARTUP",
        "HOME",
        "CARGO_HOME",
        "npm_config_cafile",
        "NPM_CONFIG_REGISTRY",
        "PNPM_CONFIG_STORE_DIR",
        "BASH_FUNC_node%%",
      ]) {
        assert.ok(
          checkAssignments(root, [{ name, value: "x", hadDynamicExpansion: false }]).length > 0,
          `expected failure for: ${name}`,
        );
      }
    });
  });
});

describe("checkContainerOptions", () => {
  it("accepts allowlisted flags and rejects disallowed, dynamic, and shell-injection options", () => {
    for (const valid of [
      undefined,
      "",
      "--cpus=2 --memory=4g --read-only",
      '--cpus 1 --shm-size 256m --label "role=cache" --ulimit nofile=65536',
    ]) {
      const problems: string[] = [];
      checkContainerOptions(valid, "Job container", problems);
      assert.deepEqual(problems, [], String(valid));
    }

    const cases: ReadonlyArray<readonly [unknown, RegExp]> = [
      [42, /must be a string/],
      ["--cpus ${{ inputs.cpus }}", /dynamic GitHub Actions expressions/],
      ["--cpus $(id)", /dynamic shell expansions/],
      ["--label `id`", /dynamic shell expansions/],
      ["--read-only; id", /shell operators or subshells/],
      ['--label "unclosed', /unclosed quote/],
      ["--label a\\b", /backslash escape/],
      ["--label\nid", /control character/],
      ['--health-cmd="sh -c id"', /disallowed flag or argument "--health-cmd=sh -c id"/],
      ["--privileged", /disallowed flag or argument "--privileged"/],
      ["--label=", /disallowed flag or argument "--label="/],
      ["--label --read-only", /requires a static non-flag value/],
    ];
    for (const [options, pattern] of cases) {
      const problems: string[] = [];
      checkContainerOptions(options, "Job container", problems);
      assert.match(problems.join("\n"), pattern, String(options));
    }
  });
});
