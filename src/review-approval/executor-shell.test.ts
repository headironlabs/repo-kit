import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tokenizeShellEvents, unwrapCommandSegment, type ShellEvent } from "./executor-shell.ts";

const segmentsOf = (events: readonly ShellEvent[]) =>
  events.filter((event) => event.kind === "segment");
const firstSegmentTokens = (command: string) => {
  const event = tokenizeShellEvents(command).find((item) => item.kind === "segment");
  assert.ok(event && event.kind === "segment");
  return event.tokens;
};
const hasSyntaxError = (command: string): boolean =>
  tokenizeShellEvents(command).some((event) => event.kind === "syntaxError");

describe("tokenizeShellEvents quotes, operators, comments, and fail-closed syntax", () => {
  it("tokenizes operators including |&, continuations, ANSI-C quoting, and literal hashes", () => {
    const events = tokenizeShellEvents(
      "echo foo#bar \"#keep\" \\\n  '$LITERAL' $'a\\nb\\t\\x41' |& cat && grep x || true; done\n",
    );
    const segments = segmentsOf(events);
    assert.deepEqual(
      segments.map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["echo", "foo#bar", "#keep", "$LITERAL", "a\nb\tA"],
        ["cat"],
        ["grep", "x"],
        ["true"],
        ["done"],
      ],
    );
    assert.equal(segments[0]!.tokens[2]!.quoted, "double");
    assert.equal(segments[0]!.tokens[3]!.quoted, "single");
    assert.equal(segments[0]!.tokens[4]!.quoted, "single");
    assert.equal(segments[0]!.tokens[4]!.hadEscape, true);
    assert.equal(segments[0]!.tokens[4]!.hadDynamicExpansion, false);
    assert.deepEqual(
      events.filter((event) => event.kind === "operator").map((event) => event.operator),
      ["|", "&&", "||", ";", "\n"],
    );
  });

  it("handles trailing dollar inside double quotes and strips boundary comments", () => {
    const events = tokenizeShellEvents('echo "cost $"ok # trailing\n# full\nnode index.js');
    assert.deepEqual(
      segmentsOf(events).map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["echo", "cost $ok"],
        ["node", "index.js"],
      ],
    );
  });

  it("fails closed on malformed syntax, locale quoting, process substitution, and function definitions", () => {
    const invalidInputs = [
      "echo 'unclosed",
      'echo "unclosed',
      "echo $'unclosed",
      'echo $"localized"',
      "echo ${ cmd; }",
      "echo ${UNCLOSED",
      "echo trailing\\",
      "echo hi )",
      "(echo hi",
      "diff <(echo a) <(echo b)",
      "tee >(cat)",
      "echo $((1 + 2)",
      "echo hi >",
      "foo() { echo hi; }",
      "cat <<EOF\nhello\nEOF",
      "cat <<-'EOF'\n\thello\n\tEOF",
      "echo $(cat <<'EOF'\nhello\nEOF\n)",
    ];
    for (const command of invalidInputs) {
      assert.equal(hasSyntaxError(command), true, `expected syntaxError for: ${command}`);
    }
  });
});

describe("tokenizeShellEvents expansions, heredocs, conditionals, and arithmetic", () => {
  it("tokenizes unquoted and double-quoted substitutions and nested arithmetic commands", () => {
    const command =
      'out="$(node src/mutable.ts)" && echo `node src/other.ts` $(( $(printf 1) + (2 * 3) ))';
    const events = tokenizeShellEvents(command);
    assert.equal(
      events.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(events).map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["out=$(node src/mutable.ts)"],
        ["node", "src/mutable.ts"],
        ["echo", "`node src/other.ts`", "$(( $(printf 1) + (2 * 3) ))"],
        ["node", "src/other.ts"],
        ["printf", "1"],
      ],
    );
  });

  it("balances braced parameters and handles [[ ... ]] (including $'\\n') and (( ... ))", () => {
    const braced = tokenizeShellEvents("printf '%s' ${VALUE:-a;b} ${OUTER:-${INNER:-'x}y'}}");
    assert.deepEqual(
      segmentsOf(braced).map((segment) => segment.tokens.map((token) => token.value)),
      [["printf", "%s", "${VALUE:-a;b}", "${OUTER:-${INNER:-'x}y'}}"]],
    );
    const conditional = tokenizeShellEvents(
      "[[ $TEXT == *$'\\n'* && -n \"$(node check.ts)\" ]] && (( count = $(node num.ts) ))",
    );
    assert.equal(
      conditional.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(conditional).map((segment) => segment.tokens.map((token) => token.value)),
      [["[["], ["node", "check.ts"], ["node", "num.ts"]],
    );
    assert.deepEqual(unwrapCommandSegment(firstSegmentTokens("[[ -f a ]]")).tokens, []);
  });

  it("recognizes arithmetic commands after control-flow prefix keywords", () => {
    const events = tokenizeShellEvents(
      "count=1; if (( count > 0 )); then printf yes; fi; while (( $(node cond.ts) )); do echo ok; done",
    );
    assert.equal(
      events.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(events).map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["count=1"],
        ["if"],
        ["then", "printf", "yes"],
        ["fi"],
        ["while"],
        ["node", "cond.ts"],
        ["do", "echo", "ok"],
        ["done"],
      ],
    );
  });

  it("handles here-strings, clobber redirection, stdinRedirect, and comments inside $(...)", () => {
    const command = [
      "echo hi 2>&1 &>> output.log foo2>err.log",
      "printf hi >| /dev/null",
      "echo $(printf ok # don't parse this\n)",
      'grep x < input.txt && echo ok <<< "$(node input.ts)"',
    ].join("\n");
    const events = tokenizeShellEvents(command);
    assert.equal(
      events.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(events).map((segment) => [
        segment.tokens.map((token) => token.value),
        segment.stdinRedirect,
      ]),
      [
        [["echo", "hi", "foo2"], false],
        [["printf", "hi"], false],
        [["echo", "$(printf ok # don't parse this\n)"], false],
        [["printf", "ok"], false],
        [["grep", "x"], true],
        [["echo", "ok"], true],
        [["node", "input.ts"], false],
      ],
    );
  });
});

describe("unwrapCommandSegment wrappers, keywords, assignments, and shell invocations", () => {
  it("extracts inline, export, and declare -x assignments and strips prefix keywords", () => {
    const exported = unwrapCommandSegment(firstSegmentTokens('export TOKEN="secret" MODE=strict'));
    assert.deepEqual(exported.environmentAssignments, [
      { name: "TOKEN", value: "secret", hadDynamicExpansion: false },
      { name: "MODE", value: "strict", hadDynamicExpansion: false },
    ]);
    assert.deepEqual(
      unwrapCommandSegment(firstSegmentTokens("declare -r LOCAL=1")).environmentAssignments,
      [],
    );
    assert.deepEqual(
      unwrapCommandSegment(firstSegmentTokens("if ! env FOO=1 node a.ts")).tokens.map(
        (token) => token.value,
      ),
      ["node", "a.ts"],
    );
    assert.deepEqual(
      unwrapCommandSegment(firstSegmentTokens('\\if i"f" node a.ts')).tokens.map(
        (token) => token.value,
      ),
      ["\\if".slice(1), "if", "node", "a.ts"],
    );
    for (const inert of ["fi", "done", "}", "for x in a b", "select x in a b"]) {
      assert.deepEqual(unwrapCommandSegment(firstSegmentTokens(inert)).tokens, []);
    }
  });

  it("unwraps env, command, time, and exec wrappers and fails closed on unsafe forms", () => {
    const unwrapped = unwrapCommandSegment(
      firstSegmentTokens(
        "OUTER=1 /usr/bin/env -i -u OLD -- INNER=2 command -p time -p exec -la runner node app.ts",
      ),
    );
    assert.equal(unwrapped.workingDirectoryOverride, null);
    assert.equal(unwrapped.environmentAssignments.length, 2);
    assert.deepEqual(
      unwrapped.tokens.map((token) => token.value),
      ["node", "app.ts"],
    );
    assert.equal(unwrapCommandSegment(firstSegmentTokens("command -pv sh")).isInertLookup, true);
    assert.equal(unwrapCommandSegment(firstSegmentTokens("command -pV sh")).isInertLookup, true);
    for (const rejected of [
      'env -S "node -e 1"',
      "env -C packages/api node app.ts",
      "env -iC /tmp node app.ts",
      'env -C "$DIRECTORY" node app.ts',
      "env --chdir=/tmp node app.ts",
      'time -f "%e" node app.ts',
      "case $x in",
      "function foo {",
      'eval "node app.ts"',
      "bash -s",
      'bash --rcfile /dev/null -c "printf hello"',
      'bash --init-file=/dev/null -c "printf hello"',
    ]) {
      assert.ok(unwrapCommandSegment(firstSegmentTokens(rejected)).unsupportedReason, rejected);
    }
  });

  it("unwraps shell flags (-O/+O/-c) and passes through pnpm.sh invocations", () => {
    const inline = unwrapCommandSegment(
      firstSegmentTokens('bash -euo pipefail -O nullglob +O extglob --noprofile -c "echo $HOME"'),
    );
    assert.equal(inline.shellInvocation?.inlineCommand, "echo $HOME");
    assert.equal(inline.shellInvocation?.inlineCommandHadDynamicExpansion, true);
    const pnpmWrapper = unwrapCommandSegment(
      firstSegmentTokens("bash scripts/pnpm.sh run check:docs"),
    );
    assert.deepEqual(
      pnpmWrapper.tokens.map((token) => token.value),
      ["scripts/pnpm.sh", "run", "check:docs"],
    );
  });
});
