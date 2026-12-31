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

  it("blocks non-null redirects, implicit npm fallbacks, dynamic installs, and linter plugins", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "scripts/frozen.js", "export const ok = true;\n");
      const directoryLockConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json", "repo-kit.config.ts"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const okProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          {
            label: "null-sink",
            workingDirectory: root,
            command: "node scripts/frozen.js >/dev/null",
          },
          { label: "fd-dup", workingDirectory: root, command: "node scripts/frozen.js 2>&1" },
          {
            label: "safe-install",
            workingDirectory: root,
            command: "pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile",
          },
        ],
        okProblems,
      );
      assert.deepEqual(okProblems, []);

      for (const [label, command, pattern] of [
        [
          "redirect-frozen",
          'printf "%s" "$PAYLOAD" > scripts/frozen.js && node scripts/frozen.js',
          /disallowed output redirection target/,
        ],
        ["redirect-file-digit", "echo hi > 2", /disallowed output redirection target/],
        ["redirect-env", 'echo X=1 >> "$GITHUB_ENV"', /disallowed output redirection target/],
        ["npm-start-implicit", "npm start", /without an explicit "start" script/],
        ["npm-restart-implicit", "npm restart", /without an explicit "restart" script/],
        ["npm-install-dynamic", 'npm install "$PACKAGE"', /disallowed install argument/],
        ["npm-ci-extra", "npm ci evil-pkg", /disallowed ci argument/],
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

      writeFile(root, ".prettierrc.json", JSON.stringify({ plugins: ["./scripts/plugin.js"] }));
      writeFile(root, ".markdownlint-cli2.jsonc", '// rule\n{"customRules":["./scripts/r.js"]}\n');
      const pluginProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          {
            label: "prettier-static-plugin",
            workingDirectory: root,
            command: "prettier --check .",
          },
          {
            label: "md-static-rule",
            workingDirectory: root,
            command: "markdownlint-cli2 README.md",
          },
        ],
        pluginProblems,
      );
      assert.match(pluginProblems.join("\n"), /declares prettier plugins/);
      assert.match(pluginProblems.join("\n"), /disallowed markdownlint key "customRules"/);
    });
  });
});

describe("recursive shell and target linter config regressions", () => {
  it("recursively scans frozen shell scripts, handles cycles, and allows action paths", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "scripts/outer.sh", "node scripts/mutable.js\n");
      writeFile(root, "scripts/mutable.js", "export const x = 1;\n");
      writeFile(root, "scripts/cycle-a.sh", "bash scripts/cycle-b.sh\n");
      writeFile(root, "scripts/cycle-b.sh", "bash scripts/cycle-a.sh\n");
      writeFile(root, ".github/actions/verify/check.sh", "#!/bin/sh\necho ok\n");
      const closureConfig: ExecutorFreezeConfig = {
        mode: "entrypoint-closure",
        exactFiles: [
          "package.json",
          "repo-kit.config.ts",
          "scripts/outer.sh",
          "scripts/cycle-a.sh",
          "scripts/cycle-b.sh",
          ".github/actions/verify/check.sh",
        ],
        prefixes: [],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const nestedProblems: string[] = [];
      const nestedResult = validateManifestsAndCollectEntrypoints(
        root,
        closureConfig,
        [{ label: "outer", workingDirectory: root, command: "bash scripts/outer.sh" }],
        nestedProblems,
      );
      assert.match(nestedProblems.join("\n"), /references non-frozen file "scripts\/mutable\.js"/);
      assert.ok(nestedResult.classifiedEntrypoints.includes("scripts/mutable.js"));

      const cycleAndActionProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        closureConfig,
        [
          { label: "cycle", workingDirectory: root, command: "bash scripts/cycle-a.sh" },
          {
            label: "direct-action",
            workingDirectory: root,
            command: '"//__REPO_KIT_ROOT__/.github/actions/verify/check.sh"',
          },
        ],
        cycleAndActionProblems,
      );
      assert.deepEqual(cycleAndActionProblems, []);
    });
  });

  it("inspects target subdirectory linter configs and allows BOM/trailing-comma JSONC", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "apps/web/file.ts", "export const ok = 1;\n");
      writeFile(root, "apps/web/README.md", "# web\n");
      writeFile(root, "apps/web/.prettierrc.json", JSON.stringify({ plugins: ["./plugin.js"] }));
      writeFile(
        root,
        "apps/web/.markdownlint-cli2.jsonc",
        '// custom\n{"customRules":["./rule.js"],}\n',
      );
      const directoryLockConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json", "repo-kit.config.ts"],
        prefixes: ["apps/web/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const subdirProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          {
            label: "prettier-sub",
            workingDirectory: root,
            command: "prettier --check apps/web/file.ts",
          },
          {
            label: "md-sub",
            workingDirectory: root,
            command: "markdownlint-cli2 apps/web/README.md",
          },
        ],
        subdirProblems,
      );
      assert.match(subdirProblems.join("\n"), /declares prettier plugins/);
      assert.match(subdirProblems.join("\n"), /disallowed markdownlint key "customRules"/);

      writeFile(
        root,
        "apps/web/.markdownlint-cli2.jsonc",
        '\uFEFF// valid\n{"config":{"MD013":false,},}\n',
      );
      const validJsoncProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [
          {
            label: "md-jsonc-ok",
            workingDirectory: root,
            command: "markdownlint-cli2 apps/web/README.md",
          },
        ],
        validJsoncProblems,
      );
      assert.deepEqual(validJsoncProblems, []);
    });
  });
});

describe("declaration semantics and TOML/JSON5 Prettier configs", () => {
  it("rejects unsafe shell declarations and TOML/JSON5 Prettier configs", () => {
    withTempWorkspace((root) => {
      makeManifest(root);
      writeFile(root, "repo-kit.config.ts", "export default {};\n");
      writeFile(root, "scripts/check.ts", "export const ok = 1;\n");
      const directoryLockConfig: ExecutorFreezeConfig = {
        mode: "directory-lock",
        exactFiles: ["package.json", "repo-kit.config.ts"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: [],
      };
      const okProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        directoryLockConfig,
        [{ label: "export-ok", workingDirectory: root, command: "export FOO=bar" }],
        okProblems,
      );
      assert.deepEqual(okProblems, []);

      for (const [label, command, pattern] of [
        ["export-append", "export BASH_ENV+=./hook.sh", /append environment assignment/],
        ["declare-nameref", "declare -n target=BASH_ENV", /disallowed declare flag/],
        [
          "inline-append",
          "BASH_ENV+=./hook.sh node scripts/check.ts",
          /append environment assignment/,
        ],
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

      for (const fileName of [".prettierrc.toml", ".prettierrc.json5"] as const) {
        writeFile(root, fileName, 'plugins = ["./plugin.js"]\n');
        const configProblems: string[] = [];
        validateManifestsAndCollectEntrypoints(
          root,
          directoryLockConfig,
          [{ label: fileName, workingDirectory: root, command: "prettier --check ." }],
          configProblems,
        );
        assert.match(configProblems.join("\n"), new RegExp(fileName.replaceAll(".", "\\.")));
        rmSync(path.join(root, fileName));
      }
    });
  });
});
