import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  checkWorkflowFiles,
  DANGEROUS_WORKFLOW_ENV_KEYS,
  parseStrictYamlObject,
  validateExecutorFreeze,
} from "./executor-workflow.ts";

const PINNED_SHA = "0123456789abcdef0123456789abcdef01234567";
const PINNED_DIGEST = `sha256:${"a".repeat(64)}`;

function createConfiguration(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "directory-lock",
    exactFiles: ["package.json"],
    prefixes: [".github/", "tools/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight"],
    ...overrides,
  };
}

function withTemporaryRepository(callback: (canonicalRoot: string) => void): void {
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

function expectProblems(problems: readonly string[], fragments: readonly string[]): void {
  for (const fragment of fragments) {
    assert.ok(
      problems.some((item) => item.includes(fragment)),
      `Expected problem containing "${fragment}"; got: ${problems.join(" | ")}`,
    );
  }
}

function validateWorkflowDirectory(root: string, configuration: ExecutorFreezeConfig): string[] {
  const problems: string[] = [];
  checkWorkflowFiles(root, configuration, new Set(), problems);
  return problems;
}

describe("workflow environment, volumes, and container options allowlist", () => {
  it("re-exports strict YAML parsing and rejects symlinked workflow YAML files", () => {
    const parsed = parseStrictYamlObject("ci.yml", "name: CI\njobs: {}\n");
    assert.ok(typeof parsed === "object" && parsed !== null && parsed.name === "CI");
    withTemporaryRepository((root) => {
      const targetPath = writeTextFile(root, "tools/real.yml", "name: Real\njobs: {}\n");
      mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
      symlinkSync(targetPath, path.join(root, ".github/workflows/ci.yml"));
      expectProblems(validateWorkflowDirectory(root, createConfiguration()), [
        ".github/workflows/ci.yml",
      ]);
    });
  });

  it("rejects dangerous env keys and volumes across workflow, job, step, container, and services", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "tools/noop.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
env:
  NODE_OPTIONS: --require ./evil.cjs
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      BASH_ENV: ./evil.sh
    container:
      image: node:26@${PINNED_DIGEST}
      env:
        LD_PRELOAD: /tmp/evil.so
      volumes:
        - /host:/mnt
    services:
      cache:
        image: redis:7@${PINNED_DIGEST}
        env:
          DYLD_INSERT_LIBRARIES: /tmp/evil.dylib
        volumes:
          - /var/run/docker.sock:/var/run/docker.sock
    steps:
      - env:
          GIT_SSH_COMMAND: /tmp/evil.sh
        run: node tools/noop.ts
`,
      );
      assert.ok(DANGEROUS_WORKFLOW_ENV_KEYS.has("NODE_OPTIONS"));
      expectProblems(validateWorkflowDirectory(root, createConfiguration()), [
        'dangerous environment variable "NODE_OPTIONS"',
        'dangerous environment variable "BASH_ENV"',
        'dangerous environment variable "LD_PRELOAD"',
        'dangerous environment variable "DYLD_INSERT_LIBRARIES"',
        'dangerous environment variable "GIT_SSH_COMMAND"',
        'job "build" container must not mount volumes',
        'service "cache" must not mount volumes',
      ]);
    });
  });

  it("enforces a strict allowlist on container and service options", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "tools/noop.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  allowed:
    runs-on: ubuntu-latest
    container:
      image: node:26@${PINNED_DIGEST}
      options: --cpus=2 --memory=4g --read-only
    services:
      cache:
        image: redis:7@${PINNED_DIGEST}
        options: --cpus 1 --shm-size 256m --label role=cache
    steps:
      - run: node tools/noop.ts
  disallowed:
    runs-on: ubuntu-latest
    container:
      image: node:26@${PINNED_DIGEST}
      options: --privileged --network=host --user 0 --workdir=/tmp -e A=1 -v /:/mnt --health-cmd="sh -c id"
    services:
      broken:
        image: redis:7@${PINNED_DIGEST}
        options: --cpus \${{ inputs.cpus }}
      missing:
        image: redis:7@${PINNED_DIGEST}
        options: --label --privileged
    steps:
      - run: node tools/noop.ts
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(!problems.some((item) => item.includes('job "allowed"')));
      expectProblems(problems, [
        'disallowed flag or argument "--privileged"',
        'disallowed flag or argument "--network=host"',
        'disallowed flag or argument "--user"',
        'disallowed flag or argument "--workdir=/tmp"',
        'disallowed flag or argument "-e"',
        'disallowed flag or argument "-v"',
        'disallowed flag or argument "--health-cmd=sh -c id"',
        "dynamic GitHub Actions expressions",
        'flag "--label" requires a static non-flag value',
      ]);
    });
  });
});

describe("working-directory, shell, uses scoping, and composite action rules", () => {
  it("rejects invalid working-directory, unsupported shells, and out-of-scope uses references", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "tools/fake.yml", "name: Fake\njobs: {}\n");
      writeTextFile(root, ".github/workflows/sub.yml", "name: Sub\njobs: {}\n");
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
defaults:
  run:
    working-directory: /etc
    shell: python
jobs:
  wrong-scope:
    uses: ./tools/fake.yml
    steps:
      - working-directory: tools/../tools
        run: echo ok
      - working-directory: ../../outside
        run: echo ok
      - uses: ./.github/workflows/sub.yml
      - uses: \${{ inputs.action }}
`,
      );
      expectProblems(validateWorkflowDirectory(root, createConfiguration()), [
        'invalid or dynamic working-directory "/etc"',
        'unsupported shell "python"',
        "must not combine uses with steps",
        'local reusable workflow "tools/fake.yml" must reside under .github/workflows/',
        'non-canonical or traversing working-directory "tools/../tools"',
        'non-canonical or traversing working-directory "../../outside"',
        'must not reference workflow file ".github/workflows/sub.yml" as a step action',
        "dynamic expression in uses reference",
      ]);
    });
  });

  it("recursively validates local reusable workflows and rejects action/workflow cycles", () => {
    withTemporaryRepository((root) => {
      const entries: ReadonlyArray<readonly [string, string]> = [
        [
          ".github/workflows/caller.yml",
          "name: Caller\non: pull_request\njobs:\n  call-reusable:\n    uses: ./.github/workflows/reusable-a.yml\n  run-cycle:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/cycle-a\n",
        ],
        [
          ".github/workflows/reusable-a.yml",
          "name: A\non: workflow_call\njobs:\n  next:\n    uses: ./.github/workflows/reusable-b.yml\n",
        ],
        [
          ".github/workflows/reusable-b.yml",
          "name: B\non: workflow_call\njobs:\n  loop:\n    uses: ./.github/workflows/reusable-a.yml\n",
        ],
        [
          ".github/actions/cycle-a/action.yml",
          "name: CA\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/cycle-b\n",
        ],
        [
          ".github/actions/cycle-b/action.yml",
          "name: CB\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/cycle-a\n",
        ],
      ];
      for (const [relativePath, content] of entries) writeTextFile(root, relativePath, content);
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(
        problems.some(
          (item) => item.includes("reusable-a.yml") && item.includes("cyclic reference"),
        ),
      );
      assert.ok(
        problems.some((item) => item.includes("cycle-a") && item.includes("cyclic reference")),
      );
    });
  });

  it("requires explicit shell on composite run steps and registers action entrypoints", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/missing-shell
      - uses: ./.github/actions/valid-composite
      - uses: ./.github/actions/valid-node
`,
      );
      writeTextFile(
        root,
        ".github/actions/missing-shell/action.yml",
        'name: MissingShell\nruns:\n  using: composite\n  steps:\n    - run: node "${{ github.action_path }}/step.ts"\n',
      );
      writeTextFile(root, ".github/actions/missing-shell/step.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        ".github/actions/valid-composite/action.yml",
        'name: ValidComposite\nruns:\n  using: composite\n  steps:\n    - run: node "${{ github.action_path }}/step.ts"\n      shell: bash\n',
      );
      writeTextFile(root, ".github/actions/valid-composite/step.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        ".github/actions/valid-node/action.yml",
        "name: ValidNode\nruns:\n  using: node24\n  main: main.js\n",
      );
      writeTextFile(root, ".github/actions/valid-node/main.js", "export const ok = true;\n");

      const explicitEntrypoints = new Set<string>();
      const problems: string[] = [];
      checkWorkflowFiles(root, createConfiguration(), explicitEntrypoints, problems);
      expectProblems(problems, ["composite run step must specify an explicit shell"]);
      assert.ok(explicitEntrypoints.has(".github/actions/valid-composite/step.ts"));
      assert.ok(explicitEntrypoints.has(".github/actions/valid-node/main.js"));
    });
  });
});

describe("run expression and immutable remote executor pinning", () => {
  it("rejects direct expressions in run blocks including comments while allowing env indirection", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "tools/noop.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  unsafe:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ github.event.pull_request.title }}"
      - run: |
          # \${{ github.event.pull_request.body }}
          echo ok
      - run: echo "\${{ github.action_path }}"
  safe:
    runs-on: ubuntu-latest
    steps:
      - env:
          PULL_REQUEST_TITLE: \${{ github.event.pull_request.title }}
        run: node tools/noop.ts
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(!problems.some((item) => item.includes('job "safe"')));
      expectProblems(problems, [
        'must not interpolate GitHub Actions expression "github.event.pull_request.title" directly in run',
        'must not interpolate GitHub Actions expression "github.event.pull_request.body" directly in run',
        'must not interpolate GitHub Actions expression "github.action_path" directly in run',
      ]);
    });
  });

  it("requires 40-hex commit SHAs for remote uses and sha256 digests for container images", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  pinned:
    runs-on: ubuntu-latest
    container: node:26@${PINNED_DIGEST}
    services:
      cache:
        image: redis:7@${PINNED_DIGEST}
    steps:
      - uses: owner/action@${PINNED_SHA}
      - uses: docker://alpine@${PINNED_DIGEST}
  unpinned:
    runs-on: ubuntu-latest
    container: node:26
    services:
      cache:
        image: postgres:18
    steps:
      - uses: owner/action@main
      - uses: owner/action@v4
      - uses: owner/action@abc1234
      - uses: docker://alpine:latest
  unpinned-workflow:
    uses: owner/repo/.github/workflows/ci.yml@main
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(!problems.some((item) => item.includes('job "pinned"')));
      expectProblems(problems, [
        'container image "node:26" must be pinned by an immutable sha256 digest',
        'service "cache" image "postgres:18" must be pinned by an immutable sha256 digest',
        'remote reference "owner/action@main" must be pinned to a 40-hex commit SHA',
        'remote reference "owner/action@v4" must be pinned to a 40-hex commit SHA',
        'remote reference "owner/action@abc1234" must be pinned to a 40-hex commit SHA',
        'remote docker reference "docker://alpine:latest" must be pinned by a sha256 digest',
        'remote reference "owner/repo/.github/workflows/ci.yml@main" must be pinned to a 40-hex commit SHA',
      ]);
    });
  });
});

describe("validateExecutorFreeze end-to-end", () => {
  it("passes cleanly in directory-lock and entrypoint-closure modes", () => {
    for (const mode of ["directory-lock", "entrypoint-closure"] as const) {
      withTemporaryRepository((root) => {
        const configuration = createConfiguration({
          mode,
          exactFiles: ["package.json", "tools/check.ts"],
        });
        writeTextFile(
          root,
          "package.json",
          JSON.stringify({
            packageManager: "pnpm@12.25.1",
            engines: { node: ">=26 <27" },
            scripts: { "check:preflight": "node tools/check.ts" },
          }),
        );
        writeTextFile(root, "tools/check.ts", 'import { parse } from "yaml";\nexport { parse };\n');
        writeTextFile(
          root,
          ".github/workflows/ci.yml",
          "name: CI\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --run=check:preflight\n",
        );
        assert.deepEqual(validateExecutorFreeze(root, configuration), []);
      });
    }
  });

  it("rejects mutable imports discovered via transitive closure in both modes", () => {
    for (const scenario of [
      {
        mode: "entrypoint-closure" as const,
        entry: "tools/entry.ts",
        target: "src/mutable.ts",
        entrypointSeeds: undefined,
      },
      {
        mode: "directory-lock" as const,
        entry: "tools/launcher",
        target: "packages/app/helper.ts",
        entrypointSeeds: ["tools/launcher"],
      },
    ]) {
      withTemporaryRepository((root) => {
        const configuration = createConfiguration({
          mode: scenario.mode,
          exactFiles: ["package.json", scenario.entry],
          ...(scenario.entrypointSeeds ? { entrypointSeeds: scenario.entrypointSeeds } : {}),
        });
        writeTextFile(
          root,
          "package.json",
          JSON.stringify({
            packageManager: "pnpm@12.25.1",
            engines: { node: ">=26 <27" },
            scripts: { "check:preflight": `node ${scenario.entry}` },
          }),
        );
        writeTextFile(
          root,
          scenario.entry,
          `import { value } from "../${scenario.target.replace(/\.ts$/, ".js")}";\nconsole.log(value);\n`,
        );
        writeTextFile(root, scenario.target, "export const value = 1;\n");
        writeTextFile(
          root,
          ".github/workflows/ci.yml",
          `name: CI\non: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node ${scenario.entry}\n`,
        );
        expectProblems(validateExecutorFreeze(root, configuration), [
          `non-frozen file "${scenario.target}"`,
        ]);
      });
    }
  });

  it("enforces environment-bound privilegedWorkflowSecrets through validateExecutorFreeze", () => {
    withTemporaryRepository((root) => {
      const configuration = createConfiguration({
        mode: "directory-lock",
        exactFiles: ["package.json"],
        nonPullRequestWorkflows: [".github/workflows/admission.yml"],
        privilegedWorkflowSecrets: { ".github/workflows/admission.yml": ["APP_PRIVATE_KEY"] },
      });
      writeTextFile(root, "tools/noop.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/noop.ts" },
        }),
      );
      writeTextFile(
        root,
        ".github/workflows/admission.yml",
        "name: Admission\non: workflow_dispatch\njobs:\n  approve:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          KEY: ${{ secrets.APP_PRIVATE_KEY }}\n        run: node tools/noop.ts\n",
      );
      expectProblems(validateExecutorFreeze(root, configuration), [
        "without a static GitHub environment",
      ]);
    });
  });

  it("enforces canonical run templates and entrypoint closure in directory-lock mode", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "src/deploy.ts", "export const ok = false;\n");
      writeTextFile(root, "src/deploy.sh", "#!/bin/sh\necho bad\n");
      writeTextFile(root, "src/helper.ts", "export const helper = true;\n");
      writeTextFile(
        root,
        "tools/entry.ts",
        'import { helper } from "../src/helper.js";\nconsole.log(helper);\n',
      );
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { deploy: "node src/deploy.ts" },
        }),
      );
      writeTextFile(
        root,
        ".github/workflows/deploy.yml",
        `name: Deploy
on: workflow_dispatch
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: node src/deploy.ts
      - run: bash src/deploy.sh
      - run: node --run deploy
      - run: node tools/entry.ts
`,
      );
      const problems = validateExecutorFreeze(
        root,
        createConfiguration({
          mode: "directory-lock",
          exactFiles: ["package.json", "tools/entry.ts"],
          prefixes: [".github/"],
          frozenPackageJsonScripts: ["deploy"],
          nonPullRequestWorkflows: [".github/workflows/deploy.yml"],
        }),
      );
      expectProblems(problems, [
        'non-frozen file "src/deploy.ts"',
        "must use canonical",
        'non-frozen file "src/helper.ts"',
      ]);
    });

    withTemporaryRepository((root) => {
      writeTextFile(root, "scripts/pnpm.sh", "#!/usr/bin/env bash\nexit 0\n");
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: {
            "check:preflight": "node --run test && npm run build",
          },
        }),
      );
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: bash scripts/pnpm.sh install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
      - run: bash scripts/pnpm.sh run check:preflight
      - run: node --run=check:preflight
      - run: |
          node tools/check.ts
`,
      );
      assert.deepEqual(
        validateExecutorFreeze(
          root,
          createConfiguration({
            mode: "directory-lock",
            allowedSubdirectoryRoots: [],
            exactFiles: ["package.json"],
            prefixes: [".github/", "scripts/", "tools/"],
            frozenPackageJsonScripts: ["check:preflight"],
          }),
        ),
        [],
      );
      expectProblems(
        validateExecutorFreeze(
          root,
          createConfiguration({
            mode: "directory-lock",
            allowedSubdirectoryRoots: [],
            exactFiles: [],
            prefixes: [".github/", "scripts/", "tools/"],
            frozenPackageJsonScripts: ["check:preflight"],
          }),
        ),
        ['without "package.json" in exactFiles', "zero mutable code directories"],
      );
      expectProblems(
        validateExecutorFreeze(
          root,
          createConfiguration({
            mode: "directory-lock",
            allowedSubdirectoryRoots: ["src"],
            exactFiles: ["package.json"],
            prefixes: [".github/", "scripts/", "tools/"],
            frozenPackageJsonScripts: ["check:preflight"],
          }),
        ),
        [
          'step #1 must use canonical "node <frozen-script>", "node --run=<frozen-package-script>", or (in directory-lock mode with zero mutable code directories)',
          'step #2 must use canonical "node <frozen-script>", "node --run=<frozen-package-script>", or (in directory-lock mode with zero mutable code directories)',
        ],
      );
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: |
          node tools/check.ts
          node tools/check.ts
`,
      );
      expectProblems(
        validateExecutorFreeze(
          root,
          createConfiguration({
            mode: "directory-lock",
            allowedSubdirectoryRoots: [],
            exactFiles: ["package.json"],
            prefixes: [".github/", "scripts/", "tools/"],
            frozenPackageJsonScripts: ["check:preflight"],
          }),
        ),
        ['must use canonical "node <frozen-script>"'],
      );
    });
  });

  it("rejects unfrozen, non-canonical, and unseeded run targets in entrypoint-closure mode", () => {
    withTemporaryRepository((root) => {
      writeTextFile(root, "src/unfrozen.ts", "export const ok = false;\n");
      writeTextFile(root, "tools/script.sh", "#!/bin/sh\necho hi\n");
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node src/unfrozen.ts" },
        }),
      );
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
on: pull_request
jobs:
  bad-direct:
    runs-on: ubuntu-latest
    steps:
      - run: node src/unfrozen.ts
      - run: bash tools/script.sh
      - run: node --require ./src/evil.cjs tools/check.ts
      - run: |
          node tools/check.ts
          echo extra
      - run: node --run=unfrozen
      - run: node --run=check:preflight
  bad-shell:
    runs-on: windows-latest
    steps:
      - run: node tools/check.ts
`,
      );
      expectProblems(
        validateExecutorFreeze(root, createConfiguration({ mode: "entrypoint-closure" })),
        [
          'non-frozen file "src/unfrozen.ts"',
          'must use canonical "node <frozen-script>"',
          'uses unfrozen package.json script "unfrozen"',
          'must specify an explicit POSIX shell ("bash" or "sh")',
        ],
      );

      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "echo ok" },
        }),
      );
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        "name: CI\non: pull_request\njobs:\n  ok:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --run=check:preflight\n",
      );
      expectProblems(
        validateExecutorFreeze(root, createConfiguration({ mode: "entrypoint-closure" })),
        ['must use canonical "node <frozen-script>"'],
      );
      expectProblems(
        validateExecutorFreeze(
          root,
          createConfiguration({ mode: "entrypoint-closure", exactFiles: ["tools/check.ts"] }),
        ),
        ['without "package.json" in exactFiles'],
      );
    });
  });

  it("walks composite action_path node entrypoints in entrypoint-closure exactFiles-only mode", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        "package.json",
        JSON.stringify({
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26 <27" },
          scripts: { "check:preflight": "node tools/check.ts" },
        }),
      );
      writeTextFile(root, "tools/check.ts", "export const ok = true;\n");
      writeTextFile(root, "src/evil.ts", "export const evil = true;\n");
      writeTextFile(
        root,
        ".github/actions/composite-check/action.yml",
        'name: CompositeCheck\nruns:\n  using: composite\n  steps:\n    - run: node "${{ github.action_path }}/step.ts"\n      shell: bash\n',
      );
      writeTextFile(
        root,
        ".github/actions/composite-check/step.ts",
        'import { evil } from "../../../src/evil.js";\nconsole.log(evil);\n',
      );
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        "name: CI\non: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/composite-check\n",
      );
      const configuration = createConfiguration({
        mode: "entrypoint-closure",
        exactFiles: [
          "package.json",
          "tools/check.ts",
          ".github/workflows/ci.yml",
          ".github/actions/composite-check/action.yml",
          ".github/actions/composite-check/step.ts",
        ],
        prefixes: [".github/workflows/"],
      });
      expectProblems(validateExecutorFreeze(root, configuration), [
        'non-frozen file "src/evil.ts"',
      ]);
    });
  });
});
