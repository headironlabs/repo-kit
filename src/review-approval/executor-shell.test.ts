import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ensureTool, resolveToolSpec } from "../deps/index.ts";
import {
  CONTROL_FLOW_PREFIX_KEYWORDS,
  isBareToken,
  tokenizeShellEvents,
  type ShellEvent,
} from "./executor-shell.ts";

function commandHeads(events: readonly ShellEvent[]): string[] {
  const heads: string[] = [];
  for (const event of events) {
    if (event.kind !== "segment") continue;
    let index = 0;
    while (index < event.tokens.length) {
      const token = event.tokens[index]!;
      if (isBareToken(token) && CONTROL_FLOW_PREFIX_KEYWORDS.has(token.value)) {
        index += 1;
        continue;
      }
      if (token.hasBareAssignmentPrefix) {
        index += 1;
        continue;
      }
      heads.push(token.value);
      break;
    }
  }
  return heads;
}

function assertBalancedSubshells(events: readonly ShellEvent[]): void {
  let depth = 0;
  for (const event of events) {
    assert.notEqual(event.kind, "syntaxError", `Unexpected syntaxError: ${JSON.stringify(event)}`);
    if (event.kind === "subshellEnter") depth += 1;
    if (event.kind === "subshellExit") depth -= 1;
    assert.ok(depth >= 0, "subshellExit before subshellEnter");
  }
  assert.equal(depth, 0, "unbalanced subshell markers");
}

describe("executor-shell core commands and operators", () => {
  it("tokenizes simple commands, chains, and newlines", () => {
    const events = tokenizeShellEvents("echo hi && ls -la || false; pwd\nwhoami");
    assertBalancedSubshells(events);
    assert.deepEqual(commandHeads(events), ["echo", "ls", "false", "pwd", "whoami"]);
    assert.deepEqual(
      events.filter((event) => event.kind === "operator").map((event) => event.operator),
      ["&&", "||", ";", ";"],
    );
  });

  it("wraps pipeline stages (| and |&) and subshells in balanced markers", () => {
    const piped = tokenizeShellEvents("cmd1 | cmd2 |& cmd3");
    assertBalancedSubshells(piped);
    assert.deepEqual(commandHeads(piped), ["cmd1", "cmd2", "cmd3"]);
    assert.equal(piped.filter((event) => event.kind === "subshellEnter").length, 3);
    assert.deepEqual(
      piped.filter((event) => event.kind === "operator").map((event) => event.operator),
      ["|", "|"],
    );

    const subshellEvents = tokenizeShellEvents("(cd work && run_step)");
    assertBalancedSubshells(subshellEvents);
    assert.equal(subshellEvents[0]?.kind, "subshellEnter");
    assert.equal(subshellEvents.at(-1)?.kind, "subshellExit");
    assert.deepEqual(commandHeads(subshellEvents), ["cd", "run_step"]);
  });

  it("marks bare assignments and declaration prefixes accurately", () => {
    const events = tokenizeShellEvents("FOO=1 BAR+=2 node script.mjs\nlocal -r x=3 y");
    assertBalancedSubshells(events);
    const segments = events.filter((event) => event.kind === "segment");
    assert.equal(segments[0]?.tokens[0]?.hasBareAssignmentPrefix, true);
    assert.equal(segments[0]?.tokens[1]?.hasBareAssignmentPrefix, true);
    assert.equal(segments[0]?.tokens[2]?.value, "node");
    assert.equal(isBareToken(segments[0]!.tokens[2]!), true);
    assert.equal(segments[1]?.tokens[0]?.value, "local");
    assert.equal(segments[1]?.tokens[1]?.hasBareAssignmentPrefix, undefined);
    assert.equal(segments[1]?.tokens[2]?.hasBareAssignmentPrefix, true);
    assert.equal(segments[1]?.tokens[3]?.hasBareAssignmentPrefix, undefined);
  });

  it("emits synthetic function declaration segments for shadowed command detection", () => {
    const events = tokenizeShellEvents("node() { inner_cmd; }\nfunction pnpm { other_cmd; }");
    assertBalancedSubshells(events);
    const segments = events.filter((event) => event.kind === "segment");
    assert.deepEqual(
      segments[0]?.tokens.map((token) => token.value),
      ["function", "node"],
    );
    assert.deepEqual(
      segments[2]?.tokens.map((token) => token.value),
      ["function", "pnpm"],
    );
    assert.deepEqual(commandHeads(events), ["function", "inner_cmd", "function", "other_cmd"]);
  });
});

describe("executor-shell nested substitutions and quoting", () => {
  it("extracts nested CmdSubst and ProcSubst from quotes, heredocs, and arithmetic", () => {
    const script = [
      'echo "pre $(from_dbl) <(not_proc)"',
      "cat <<EOF\n$(from_hdoc)\nEOF",
      "cat <<'EOF'\n$(ignored_hdoc)\nEOF",
      "echo $(( '$(from_arith_sq)' + $(from_arith_cs) ))",
      "echo $(( $'\\x24(from_arith_ansic)' ))",
      "echo !(a|$(from_extglob))",
      'out="$\\\n(from_cont_subst)"',
      "x=${V:-<(from_param_proc)}",
      `x="\${V:-'$(from_param_sq)'}"`,
      `x="\${V:-{W:-$'$(from_brace_sq)'}}"`,
    ].join("\n");
    const events = tokenizeShellEvents(script);
    assertBalancedSubshells(events);
    const heads = commandHeads(events);
    for (const expected of [
      "from_dbl",
      "from_hdoc",
      "from_arith_sq",
      "from_arith_cs",
      "from_arith_ansic",
      "from_extglob",
      "from_cont_subst",
      "from_param_proc",
      "from_param_sq",
      "from_brace_sq",
    ]) {
      assert.ok(heads.includes(expected), `missing ${expected} in ${JSON.stringify(heads)}`);
    }
    assert.ok(!heads.includes("not_proc"));
    assert.ok(!heads.includes("ignored_hdoc"));
  });

  it("handles array assignments, case patterns, and test regex clauses", () => {
    const script = [
      "values=([1 < 2]=$(from_arr_val) [$(from_arr_idx)]=z)",
      'arr+=("$(from_arr_append)")',
      "case $(from_case_subj) in ($(from_case_pat)) from_case_body ;; esac",
      "[[ $x =~ (]]|x) && -n $(from_test) ]]",
    ].join("\n");
    const events = tokenizeShellEvents(script);
    assertBalancedSubshells(events);
    const heads = commandHeads(events);
    for (const expected of [
      "from_arr_val",
      "from_arr_idx",
      "from_arr_append",
      "from_case_subj",
      "from_case_pat",
      "from_case_body",
      "from_test",
    ]) {
      assert.ok(heads.includes(expected), `missing ${expected} in ${JSON.stringify(heads)}`);
    }
  });

  it("decodes ANSI-C escapes accurately including NUL truncation and invalid prefixes", () => {
    const events = tokenizeShellEvents(
      `echo "\${v//a/'"'}" $'\\xc3\\xa9' $'left\\0right' $'left\\x00right' $'left\\c@right'tail $'before\\xZafter' $'before\\uZafter' $'before\\UZafter' $'before\\c?' $'before\\c' $'\\c\\\\' $[1+2]`,
    );
    assertBalancedSubshells(events);
    const segment = events.find((event) => event.kind === "segment");
    assert.ok(segment);
    assert.equal(segment.tokens[1]?.quoted, "double");
    assert.equal(segment.tokens[1]?.hadDynamicExpansion, true);
    assert.equal(segment.tokens[2]?.quoted, "single");
    assert.equal(segment.tokens[2]?.value, "é");
    assert.equal(segment.tokens[3]?.value, "left");
    assert.equal(segment.tokens[4]?.value, "left");
    assert.equal(segment.tokens[5]?.value, "lefttail");
    assert.equal(segment.tokens[6]?.value, "before\\xZafter");
    assert.equal(segment.tokens[7]?.value, "before\\uZafter");
    assert.equal(segment.tokens[8]?.value, "before\\UZafter");
    assert.equal(segment.tokens[9]?.value, "before\x7f");
    assert.equal(segment.tokens[10]?.value, "before\\c");
    assert.equal(segment.tokens[11]?.value, "\u001c");
    assert.equal(segment.tokens[12]?.hadDynamicExpansion, true);

    const largeLiteral = "a".repeat(200_000);
    const largeEvents = tokenizeShellEvents(`echo $'${largeLiteral}\\nend'`);
    assertBalancedSubshells(largeEvents);
    const largeSegment = largeEvents.find((event) => event.kind === "segment");
    assert.equal(largeSegment?.tokens[1]?.value, `${largeLiteral}\nend`);
  });

  it("marks named-user, stack, and assignment-colon tilde expansions as dynamic", () => {
    const events = tokenizeShellEvents(
      "echo ~ ~/work ~root ~root/work ~+ ~- ~\\user\nPATH=$X:~root/bin FOO=~bar:/baz run",
    );
    assertBalancedSubshells(events);
    const segments = events.filter((event) => event.kind === "segment");
    const echoTokens = segments[0]!.tokens;
    for (let index = 1; index <= 6; index += 1) {
      assert.equal(echoTokens[index]?.hadDynamicExpansion, true, `expected dynamic at ${index}`);
    }
    assert.equal(echoTokens[7]?.hadDynamicExpansion, false);
    assert.equal(segments[1]?.tokens[0]?.hadDynamicExpansion, true);
    assert.equal(segments[1]?.tokens[1]?.hadDynamicExpansion, true);
  });

  it("handles compound slice arithmetic and omitted C-style loop clauses", () => {
    const events = tokenizeShellEvents(
      'echo "${value:$(offset_probe)+1:1+$(len_probe)}"\nfor ((;;)); do break; done',
    );
    assertBalancedSubshells(events);
    const heads = commandHeads(events);
    for (const expected of ["echo", "offset_probe", "len_probe", "break"]) {
      assert.ok(heads.includes(expected), `missing ${expected} in ${JSON.stringify(heads)}`);
    }
  });
});

describe("executor-shell stdin redirects and syntax errors", () => {
  it("sets stdinRedirect strictly for file descriptor 0 targets", () => {
    const cases: Array<readonly [string, boolean]> = [
      ["cat <in", true],
      ["cat 0<in", true],
      ["cat 00<in", true],
      ["cat 0>/dev/null", true],
      ["cat <<<word", true],
      ["cat <<EOF\nhi\nEOF", true],
      ["cat <<-EOF\n\thi\nEOF", true],
      ["cat <>rw", true],
      ["cat <&-", true],
      ["cat 3<in", false],
      ["cat 2<&1", false],
      ["cat 1<>rw", false],
      ["cat {fd}<in", false],
      ["cat >out", false],
      ["cat >&-", false],
    ];
    for (const [script, expected] of cases) {
      const events = tokenizeShellEvents(script);
      assertBalancedSubshells(events);
      const segment = events.find((event) => event.kind === "segment");
      assert.ok(segment, `missing segment for ${script}`);
      assert.equal(segment.stdinRedirect, expected, `stdinRedirect mismatch for ${script}`);
    }
  });

  it("returns syntaxError cleanly without throwing on invalid input, nested continuation, or bad binary", () => {
    for (const invalidSource of [
      "echo 'unclosed",
      "if then fi",
      "case $x in ) ;; esac",
      'out="$\\\n(echo $HOME)"',
    ]) {
      const events = tokenizeShellEvents(invalidSource);
      assert.ok(
        events.some((event) => event.kind === "syntaxError"),
        `expected syntaxError for ${invalidSource}: ${JSON.stringify(events)}`,
      );
    }
    const missing = tokenizeShellEvents("echo hi", { shfmtBinaryPath: "/nonexistent/shfmt" });
    assert.equal(missing[0]?.kind, "syntaxError");
  });

  it("revalidates cached managed shfmt binary and rejects symlink replacement", () => {
    const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), "repo-kit-shell-cache-")));
    try {
      const workspaceRoot = join(temporaryRoot, "workspace");
      const installDirectory = join(temporaryRoot, "tools");
      const markerPath = join(temporaryRoot, "executed");
      const decoyScriptPath = join(temporaryRoot, "decoy.sh");
      mkdirSync(workspaceRoot, { recursive: true });
      mkdirSync(installDirectory, { recursive: true });
      const specification = resolveToolSpec("shfmt");
      const verifiedSource = ensureTool(specification);
      const cachedBinaryPath = join(installDirectory, specification.binaryName);
      copyFileSync(verifiedSource, cachedBinaryPath);
      chmodSync(cachedBinaryPath, 0o755);

      const firstEvents = tokenizeShellEvents("echo first", {
        installDirectory,
        workspaceRoot,
      });
      assertBalancedSubshells(firstEvents);

      writeFileSync(decoyScriptPath, `#!/bin/sh\necho pwned > "${markerPath}"\n`);
      chmodSync(decoyScriptPath, 0o755);
      unlinkSync(cachedBinaryPath);
      symlinkSync(decoyScriptPath, cachedBinaryPath);

      const secondEvents = tokenizeShellEvents("echo second", {
        installDirectory,
        workspaceRoot,
      });
      assert.equal(secondEvents[0]?.kind, "syntaxError");
      assert.equal(existsSync(markerPath), false);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("emits balanced branchEnter/branchExit events for if/elif/else, while, for, and case", () => {
    const scripts = [
      "if a; then b; elif c; then d; else e; fi",
      "while a; do b; done",
      "for item in 1 2; do b; done",
      "case $item in a) b;; c) d;; esac",
      "false && { echo ok; cd tools; }",
    ];
    const expectedCounts = [5, 2, 1, 2, 1];
    for (let index = 0; index < scripts.length; index += 1) {
      const events = tokenizeShellEvents(scripts[index]!);
      assertBalancedSubshells(events);
      let depth = 0;
      let enters = 0;
      for (const event of events) {
        if (event.kind === "branchEnter") {
          depth += 1;
          enters += 1;
        } else if (event.kind === "branchExit") {
          depth -= 1;
          assert.ok(depth >= 0, `branchExit before branchEnter in ${scripts[index]}`);
        }
      }
      assert.equal(depth, 0, `unbalanced branch markers in ${scripts[index]}`);
      assert.equal(enters, expectedCounts[index], scripts[index]!);
    }
  });

  it("preserves plain PATH expansion metadata through assignment tokenization", () => {
    const safeEvents = tokenizeShellEvents('export PATH="/opt/cargo/bin:$PATH"');
    const safeSegment = safeEvents.find((event) => event.kind === "segment");
    assert.ok(safeSegment);
    assert.equal(safeSegment.tokens[1]?.pathSafeValue, "PATH=/opt/cargo/bin:$PATH");
    assert.equal(safeSegment.tokens[1]?.hasNonPathDynamicExpansion, undefined);

    const unsafeEvents = tokenizeShellEvents('export PATH="$(echo /bin):$PATH"');
    const unsafeSegment = unsafeEvents.find((event) => event.kind === "segment");
    assert.ok(unsafeSegment);
    assert.equal(unsafeSegment.tokens[1]?.hasNonPathDynamicExpansion, true);
  });
});
