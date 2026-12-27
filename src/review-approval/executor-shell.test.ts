import assert from "node:assert/strict";
import { describe, it } from "node:test";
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

    const sub = tokenizeShellEvents("(cd work && run_step)");
    assertBalancedSubshells(sub);
    assert.equal(sub[0]?.kind, "subshellEnter");
    assert.equal(sub.at(-1)?.kind, "subshellExit");
    assert.deepEqual(commandHeads(sub), ["cd", "run_step"]);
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

  it("handles parameter replacements, ANSI-C escapes, and legacy bracket arithmetic", () => {
    const events = tokenizeShellEvents(
      `echo "\${v//a/'"'}" $'\\xc3\\xa9' $'left\\0right' $'left\\x00right' $'left\\c@right'tail $[1+2]`,
    );
    assertBalancedSubshells(events);
    const seg = events.find((event) => event.kind === "segment");
    assert.ok(seg);
    assert.equal(seg.tokens[1]?.quoted, "double");
    assert.equal(seg.tokens[1]?.hadDynamicExpansion, true);
    assert.equal(seg.tokens[2]?.quoted, "single");
    assert.equal(seg.tokens[2]?.value, "é");
    assert.equal(seg.tokens[3]?.value, "left");
    assert.equal(seg.tokens[4]?.value, "left");
    assert.equal(seg.tokens[5]?.value, "lefttail");
    assert.equal(seg.tokens[6]?.hadDynamicExpansion, true);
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

  it("returns syntaxError cleanly without throwing on invalid input or bad binary", () => {
    for (const bad of ["echo 'unclosed", "if then fi", "case $x in ) ;; esac"]) {
      const events = tokenizeShellEvents(bad);
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, "syntaxError");
      assert.ok(events[0].message.length > 0 && events[0].message.length <= 203);
    }
    const missing = tokenizeShellEvents("echo hi", { shfmtBinaryPath: "/nonexistent/shfmt" });
    assert.equal(missing[0]?.kind, "syntaxError");
  });
});
