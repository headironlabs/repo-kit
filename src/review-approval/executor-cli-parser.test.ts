import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractNodeScriptInvocations,
  extractScriptDelegations,
  extractScriptFileReferences,
  parseNodeCommand,
  parsePackageManagerCommand,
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
      assert.ok(parsed);
      assert.equal(parsed.unsupportedReason, null);
      assert.equal(parsed.unrecognizedFlag, null);
      assert.equal(parsed.entrypoint, "tools/check.mjs");
      assert.equal(parsed.entrypointTokenIndex, 2);

      const withEquals = parseNodeCommand([
        bare("node"),
        bare(`${flag}=127.0.0.1:9229`),
        bare("tools/check.mjs"),
      ]);
      assert.ok(withEquals);
      assert.equal(withEquals.unsupportedReason, null);
      assert.equal(withEquals.entrypoint, "tools/check.mjs");
      assert.equal(withEquals.entrypointTokenIndex, 2);
    }
  });

  it("consumes one value token for --inspect-port and --debug-port", () => {
    for (const flag of ["--inspect-port", "--debug-port"]) {
      const separated = parseNodeCommand([
        bare("node"),
        bare(flag),
        bare("9229"),
        bare("tools/server.mjs"),
      ]);
      assert.ok(separated);
      assert.equal(separated.unsupportedReason, null);
      assert.equal(separated.entrypoint, "tools/server.mjs");
      assert.equal(separated.entrypointTokenIndex, 3);

      const inline = parseNodeCommand([
        bare("node"),
        bare(`${flag}=9229`),
        bare("tools/server.mjs"),
      ]);
      assert.ok(inline);
      assert.equal(inline.unsupportedReason, null);
      assert.equal(inline.entrypoint, "tools/server.mjs");
      assert.equal(inline.entrypointTokenIndex, 2);

      const missing = parseNodeCommand([bare("node"), bare(flag)]);
      assert.ok(missing);
      assert.match(missing.unsupportedReason ?? "", /Missing value/);
    }
  });

  it("rejects unsupported boolean/value flags, stdin, debugger subcommand, and empty --run", () => {
    const defaultConfig = parseNodeCommand([
      bare("node"),
      bare("--experimental-default-config-file"),
      bare("tools/check.mjs"),
    ]);
    assert.match(defaultConfig?.unsupportedReason ?? "", /--experimental-default-config-file/);

    const defaultConfigEquals = parseNodeCommand([
      bare("node"),
      bare("--experimental-default-config-file=custom.json"),
      bare("tools/check.mjs"),
    ]);
    assert.match(
      defaultConfigEquals?.unsupportedReason ?? "",
      /--experimental-default-config-file/,
    );

    const configFile = parseNodeCommand([
      bare("node"),
      bare("--config-file"),
      bare("node.config.json"),
      bare("tools/check.mjs"),
    ]);
    assert.match(configFile?.unsupportedReason ?? "", /--config-file/);

    const booleanWithValue = parseNodeCommand([
      bare("node"),
      bare("--test=true"),
      bare("tools/check.test.ts"),
    ]);
    assert.match(booleanWithValue?.unsupportedReason ?? "", /does not accept a value/);

    const inspectSubcommand = parseNodeCommand([bare("node"), bare("inspect"), bare("app.mjs")]);
    assert.match(inspectSubcommand?.unsupportedReason ?? "", /inspect/);

    const stdinInvocation = parseNodeCommand([bare("node"), bare("-")]);
    assert.match(stdinInvocation?.unsupportedReason ?? "", /stdin/);

    const emptyRun = parseNodeCommand([bare("node"), bare("--run"), bare("")]);
    assert.match(emptyRun?.unsupportedReason ?? "", /missing a script name/);
  });

  it("fails closed on unknown bare flags and skips unknown --flag=value safely", () => {
    const unknownShort = parseNodeCommand([bare("node"), bare("-Z"), bare("tools/check.mjs")]);
    assert.ok(unknownShort);
    assert.equal(unknownShort.unrecognizedFlag, "-Z");

    const unknownLong = parseNodeCommand([
      bare("node"),
      bare("--custom-switch"),
      bare("tools/check.mjs"),
    ]);
    assert.ok(unknownLong);
    assert.equal(unknownLong.unrecognizedFlag, "--custom-switch");

    const unknownShortEquals = parseNodeCommand([
      bare("node"),
      bare("-Z=1"),
      bare("tools/check.mjs"),
    ]);
    assert.ok(unknownShortEquals);
    assert.equal(unknownShortEquals.unrecognizedFlag, "-Z");

    const memoryFlag = parseNodeCommand([
      bare("node"),
      bare("--max-old-space-size=4096"),
      bare("tools/check.mjs"),
    ]);
    assert.ok(memoryFlag);
    assert.equal(memoryFlag.unsupportedReason, null);
    assert.equal(memoryFlag.unrecognizedFlag, null);
    assert.equal(memoryFlag.entrypoint, "tools/check.mjs");
  });
});

describe("parseNodeCommand test, bench, and reporter modes", () => {
  it("collects all positional targets under --test and --bench and supports --run delegation", () => {
    const testParsed = parseNodeCommand([
      bare("node"),
      bare("--test"),
      bare("--test-name-pattern"),
      bare("unit"),
      bare("src/**/*.test.ts"),
      bare("tools/extra.test.ts"),
      bare("--trailing-pattern"),
    ]);
    assert.ok(testParsed);
    assert.equal(testParsed.isTestMode, true);
    assert.equal(testParsed.isBenchMode, false);
    assert.equal(testParsed.isTestOrBenchMode, true);
    assert.deepEqual(testParsed.testTargets, [
      "src/**/*.test.ts",
      "tools/extra.test.ts",
      "--trailing-pattern",
    ]);

    const benchParsed = parseNodeCommand([
      bare("node"),
      bare("--bench"),
      bare("benches/a.bench.ts"),
      bare("benches/b.bench.ts"),
    ]);
    assert.ok(benchParsed);
    assert.equal(benchParsed.isBenchMode, true);
    assert.equal(benchParsed.isTestMode, false);
    assert.deepEqual(benchParsed.testTargets, ["benches/a.bench.ts", "benches/b.bench.ts"]);

    const runParsed = parseNodeCommand([bare("node"), bare("--run"), bare("check:docs")]);
    assert.ok(runParsed);
    assert.equal(runParsed.delegatedScript, "check:docs");
    assert.equal(runParsed.delegatedScriptHadDynamicExpansion, false);
    assert.equal(runParsed.unsupportedReason, null);

    const versionParsed = parseNodeCommand([bare("node"), bare("--version")]);
    assert.ok(versionParsed);
    assert.equal(versionParsed.isInfoOnly, true);
    assert.equal(versionParsed.unsupportedReason, null);
  });

  it("tracks separate built-in reporter sets for --test and --bench", () => {
    for (const reporter of ["spec", "tap", "dot", "junit", "lcov"]) {
      const parsed = parseNodeCommand([
        bare("node"),
        bare("--test"),
        bare("--test-reporter"),
        bare(reporter),
        bare("a.test.ts"),
      ]);
      assert.ok(parsed);
      assert.deepEqual(parsed.preloadSpecifiers, []);
    }

    const testJson = parseNodeCommand([
      bare("node"),
      bare("--test"),
      bare("--test-reporter"),
      bare("json"),
      bare("a.test.ts"),
    ]);
    assert.ok(testJson);
    assert.deepEqual(testJson.preloadSpecifiers, ["json"]);
    assert.deepEqual(testJson.preloadTokenIndices, [3]);

    for (const reporter of ["spec", "json"]) {
      const parsed = parseNodeCommand([
        bare("node"),
        bare("--bench"),
        bare("--bench-reporter"),
        bare(reporter),
        bare("a.bench.ts"),
      ]);
      assert.ok(parsed);
      assert.deepEqual(parsed.preloadSpecifiers, []);
    }

    for (const reporter of ["junit", "lcov", "dot", "tap"]) {
      const parsed = parseNodeCommand([
        bare("node"),
        bare("--bench"),
        bare("--bench-reporter"),
        bare(reporter),
        bare("a.bench.ts"),
      ]);
      assert.ok(parsed);
      assert.deepEqual(parsed.preloadSpecifiers, [reporter]);
      assert.deepEqual(parsed.preloadTokenIndices, [3]);
    }
  });

  it("captures inline evaluations, frozen files, and global setup entrypoints", () => {
    const parsed = parseNodeCommand([
      bare("node"),
      bare("--env-file=.env.ci"),
      bare("--env-file-if-exists"),
      bare(".env.local"),
      bare("--openssl-config"),
      bare("openssl.cnf"),
      bare("--test"),
      bare("--test-global-setup"),
      bare("tools/setup.mjs"),
      bare("-e"),
      { value: "console.log($VALUE)", quoted: "double", hadDynamicExpansion: true },
      bare("tools/a.test.ts"),
    ]);
    assert.ok(parsed);
    assert.deepEqual(parsed.requiredFrozenFiles, [".env.ci", "openssl.cnf"]);
    assert.deepEqual(parsed.requiredFrozenPaths, [".env.local"]);
    assert.deepEqual(parsed.localEntrypoints, ["tools/setup.mjs"]);
    assert.deepEqual(parsed.inlineEvaluationEntries, [
      { code: "console.log($VALUE)", hadDynamicExpansion: true },
    ]);
    assert.deepEqual(parsed.testTargets, ["tools/a.test.ts"]);
    assert.equal(parseNodeCommand([bare("bash"), bare("script.sh")]), null);
  });
});

describe("parsePackageManagerCommand", () => {
  it("parses directory and workspace flags and extracts run and shorthand scripts", () => {
    const pnpmRun = parsePackageManagerCommand([
      bare("./scripts/pnpm.sh"),
      bare("--dir"),
      bare("apps/web"),
      bare("run"),
      bare("--if-present"),
      bare("build"),
    ]);
    assert.ok(pnpmRun);
    assert.equal(pnpmRun.packageManager, "pnpm.sh");
    assert.equal(pnpmRun.targetDirectory, "apps/web");
    assert.equal(pnpmRun.delegatedScript, "build");
    assert.equal(pnpmRun.isShorthandInvocation, false);

    const npmWorkspace = parsePackageManagerCommand([
      bare("npm"),
      bare("--prefix=packages/core"),
      bare("-w"),
      bare("core"),
      bare("test"),
    ]);
    assert.ok(npmWorkspace);
    assert.equal(npmWorkspace.targetDirectory, "packages/core");
    assert.equal(npmWorkspace.workspaceSelector, "core");
    assert.equal(npmWorkspace.delegatedScript, "test");
    assert.equal(npmWorkspace.isShorthandInvocation, true);

    const attachedShort = parsePackageManagerCommand([
      bare("pnpm"),
      bare("-Cpackages/api"),
      bare("-wapi"),
      bare("typecheck"),
    ]);
    assert.ok(attachedShort);
    assert.equal(attachedShort.targetDirectory, "packages/api");
    assert.equal(attachedShort.workspaceSelector, "api");
    assert.equal(attachedShort.delegatedScript, "typecheck");
    assert.equal(attachedShort.isShorthandInvocation, true);

    const npmStart = parsePackageManagerCommand([bare("npm"), bare("start")]);
    assert.equal(npmStart?.delegatedScript, "start");
    assert.equal(npmStart?.isShorthandInvocation, true);

    const npmInstall = parsePackageManagerCommand([bare("npm"), bare("install")]);
    assert.equal(npmInstall?.delegatedScript, null);

    const pnpmBuiltin = parsePackageManagerCommand([bare("pnpm"), bare("install")]);
    assert.equal(pnpmBuiltin?.delegatedScript, null);

    const pnpmTestShorthand = parsePackageManagerCommand([bare("pnpm"), bare("t")]);
    assert.equal(pnpmTestShorthand?.delegatedScript, "test");
    assert.equal(pnpmTestShorthand?.isShorthandInvocation, true);

    const yarnCwd = parsePackageManagerCommand([
      bare("yarn"),
      bare("--cwd"),
      bare("apps/docs"),
      bare("run-script"),
      bare("--"),
      bare("lint"),
    ]);
    assert.equal(yarnCwd?.targetDirectory, "apps/docs");
    assert.equal(yarnCwd?.delegatedScript, "lint");
  });

  it("rejects multi-workspace flags, filters, runners, dlx, npm exec, and bun x", () => {
    const rejectedCases: readonly string[][] = [
      ["pnpm", "--workspaces", "test"],
      ["pnpm", "-r", "build"],
      ["pnpm", "--recursive", "build"],
      ["pnpm", "--filter", "web", "build"],
      ["pnpm", "-Fweb", "build"],
      ["pnpm", "exec", "--filter", "web", "tsc"],
      ["pnpm", "run", "-r", "build"],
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
      assert.ok(parsed, `Expected parsed result for ${rawTokens.join(" ")}`);
      assert.ok(parsed.unsupportedReason, `Expected rejection for ${rawTokens.join(" ")}`);
    }
  });

  it("unwraps pnpm exec with and without double-dash separator", () => {
    const withSeparator = parsePackageManagerCommand([
      bare("pnpm"),
      bare("exec"),
      bare("--"),
      bare("node"),
      bare("tools/check.mjs"),
    ]);
    assert.ok(withSeparator);
    assert.equal(withSeparator.unsupportedReason, null);
    assert.deepEqual(
      withSeparator.unwrappedExecTokens?.map((token) => token.value),
      ["node", "tools/check.mjs"],
    );

    const withoutSeparator = parsePackageManagerCommand([
      bare("pnpm"),
      bare("exec"),
      bare("prettier"),
      bare("--check"),
      bare("README.md"),
    ]);
    assert.ok(withoutSeparator);
    assert.equal(withoutSeparator.unsupportedReason, null);
    assert.deepEqual(
      withoutSeparator.unwrappedExecTokens?.map((token) => token.value),
      ["prettier", "--check", "README.md"],
    );

    const dashedCommand = parsePackageManagerCommand([
      bare("pnpm"),
      bare("exec"),
      bare("--"),
      bare("-r"),
    ]);
    assert.equal(dashedCommand?.unsupportedReason, null);
    assert.deepEqual(
      dashedCommand?.unwrappedExecTokens?.map((token) => token.value),
      ["-r"],
    );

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

    const relativePreload = "node --import ./scripts/hook.mjs tools/check.mjs";
    assert.deepEqual(extractScriptFileReferences(relativePreload), [
      "scripts/hook.mjs",
      "tools/check.mjs",
    ]);
    assert.deepEqual(extractNodeScriptInvocations(relativePreload), [
      "scripts/hook.mjs",
      "tools/check.mjs",
    ]);

    const inlineRelativePreload = "node --import=./scripts/hook.mjs tools/check.mjs";
    assert.deepEqual(extractScriptFileReferences(inlineRelativePreload), [
      "scripts/hook.mjs",
      "tools/check.mjs",
    ]);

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
