import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-linter-"));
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
  workingDirectory = root,
): { readonly problems: string[]; readonly entrypoints: Set<string> } {
  const problems: string[] = [];
  const entrypoints = new Set<string>();
  validateShellCommand(command, root, workingDirectory, "Step", config, entrypoints, problems);
  return { problems, entrypoints };
}

describe("Prettier implicit config discovery", () => {
  it("validates JSON, YAML, extensionless, and module configs and registers plugins", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/plugin.mjs", "export default {};\n");
      writeTextFile(root, "src/plugin.mjs", "export default {};\n");

      writeTextFile(root, ".prettierrc.json", JSON.stringify({ plugins: ["./tools/plugin.mjs"] }));
      const frozenOutcome = runCommand(root, "prettier --check README.md");
      assert.deepEqual(frozenOutcome.problems, []);
      assert.ok(frozenOutcome.entrypoints.has("tools/plugin.mjs"));

      writeTextFile(root, ".prettierrc.json", JSON.stringify({ plugins: ["./src/plugin.mjs"] }));
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("non-frozen"),
        ),
      );

      writeTextFile(root, ".prettierrc.json", JSON.stringify({ plugins: ["unlisted-plugin"] }));
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("unallowlisted Prettier plugin"),
        ),
      );

      writeTextFile(root, ".prettierrc.json", JSON.stringify({ plugins: ["yaml"] }));
      assert.deepEqual(runCommand(root, "prettier --check README.md").problems, []);

      writeTextFile(root, ".prettierrc.json", JSON.stringify({ plugins: "./tools/plugin.mjs" }));
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("must be an array"),
        ),
      );
    });
  });

  it("handles YAML merge keys, JS configs, JSON5, package.json, and --no-config", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/plugin.mjs", "export default {};\n");

      writeTextFile(root, ".prettierrc.yml", "plugins:\n  - ./tools/plugin.mjs\n");
      const yamlOutcome = runCommand(root, "prettier --check README.md");
      assert.deepEqual(yamlOutcome.problems, []);
      assert.ok(yamlOutcome.entrypoints.has("tools/plugin.mjs"));

      writeTextFile(root, ".prettierrc.yml", "base: &b\n  tabWidth: 2\n<<: *b\n");
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          /YAML (?:anchor|alias)|merge key/.test(item),
        ),
      );
      rmSync(path.join(root, ".prettierrc.yml"));

      writeTextFile(root, ".prettierrc.mjs", "export default {};\n");
      const moduleOutcome = runCommand(root, "prettier --check README.md");
      assert.deepEqual(moduleOutcome.problems, []);
      assert.ok(moduleOutcome.entrypoints.has(".prettierrc.mjs"));
      rmSync(path.join(root, ".prettierrc.mjs"));

      writeTextFile(root, ".prettierrc.json5", "{ singleQuote: true }\n");
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("unsupported Prettier config"),
        ),
      );
      rmSync(path.join(root, ".prettierrc.json5"));

      writeTextFile(
        root,
        "package.json",
        JSON.stringify({ prettier: { plugins: ["./tools/plugin.mjs"] } }),
      );
      const manifestOutcome = runCommand(root, "prettier --check README.md");
      assert.deepEqual(manifestOutcome.problems, []);
      assert.ok(manifestOutcome.entrypoints.has("tools/plugin.mjs"));
    });
  });

  it("blocks absent unfrozen config paths in entrypoint-closure mode unless --no-config is passed", () => {
    withTempRepository((root) => {
      const closureConfig = createConfig({ mode: "entrypoint-closure", exactFiles: [] });
      assert.ok(
        runCommand(root, "prettier --check README.md", closureConfig).problems.some((item) =>
          item.includes(".prettierrc.json"),
        ),
      );
      assert.ok(
        runCommand(root, "prettier --check -- --no-config README.md", closureConfig).problems.some(
          (item) => item.includes(".prettierrc.json"),
        ),
      );
      assert.deepEqual(
        runCommand(root, "prettier --no-config --check README.md", closureConfig).problems,
        [],
      );

      writeTextFile(root, "package.json", JSON.stringify({ prettier: { printWidth: 100 } }));
      assert.deepEqual(
        runCommand(root, "prettier --no-config --check README.md", closureConfig).problems,
        [],
      );
      assert.ok(
        runCommand(
          root,
          "prettier --print-width --no-config README.md",
          closureConfig,
        ).problems.some((item) => item.includes(".prettierrc.json")),
      );
      assert.ok(
        runCommand(root, 'prettier --check "src/**/*.ts"', closureConfig).problems.some((item) =>
          item.includes("glob target"),
        ),
      );
    });
  });

  it("validates package.yaml, local bare-plugin shadowing, and subdirectory target discovery", () => {
    withTempRepository((root) => {
      writeTextFile(root, "package.yaml", 'prettier: "./src/evil.mjs"\n');
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("unresolved local plugin"),
        ),
      );
      writeTextFile(root, "src/evil.mjs", "export default {};\n");
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("non-frozen"),
        ),
      );
      writeTextFile(root, "package.yaml", 'prettier: "yaml"\n');
      assert.deepEqual(runCommand(root, "prettier --check README.md").problems, []);

      writeTextFile(root, "yaml/index.js", "export default {};\n");
      assert.ok(
        runCommand(root, "prettier --check README.md").problems.some((item) =>
          item.includes("shadows allowlisted bare Prettier plugin"),
        ),
      );
      rmSync(path.join(root, "yaml"), { recursive: true, force: true });
      rmSync(path.join(root, "package.yaml"));

      writeTextFile(root, "apps/web/.prettierrc.mjs", "export default {};\n");
      const subdirOutcome = runCommand(root, "prettier --check apps/web/index.ts");
      assert.deepEqual(subdirOutcome.problems, []);
      assert.ok(subdirOutcome.entrypoints.has("apps/web/.prettierrc.mjs"));
    });
  });
});

describe("markdownlint-cli2 implicit config discovery", () => {
  it("accepts valid JSONC with BOM/trailing comma, registers module configs, and blocks dangerous keys", () => {
    withTempRepository((root) => {
      writeTextFile(
        root,
        ".markdownlint-cli2.jsonc",
        '\uFEFF// Comment with // slashes\n{\n  "MD013": false, /* block */\n  "url": "https://example.com",\n}\n',
      );
      assert.deepEqual(runCommand(root, "markdownlint-cli2 README.md").problems, []);

      writeTextFile(
        root,
        ".markdownlint-cli2.jsonc",
        '{ /* unterminated comment\n "MD013": false }',
      );
      assert.ok(
        runCommand(root, "markdownlint-cli2 README.md").problems.some((item) =>
          item.includes("unterminated block comment"),
        ),
      );

      for (const forbidden of [
        { customRules: ["./src/rule.js"] },
        { markdownItPlugins: [["plugin"]] },
        { extends: "./src/base.json" },
        { outputFormatters: [["./src/fmt.js"]] },
        { modulePaths: ["./src/mods"] },
        { config: { extends: "./src/base.json" } },
        { overrides: [{ files: ["*.md"], config: { extends: "./src/base.json" } }] },
      ]) {
        writeTextFile(root, ".markdownlint-cli2.jsonc", JSON.stringify(forbidden));
        assert.ok(
          runCommand(root, "markdownlint-cli2 README.md").problems.some((item) =>
            item.includes("forbidden key"),
          ),
          `expected forbidden-key failure for ${JSON.stringify(forbidden)}`,
        );
      }
      rmSync(path.join(root, ".markdownlint-cli2.jsonc"));

      writeTextFile(root, "docs/.markdownlint-cli2.mjs", "export default {};\n");
      const subdirOutcome = runCommand(root, "markdownlint-cli2 docs/guide.md");
      assert.deepEqual(subdirOutcome.problems, []);
      assert.ok(subdirOutcome.entrypoints.has("docs/.markdownlint-cli2.mjs"));
      rmSync(path.join(root, "docs"), { recursive: true, force: true });

      const closureConfig = createConfig({ mode: "entrypoint-closure", exactFiles: [] });
      assert.ok(
        runCommand(root, "markdownlint-cli2 README.md", closureConfig).problems.some((item) =>
          item.includes(".markdownlint-cli2.jsonc"),
        ),
      );
    });
  });
});
