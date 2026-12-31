import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { validateManifestsAndCollectEntrypoints } from "./executor-entrypoints.ts";

function withTempWorkspace(action: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-cmd-sec-closure-")));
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

function makeManifest(root: string): void {
  writeFile(
    root,
    "package.json",
    JSON.stringify({
      name: "fixture",
      packageManager: "pnpm@12.25.1",
      engines: { node: ">=26" },
      scripts: {},
    }),
  );
}

describe("entrypoint-closure security hardening", () => {
  it("default-denies unknown commands, validates rm and config tools, and checks substitutions", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "tsconfig.json", "{}\n");
      writeFile(root, "scripts/frozen.js", "export const ok = true;\n");
      mkdirSync(path.join(root, "tests"), { recursive: true });
      const directoryLockConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json", "repo-kit.config.ts", "tsconfig.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const okProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          { label: "rm-dist", workingDirectory: root, command: "rm -rf dist" },
          {
            label: "escaped-dollar",
            workingDirectory: root,
            command: 'echo "\\$(echo literal)"',
          },
          { label: "tsc", workingDirectory: root, command: "tsc --noEmit" },
          { label: "prettier", workingDirectory: root, command: "prettier --check README.md" },
          { label: "md", workingDirectory: root, command: "markdownlint-cli2 README.md" },
          { label: "glob-ok", workingDirectory: root, command: 'node --test "scripts/*.test.js"' },
        ],
        okProblems,
      );
      assert.deepEqual(okProblems, []);

      for (const [label, command, pattern] of [
        ["make", "make check", /disallowed command "make"/],
        ["rm-frozen", "rm -rf repo-kit.config.ts", /touches frozen path/],
        ["rm-prefix", "rm -rf scripts", /touches frozen path/],
        ["rm-flag", "rm --preserve-root dist", /disallowed rm flag/],
        ["printf-v", "printf -v OUT ok", /disallowed printf flag/],
        ["prettier-plugin", "prettier --plugin ./evil.js", /disallowed prettier config or plugin/],
        ["md-config", "markdownlint-cli2 --ConfigPointer x", /disallowed markdownlint-cli2 config/],
        ["tsc-build", "tsc -b", /disallowed tsc flag/],
        ["tsc-build-eq", "tsc --build=true", /disallowed tsc flag/],
        ["sub-double", 'VALUE="$(node mutable.js)" node scripts/frozen.js', /command substitution/],
        ["sub-tick", 'VALUE="`node mutable.js`" node scripts/frozen.js', /command substitution/],
        ["sub-bare", "VALUE=$(node mutable.js) node scripts/frozen.js", /command substitution/],
        ["sub-double-escaped-slash", 'echo "\\\\$(node mutable.js)"', /command substitution/],
        ["glob-unfrozen", "node --test tests/*.test.js", /outside frozen directory/],
      ] as const) {
        const badProblems: string[] = [];
        validateManifestsAndCollectEntrypoints(
          root,
          directoryLockConfig,
          [{ label, workingDirectory: root, command }],
          badProblems,
        );
        assert.match(badProblems.join("\n"), pattern, `${label}: ${badProblems.join("\n")}`);
      }

      const closureConfig: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "repo-kit.config.ts", "tsconfig.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const closureProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        closureConfig,
        [
          { label: "glob-closure", workingDirectory: root, command: "node --test tests/*.test.js" },
          { label: "tsc-closure", workingDirectory: root, command: "tsc --noEmit" },
        ],
        closureProblems,
      );
      assert.match(closureProblems.join("\n"), /outside frozen directory/);
      assert.match(closureProblems.join("\n"), /outside full directory-lock/);
    });
  });
});

describe("bare command edge regressions", () => {
  it("resolves directory tsc projects, allows config-free tsc, and reads bounded headers", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "scripts/tsconfig.json", "{}\n");
      writeFile(root, "scripts/check.ts", "export const ok = true;\n");
      writeFile(root, "scripts/long-shell", `#!/bin/sh\n# ${"x".repeat(600)}\necho ok\n`);
      symlinkSync(path.join(root, "scripts"), path.join(root, "scripts-link"));
      const directoryLockConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json", "repo-kit.config.ts"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const allowedProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          { label: "tsc-project-dir", workingDirectory: root, command: "tsc -p scripts" },
          { label: "tsc-version", workingDirectory: root, command: "tsc --version" },
          {
            label: "tsc-explicit-file",
            workingDirectory: root,
            command: "tsc --noEmit scripts/check.ts",
          },
          { label: "long-shell", workingDirectory: root, command: "./scripts/long-shell" },
        ],
        allowedProblems,
      );
      assert.deepEqual(allowedProblems, []);

      const rejectedProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          { label: "tsc-symlink-dir", workingDirectory: root, command: "tsc -p scripts-link" },
          { label: "tsc-no-config", workingDirectory: root, command: "tsc --noEmit" },
        ],
        rejectedProblems,
      );
      assert.match(rejectedProblems.join("\n"), /symlink or unreadable path/);
      assert.match(rejectedProblems.join("\n"), /tsconfig\.json/);
    });
  });
});
