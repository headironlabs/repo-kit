import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractNodeScriptInvocations,
  extractScriptDelegations,
  extractScriptFileReferences,
  isPackageManagerBinary,
  parseNodeInvocation,
  parsePackageManagerInvocation,
} from "./executor-cli-parser.ts";
import type { ShellToken } from "./executor-shell.ts";

function bare(value: string): ShellToken {
  return { value, quoted: "none", hadDynamicExpansion: false };
}

describe("parseNodeInvocation flags and entrypoints", () => {
  it("handles optional-equals flags without consuming the next token", () => {
    for (const flag of ["--inspect", "--inspect-brk", "--inspect-wait", "--force-fips"]) {
      const parsed = parseNodeInvocation(["node", flag, "tools/check.mjs"].map(bare));
      assert.equal(parsed?.unsupportedReason, null);
      assert.equal(parsed?.unrecognizedFlag, null);
      assert.equal(parsed?.entrypoint, "tools/check.mjs");
      assert.equal(parsed?.entrypointTokenIndex, 2);

      const withEquals = parseNodeInvocation(
        ["node", `${flag}=127.0.0.1:9229`, "tools/check.mjs"].map(bare),
      );
      assert.equal(withEquals?.unsupportedReason, null);
      assert.equal(withEquals?.entrypoint, "tools/check.mjs");
      assert.equal(withEquals?.entrypointTokenIndex, 2);
    }
  });

  it("consumes one value token for --inspect-port and --debug-port", () => {
    for (const flag of ["--inspect-port", "--debug-port"]) {
      const separated = parseNodeInvocation(["node", flag, "9229", "tools/server.mjs"].map(bare));
      assert.equal(separated?.unsupportedReason, null);
      assert.equal(separated?.entrypoint, "tools/server.mjs");
      assert.equal(separated?.entrypointTokenIndex, 3);

      const inline = parseNodeInvocation(["node", `${flag}=9229`, "tools/server.mjs"].map(bare));
      assert.equal(inline?.unsupportedReason, null);
      assert.equal(inline?.entrypoint, "tools/server.mjs");
      assert.equal(inline?.entrypointTokenIndex, 2);

      assert.match(
        parseNodeInvocation(["node", flag].map(bare))?.unsupportedReason ?? "",
        /Missing/,
      );
    }
  });

  it("rejects unsupported flags, stdin before/after separator, debugger subcommand, and empty --run", () => {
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
      [["node", "--no-warnings", "inspect", "--port=0", "ok.mjs"], /inspect/],
      [["node", "--import", "", "ok.mjs"], /non-empty value/],
      [["node", "--import=", "ok.mjs"], /non-empty value/],
      [["node", "--env-file=", "ok.mjs"], /non-empty value/],
      [["node", "--env-file-if-exists", "", "ok.mjs"], /non-empty value/],
      [["node", "--test-reporter=", "--test", "a.test.mjs"], /non-empty value/],
      [["node", "--test-reporter-destination=", "--test", "a.test.mjs"], /non-empty value/],
      [["node", "-"], /stdin/],
      [["node", "--", "-"], /stdin/],
      [["node", "--test", "--", "-"], /stdin/],
      [["node", "--test", "a.test.ts", "-"], /stdin/],
      [["node", "--run", ""], /missing a script name/],
      [["node", "--run="], /missing a script name/],
      [["node", "--run", "one", "--run", "two"], /Repeated Node "--run"/],
      [["node", "--run=one", "--run=two"], /Repeated Node "--run"/],
      [["node", "--run", "one", "--run=two"], /Repeated Node "--run"/],
    ];
    for (const [tokens, pattern] of cases) {
      const parsed = parseNodeInvocation(tokens.map(bare));
      assert.match(parsed?.unsupportedReason ?? "", pattern, tokens.join(" "));
      if (pattern.source === "stdin") {
        assert.equal(parsed?.readsStdin, true, tokens.join(" "));
        assert.equal(parsed?.entrypoint, null, tokens.join(" "));
      }
    }
  });

  it("fails closed on unknown bare flags and skips unknown --flag=value safely", () => {
    assert.equal(parseNodeInvocation(["node", "-Z", "a.mjs"].map(bare))?.unrecognizedFlag, "-Z");
    assert.equal(
      parseNodeInvocation(["node", "--custom-switch", "a.mjs"].map(bare))?.unrecognizedFlag,
      "--custom-switch",
    );
    assert.equal(parseNodeInvocation(["node", "-Z=1", "a.mjs"].map(bare))?.unrecognizedFlag, "-Z");
    assert.equal(
      parseNodeInvocation(["node", "--foo=bar", "ok.mjs"].map(bare))?.unrecognizedFlag,
      "--foo",
    );

    const memoryFlag = parseNodeInvocation(
      ["node", "--max-old-space-size=4096", "tools/check.mjs"].map(bare),
    );
    assert.equal(memoryFlag?.unsupportedReason, null);
    assert.equal(memoryFlag?.unrecognizedFlag, null);
    assert.equal(memoryFlag?.entrypoint, "tools/check.mjs");
  });
});

describe("parseNodeInvocation test, bench, and reporter modes", () => {
  it("collects all positional targets under --test and --bench and supports --run delegation", () => {
    const testParsed = parseNodeInvocation(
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

    const benchParsed = parseNodeInvocation(
      ["node", "--bench", "benches/a.bench.ts", "benches/b.bench.ts"].map(bare),
    );
    assert.equal(benchParsed?.isBenchMode, true);
    assert.equal(benchParsed?.isTestMode, false);
    assert.deepEqual(benchParsed?.testTargets, ["benches/a.bench.ts", "benches/b.bench.ts"]);

    const runParsed = parseNodeInvocation(
      ["node", "--run", "check:docs", "--import", "./hook.mjs"].map(bare),
    );
    assert.equal(runParsed?.delegatedScript, "check:docs");
    assert.deepEqual(runParsed?.preloadSpecifiers, ["./hook.mjs"]);
    assert.equal(runParsed?.entrypoint, null);
    assert.equal(runParsed?.unsupportedReason, null);

    const runWithSeparator = parseNodeInvocation(
      ["node", "--run", "one", "--", "--run", "two"].map(bare),
    );
    assert.equal(runWithSeparator?.delegatedScript, "one");
    assert.equal(runWithSeparator?.unsupportedReason, null);

    const runWithPositional = parseNodeInvocation(
      ["node", "--run", "one", "posArg", "--run", "two"].map(bare),
    );
    assert.equal(runWithPositional?.delegatedScript, "one");
    assert.equal(runWithPositional?.entrypoint, null);
    assert.equal(runWithPositional?.unsupportedReason, null);

    assert.equal(
      parseNodeInvocation(["node", "--run", "one", "--bad-node-flag"].map(bare))?.unrecognizedFlag,
      "--bad-node-flag",
    );
    assert.equal(parseNodeInvocation(["node", "--version"].map(bare))?.isInfoOnly, true);
  });

  it("tracks separate built-in reporter sets for --test and --bench", () => {
    for (const reporter of ["spec", "tap", "dot", "junit", "lcov"]) {
      const parsed = parseNodeInvocation(
        ["node", "--test", "--test-reporter", reporter, "a.test.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, []);
    }
    const testJson = parseNodeInvocation(
      ["node", "--test", "--test-reporter", "json", "a.test.ts"].map(bare),
    );
    assert.deepEqual(testJson?.preloadSpecifiers, ["json"]);
    assert.deepEqual(testJson?.preloadTokenIndices, [3]);

    for (const reporter of ["spec", "json"]) {
      const parsed = parseNodeInvocation(
        ["node", "--bench", "--bench-reporter", reporter, "a.bench.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, []);
    }
    for (const reporter of ["junit", "lcov", "dot", "tap"]) {
      const parsed = parseNodeInvocation(
        ["node", "--bench", "--bench-reporter", reporter, "a.bench.ts"].map(bare),
      );
      assert.deepEqual(parsed?.preloadSpecifiers, [reporter]);
      assert.deepEqual(parsed?.preloadTokenIndices, [3]);
    }
  });
});

describe("parseNodeInvocation inline evaluation and underscore flags", () => {
  it("handles inline eval flags before positionals and stops at argv[1] including '-'", () => {
    const parsed = parseNodeInvocation([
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

    const evalThenDash = parseNodeInvocation(["node", "-e", "1", "-"].map(bare));
    assert.equal(evalThenDash?.readsStdin, false);
    assert.equal(evalThenDash?.entrypoint, null);

    const positionalPreload = parseNodeInvocation(
      ["node", "-e", "1", "posArg", "--require", "./hook.cjs"].map(bare),
    );
    assert.equal(positionalPreload?.unsupportedReason, null);
    assert.deepEqual(positionalPreload?.preloadSpecifiers, []);
    assert.equal(positionalPreload?.entrypoint, null);

    const flagAfterEval = parseNodeInvocation(["node", "-e", "1", "--title=check"].map(bare));
    assert.equal(flagAfterEval?.unsupportedReason, null);
    assert.equal(flagAfterEval?.inlineEvaluationEntries.length, 1);

    const underscoreLoader = parseNodeInvocation(
      ["node", "--experimental_loader=./my_loader.mjs", "check.mjs"].map(bare),
    );
    assert.equal(underscoreLoader?.unsupportedReason, null);
    assert.deepEqual(underscoreLoader?.preloadSpecifiers, ["./my_loader.mjs"]);
    assert.equal(underscoreLoader?.entrypoint, "check.mjs");

    const underscoreFlags = parseNodeInvocation(
      [
        "node",
        "--env_file=.env_ci",
        "--input_type=module",
        "--inspect_brk=0",
        "--test_reporter=spec",
        "--test",
        "a.test.mjs",
      ].map(bare),
    );
    assert.equal(underscoreFlags?.unsupportedReason, null);
    assert.deepEqual(underscoreFlags?.requiredFrozenFiles, [".env_ci"]);
    assert.deepEqual(underscoreFlags?.preloadSpecifiers, []);
    assert.equal(underscoreFlags?.isTestMode, true);
    assert.equal(
      parseNodeInvocation(["node", "--_run", "one"].map(bare))?.unrecognizedFlag,
      "--_run",
    );
    assert.equal(parseNodeInvocation(["bash", "script.sh"].map(bare)), null);
  });
});

describe("command extraction helpers and re-exports", () => {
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
    assert.equal(isPackageManagerBinary("bun"), true);
    assert.equal(parsePackageManagerInvocation(["pnpm", "t"].map(bare))?.delegatedScript, "test");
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
    assert.deepEqual(extractNodeScriptInvocations("node --test t.test.mjs --import ./evil.mjs"), [
      "t.test.mjs",
      "evil.mjs",
    ]);
    assert.deepEqual(extractScriptFileReferences("node --run check.mjs"), []);
    assert.deepEqual(extractScriptFileReferences('node -e "check.mjs"'), []);
    assert.deepEqual(extractScriptFileReferences("node --run=check.mjs tools/real.mjs"), [
      "tools/real.mjs",
    ]);
  });
});
