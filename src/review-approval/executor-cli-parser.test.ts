import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractNodeScriptInvocations,
  extractScriptDelegations,
  extractScriptFileReferences,
  parseNodeCommand,
  parsePackageManagerCommand,
  type ParsedPackageManagerCommand,
} from "./executor-cli-parser.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

function bare(value: string): ShellToken {
  return { value, quoted: "none", hadDynamicExpansion: false };
}

function firstSegmentTokens(source: string): readonly ShellToken[] {
  const segment = tokenizeShellEvents(source).find((event) => event.kind === "segment");
  assert.ok(segment && segment.kind === "segment");
  return segment.tokens;
}

describe("parseNodeCommand flags and entrypoints", () => {
  it("handles optional-equals flags without consuming the next token", () => {
    for (const flag of ["--inspect", "--inspect-brk", "--inspect-wait", "--force-fips"]) {
      const parsed = parseNodeCommand([bare("node"), bare(flag), bare("tools/check.mjs")]);
      assert.equal(parsed?.unsupportedReason, null);
      assert.equal(parsed?.unrecognizedFlag, null);
      assert.equal(parsed?.entrypoint, "tools/check.mjs");
      assert.equal(parsed?.entrypointTokenIndex, 2);

      const withEquals = parseNodeCommand([
        bare("node"),
        bare(`${flag}=127.0.0.1:9229`),
        bare("tools/check.mjs"),
      ]);
      assert.equal(withEquals?.unsupportedReason, null);
      assert.equal(withEquals?.entrypoint, "tools/check.mjs");
      assert.equal(withEquals?.entrypointTokenIndex, 2);
    }
  });

  it("consumes one value token for --inspect-port and --debug-port", () => {
    for (const flag of ["--inspect-port", "--debug-port"]) {
      const separated = parseNodeCommand(["node", flag, "9229", "tools/server.mjs"].map(bare));
      assert.equal(separated?.unsupportedReason, null);
      assert.equal(separated?.entrypoint, "tools/server.mjs");
      assert.equal(separated?.entrypointTokenIndex, 3);

      const inline = parseNodeCommand(["node", `${flag}=9229`, "tools/server.mjs"].map(bare));
      assert.equal(inline?.unsupportedReason, null);
      assert.equal(inline?.entrypoint, "tools/server.mjs");
      assert.equal(inline?.entrypointTokenIndex, 2);

      assert.match(parseNodeCommand(["node", flag].map(bare))?.unsupportedReason ?? "", /Missing/);
    }
  });

  it("rejects unsupported flags, stdin, debugger subcommand, and empty --run", () => {
    const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
      [
        ["node", "--experimental-default-config-file", "a.mjs"],
        /--experimental-default-config-file/,
      ],
      [
        ["node", "--experimental-default-config-file=x", "a.mjs"],
        /--experimental-default-config-file/,
      ],
      [["node", "--config-file", "node.config.json", "a.mjs"], /--config-file/],
      [["node", "--test=true", "a.test.ts"], /does not accept a value/],
      [["node", "inspect", "app.mjs"], /inspect/],
      [["node", "-"], /stdin/],
      [["node", "--run", ""], /missing a script name/],
    ];
    for (const [tokens, pattern] of cases) {
      assert.match(parseNodeCommand(tokens.map(bare))?.unsupportedReason ?? "", pattern);
    }
  });

  it("fails closed on unknown bare flags and skips unknown --flag=value safely", () => {
    assert.equal(parseNodeCommand(["node", "-Z", "a.mjs"].map(bare))?.unrecognizedFlag, "-Z");
    assert.equal(
      parseNodeCommand(["node", "--custom-switch", "a.mjs"].map(bare))?.unrecognizedFlag,
      "--custom-switch",
    );
    assert.equal(parseNodeCommand(["node", "-Z=1", "a.mjs"].map(bare))?.unrecognizedFlag, "-Z");

    const memoryFlag = parseNodeCommand(
      ["node", "--max-old-space-size=4096", "tools/check.mjs"].map(bare),
    );
    assert.equal(memoryFlag?.unsupportedReason, null);
    assert.equal(memoryFlag?.unrecognizedFlag, null);
    assert.equal(memoryFlag?.entrypoint, "tools/check.mjs");
  });
});

describe("parseNodeCommand test, bench, and reporter modes", () => {
  it("collects all positional targets under --test and --bench and supports --run delegation", () => {
    const testParsed = parseNodeCommand(
      [
        "node",
        "--test",
        "--test-name-pattern",
        "unit",
        "src/**/*.test.ts",
        "tools/extra.test.ts",
        "--trailing-pattern",
      ].map(bare),
    );
    assert.equal(testParsed?.isTestMode, true);
    assert.equal(testParsed?.isBenchMode, false);
    assert.equal(testParsed?.isTestOrBenchMode, true);
    assert.deepEqual(testParsed?.testTargets, [
      "src/**/*.test.ts",
      "tools/extra.test.ts",
      "--trailing-pattern",
    ]);

    const benchParsed = parseNodeCommand(
      ["node", "--bench", "benches/a.bench.ts", "benches/b.bench.ts"].map(bare),
    );
    assert.equal(benchParsed?.isBenchMode, true);
    assert.equal(benchParsed?.isTestMode, false);
    assert.deepEqual(benchParsed?.testTargets, ["benches/a.bench.ts", "benches/b.bench.ts"]);

    const runParsed = parseNodeCommand(["node", "--run", "check:docs"].map(bare));
    assert.equal(runParsed?.delegatedScript, "check:docs");
    assert.equal(runParsed?.delegatedScriptHadDynamicExpansion, false);
    assert.equal(runParsed?.unsupportedReason, null);

    const versionParsed = parseNodeCommand(["node", "--version"].map(bare));
    assert.equal(versionParsed?.isInfoOnly, true);
    assert.equal(versionParsed?.unsupportedReason, null);
  });

  it("tracks separate built-in reporter sets for --test and --bench", () => {
    for (const reporter of ["spec", "tap", "dot", "junit", "lcov"]) {
      const parsed = parseNodeCommand(
        ["node", "--test", "--test-reporter", reporter, "a.test.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, []);
    }
    const testJson = parseNodeCommand(
      ["node", "--test", "--test-reporter", "json", "a.test.ts"].map(bare),
    );
    assert.deepEqual(testJson?.preloadSpecifiers, ["json"]);
    assert.deepEqual(testJson?.preloadTokenIndices, [3]);

    for (const reporter of ["spec", "json"]) {
      const parsed = parseNodeCommand(
        ["node", "--bench", "--bench-reporter", reporter, "a.bench.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, []);
    }
    for (const reporter of ["junit", "lcov", "dot", "tap"]) {
      const parsed = parseNodeCommand(
        ["node", "--bench", "--bench-reporter", reporter, "a.bench.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, [reporter]);
      assert.deepEqual(parsed?.preloadTokenIndices, [3]);
    }
  });

  it("captures inline evaluations, frozen files, and stops flags after inline-eval positionals", () => {
    const parsed = parseNodeCommand([
      ...[
        "node",
        "--env-file=.env.ci",
        "--env-file-if-exists",
        ".env.local",
        "--openssl-config",
        "openssl.cnf",
        "--test",
        "--test-global-setup",
        "tools/setup.mjs",
        "-e",
      ].map(bare),
      { value: "console.log($VALUE)", quoted: "double", hadDynamicExpansion: true },
      bare("tools/a.test.ts"),
    ]);
    assert.deepEqual(parsed?.requiredFrozenFiles, [".env.ci", "openssl.cnf"]);
    assert.deepEqual(parsed?.requiredFrozenPaths, [".env.local"]);
    assert.deepEqual(parsed?.localEntrypoints, ["tools/setup.mjs"]);
    assert.deepEqual(parsed?.inlineEvaluationEntries, [
      { code: "console.log($VALUE)", hadDynamicExpansion: true },
    ]);
    assert.deepEqual(parsed?.testTargets, ["tools/a.test.ts"]);

    const positionalPreload = parseNodeCommand(
      ["node", "-e", "console.log(process.argv)", "marker", "--require", "./hook.cjs"].map(bare),
    );
    assert.equal(positionalPreload?.unsupportedReason, null);
    assert.deepEqual(positionalPreload?.preloadSpecifiers, []);
    assert.equal(positionalPreload?.entrypoint, null);

    const positionalRun = parseNodeCommand(
      ["node", "-e", "console.log(1)", "marker", "--run", "build"].map(bare),
    );
    assert.equal(positionalRun?.delegatedScript, null);
    assert.equal(parseNodeCommand(["bash", "script.sh"].map(bare)), null);
  });
});

describe("parsePackageManagerCommand", () => {
  it("parses directory/workspace flags, run/shorthand scripts, pnpm -w, npm trailing flags, and bun built-ins", () => {
    const cases: ReadonlyArray<readonly [readonly string[], Partial<ParsedPackageManagerCommand>]> =
      [
        [
          ["./scripts/pnpm.sh", "--dir", "apps/web", "run", "--if-present", "build"],
          {
            packageManager: "pnpm.sh",
            targetDirectory: "apps/web",
            delegatedScript: "build",
            isShorthandInvocation: false,
          },
        ],
        [
          ["npm", "--prefix=packages/core", "-w", "core", "test"],
          {
            targetDirectory: "packages/core",
            workspaceSelector: "core",
            delegatedScript: "test",
            isShorthandInvocation: true,
          },
        ],
        [
          ["pnpm", "-Cpackages/api", "typecheck"],
          {
            targetDirectory: "packages/api",
            delegatedScript: "typecheck",
            isShorthandInvocation: true,
          },
        ],
        [["npm", "start"], { delegatedScript: "start", isShorthandInvocation: true }],
        [["npm", "install"], { delegatedScript: null }],
        [["pnpm", "install"], { delegatedScript: null }],
        [["pnpm", "t"], { delegatedScript: "test", isShorthandInvocation: true }],
        [
          ["pnpm", "-w", "test"],
          {
            targetDirectory: ".",
            workspaceSelector: null,
            delegatedScript: "test",
            isShorthandInvocation: true,
          },
        ],
        [
          ["pnpm", "--workspace-root", "run", "build"],
          { targetDirectory: ".", delegatedScript: "build" },
        ],
        [
          ["npm", "run", "test", "--workspace", "web"],
          { delegatedScript: "test", workspaceSelector: "web" },
        ],
        [["npm", "test", "-w", "web"], { delegatedScript: "test", workspaceSelector: "web" }],
        [
          ["npm", "run", "test", "--", "--workspaces"],
          { unsupportedReason: null, delegatedScript: "test" },
        ],
        [["npm", "run", "-"], { unsupportedReason: null, delegatedScript: "-" }],
        [["bun", "test"], { delegatedScript: null }],
        [["bun", "build", "./index.ts"], { delegatedScript: null }],
        [["bun", "run", "test"], { delegatedScript: "test" }],
        [
          ["yarn", "--cwd", "apps/docs", "run-script", "--", "lint"],
          { targetDirectory: "apps/docs", delegatedScript: "lint" },
        ],
      ];
    for (const [rawTokens, expected] of cases) {
      const parsed = parsePackageManagerCommand(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      for (const [key, value] of Object.entries(expected))
        assert.equal(
          parsed[key as keyof ParsedPackageManagerCommand],
          value,
          `${rawTokens.join(" ")}:${key}`,
        );
    }
  });

  it("rejects multi-workspace flags, filters, runners, dlx, npm exec, bun x, and invalid pnpm -w", () => {
    const rejectedCases: readonly string[][] = [
      ["pnpm", "--workspaces", "test"],
      ["pnpm", "-r", "build"],
      ["pnpm", "--recursive", "build"],
      ["pnpm", "--filter", "web", "build"],
      ["pnpm", "-Fweb", "build"],
      ["pnpm", "exec", "--filter", "web", "tsc"],
      ["pnpm", "run", "-r", "build"],
      ["npm", "run", "test", "--workspaces"],
      ["npm", "test", "--workspaces"],
      ["pnpm", "-w=true", "test"],
      ["pnpm", "--workspace-root=true", "test"],
      ["npx", "prettier", "--check", "."],
      ["pnpx", "eslint", "."],
      ["bunx", "tsc"],
      ["pnpm", "dlx", "create-vite"],
      ["yarn", "dlx", "prettier"],
      ["bun", "x", "prettier"],
      ["npm", "exec", "prettier"],
      ["pnpm", "exec"],
      ["pnpm", "run"],
    ];
    for (const rawTokens of rejectedCases) {
      const parsed = parsePackageManagerCommand(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      assert.ok(parsed.unsupportedReason, rawTokens.join(" "));
    }
  });

  it("unwraps pnpm exec with and without double-dash separator including lone dash", () => {
    const execCases: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
      [
        ["pnpm", "exec", "--", "node", "tools/check.mjs"],
        ["node", "tools/check.mjs"],
      ],
      [
        ["pnpm", "exec", "prettier", "--check", "README.md"],
        ["prettier", "--check", "README.md"],
      ],
      [["pnpm", "exec", "--", "-r"], ["-r"]],
      [["pnpm", "exec", "-"], ["-"]],
    ];
    for (const [rawTokens, expected] of execCases) {
      const parsed = parsePackageManagerCommand(rawTokens.map(bare));
      assert.equal(parsed?.unsupportedReason, null, rawTokens.join(" "));
      assert.deepEqual(
        parsed?.unwrappedExecTokens?.map((token) => token.value),
        expected,
      );
    }
    assert.equal(parsePackageManagerCommand(firstSegmentTokens("echo hello")), null);
  });
});

describe("command extraction helpers", () => {
  it("extracts delegations across node --run, package managers, and inline shells", () => {
    const command =
      "node --run check:node && ./scripts/pnpm.sh run --if-present check:typecheck && bash -c 'npm test && pnpm lint'";
    assert.deepEqual(extractScriptDelegations(command), [
      "check:node",
      "check:typecheck",
      "test",
      "lint",
    ]);
    assert.deepEqual(extractScriptDelegations("command -v node"), []);
    assert.deepEqual(extractScriptDelegations("pnpm exec -- node --run build"), ["build"]);
  });

  it("excludes bare package preload specifiers while retaining relative local files", () => {
    const preloadCases: readonly string[] = [
      "node --import package/hook.mjs tools/check.mjs",
      "node --import=package/hook.mjs tools/check.mjs",
      "node --require package/register.cjs tools/check.mjs",
      "node -r package/register.cjs tools/check.mjs",
      "node --loader package/loader.mjs tools/check.mjs",
      "node --experimental-loader package/loader.mjs tools/check.mjs",
      "node --test --test-reporter package/reporter.mjs tools/check.mjs",
      "node --test --test-reporter=package/reporter.mjs tools/check.mjs",
    ];
    for (const command of preloadCases) {
      assert.deepEqual(extractScriptFileReferences(command), ["tools/check.mjs"], command);
      assert.deepEqual(extractNodeScriptInvocations(command), ["tools/check.mjs"], command);
    }
    assert.deepEqual(
      extractScriptFileReferences("node --import ./scripts/hook.mjs tools/check.mjs"),
      ["scripts/hook.mjs", "tools/check.mjs"],
    );
    assert.deepEqual(
      extractNodeScriptInvocations("node --import ./scripts/hook.mjs tools/check.mjs"),
      ["scripts/hook.mjs", "tools/check.mjs"],
    );
    assert.deepEqual(
      extractScriptFileReferences("node --import=./scripts/hook.mjs tools/check.mjs"),
      ["scripts/hook.mjs", "tools/check.mjs"],
    );
    assert.deepEqual(
      extractScriptFileReferences(
        "pnpm exec -- node tools/run.mjs scripts/ignored.sh",
        new Set(["scripts/ignored.sh"]),
      ),
      ["tools/run.mjs"],
    );
    assert.deepEqual(extractNodeScriptInvocations('node --test "src/**/*.test.ts"'), []);
    assert.deepEqual(extractNodeScriptInvocations("node --test src/a.test.ts src/b.test.ts"), [
      "src/a.test.ts",
      "src/b.test.ts",
    ]);
  });
});
