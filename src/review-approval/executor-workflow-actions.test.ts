import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { parseStrictYamlObject } from "./executor-yaml.ts";
import {
  checkEnvironmentMapping,
  foldGitHubExpressions,
  inspectLocalAction,
  isLocalWorkflowUsesPath,
  resolveWorkingDirectory,
  validateUsesValue,
  type WorkflowScanState,
} from "./executor-workflow-actions.ts";

function createConfiguration(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "entrypoint-closure",
    exactFiles: ["package.json"],
    prefixes: [".github/", "tools/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight"],
    ...overrides,
  };
}

function createState(
  canonicalRoot: string,
  overrides: Partial<ExecutorFreezeConfig> = {},
): WorkflowScanState {
  return {
    canonicalRoot,
    config: createConfiguration(overrides),
    explicitEntrypoints: new Set(),
    activeActions: new Set(),
    visitedActions: new Set(),
    activeWorkflows: new Set(),
    visitedWorkflows: new Set(),
    problems: [],
  };
}

function withTemporaryRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-actions-"));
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

function expectYamlError(content: string, fragment: string): void {
  const result = parseStrictYamlObject("action.yml", content);
  assert.ok(
    typeof result === "string" && result.includes(fragment),
    `Expected "${fragment}", got ${String(result)}`,
  );
}

function expectProblems(problems: readonly string[], fragments: readonly string[]): void {
  for (const fragment of fragments) {
    assert.ok(
      problems.some((item) => item.includes(fragment)),
      `Expected problem containing "${fragment}"; got: ${problems.join(" | ")}`,
    );
  }
}

describe("strict YAML hardening for workflows and actions", () => {
  it("strips UTF-8 BOM and parses valid mappings", () => {
    const parsed = parseStrictYamlObject(
      "action.yml",
      "\uFEFFname: Verify\nruns:\n  using: composite\n",
    );
    assert.ok(typeof parsed === "object" && parsed !== null);
    assert.equal(parsed.name, "Verify");
  });

  it("rejects duplicate keys, merge/prototype keys, anchors, aliases, tags, and control chars", () => {
    const cases = [
      ['1: first\n"1": second\n', 'duplicate YAML key "1"'],
      ["child:\n  <<: { a: 1 }\n", 'forbidden YAML merge key "<<"'],
      ['"__proto__":\n  polluted: true\n', 'forbidden YAML key "__proto__"'],
      ["constructor: value\n", 'forbidden YAML key "constructor"'],
      ["prototype: value\n", 'forbidden YAML key "prototype"'],
      ["base: &shared\n  value: 1\n", "unsupported YAML anchor"],
      ["&keyAnchor name: test\n", "unsupported YAML anchor"],
      ["base: &shared\n  value: 1\ncopy: *shared\n", "unsupported YAML alias"],
      ["name: !custom value\n", "unsupported YAML tag"],
      ["name: !!str 1\n", "unsupported YAML tag"],
      ["!!str name: value\n", "unsupported YAML tag"],
      ["items: [!custom 1]\n", "unsupported YAML tag"],
      ['"bad\\u0007key": value\n', "control characters in YAML key"],
    ] as const;
    for (const [yamlText, fragment] of cases) expectYamlError(yamlText, fragment);
  });
});

describe("uses and working-directory validation", () => {
  it("rejects @, traversal, dynamic expressions, and unsafe characters in local uses paths", () => {
    for (const badUses of [
      "./.github/actions/demo@v1",
      "./.github/actions/../escape",
      "./.github/actions/demo/",
      "../outside-action",
      "${{ inputs.action }}",
      "/abs/action",
      "~/action",
    ]) {
      const problems: string[] = [];
      assert.equal(validateUsesValue(badUses, "Step", problems), null, badUses);
      assert.ok(problems.length > 0, badUses);
    }
    const okProblems: string[] = [];
    assert.deepEqual(validateUsesValue("./.github/actions/demo", "Step", okProblems), {
      kind: "local",
      relativePath: ".github/actions/demo",
    });
    assert.deepEqual(
      validateUsesValue(
        "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
        "Step",
        okProblems,
      ),
      {
        kind: "remote",
      },
    );
    assert.deepEqual(okProblems, []);
    assert.equal(isLocalWorkflowUsesPath(".github/workflows/sub.yml"), true);
    assert.equal(isLocalWorkflowUsesPath(".github/actions/demo/action.yml"), false);
  });

  it("rejects non-canonical working-directory segments including tools/../tools", () => {
    withTemporaryRepository((root) => {
      mkdirSync(path.join(root, "tools"), { recursive: true });
      for (const badDirectory of [
        "tools/../tools",
        "../../outside",
        "/etc",
        "~/home",
        "$HOME",
        "${{ github.workspace }}",
      ]) {
        const problems: string[] = [];
        assert.equal(
          resolveWorkingDirectory(badDirectory, root, root, undefined, "Step", problems),
          null,
          badDirectory,
        );
        assert.ok(problems.length > 0, badDirectory);
      }
      const actionDirectory = path.join(root, ".github/actions/verify");
      mkdirSync(actionDirectory, { recursive: true });
      const okProblems: string[] = [];
      assert.equal(
        resolveWorkingDirectory(
          "${{ github.action_path }}",
          root,
          root,
          { actionRelative: ".github/actions/verify", actionDirectory },
          "Step",
          okProblems,
        ),
        actionDirectory,
      );
      assert.deepEqual(okProblems, []);
    });
  });

  it("rejects dangerous environment variables", () => {
    const problems: string[] = [];
    checkEnvironmentMapping({ NODE_OPTIONS: "--require x", SAFE_VAR: "ok" }, "Action", problems);
    expectProblems(problems, ['dangerous environment variable "NODE_OPTIONS"']);
    assert.ok(!problems.some((item) => item.includes("SAFE_VAR")));
  });
});

describe("GitHub Actions expression folding", () => {
  it("substitutes action_path and folds balanced expressions while handling $'...' quotes", () => {
    withTemporaryRepository((root) => {
      const actionDirectory = path.join(root, ".github/actions/verify");
      mkdirSync(actionDirectory, { recursive: true });
      const options = {
        canonicalRoot: root,
        stepDirectory: root,
        actionContext: { actionRelative: ".github/actions/verify", actionDirectory },
        prefixDotSlash: true,
      };
      const okProblems: string[] = [];
      assert.equal(
        foldGitHubExpressions(
          `echo $'it\\'s' "\${{ github.action_path }}/step.ts" "\${GITHUB_ACTION_PATH}/data" "$GITHUB_ACTION_PATH_EXTRA" "\${{ format('a}}b {0}', inputs.x) }}"`,
          "Step",
          okProblems,
          options,
        ),
        `echo $'it\\'s' "./.github/actions/verify/step.ts" "./.github/actions/verify/data" "$GITHUB_ACTION_PATH_EXTRA" "$__GHA_EXPR__"`,
      );
      assert.deepEqual(okProblems, []);

      const afterQuoteProblems: string[] = [];
      assert.equal(
        foldGitHubExpressions(
          "echo $'it\\'s' '${{ inputs.x }}'",
          "Step",
          afterQuoteProblems,
          options,
        ),
        null,
      );
      expectProblems(afterQuoteProblems, ["inside single quotes"]);

      const paramProblems: string[] = [];
      assert.equal(
        foldGitHubExpressions('echo "${GITHUB_ACTION_PATH:-/tmp}"', "Step", paramProblems, options),
        null,
      );
      expectProblems(paramProblems, ["unsupported parameter expansion on GITHUB_ACTION_PATH"]);
    });
  });
});

describe("GitHub Actions directory-change guards", () => {
  it("rejects cd/pushd before github.action_path and unclosed expressions", () => {
    withTemporaryRepository((root) => {
      const actionDirectory = path.join(root, ".github/actions/verify");
      mkdirSync(actionDirectory, { recursive: true });
      const options = {
        canonicalRoot: root,
        stepDirectory: root,
        actionContext: { actionRelative: ".github/actions/verify", actionDirectory },
        prefixDotSlash: true,
      };
      for (const command of [
        'cd tools && node "${{ github.action_path }}/step.ts"',
        'pushd tools && node "$GITHUB_ACTION_PATH/step.ts"',
        'builtin cd tools; node "${{ github.action_path }}/step.ts"',
        'env -C /tmp node "${{ github.action_path }}/step.ts"',
        'env --chdir=/tmp node "${{ github.action_path }}/step.ts"',
        '\\cd /tmp && node "${{ github.action_path }}/step.ts"',
        "c'd' /tmp && node \"${{ github.action_path }}/step.ts\"",
        '"cd" /tmp && node "${{ github.action_path }}/step.ts"',
        'c""d /tmp && node "${{ github.action_path }}/step.ts"',
        'eval "cd /tmp" && node "${{ github.action_path }}/step.ts"',
        'cd$IFS/tmp && node "${{ github.action_path }}/step.ts"',
        'env -iC /tmp node "${{ github.action_path }}/step.ts"',
        'env -S "cd /tmp" node "${{ github.action_path }}/step.ts"',
        "c$'\\x64' /tmp && node \"${{ github.action_path }}/step.ts\"",
        "$'\\x63d' /tmp && node \"${{ github.action_path }}/step.ts\"",
        "env $'\\x63d' /tmp && node \"${{ github.action_path }}/step.ts\"",
        "FOO=bar c$'\\x64' /tmp && node \"${{ github.action_path }}/step.ts\"",
        'command -v cd && cd tools && node "${{ github.action_path }}/step.ts"',
        'command "-p" cd tools && node "${{ github.action_path }}/step.ts"',
        'cd tools && cd "${{ github.action_path }}" && node step.ts',
        'cd "${{ github.action_path }}" && cd tools && node "${{ github.action_path }}/step.ts"',
        'cd /tmp "${{ github.action_path }}"',
        'pushd /tmp "${{ github.action_path }}"',
        'cd -e "${{ github.action_path }}"',
        'cd -P /tmp "${{ github.action_path }}"',
        'cd -P "/tmp/${{ github.action_path }}"',
        'cd -- -P "${{ github.action_path }}"',
        'pushd -P "${{ github.action_path }}"',
        'pushd -n "${{ github.action_path }}"',
        'env -C /tmp "${{ github.action_path }}/step.ts"',
        'env -C "/tmp/${{ github.action_path }}" node step.ts',
        'env --chdir=/tmp "${{ github.action_path }}/step.ts"',
        'env --chdir="/tmp/${{ github.action_path }}" node step.ts',
        'echo "$(cd tools && echo "${{ github.action_path }}")"',
        'echo "$(cd tools)/source" && node "${{ github.action_path }}/step.ts"',
        'cat <<EOF\n$(cd tools)\nEOF\nnode "${{ github.action_path }}/step.ts"',
        'env -iCu NODE_OPTIONS node "${{ github.action_path }}/step.ts"',
        '{ cd tools; } && node "${{ github.action_path }}/step.ts"',
        'echo ${FOO:-$(cd tools)} && node "${{ github.action_path }}/step.ts"',
        'cd tools && node "${{ github.action_path }}/step.ts" # note',
      ]) {
        const problems: string[] = [];
        assert.equal(foldGitHubExpressions(command, "Step", problems, options), null, command);
        expectProblems(problems, ["after changing directory"]);
      }

      for (const command of [
        'echo "Instructions; cd tools" && node "${{ github.action_path }}/step.ts"',
        'MESSAGE="please cd tools" node "${{ github.action_path }}/step.ts"',
        '# note; cd tools\nnode "${{ github.action_path }}/step.ts"',
        'node "${{ github.action_path }}/step.ts" && cd tools',
        'command -v cd; node "${{ github.action_path }}/step.ts"',
        'command -pv cd; node "${{ github.action_path }}/step.ts"',
        'command -V cd; node "${{ github.action_path }}/step.ts"',
        'echo "# ok" && node "${{ github.action_path }}/step.ts"',
        'node "${{ github.action_path }}/step.ts" && cd tools # ${{ github.action_path }}',
        "cd tools && node x # ${{ github.action_path }}",
        'cd "${{ github.action_path }}" && node step.ts',
        'cd -P "${{ github.action_path }}" && node step.ts',
        'cd -L "${{ github.action_path }}" && node step.ts',
        'cd -LP "${{ github.action_path }}" && node step.ts',
        'cd -PL -- "${{ github.action_path }}" && node step.ts',
        'cd -- "${{ github.action_path }}" && node step.ts',
        'pushd -- "${{ github.action_path }}" && node step.ts',
        'env -C "${{ github.action_path }}" node step.ts',
        'env --chdir="${{ github.action_path }}" node step.ts',
        'env -uNODE_OPTIONS node "${{ github.action_path }}/step.ts"',
        'env -iu NODE_OPTIONS node "${{ github.action_path }}/step.ts"',
        'env -i0uNODE_OPTIONS node "${{ github.action_path }}/step.ts"',
        'echo "$(pwd)/source" && node "${{ github.action_path }}/step.ts"',
        'echo "`pwd`/source" && node "${{ github.action_path }}/step.ts"',
        'echo ${HOME}/source && node "${{ github.action_path }}/step.ts"',
        'echo "${HOME}/source" && node "${{ github.action_path }}/step.ts"',
        "cat <<'EOF'\ncd tools\n$(cd tools)\nEOF\nnode \"${{ github.action_path }}/step.ts\"",
        'cat <<-EOF\n\tcd tools\n\tEOF\nnode "${{ github.action_path }}/step.ts"',
        "cat <<'EOF'\ncd tools\nEOF\nnode \"${{ github.action_path }}/step.ts\"",
        "# $'\\x41'\nnode \"${{ github.action_path }}/step.ts\"",
        "echo $'\\x41'; node \"${{ github.action_path }}/step.ts\"",
        "FOO=$'\\x41' node \"${{ github.action_path }}/step.ts\"",
      ]) {
        const trailingCdProblems: string[] = [];
        assert.equal(
          foldGitHubExpressions(command, "Step", trailingCdProblems, options),
          command.replaceAll("${{ github.action_path }}", "./.github/actions/verify"),
          command,
        );
        assert.deepEqual(trailingCdProblems, []);
      }

      for (const subCmd of [
        'echo "$(cd tools)" && node "${{ github.action_path }}/step.ts"',
        'echo "`cd tools`" && node "${{ github.action_path }}/step.ts"',
      ]) {
        const subProblems: string[] = [];
        assert.equal(foldGitHubExpressions(subCmd, "Step", subProblems, options), null, subCmd);
        expectProblems(subProblems, ["after changing directory"]);
      }

      const unclosedProblems: string[] = [];
      assert.equal(foldGitHubExpressions('echo "${{ inputs.x"', "Step", unclosedProblems), null);
      expectProblems(unclosedProblems, ["unclosed GitHub Actions expression"]);
    });
  });
});

describe("inspectLocalAction validation", () => {
  it("accepts valid node24 and composite actions and rejects non-JS/TS node entrypoints", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/actions/node-ok/action.yml",
        "name: N\nruns:\n  using: node24\n  pre: pre.js\n  main: main.mjs\n  post: post.ts\n",
      );
      for (const fileName of ["pre.js", "main.mjs", "post.ts"])
        writeTextFile(root, `.github/actions/node-ok/${fileName}`, "export const ok = 1;\n");
      writeTextFile(
        root,
        ".github/actions/node-json/action.yml",
        "name: J\nruns:\n  using: node20\n  main: package.json\n",
      );
      writeTextFile(root, ".github/actions/node-json/package.json", '{"main":"../../evil.js"}\n');
      writeTextFile(
        root,
        ".github/actions/node-unknown/action.yml",
        "name: U\nruns:\n  using: node99\n  main: main.js\n",
      );
      writeTextFile(root, ".github/actions/node-unknown/main.js", "export const ok = 1;\n");

      const state = createState(root);
      const noopSteps = (): void => {};
      inspectLocalAction(state, ".github/actions/node-ok", "Step", noopSteps);
      inspectLocalAction(state, ".github/actions/node-json", "Step", noopSteps);
      inspectLocalAction(state, ".github/actions/node-unknown", "Step", noopSteps);

      for (const expectedEntry of ["pre.js", "main.mjs", "post.ts"]) {
        assert.ok(state.explicitEntrypoints.has(`.github/actions/node-ok/${expectedEntry}`));
      }
      expectProblems(state.problems, [
        "JavaScript or TypeScript entrypoint file",
        'unsupported runs.using value "node99"',
      ]);
    });
  });

  it("validates docker args, bare relative entrypoints, and absolute container entrypoints", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/actions/docker-ok/action.yml",
        "name: D\nruns:\n  using: docker\n  image: Dockerfile\n  entrypoint: /entrypoint.sh\n  args:\n    - --check\n",
      );
      writeTextFile(root, ".github/actions/docker-ok/Dockerfile", "FROM scratch\n");
      writeTextFile(
        root,
        ".github/actions/docker-pinned/action.yml",
        `name: P\nruns:\n  using: docker\n  image: docker://alpine@sha256:${"a".repeat(64)}\n  entrypoint: /entrypoint.sh\n`,
      );
      writeTextFile(
        root,
        ".github/actions/docker-bad/action.yml",
        "name: B\nruns:\n  using: docker\n  image: docker://alpine:3\n  entrypoint: entry.sh\n  args:\n    - ${{ inputs.flag }}\n    - 42\n",
      );
      writeTextFile(
        root,
        ".github/actions/docker-stable/action.yml",
        "name: S\nruns:\n  using: docker\n  image: docker://tool:stable\n",
      );
      writeTextFile(
        root,
        ".github/actions/docker-upper-scheme/action.yml",
        "name: U\nruns:\n  using: docker\n  image: DOCKER://tool:stable\n",
      );

      const state = createState(root);
      inspectLocalAction(state, ".github/actions/docker-ok", "Step", () => {});
      inspectLocalAction(state, ".github/actions/docker-pinned", "Step", () => {});
      inspectLocalAction(state, ".github/actions/docker-bad", "Step", () => {});
      inspectLocalAction(state, ".github/actions/docker-stable", "Step", () => {});
      inspectLocalAction(state, ".github/actions/docker-upper-scheme", "Step", () => {});

      expectProblems(state.problems, [
        "local Dockerfile-backed Docker actions are not supported",
        'remote docker reference "docker://alpine:3" must be pinned by a sha256 digest',
        'remote docker reference "docker://tool:stable" must be pinned by a sha256 digest',
        'remote docker reference "DOCKER://tool:stable" must be pinned by a sha256 digest',
        "docker args #1 must be a static string",
        "docker args #2 must be a static string",
        'references invalid file "entry.sh"',
      ]);
      assert.ok(!state.problems.some((item) => item.includes("docker-pinned")));
    });
  });

  it("rejects uppercase manifest names, symlinked manifests, symlinked dirs, and action cycles", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/actions/upper/ACTION.YML",
        "name: U\nruns:\n  using: composite\n  steps: []\n",
      );
      const targetFile = writeTextFile(
        root,
        "tools/shared.yml",
        "name: S\nruns:\n  using: composite\n  steps: []\n",
      );
      mkdirSync(path.join(root, ".github/actions/symlink-manifest"), { recursive: true });
      symlinkSync(targetFile, path.join(root, ".github/actions/symlink-manifest/action.yml"));
      symlinkSync(path.dirname(targetFile), path.join(root, ".github/actions/symlink-dir"));
      writeTextFile(
        root,
        ".github/actions/cycle-a/action.yml",
        "name: A\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/cycle-b\n",
      );
      writeTextFile(
        root,
        ".github/actions/cycle-b/action.yml",
        "name: B\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/cycle-a\n",
      );

      const state = createState(root);
      const followComposite = (
        innerState: WorkflowScanState,
        steps: readonly unknown[],
        _dir: string,
        _shell: string | undefined,
        caller: string,
      ): void => {
        for (const step of steps) {
          const uses = (step as { readonly uses: string }).uses.slice(2);
          inspectLocalAction(innerState, uses, caller, followComposite);
        }
      };
      inspectLocalAction(state, ".github/actions/upper", "Step", followComposite);
      inspectLocalAction(state, ".github/actions/symlink-manifest", "Step", followComposite);
      inspectLocalAction(state, ".github/actions/symlink-dir", "Step", followComposite);
      inspectLocalAction(state, ".github/actions/cycle-a", "Step", followComposite);

      expectProblems(state.problems, [
        "must use exact lowercase manifest name",
        "regular non-symlink file",
        ".github/actions/symlink-dir",
        "cyclic reference",
      ]);
    });
  });
});
