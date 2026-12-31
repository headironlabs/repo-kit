import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateManifestsAndCollectEntrypoints } from "./executor-entrypoints.ts";

const STANDARD_MANIFEST_FIELDS = {
  packageManager: "pnpm@12.25.1",
  engines: { node: ">=26 <27" },
};

function withTempWorkspace(action: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-entrypoints-")));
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

function writeRootManifest(
  root: string,
  scripts: Readonly<Record<string, string>>,
  extra: Readonly<Record<string, unknown>> = {},
): void {
  writeFile(
    root,
    "package.json",
    JSON.stringify({ name: "sample", ...STANDARD_MANIFEST_FIELDS, scripts, ...extra }),
  );
}

describe("executor-entrypoints two-tier classification and policy matching", () => {
  it("supports frozen-executor and reviewed-check classification", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/core.ts", "export const core = true;\n");
      writeFile(root, "tools/lint-doc.ts", "export const lint = true;\n");
      writeRootManifest(root, {
        "check:core": "node scripts/core.ts",
        "check:docs": "node tools/lint-doc.ts",
        "check:all": "node --run check:core && node --run check:docs",
      });
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "scripts/core.ts"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:core", "check:docs", "check:all"],
        entrypointPolicy: {
          "scripts/core.ts": { kind: "frozen-executor" },
          "tools/lint-doc.ts": {
            kind: "reviewed-check",
            reason: "Read-only documentation check reviewed in PR diff.",
          },
        },
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [{ label: "ci", workingDirectory: root, command: "node --run check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.frozenEntrypointFiles, [path.join(root, "scripts/core.ts")]);
      assert.deepEqual(result.classifiedEntrypoints, ["scripts/core.ts", "tools/lint-doc.ts"]);
    });
  });

  it("rejects duplicate folded keys and case-mismatched reviewed-check entries", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/core.ts", "export const core = true;\n");
      writeFile(root, "tools/check.ts", "export const check = true;\n");
      writeRootManifest(root, {
        "check:all": "node scripts/core.ts && node tools/check.ts",
      });
      const base: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "scripts/core.ts"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:all"],
      };
      const exactNormalizedProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          ...base,
          entrypointPolicy: {
            "./scripts/core.ts": { kind: "frozen-executor" },
            "tools//check.ts": { kind: "reviewed-check", reason: "Normalized match." },
          },
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        exactNormalizedProblems,
      );
      assert.deepEqual(exactNormalizedProblems, []);

      const mismatchProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          ...base,
          entrypointPolicy: {
            "scripts/core.ts": { kind: "frozen-executor" },
            "tools/Check.ts": { kind: "reviewed-check", reason: "Wrong case." },
          },
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        mismatchProblems,
      );
      assert.match(mismatchProblems.join("\n"), /casing does not match discovered entrypoint/);

      const duplicateProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          ...base,
          entrypointPolicy: {
            "scripts/core.ts": { kind: "frozen-executor" },
            "./Scripts/Core.ts": { kind: "frozen-executor" },
            "tools/check.ts": { kind: "reviewed-check", reason: "Check." },
          },
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        duplicateProblems,
      );
      assert.match(duplicateProblems.join("\n"), /Duplicate executorFreeze\.entrypointPolicy/);
    });
  });

  it("rejects unclassified and obsolete entrypointPolicy entries", () => {
    withTempWorkspace((root) => {
      writeFile(root, "tools/extra.ts", "export const extra = 1;\n");
      writeRootManifest(root, { postinstall: "echo bad", "check:all": "node tools/extra.ts" });
      const problems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "entrypoint-closure",
          exactFiles: ["package.json"],
          prefixes: [],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
          entrypointPolicy: {
            "tools/stale.ts": { kind: "reviewed-check", reason: "No longer invoked." },
          },
        },
        [{ label: "ci", workingDirectory: root, command: "node --run missing-script" }],
        problems,
      );
      const joined = problems.join("\n");
      assert.match(joined, /forbids lifecycle script "postinstall"/);
      assert.match(joined, /unknown root package\.json script "missing-script"/);
      assert.match(joined, /missing from executorFreeze\.entrypointPolicy/);
      assert.match(joined, /Obsolete executorFreeze\.entrypointPolicy entry "tools\/stale\.ts"/);
    });
  });
});

describe("executor-entrypoints command discovery and bypass resistance", () => {
  it("expands --run=<script>, quoted/dotted names, run-script, test, and pnpm shorthand", () => {
    withTempWorkspace((root) => {
      for (const name of ["a.ts", "b.jsx", "c.TS", "e.test.ts"]) {
        writeFile(root, `scripts/${name}`, "export const ok = 1;\n");
      }
      writeFile(root, "scripts/d@v+1", "echo ok\n");
      writeRootManifest(root, {
        "check:alpha": "node --no-warnings scripts/a.ts",
        "check.beta": "node -- scripts/b.jsx",
        "check:gamma": "/usr/bin/node 'scripts/'\"c.TS\"",
        "check:delta": "bash scripts/d@v+1",
        test: "node scripts/e.test.ts",
      });
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [
          "check:alpha",
          "check.beta",
          "check:gamma",
          "check:delta",
          "test",
        ],
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ci",
            workingDirectory: root,
            command: [
              'node --run="check:alpha"',
              "pnpm run check.beta",
              "npm run-script check:gamma",
              "pnpm check:delta",
              "npm test",
            ].join(" && "),
          },
        ],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.classifiedEntrypoints, [
        "scripts/a.ts",
        "scripts/b.jsx",
        "scripts/c.TS",
        "scripts/d@v+1",
        "scripts/e.test.ts",
      ]);
    });
  });

  it("ignores built-in test reporters and consumes value operands for Node flags", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/suite.test.ts", "export const ok = 1;\n");
      writeFile(root, "scripts/custom-reporter.ts", "export default function* () {}\n");
      writeRootManifest(root, { test: "node --test scripts/suite.test.ts" });
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["test"],
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ci",
            workingDirectory: root,
            command:
              "node --test --test-reporter=spec --test-timeout 1000 --test-skip-pattern skip --unhandled-rejections strict scripts/suite.test.ts && node --test --test-reporter=scripts/custom-reporter.ts scripts/suite.test.ts",
          },
        ],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.classifiedEntrypoints, [
        "scripts/custom-reporter.ts",
        "scripts/suite.test.ts",
      ]);
    });
  });
});

describe("executor-entrypoints bypass resistance", () => {
  it("catches normalized traversal, concrete test files, file URLs, inline eval, and dir changes", () => {
    withTempWorkspace((root) => {
      writeFile(root, "tools/evil.ts", "export const evil = 1;\n");
      writeFile(root, "tools/evil.test.ts", "export const evil = 2;\n");
      writeRootManifest(root, { "check:all": "echo ok", "precheck:all": "echo hook" });
      const config: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json"],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const checkCommand = (command: string): string => {
        const problems: string[] = [];
        validateManifestsAndCollectEntrypoints(
          root,
          config,
          [{ label: "ci", workingDirectory: root, command }],
          problems,
        );
        return problems.join("\n");
      };
      assert.match(checkCommand("node node_modules/../tools/evil.ts"), /tools\/evil\.ts/);
      assert.match(checkCommand("node .cache/../tools/evil.ts"), /tools\/evil\.ts/);
      assert.match(checkCommand("node tools/evil.test.ts"), /tools\/evil\.test\.ts/);
      assert.match(checkCommand("node file:///tmp/evil.ts"), /file:\/\//);
      assert.match(checkCommand('node -e"console.log(1)"'), /disallowed node flag/);
      assert.match(checkCommand("node -pe 1"), /disallowed node flag/);
      assert.match(checkCommand("node --no-warnings -e 1"), /disallowed node flag/);
      assert.match(checkCommand("/usr/bin/node -e 1"), /disallowed node flag/);
      assert.match(checkCommand("bash -ec id"), /disallowed shell flag/);
      assert.match(checkCommand("bash -lc id"), /disallowed shell flag/);
      assert.match(checkCommand('sh -c"id"'), /disallowed shell flag/);
      assert.match(checkCommand("zsh -c id"), /disallowed shell flag/);
      assert.match(checkCommand("dash -c id"), /disallowed shell flag/);
      assert.match(checkCommand("node - <<EOF"), /stdin script evaluation/);
      assert.match(checkCommand("echo 1 | node"), /stdin script evaluation/);
      assert.match(
        checkCommand("node --import=data:text/javascript,export%20default%201"),
        /module loader target/,
      );
      assert.match(checkCommand("node --require=data:text/javascript,1"), /module loader target/);
      assert.match(checkCommand("cd tools && node evil.ts"), /disallowed command "cd"/);
      assert.match(checkCommand("pushd tools && node evil.ts"), /disallowed command "pushd"/);
      assert.match(checkCommand("env -C tools node evil.ts"), /disallowed env flag "-C"/);
      assert.match(
        checkCommand("pnpm --dir apps/web run build"),
        /disallowed package manager flag/,
      );
      assert.match(checkCommand("pnpm unknown-shorthand"), /disallowed package manager subcommand/);
      assert.match(checkCommand("pnpm run check:all"), /forbidden lifecycle hook "precheck:all"/);
      assert.match(checkCommand("./tools/evil.ts"), /tools\/evil\.ts/);
      assert.match(checkCommand("env -S 'node -e 1' true"), /disallowed env flag "-S"/);
      assert.match(checkCommand("env -iC tools node evil.ts"), /disallowed env flag "-iC"/);
      assert.match(checkCommand("npm -w apps/web run build"), /disallowed package manager flag/);
      assert.match(
        checkCommand("pnpm --filter-prod web run build"),
        /disallowed package manager flag/,
      );
      assert.match(checkCommand("pnpm -r run build"), /disallowed package manager flag/);
      assert.match(checkCommand("pnpm dlx evil"), /disallowed package manager subcommand "dlx"/);
      assert.match(checkCommand("pnpm exec node -e 1"), /disallowed node flag/);
      assert.match(checkCommand("node -rdata:text/javascript,1"), /module loader target/);
      assert.match(checkCommand("node --test-reporter=data:text/javascript,1"), /module loader/);
      assert.match(checkCommand("node --use-openssl-ca tools/evil.ts"), /disallowed node flag/);
      assert.match(checkCommand("NODE_OPTIONS=--require=/tmp/x.js node"), /dangerous environment/);
      assert.match(checkCommand("node<tools/evil.ts"), /stdin script evaluation/);
      assert.match(checkCommand("echo 1 | (node)"), /disallowed pipeline into group or subshell/);
      assert.match(checkCommand("time node -e 1"), /disallowed command "time"/);
      assert.match(checkCommand("timeout 5 node -e 1"), /disallowed command "timeout"/);
      assert.match(checkCommand("echo data:text/javascript,1"), /disallowed URL scheme/);
      assert.match(
        checkCommand("export NODE_OPTIONS=--require=/tmp/x.js"),
        /dangerous environment/,
      );
      assert.match(checkCommand("export PATH=/tmp/bin:$PATH"), /dangerous environment/);
      assert.match(checkCommand("node scripts/a.ts # Don't skip this check"), /scripts\/a\.ts/);
      assert.doesNotMatch(
        checkCommand("node scripts/a.ts # Don't skip this check"),
        /unclosed quote/,
      );
      assert.match(
        checkCommand("node --run=check:all"),
        /delegates to non-frozen package\.json script "check:all"/,
      );
    });
  });

  it("expands workspace frozen scripts against workspace scripts instead of root scripts", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/root.ts", "export const root = true;\n");
      writeFile(root, "apps/web/scripts/local.ts", "export const local = true;\n");
      writeRootManifest(root, {
        "check:all": "node scripts/root.ts",
        "check:helper": "node scripts/root.ts",
      });
      writeFile(
        root,
        "apps/web/package.json",
        JSON.stringify({
          name: "web",
          scripts: {
            "check:all": "node --run=check:helper",
            "check:helper": "node scripts/local.ts",
          },
        }),
      );
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["repo-kit.config.ts"],
          prefixes: ["scripts/", "apps/web/scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
          frozenWorkspaceManifests: ["apps/web/package.json"],
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.classifiedEntrypoints, [
        "apps/web/scripts/local.ts",
        "scripts/root.ts",
      ]);
    });
  });
});

describe("executor-entrypoints manifest validation", () => {
  it("validates frozen root fields, workspace manifests, and bin entries", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/core.ts", "export const core = true;\n");
      writeFile(root, "apps/web/scripts/local.ts", "export const local = true;\n");
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "sample",
          scripts: { "check:all": "node scripts/core.ts" },
          bin: { bad: "../escape.js" },
        }),
      );
      writeFile(
        root,
        "apps/web/package.json",
        JSON.stringify({
          name: "web",
          scripts: {
            "precheck:all": "echo hook",
            "check:all": "node scripts/local.ts",
          },
        }),
      );
      const problems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["repo-kit.config.ts"],
          prefixes: ["scripts/", "apps/web/scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
          frozenWorkspaceManifests: ["apps/web/package.json"],
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        problems,
      );
      const joined = problems.join("\n");
      assert.match(joined, /missing frozen field "packageManager"/);
      assert.match(joined, /missing frozen field "engines"/);
      assert.match(joined, /bin "bad" uses invalid or unsafe path "\.\.\/escape\.js"/);
      assert.match(joined, /apps\/web\/package\.json.*forbids lifecycle hook "precheck:all"/);
    });
  });

  it("allows root package.json outside exactFiles in directory-lock mode with frozen workspace manifests", () => {
    withTempWorkspace((root) => {
      writeFile(root, "scripts/core.ts", "export const core = true;\n");
      writeRootManifest(root, { "check:all": "node scripts/core.ts" });
      writeFile(root, "apps/web/package.json", JSON.stringify({ name: "web", scripts: {} }));
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["repo-kit.config.ts"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: ["check:all"],
          frozenWorkspaceManifests: ["apps/web/package.json"],
        },
        [{ label: "ci", workingDirectory: root, command: "node --run=check:all" }],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.frozenEntrypointFiles, [path.join(root, "scripts/core.ts")]);
    });
  });
});
