import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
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

describe("parsePackageManagerInvocation delegation and built-ins", () => {
  it("parses directory/workspace selectors, run/shorthand scripts, pnpm -w, and npm trailing flags", () => {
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
        ["pnpm", "-Cpackages/api", "typecheck"],
        { directoryOverride: "packages/api", delegatedScript: "typecheck" },
      ],
      [
        ["pnpm", "-w", "test"],
        {
          directoryOverride: ".",
          workspaceSelector: null,
          delegatedScript: "test",
          isShorthandInvocation: true,
        },
      ],
      [
        ["pnpm", "--workspace-root", "run", "build"],
        { directoryOverride: ".", delegatedScript: "build", isShorthandInvocation: false },
      ],
      [
        ["npm", "run", "test", "--workspace", "web"],
        { delegatedScript: "test", workspaceSelector: "web", unsupportedReason: null },
      ],
      [
        ["npm", "test", "-w", "web"],
        { delegatedScript: "test", workspaceSelector: "web", unsupportedReason: null },
      ],
      [
        ["npm", "run", "test", "--", "--workspaces"],
        { delegatedScript: "test", unsupportedReason: null },
      ],
      [["npm", "run", "-"], { delegatedScript: "-", unsupportedReason: null }],
      [["npm", "start"], { delegatedScript: "start", isShorthandInvocation: true }],
      [["npm", "install"], { delegatedScript: null, unsupportedReason: null }],
      [
        ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"],
        { delegatedScript: null, unsupportedReason: null },
      ],
      [
        ["yarn", "workspace", "web", "run", "build"],
        { workspaceSelector: "web", delegatedScript: "build", unsupportedReason: null },
      ],
      [
        ["yarn", "--cwd", "apps/docs", "run-script", "--", "lint"],
        { directoryOverride: "apps/docs", delegatedScript: "lint", unsupportedReason: null },
      ],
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

  it("handles per-manager test aliases and built-in command tables", () => {
    const cases: ReadonlyArray<readonly [readonly string[], string | null]> = [
      [["npm", "t"], "test"],
      [["npm", "tst"], "test"],
      [["pnpm", "t"], "test"],
      [["pnpm", "tst"], "test"],
      [["yarn", "test"], "test"],
      [["yarn", "t"], "t"],
      [["yarn", "tst"], "tst"],
      [["bun", "t"], "t"],
      [["bun", "tst"], "tst"],
      [["bun", "run", "test"], "test"],
      [["pnpm", "pm", "tasks"], null],
      [["pnpm", "doctor"], null],
      [["pnpm", "find-hash", "abc"], null],
      [["pnpm", "cat-index", "pkg"], null],
      [["pnpm", "server", "start"], null],
      [["pnpm", "env", "use", "26"], null],
    ];
    for (const [rawTokens, expectedScript] of cases) {
      const parsed = parsePackageManagerInvocation(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      assert.equal(parsed.unsupportedReason, null, rawTokens.join(" "));
      assert.equal(parsed.delegatedScript, expectedScript, rawTokens.join(" "));
    }
  });
});

describe("parsePackageManagerInvocation fail-closed rules", () => {
  it("rejects repeated selectors, unknown flags, runners, unsafe exec, and bun built-ins", () => {
    const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
      [["npm", "run", "test", "-w", "web", "-w", "api"], /Multiple.*workspace/i],
      [["npm", "-w", "web", "--workspace=api", "test"], /Multiple.*workspace/i],
      [["yarn", "workspace", "web", "workspace", "api", "run", "test"], /Multiple.*workspace/i],
      [["pnpm", "-C", "a", "--dir", "b", "run", "test"], /Repeated.*directory/i],
      [["npm", "--prefix", "a", "--cwd", "b", "test"], /Repeated.*directory/i],
      [["pnpm", "-C", "a", "-w", "test"], /Repeated.*directory/i],
      [["npm", "run", "test", "--workspaces"], /workspace/i],
      [["npm", "test", "--workspaces=true"], /workspace/i],
      [["pnpm", "--workspaces", "test"], /workspace/i],
      [["pnpm", "-r", "build"], /workspace/i],
      [["pnpm", "--recursive", "build"], /workspace/i],
      [["pnpm", "--filter", "web", "build"], /workspace/i],
      [["pnpm", "-Fweb", "build"], /workspace/i],
      [["pnpm", "--frozen-lockfile", "install"], /Unsupported package manager flag/i],
      [["pnpm", "-w=true", "test"], /does not accept a value/i],
      [["pnpm", "--workspace-root=true", "test"], /does not accept a value/i],
      [["yarn", "run", "--require", "./hook.cjs", "build"], /Unsupported package manager flag/i],
      [["yarn", "run", "-r", "build"], /workspace/i],
      [["yarn", "run", "--inspect", "build"], /Unsupported package manager flag/i],
      [["bun", "--preload", "./hook.ts", "run", "build"], /Unsupported package manager flag/i],
      [["npm", "--script-shell", "/bin/sh", "test"], /Unsupported package manager flag/i],
      [["pnpm", "--shell-mode", "run", "build"], /Unsupported package manager flag/i],
      [["pnpm", "-c", "run", "build"], /Unsupported package manager flag/i],
      [["npx", "prettier", "--check", "."], /Package runner/i],
      [["pnpx", "eslint", "."], /Package runner/i],
      [["bunx", "tsc"], /Package runner/i],
      [["pnpm", "dlx", "create-vite"], /Package runner/i],
      [["yarn", "dlx", "prettier"], /Package runner/i],
      [["bun", "x", "prettier"], /Package runner/i],
      [["npm", "exec", "prettier"], /Package runner/i],
      [["bun", "exec", "node tools/check.mjs"], /bun exec.*shell script/i],
      [["yarn", "exec", "prettier"], /yarn exec/i],
      [["pnpm", "exec", "-c", "node x.mjs"], /Unsupported pnpm exec flag/i],
      [["pnpm", "exec", "--filter", "web", "tsc"], /Unsupported pnpm exec flag/i],
      [["pnpm", "exec"], /Missing command/i],
      [["pnpm", "run"], /missing a script name/i],
      [["bun", "test"], /Bun subcommand "test"/i],
      [["bun", "repl"], /Bun subcommand "repl"/i],
      [["bun", "upgrade"], /Bun subcommand "upgrade"/i],
      [["bun", "./foo.ts"], /Direct Bun script/i],
    ];
    for (const [rawTokens, pattern] of cases) {
      const parsed = parsePackageManagerInvocation(rawTokens.map(bare));
      assert.ok(parsed, rawTokens.join(" "));
      assert.match(parsed.unsupportedReason ?? "", pattern, rawTokens.join(" "));
    }
  });

  it("unwraps pnpm exec and yarn node and ignores non-package-manager commands", () => {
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
      [
        ["yarn", "node", "tools/check.mjs"],
        ["node", "tools/check.mjs"],
      ],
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
