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
      if (isBareToken(token) && CONTROL_FLOW_PREFIX_KEYWORDS.has(token.value)) index += 1;
      else if (token.hasBareAssignmentPrefix) index += 1;
      else {
        heads.push(token.value);
        break;
      }
    }
  }
  return heads;
}

const hasSyntaxError = (events: readonly ShellEvent[]): boolean =>
  events.some((event) => event.kind === "syntaxError");

const segmentTokens = (events: readonly ShellEvent[]): string[][] =>
  events
    .filter((event): event is Extract<ShellEvent, { kind: "segment" }> => event.kind === "segment")
    .map((event) => event.tokens.map((token) => token.value));

describe("conditional blocks, expansions, and arithmetic fallback", () => {
  it("parses [[ ... ]] after prefix keywords and skips comments inside the block", () => {
    const events = tokenizeShellEvents(
      'if [[ -n "value" # inline comment\n && -n "$(printf ok)" ]]; then echo done; fi',
    );
    assert.equal(hasSyntaxError(events), false);
    assert.deepEqual(commandHeads(events), ["[[", "printf", "echo", "fi"]);
  });

  it("handles literal braces in parameter expansion and keeps double-quoted single quotes sound", () => {
    const literalBrace = tokenizeShellEvents("echo ${VALUE:-a{b} && printf ok");
    assert.equal(hasSyntaxError(literalBrace), false);
    assert.deepEqual(commandHeads(literalBrace), ["echo", "printf"]);

    const doubleQuotedSingle = tokenizeShellEvents("echo \"${VALUE:-'$(printf inner)'}\"");
    assert.equal(hasSyntaxError(doubleQuotedSingle), false);
    assert.deepEqual(commandHeads(doubleQuotedSingle), ["echo", "printf"]);

    const doubleQuotedAnsi = tokenizeShellEvents("echo \"${VALUE:-$'$(printf ansi)'}\"");
    assert.equal(hasSyntaxError(doubleQuotedAnsi), false);
    assert.deepEqual(commandHeads(doubleQuotedAnsi), ["echo", "printf"]);

    const nestedDoubleQuoted = tokenizeShellEvents(
      "echo \"${VALUE:-${OTHER:-$'$(printf nested)'}}\"",
    );
    assert.equal(hasSyntaxError(nestedDoubleQuoted), false);
    assert.deepEqual(commandHeads(nestedDoubleQuoted), ["echo", "printf"]);
  });

  it("falls back from (( and $(( to subshell and command substitution when not arithmetic", () => {
    const doubleSubshell = tokenizeShellEvents("((printf a); (node script.ts))");
    assert.equal(hasSyntaxError(doubleSubshell), false);
    assert.deepEqual(commandHeads(doubleSubshell), ["printf", "node"]);

    const nestedCommand = tokenizeShellEvents("echo $((printf a); (node script.ts))");
    assert.equal(hasSyntaxError(nestedCommand), false);
    assert.deepEqual(commandHeads(nestedCommand), ["echo", "printf", "node"]);

    const realArithmetic = tokenizeShellEvents("if (( 1 < (2 + 3) )); then echo yes; fi");
    assert.equal(hasSyntaxError(realArithmetic), false);
    assert.deepEqual(commandHeads(realArithmetic), ["echo", "fi"]);
  });
});

describe("redirections, process substitution, and ANSI-C quoting", () => {
  it("skips line continuations before redirection targets and supports named descriptors", () => {
    const continued = tokenizeShellEvents("printf ok > \\\n /dev/null");
    assert.equal(hasSyntaxError(continued), false);
    assert.deepEqual(commandHeads(continued), ["printf"]);

    const namedDescriptor = tokenizeShellEvents("echo ok {stream}>/dev/null");
    assert.equal(hasSyntaxError(namedDescriptor), false);
    assert.deepEqual(segmentTokens(namedDescriptor), [["echo", "ok"]]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("cat > \\\n # missing")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("cat > \\\n")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("cat > # missing")), true);
  });

  it("supports unquoted process substitution and here-strings while keeping heredocs fail-closed", () => {
    const piped = tokenizeShellEvents(
      'while read -r line; do echo "$line"; done < <(git ls-files -z)',
    );
    assert.equal(hasSyntaxError(piped), false);
    assert.equal(
      piped.some((event) => event.kind === "segment" && event.stdinRedirect),
      true,
    );
    assert.deepEqual(commandHeads(piped), ["read", "echo", "done", "git"]);

    const concatenated = tokenizeShellEvents("echo 2<(printf hi)");
    assert.equal(hasSyntaxError(concatenated), false);
    assert.deepEqual(segmentTokens(concatenated)[0], ["echo", "2<(printf hi)"]);
    assert.deepEqual(commandHeads(concatenated), ["echo", "printf"]);

    const quoted = tokenizeShellEvents('echo "${VALUE:-<(phantom_cmd)}"');
    assert.equal(hasSyntaxError(quoted), false);
    assert.deepEqual(commandHeads(quoted), ["echo"]);

    const hereString = tokenizeShellEvents('cat <<< "$(printf hello)"');
    assert.equal(hasSyntaxError(hereString), false);
    assert.deepEqual(commandHeads(hereString), ["cat", "printf"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("cat <<EOF\nhello\nEOF")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("cat <<-EOF\nhello\nEOF")), true);
  });

  it("decodes ANSI-C escapes, truncates at NUL, maps |& to |, and rejects locale quoting", () => {
    const ansi = tokenizeShellEvents("printf $'a\\nb\\x41' |& cat");
    assert.equal(hasSyntaxError(ansi), false);
    assert.deepEqual(segmentTokens(ansi), [["printf", "a\nbA"], ["cat"]]);
    assert.equal(
      ansi.some((event) => event.kind === "operator" && event.operator === "|"),
      true,
    );
    const truncated = tokenizeShellEvents("printf $'a\\0b' $'a\\x00b'c $'a\\u0000b' $'a\\c@b'");
    assert.equal(hasSyntaxError(truncated), false);
    assert.deepEqual(segmentTokens(truncated), [["printf", "a", "ac", "a", "a"]]);
    assert.equal(hasSyntaxError(tokenizeShellEvents('echo $"hello"')), true);
  });
});

describe("arrays, functions, case statements, and semicolon-less loops", () => {
  it("merges valid array assignments and rejects unexpected adjacent parentheses", () => {
    const arrayEvents = tokenizeShellEvents(
      'values=(one "two;three" # comment\n $(printf four))\nvalues+=(five)\nlocal -a items=(six)\necho ok',
    );
    assert.equal(hasSyntaxError(arrayEvents), false);
    assert.deepEqual(commandHeads(arrayEvents), ["printf", "local", "echo"]);

    const prefixed = tokenizeShellEvents('FIRST="1" values=(a b) echo done');
    assert.equal(hasSyntaxError(prefixed), false);
    assert.deepEqual(commandHeads(prefixed), ["echo"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("echo values=(1 2)")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("foo(bar)")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("values=(a; b)")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("values=(a)extra")), true);
  });

  it("normalizes POSIX and bash function headers before compound commands", () => {
    const posix = tokenizeShellEvents("helper() { echo ok; }");
    assert.equal(hasSyntaxError(posix), false);
    assert.deepEqual(segmentTokens(posix)[0], ["function", "helper", "{", "echo", "ok"]);
    assert.deepEqual(commandHeads(posix), ["function", "}"]);

    const bash = tokenizeShellEvents("function helper() { echo ok; }");
    assert.equal(hasSyntaxError(bash), false);
    assert.deepEqual(segmentTokens(bash)[0], ["function", "helper", "{", "echo", "ok"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("helper() echo ok")), true);
  });

  it("parses case statements and semicolon-less for/select loops", () => {
    const caseEvents = tokenizeShellEvents(
      [
        'case "$target" in',
        "  (alpha | beta) echo first ;&",
        "  $(printf gamma)) echo second ;;&",
        "  *) echo fallback ;;",
        "esac",
      ].join("\n"),
    );
    assert.equal(hasSyntaxError(caseEvents), false);
    assert.deepEqual(commandHeads(caseEvents), ["case", "echo", "printf", "echo", "echo", "esac"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("echo 1 ;;")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("esac")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("case $x in a) echo 1")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("case $x in a | ) echo 1 ;; esac")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("case $x in <) echo 1 ;; esac")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("case $x in >) echo 1 ;; esac")), true);

    const forBare = tokenizeShellEvents('for item do echo "$item"; done');
    assert.equal(hasSyntaxError(forBare), false);
    assert.deepEqual(commandHeads(forBare), ["for", "echo", "done"]);

    const forArithmetic = tokenizeShellEvents('for (( i=0; i<1; i++ )) do echo "$i"; done');
    assert.equal(hasSyntaxError(forArithmetic), false);
    assert.deepEqual(commandHeads(forArithmetic), ["for", "echo", "done"]);

    const forMultiline = tokenizeShellEvents('for item\nin a b\ndo echo "$item"\ndone');
    assert.equal(hasSyntaxError(forMultiline), false);
    assert.deepEqual(commandHeads(forMultiline), ["for", "echo", "done"]);
  });
});

describe("Round 3 contract regressions", () => {
  it("handles headers, continuations, subscripts, and descriptor-scoped stdin", () => {
    const spacedFn = tokenizeShellEvents("helper () { printf ok; }");
    assert.equal(hasSyntaxError(spacedFn), false);
    assert.deepEqual(segmentTokens(spacedFn)[0], ["function", "helper", "{", "printf", "ok"]);

    const multilineFn = tokenizeShellEvents("helper()\n{\n  printf ok\n}");
    assert.equal(hasSyntaxError(multilineFn), false);
    assert.deepEqual(segmentTokens(multilineFn)[0], ["function", "helper", "{"]);
    assert.deepEqual(commandHeads(multilineFn), ["function", "printf", "}"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("function helper echo ok")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("()")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("echo (hi)")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("[[ ]]")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("[[ -n a; -n b ]]")), true);

    const contCase = tokenizeShellEvents("case a i\\\nn a) printf ok ;; esac");
    assert.equal(hasSyntaxError(contCase), false);
    assert.deepEqual(commandHeads(contCase), ["case", "printf", "esac"]);

    const contCmdSub = tokenizeShellEvents('echo "$\\\n(printf evil)"');
    assert.equal(hasSyntaxError(contCmdSub), false);
    assert.deepEqual(commandHeads(contCmdSub), ["echo", "printf"]);

    assert.equal(hasSyntaxError(tokenizeShellEvents("$'\\c' \"$(printf evil)\" # '")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("cat <\\\n<EOF\nhi\nEOF")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("values=(a)\\\nextra")), true);

    const subscript = tokenizeShellEvents('values[0]=one; values[0 + 1]+=two; printf "%s" ok');
    assert.equal(hasSyntaxError(subscript), false);
    assert.deepEqual(commandHeads(subscript), ["printf"]);
    assert.equal(hasSyntaxError(tokenizeShellEvents("a[0=1")), true);
    assert.equal(hasSyntaxError(tokenizeShellEvents("values[0]=(1 2)")), true);

    const fd3 = tokenizeShellEvents("read -r value 3</dev/null");
    assert.equal(
      fd3.some((event) => event.kind === "segment" && event.stdinRedirect),
      false,
    );
    const fd0 = tokenizeShellEvents("read -r value 00</dev/null");
    assert.equal(
      fd0.some((event) => event.kind === "segment" && event.stdinRedirect),
      true,
    );
    const spaced = tokenizeShellEvents("read -r value 3 </dev/null");
    assert.equal(
      spaced.some((event) => event.kind === "segment" && event.stdinRedirect),
      true,
    );
    const fd2Dup = tokenizeShellEvents("echo hi 2<&1");
    assert.equal(
      fd2Dup.some((event) => event.kind === "segment" && event.stdinRedirect),
      false,
    );
    assert.equal(hasSyntaxError(tokenizeShellEvents("declare +x values=(a b)")), false);
  });
});
