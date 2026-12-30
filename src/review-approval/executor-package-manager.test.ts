import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPackageManagerBinary,
  parsePackageManagerInvocation,
  type ParsedPackageManagerInvocation,
} from "./executor-package-manager.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

function bare(value: string): ShellToken {
  return { value, quoted: "none", hadDynamicExpansion: false };
}

function firstSegmentTokens(source: string): readonly ShellToken[] {
  const segment = tokenizeShellEvents(source).find((event) => event.kind === "segment");
  assert.ok(segment && segment.kind === "segment");
  return segment.tokens;
}

describe("parsePackageManagerInvocation closed-world npm and pnpm", () => {
  it("recognizes supported and intercepted package manager binaries", () => {
    for (const binary of [
      "npm",
      "pnpm",
      "./scripts/pnpm.sh",
      "yarn",
      "bun",
      "corepack",
      "npx",
      "pnpx",
      "bunx",
    ]) {
      assert.equal(isPackageManagerBinary(binary), true, binary);
    }
    assert.equal(isPackageManagerBinary("node"), false);
    assert.equal(isPackageManagerBinary("echo"), false);
  });

  it("parses run, shorthand, directory/workspace selectors, safe built-ins, and pnpm clean", () => {
    const cases: ReadonlyArray<
      readonly [readonly string[], Partial<ParsedPackageManagerInvocation>]
    > = [
      [
        ["./scripts/pnpm.sh", "--dir", "apps/web", "run", "--if-present", "build"],
        {
          packageManager: "pnpm.sh",
          directoryOverride: "apps/web",
          delegatedScript: "build",
          isShorthandInvocation: false,
          unsupportedReason: null,
        },
      ],
      [
        ["npm", "--prefix=packages/core", "-w", "core", "test"],
        {
          directoryOverride: "packages/core",
          workspaceSelector: "core",
          delegatedScript: "test",
          isShorthandInvocation: true,
        },
      ],
      [
        ["npm", "rum", "--silent", "build"],
        { delegatedScript: "build", isShorthandInvocation: false, unsupportedReason: null },
      ],
      [
        ["npm", "urn", "check"],
        { delegatedScript: "check", isShorthandInvocation: false, unsupportedReason: null },
      ],
      [["npm", "t"], { delegatedScript: "test", isShorthandInvocation: true }],
      [["npm", "tst"], { delegatedScript: "test", isShorthandInvocation: true }],
      [["npm", "start"], { delegatedScript: "start", isShorthandInvocation: true }],
      [["npm", "stop"], { delegatedScript: "stop", isShorthandInvocation: true }],
      [
        ["npm", "run", "test", "--workspace", "web"],
        { delegatedScript: "test", workspaceSelector: "web", unsupportedReason: null },
      ],
      [
        ["npm", "run", "test", "--", "--workspaces"],
        { delegatedScript: "test", unsupportedReason: null },
      ],
      [["npm", "ci"], { delegatedScript: null, unsupportedReason: null }],
      [["npm", "install"], { delegatedScript: null, unsupportedReason: null }],
      [
        ["pnpm", "-Cpackages/api", "typecheck"],
        { directoryOverride: "packages/api", delegatedScript: "typecheck" },
      ],
      [["pnpm", "t"], { delegatedScript: "test", isShorthandInvocation: true }],
      [["pnpm", "tst"], { delegatedScript: "test", isShorthandInvocation: true }],
      [["pnpm", "start"], { delegatedScript: "start", isShorthandInvocation: true }],
      [["pnpm", "clean"], { delegatedScript: "clean", isShorthandInvocation: true }],
      [["pnpm", "purge"], { delegatedScript: "purge", isShorthandInvocation: true }],
      [
        ["pnpm", "run", "check", "--dir", "other"],
        { directoryOverride: null, delegatedScript: "check", unsupportedReason: null },
      ],
      [
        ["pnpm", "check", "--dir", "other"],
        {
          directoryOverride: null,
          delegatedScript: "check",
          isShorthandInvocation: true,
          unsupportedReason: null,
        },
      ],
      [
        ["pnpm", "test", "--dir", "other"],
        {
          directoryOverride: null,
          delegatedScript: "test",
          isShorthandInvocation: true,
          unsupportedReason: null,
        },
      ],
      [
        ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"],
        { delegatedScript: null, unsupportedReason: null },
      ],
      [["pnpm", "doctor"], { delegatedScript: null, unsupportedReason: null }],
      [["pnpm", "find-hash", "abc"], { delegatedScript: null, unsupportedReason: null }],
    ];
    for (const [rawTokens, expected] of cases) {
      const parsed = parsePackageManagerInvocation(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(
          parsed[key as keyof ParsedPackageManagerInvocation],
          value,
          `${rawTokens.join(" ")}:${key}`,
        );
      }
    }
  });

  it("unwraps pnpm exec with and without separator and ignores unrelated binaries", () => {
    const unwrapCases: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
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
    for (const [rawTokens, expected] of unwrapCases) {
      const parsed = parsePackageManagerInvocation(rawTokens.map(bare));
      assert.equal(parsed?.unsupportedReason, null, rawTokens.join(" "));
      assert.deepEqual(
        parsed?.unwrappedExecTokens?.map((token) => token.value),
        expected,
      );
    }
    assert.equal(parsePackageManagerInvocation(firstSegmentTokens("echo hello")), null);
  });
});

describe("parsePackageManagerInvocation dynamic directory selectors", () => {
  it("propagates directoryOverrideHadDynamicExpansion for inline, attached, and separate flags", () => {
    const separateDynamicCases = [
      'pnpm --dir "packages/sample$X" run check:tools',
      'npm --prefix "packages/$X" run check:tools',
    ];
    for (const command of separateDynamicCases) {
      const parsed = parsePackageManagerInvocation(firstSegmentTokens(command));
      assert.ok(parsed, command);
      assert.equal(parsed.unsupportedReason, null, command);
      assert.equal(parsed.directoryOverrideHadDynamicExpansion, true, command);
    }
    const inlineDynamicCases = [
      'pnpm --dir="packages/$X" run check:tools',
      'pnpm -C"$X" run check:tools',
    ];
    for (const command of inlineDynamicCases) {
      const parsed = parsePackageManagerInvocation(firstSegmentTokens(command));
      assert.ok(parsed, command);
      assert.match(parsed.unsupportedReason ?? "", /Unsupported dynamic package manager flag/);
    }
    const staticParsed = parsePackageManagerInvocation(
      firstSegmentTokens("pnpm --dir packages/sample run check:tools"),
    );
    assert.ok(staticParsed);
    assert.equal(staticParsed.directoryOverrideHadDynamicExpansion, false);
  });
});

describe("parsePackageManagerInvocation fail-closed rules", () => {
  it("rejects unsupported managers, runners, separators, forbidden subcommands, and dangerous flags", () => {
    const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
      [["bun", "clean"], /not supported; use pnpm or npm/i],
      [["bun", "run", "./tools/check.ts"], /not supported; use pnpm or npm/i],
      [["bun", "exec", "node tools/check.mjs"], /not supported; use pnpm or npm/i],
      [["bun", "test"], /not supported; use pnpm or npm/i],
      [["yarn", "run", "--require", "./hook.cjs", "build"], /not supported; use pnpm or npm/i],
      [["yarn", "test"], /not supported; use pnpm or npm/i],
      [["corepack", "pnpm", "test"], /not supported; use pnpm or npm/i],
      [["npx", "prettier", "--check", "."], /Package runner/i],
      [["pnpx", "eslint", "."], /Package runner/i],
      [["bunx", "tsc"], /Package runner/i],
      [["npm", "exec", "prettier"], /Package runner/i],
      [["npm", "x", "prettier"], /Package runner/i],
      [["pnpm", "dlx", "create-vite"], /Package runner/i],
      [["pnpm", "create", "vite"], /Package runner/i],
      [["npm", "--", "run", "check"], /Option separator '--' before package-manager subcommand/i],
      [["pnpm", "--", "build"], /Option separator '--' before package-manager subcommand/i],
      [["npm", "run", "--", "check"], /Option separator '--' before script name/i],
      [["npm", "run", "test", "-w", "web", "-w", "api"], /Multiple.*workspace/i],
      [["npm", "-w", "web", "--workspace=api", "test"], /Multiple.*workspace/i],
      [["pnpm", "-C", "a", "--dir", "b", "run", "test"], /Repeated.*directory/i],
      [["npm", "--prefix", "a", "-C", "b", "test"], /Repeated.*directory/i],
      [["npm", "--dir=other", "run", "check"], /Unsupported package manager flag/i],
      [["npm", "--cwd=other", "run", "check"], /Unsupported package manager flag/i],
      [["pnpm", "--cwd=other", "run", "check"], /Unsupported package manager flag/i],
      [["pnpm", "recursive", "run", "check"], /Unsupported pnpm subcommand/i],
      [["pnpm", "multi", "run", "check"], /Unsupported pnpm subcommand/i],
      [["pnpm", "m", "run", "check"], /Unsupported pnpm subcommand/i],
      [["pnpm", "install-test"], /Unsupported pnpm subcommand/i],
      [["pnpm", "it"], /Unsupported pnpm subcommand/i],
      [["pnpm", "self-update"], /Unsupported pnpm subcommand/i],
      [["pnpm", "approve-builds"], /Unsupported pnpm subcommand/i],
      [["pnpm", "pkg"], /Unsupported pnpm subcommand/i],
      [["pnpm", "pipeline", "ci"], /Unsupported pnpm subcommand/i],
      [["pnpm", "with", "10", "run", "check"], /Unsupported pnpm subcommand/i],
      [["pnpm", "runtime", "use", "26"], /Unsupported pnpm subcommand/i],
      [["pnpm", "ci"], /Unsupported pnpm subcommand/i],
      [["npm", "run", "build", "--script-shell=/bin/sh"], /Unsupported package manager flag/i],
      [["npm", "run", "test", "--workspaces"], /Unsupported package manager flag/i],
      [["npm", "run", "test", "-ws"], /Unsupported package manager flag/i],
      [["pnpm", "-w", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "--workspace-root", "test"], /Unsupported package manager flag/i],
      [["pnpm", "-r", "build"], /Unsupported package manager flag/i],
      [["pnpm", "--recursive", "build"], /Unsupported package manager flag/i],
      [["pnpm", "run", "/^check:/"], /Unsupported pnpm script selector/i],
      [["pnpm", "/^check:/"], /Unsupported pnpm subcommand/i],
      [["pnpm", "run", "/CHECK/i"], /Unsupported pnpm script selector/i],
      [["pnpm", "install", "--filter-prod", "web"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--config.pnpmfile=evil.cjs"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--config=evil.npmrc"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--env-file=.env"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--npmrc-auth-file=.auth"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--no-ignore-scripts"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--allow-build=esbuild"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--include-workspace-root"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--workspace-packages"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--lockfile-dir=other"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--ignore-workspace"], /Unsupported package manager flag/i],
      [["npm", "install", "--userconfig=evil.npmrc"], /Unsupported package manager flag/i],
      [["npm", "ci", "--userconfig=evil.npmrc"], /Unsupported package manager flag/i],
      [["npm", "run", "check", "-sC", "other"], /Unsupported package manager flag/i],
      [["npm", "run", "check", "-sw", "app-a"], /Unsupported package manager flag/i],
      [["npm", "test", "-sC", "other"], /Unsupported package manager flag/i],
      [["npm", "test", "-sw", "app-a"], /Unsupported package manager flag/i],
      [["npm", "run", "check", "--include-workspace-root"], /Unsupported package manager flag/i],
      [["npm", "config", "set", "script-shell", "/bin/sh"], /Unsupported npm subcommand/i],
      [["pnpm", "config", "set", "script-shell", "/bin/sh"], /Unsupported pnpm subcommand/i],
      [["pnpm", "install", "--pnpmfile=hook.cjs"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--userconfig=.npmrc"], /Unsupported package manager flag/i],
      [["pnpm", "install", "--globalconfig=.npmrc"], /Unsupported package manager flag/i],
      [["pnpm", "-C", "a", "install", "--dir", "b"], /Repeated.*directory/i],
      [["pnpm", "--shell-mode", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "--pnpmfile=hook.cjs", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "--userconfig=.npmrc", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "--globalconfig=.npmrc", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "exec", "-c", "node x.mjs"], /Unsupported pnpm exec flag/i],
      [["pnpm", "exec"], /Missing command/i],
      [["pnpm", "run"], /missing a script name/i],
      [["npm", "restart"], /Unsupported npm subcommand/i],
      [["npm", "it"], /Unsupported npm subcommand/i],
      [["npm", "version"], /Unsupported npm subcommand/i],
      [["pnpm", "add", "lodash"], /Unsupported pnpm subcommand/i],
      [["pnpm", "deploy"], /Unsupported pnpm subcommand/i],
      [["pnpm", "tools/run.mjs"], /Unsupported pnpm subcommand/i],
    ];
    for (const [rawTokens, pattern] of cases) {
      const parsed = parsePackageManagerInvocation(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      assert.match(parsed.unsupportedReason ?? "", pattern, rawTokens.join(" "));
    }
  });

  it("parses static and dynamic pnpm --filter / -F workspace selectors", () => {
    const filteredRun = parsePackageManagerInvocation(
      firstSegmentTokens("pnpm --filter packages/web run build"),
    );
    assert.ok(filteredRun);
    assert.equal(filteredRun.unsupportedReason, null);
    assert.equal(filteredRun.workspaceSelector, "packages/web");
    assert.equal(filteredRun.workspaceSelectorHadDynamicExpansion, false);
    assert.equal(filteredRun.delegatedScript, "build");

    const shortFilter = parsePackageManagerInvocation(firstSegmentTokens("pnpm -Fweb build"));
    assert.ok(shortFilter);
    assert.equal(shortFilter.unsupportedReason, null);
    assert.equal(shortFilter.workspaceSelector, "web");
    assert.equal(shortFilter.delegatedScript, "build");

    const installClosure = parsePackageManagerInvocation(
      firstSegmentTokens("pnpm install --filter web... --frozen-lockfile --ignore-scripts"),
    );
    assert.ok(installClosure);
    assert.equal(installClosure.unsupportedReason, null);
    assert.equal(installClosure.workspaceSelector, "web...");
    assert.equal(installClosure.delegatedScript, null);

    const dynamicFilter = parsePackageManagerInvocation(
      firstSegmentTokens('pnpm --filter "$PKG" run build'),
    );
    assert.ok(dynamicFilter);
    assert.equal(dynamicFilter.workspaceSelectorHadDynamicExpansion, true);

    for (const clustered of [
      "pnpm install -yr",
      "pnpm install -yw",
      "pnpm install -yC ../outside",
      "pnpm install -yF unfrozen",
      "pnpm install -C../evil=1",
      "pnpm install -Funfrozen=1",
    ]) {
      const parsed = parsePackageManagerInvocation(firstSegmentTokens(clustered));
      assert.ok(parsed, clustered);
      assert.ok(
        parsed.unsupportedReason !== null ||
          parsed.directoryOverride !== null ||
          parsed.workspaceSelector !== null,
        `expected rejection or capture for ${clustered}: ${JSON.stringify(parsed)}`,
      );
    }
  });
});
