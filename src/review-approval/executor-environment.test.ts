import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkContainerOptions,
  DANGEROUS_CONFIG_ENVIRONMENT_PATTERN,
  DANGEROUS_ENVIRONMENT_PREFIX_PATTERNS,
  DANGEROUS_WORKFLOW_ENV_KEYS,
  isDangerousWorkflowEnvironmentKey,
} from "./executor-environment.ts";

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
