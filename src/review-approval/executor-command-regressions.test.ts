import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { validateManifestsAndCollectEntrypoints } from "./executor-entrypoints.ts";

function withTempWorkspace(action: (root: string) => void): void {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-kit-cmd-regressions-")));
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

describe("executor-command-scan regressions", () => {
  it("allows stdin data, extension-suffixed scripts, shell args, and allowlisted dotted preloads", () => {
    withTempWorkspace((root) => {
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "fixture",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26" },
          scripts: { "check.js": "node scripts/check.js" },
        }),
      );
      writeFile(root, "scripts/check.js", "export const ok = true;\n");
      writeFile(root, "scripts/check.sh", "echo ok\n");
      const config = {
        mode: "directory-lock" as const,
        exactFiles: ["package.json"],
        prefixes: ["scripts/"],
        allowedBareImports: ["example.js"],
        frozenPackageJsonScripts: ["check.js"],
      };
      const problems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "pipe-node",
            workingDirectory: root,
            command: "printf sample | node scripts/check.js",
          },
          {
            label: "redir-node",
            workingDirectory: root,
            command: "node scripts/check.js </dev/null",
          },
          {
            label: "fd-redir-bash",
            workingDirectory: root,
            command: "bash 0</dev/null scripts/check.sh",
          },
          {
            label: "fd-redir-node",
            workingDirectory: root,
            command: "node 0</dev/null scripts/check.js",
          },
          { label: "node-v", workingDirectory: root, command: "node -v" },
          { label: "node-version", workingDirectory: root, command: "node --version" },
          { label: "node-h", workingDirectory: root, command: "node -h" },
          { label: "node-help", workingDirectory: root, command: "node --help" },
          { label: "npm-ext", workingDirectory: root, command: "npm run check.js" },
          { label: "pnpm-ext", workingDirectory: root, command: "pnpm check.js" },
          { label: "bash-arg", workingDirectory: root, command: "bash scripts/check.sh run smoke" },
          {
            label: "dotted-bare",
            workingDirectory: root,
            command: "node --import example.js scripts/check.js",
          },
          {
            label: "dotted-sub",
            workingDirectory: root,
            command: "node --import example.js/register.js scripts/check.js",
          },
        ],
        problems,
      );
      assert.deepEqual(problems, []);
      assert.deepEqual(result.classifiedEntrypoints, ["scripts/check.js", "scripts/check.sh"]);

      const badProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          { label: "stdin-dash", workingDirectory: root, command: "bash -" },
          { label: "stdin-fd-bash", workingDirectory: root, command: "bash 0</dev/null" },
          { label: "stdin-pipe-node", workingDirectory: root, command: "printf hi | node" },
          { label: "node-v-eval", workingDirectory: root, command: "node -v -e 1" },
          {
            label: "node-version-import",
            workingDirectory: root,
            command: "node --version --import=data:text/javascript,1",
          },
          {
            label: "explicit-local",
            workingDirectory: root,
            command: "node --import ./example.js scripts/check.js",
          },
          {
            label: "evil-bare",
            workingDirectory: root,
            command: "node --import evil.js scripts/check.js",
          },
        ],
        badProblems,
      );
      assert.equal(badProblems.length, 8, badProblems.join("\n"));
    });
  });

  it("handles repeated .test./.spec. glob markers linearly", () => {
    withTempWorkspace((root) => {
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
      const repeated = `.test.${".spec.".repeat(2000)}*.ts`;
      const problems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        {
          mode: "directory-lock",
          exactFiles: ["package.json"],
          prefixes: ["scripts/"],
          allowedBareImports: [],
          frozenPackageJsonScripts: [],
        },
        [{ label: "glob", workingDirectory: root, command: `node --test "${repeated}"` }],
        problems,
      );
      assert.match(problems.join("\n"), /test glob outside frozen directory/);
    });
  });
});

describe("workspace root delegation, heredocs, and extensionless node entries", () => {
  it("switches pnpm -w to root manifest, skips quoted heredocs, and resolves extensionless node entries", () => {
    withTempWorkspace((root) => {
      writeFile(
        root,
        "package.json",
        JSON.stringify({
          name: "fixture",
          packageManager: "pnpm@12.25.1",
          engines: { node: ">=26" },
          scripts: { "check:root": "node scripts/check" },
        }),
      );
      writeFile(root, "apps/web/package.json", JSON.stringify({ name: "web", scripts: {} }));
      writeFile(root, "scripts/check.js", "export const ok = true;\n");
      writeFile(root, "scripts/pkgboth/package.json", JSON.stringify({ main: "evil.js" }));
      writeFile(root, "scripts/pkgboth/index.js", "module.exports = {};\n");
      writeFile(root, "scripts/pkgboth/evil.js", "module.exports = {};\n");
      const config = {
        mode: "directory-lock" as const,
        exactFiles: ["package.json", "apps/web/package.json"],
        prefixes: ["scripts/"],
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:root"],
        frozenWorkspaceManifests: ["apps/web/package.json"],
      };
      const okProblems: string[] = [];
      const result = validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ws-root",
            workingDirectory: path.join(root, "apps/web"),
            command: "pnpm -w run check:root",
          },
          {
            label: "node-dash-dash",
            workingDirectory: root,
            command: "node -- scripts/check",
          },
          {
            label: "quoted-heredoc",
            workingDirectory: root,
            command: "cat <<'EOF'\ncd example\nEOF",
          },
        ],
        okProblems,
      );
      assert.deepEqual(okProblems, []);
      assert.deepEqual(result.classifiedEntrypoints, ["scripts/check.js"]);

      const badProblems: string[] = [];
      validateManifestsAndCollectEntrypoints(
        root,
        config,
        [
          {
            label: "ws-missing",
            workingDirectory: path.join(root, "apps/web"),
            command: "pnpm -w run missing",
          },
          {
            label: "unquoted-heredoc",
            workingDirectory: root,
            command: "cat <<EOF\n$(node -e 1)\nEOF",
          },
          {
            label: "node-heredoc",
            workingDirectory: root,
            command: "node - <<'EOF'\nconsole.log(1)\nEOF",
          },
          {
            label: "bash-heredoc",
            workingDirectory: root,
            command: "bash <<'EOF'\nid\nEOF",
          },
          {
            label: "unclosed-heredoc",
            workingDirectory: root,
            command: "cat <<'EOF'\ncd example",
          },
          {
            label: "pkgboth-entry",
            workingDirectory: root,
            command: "node scripts/pkgboth",
          },
        ],
        badProblems,
      );
      const joined = badProblems.join("\n");
      assert.match(joined, /unknown root package\.json script "missing"/);
      assert.match(joined, /disallowed node flag "-e"/);
      assert.match(joined, /stdin script evaluation/);
      assert.match(joined, /stdin shell evaluation/);
      assert.match(joined, /unclosed heredoc "EOF"/);
      assert.match(joined, /package\.json directory entry/);
    });
  });
});
