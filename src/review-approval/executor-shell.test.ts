import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tokenizeShellEvents, unwrapCommandSegment, type ShellEvent } from "./executor-shell.ts";

const segmentsOf = (events: readonly ShellEvent[]) =>
  events.filter((event) => event.kind === "segment");

describe("tokenizeShellEvents basic tokens, quotes, comments, and operators", () => {
  it("tokenizes operators, line continuations, and preserves literal hash characters", () => {
    const events = tokenizeShellEvents(
      "echo foo#bar \"#keep\" \\\n  '$LITERAL' && cat | grep x || true; done\n",
    );
    const segments = segmentsOf(events);
    assert.deepEqual(
      segments.map((segment) => segment.tokens.map((token) => token.value)),
      [["echo", "foo#bar", "#keep", "$LITERAL"], ["cat"], ["grep", "x"], ["true"], ["done"]],
    );
    assert.equal(segments[0]!.tokens[2]!.quoted, "double");
    assert.equal(segments[0]!.tokens[3]!.quoted, "single");
    assert.equal(segments[0]!.tokens[3]!.hadDynamicExpansion, false);
    assert.deepEqual(
      events.filter((event) => event.kind === "operator").map((event) => event.operator),
      ["&&", "|", "||", ";", "\n"],
    );
  });

  it("strips unquoted comments starting at word boundaries", () => {
    const events = tokenizeShellEvents("echo ok # trailing comment\n# full line\nnode index.js");
    const segments = segmentsOf(events);
    assert.deepEqual(
      segments.map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["echo", "ok"],
        ["node", "index.js"],
      ],
    );
  });

  it("fails closed on syntax errors and process substitutions", () => {
    const invalidInputs = [
      "echo 'unclosed",
      'echo "unclosed',
      "echo trailing\\",
      "echo hi )",
      "(echo hi",
      "diff <(echo a) <(echo b)",
      "tee >(cat)",
      "echo $((1 + 2)",
      "echo hi >",
      "bash -c $'printf hello\\n'",
      "echo \"$(echo $'hi')\"",
    ];
    for (const command of invalidInputs) {
      const events = tokenizeShellEvents(command);
      assert.equal(
        events.some((event) => event.kind === "syntaxError"),
        true,
        `expected syntaxError for: ${command}`,
      );
    }
  });
});

describe("tokenizeShellEvents expansions, subshells, and redirections", () => {
  it("recursively tokenizes unquoted and double-quoted command substitutions", () => {
    const command =
      'out="$(node src/mutable.ts)" && echo `node src/other.ts` "$(echo $((1 + (2 * 3))))"';
    const events = tokenizeShellEvents(command);
    const segments = segmentsOf(events);
    assert.equal(segments[0]!.tokens[0]!.quoted, "double");
    assert.equal(segments[0]!.tokens[0]!.hadDynamicExpansion, true);
    assert.deepEqual(
      segments.map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["out=$(node src/mutable.ts)"],
        ["node", "src/mutable.ts"],
        ["echo", "`node src/other.ts`", "$(echo $((1 + (2 * 3))))"],
        ["node", "src/other.ts"],
        ["echo", "$((1 + (2 * 3)))"],
      ],
    );
    assert.equal(events.filter((event) => event.kind === "subshellEnter").length, 3);
    assert.equal(events.filter((event) => event.kind === "subshellExit").length, 3);
  });

  it("handles arithmetic expansion inside and outside quotes without subshell events", () => {
    const events = tokenizeShellEvents('echo $((1 + (2 * 3))) "$((4 + 5))"');
    const segments = segmentsOf(events);
    assert.equal(
      events.some((event) => event.kind === "subshellEnter"),
      false,
    );
    assert.equal(segments[0]!.tokens[1]!.hadDynamicExpansion, true);
    assert.equal(segments[0]!.tokens[2]!.hadDynamicExpansion, true);
  });

  it("strips redirections, records stdinRedirect, and skips heredoc bodies", () => {
    const command = [
      "echo hi 2>&1 &>> output.log foo2>err.log",
      "cat <<'EOF'",
      "$(node ignored.ts)",
      "EOF",
      "cat <<-END",
      "\tindented body",
      "\tEND",
      'grep x < input.txt && echo ok <<< "inline"',
    ].join("\n");
    const events = tokenizeShellEvents(command);
    assert.equal(
      events.some((event) => event.kind === "syntaxError"),
      false,
    );
    const segments = segmentsOf(events);
    assert.deepEqual(
      segments.map((segment) => [
        segment.tokens.map((token) => token.value),
        segment.stdinRedirect,
      ]),
      [
        [["echo", "hi", "foo2"], false],
        [["cat"], true],
        [["cat"], true],
        [["grep", "x"], true],
        [["echo", "ok"], true],
      ],
    );
  });

  it("discovers command substitutions inside redirection targets and fails on open heredoc", () => {
    const events = tokenizeShellEvents('echo hi > "$(node target.ts)"');
    assert.deepEqual(
      segmentsOf(events).map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["echo", "hi"],
        ["node", "target.ts"],
      ],
    );
    const openHeredoc = tokenizeShellEvents("cat <<EOF\nnever closed");
    assert.equal(
      openHeredoc.some((event) => event.kind === "syntaxError"),
      true,
    );
  });

  it("supports clobber redirection and comments containing apostrophes inside substitutions", () => {
    const clobber = tokenizeShellEvents("printf hello >| /dev/null");
    assert.equal(
      clobber.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(clobber).map((segment) => segment.tokens.map((token) => token.value)),
      [["printf", "hello"]],
    );
    const commented = tokenizeShellEvents("echo $(printf hello # don't parse this\n)");
    assert.equal(
      commented.some((event) => event.kind === "syntaxError"),
      false,
    );
    assert.deepEqual(
      segmentsOf(commented).map((segment) => segment.tokens.map((token) => token.value)),
      [
        ["echo", "$(printf hello # don't parse this\n)"],
        ["printf", "hello"],
      ],
    );
  });
});

describe("unwrapCommandSegment wrappers, assignments, and shell invocations", () => {
  const firstSegmentTokens = (command: string) => {
    const event = tokenizeShellEvents(command).find((item) => item.kind === "segment") as
      (ShellEvent & { kind: "segment" }) | undefined;
    assert.ok(event);
    return event.tokens;
  };

  it("extracts inline, export, and declare -x assignments while skipping non-exported declare", () => {
    const exported = unwrapCommandSegment(firstSegmentTokens('export TOKEN="secret" MODE=strict'));
    assert.deepEqual(exported.environmentAssignments, [
      { name: "TOKEN", value: "secret", hadDynamicExpansion: false },
      { name: "MODE", value: "strict", hadDynamicExpansion: false },
    ]);
    assert.deepEqual(exported.tokens, []);
    const declared = unwrapCommandSegment(firstSegmentTokens("declare -gx FLAG=1"));
    assert.equal(declared.environmentAssignments.length, 1);
    const readonlyDeclaration = unwrapCommandSegment(firstSegmentTokens("declare -r LOCAL=1"));
    assert.equal(readonlyDeclaration.environmentAssignments.length, 0);
  });

  it("unwraps env, command, time, and exec wrappers and rejects env -S", () => {
    const unwrapped = unwrapCommandSegment(
      firstSegmentTokens(
        "OUTER=1 /usr/bin/env -i -u OLD -C packages/api -- INNER=2 command -p time -p exec -l -c -a runner node app.ts",
      ),
    );
    assert.equal(unwrapped.workingDirectoryOverride, "packages/api");
    assert.deepEqual(unwrapped.environmentAssignments, [
      { name: "OUTER", value: "1", hadDynamicExpansion: false },
      { name: "INNER", value: "2", hadDynamicExpansion: false },
    ]);
    assert.deepEqual(
      unwrapped.tokens.map((token) => token.value),
      ["node", "app.ts"],
    );
    assert.equal(unwrapCommandSegment(firstSegmentTokens("command -v node")).isInertLookup, true);
    assert.equal(unwrapCommandSegment(firstSegmentTokens("command -pv sh")).isInertLookup, true);
    assert.equal(unwrapCommandSegment(firstSegmentTokens("command -pV sh")).isInertLookup, true);
    assert.ok(unwrapCommandSegment(firstSegmentTokens('env -S "node -e 1"')).unsupportedReason);
    assert.ok(unwrapCommandSegment(firstSegmentTokens('env -iS "node"')).unsupportedReason);
  });

  it("unwraps shell -c scripts and passes through pnpm.sh invocations", () => {
    const inline = unwrapCommandSegment(
      firstSegmentTokens('bash -euo pipefail -O nullglob --noprofile -c "echo $HOME"'),
    );
    assert.equal(inline.shellInvocation?.shellName, "bash");
    assert.equal(inline.shellInvocation?.inlineCommand, "echo $HOME");
    assert.equal(inline.shellInvocation?.inlineCommandHadDynamicExpansion, true);
    const plusShopt = unwrapCommandSegment(firstSegmentTokens("bash +O extglob -c 'echo ok'"));
    assert.equal(plusShopt.shellInvocation?.inlineCommand, "echo ok");
    const pnpmWrapper = unwrapCommandSegment(
      firstSegmentTokens("bash scripts/pnpm.sh run check:docs"),
    );
    assert.equal(pnpmWrapper.shellInvocation?.scriptFile, "scripts/pnpm.sh");
    assert.deepEqual(
      pnpmWrapper.tokens.map((token) => token.value),
      ["scripts/pnpm.sh", "run", "check:docs"],
    );
  });
});
