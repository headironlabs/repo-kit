import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  scanArrayInitializer,
  scanBalancedSpan,
  scanConditionalBlock,
  scanWord,
  skipContinuations,
  skipTrivia,
  type ParsedShellEvents,
  type ShellEvent,
} from "./executor-shell-spans.ts";

function stubParseEvents(source: string, start: number, stopAtParen: boolean): ParsedShellEvents {
  let depth = 0;
  let index = start;
  while (index < source.length) {
    const character = source[index]!;
    if (character === "(") depth += 1;
    else if (character === ")") {
      if (stopAtParen && depth === 0) break;
      if (depth > 0) depth -= 1;
    }
    index += 1;
  }
  const body = source.slice(start, index).trim();
  const events: ShellEvent[] = body
    ? [
        {
          kind: "segment",
          tokens: [{ value: body, quoted: "none", hadDynamicExpansion: false, hadEscape: false }],
          stdinRedirect: false,
        },
      ]
    : [];
  return {
    events,
    endIndex: index,
    closedByParen: stopAtParen && source[index] === ")",
    error: null,
  };
}

const subshellBodies = (subshells: readonly (readonly ShellEvent[])[]): string[] =>
  subshells.flatMap((events) =>
    events
      .filter(
        (event): event is Extract<ShellEvent, { kind: "segment" }> => event.kind === "segment",
      )
      .map((event) => event.tokens.map((token) => token.value).join(" ")),
  );

describe("skipContinuations and skipTrivia", () => {
  it("skips LF and CRLF line continuations without swallowing literal CR", () => {
    assert.equal(skipContinuations("a\\\nb", 1), 3);
    assert.equal(skipContinuations("a\\\r\nb", 1), 4);
    assert.equal(skipContinuations("\\\n\\\r\nvalue", 0), 5);
    assert.equal(skipContinuations("\\\rvalue", 0), 0);
    assert.equal(skipTrivia(" \\\n\t\\\r\n# note\nnext", 0, true), 14);
  });
});

describe("ANSI-C quoting via scanWord", () => {
  it("decodes basic escapes, UTF-8 byte sequences, octal, unicode, and literal CR", () => {
    assert.equal(scanWord("$'a\\nb\\tc\\r\\''", 0, stubParseEvents).value, "a\nb\tc\r'");
    assert.equal(scanWord("$'\\xc3\\xa9'", 0, stubParseEvents).value, "é");
    assert.equal(scanWord("$'caf\\xc3\\xa9!'", 0, stubParseEvents).value, "café!");
    assert.equal(scanWord("$'\\303\\251'", 0, stubParseEvents).value, "é");
    assert.equal(scanWord("$'\\u00e9'", 0, stubParseEvents).value, "é");
    assert.equal(scanWord("$'\\U0001F600'", 0, stubParseEvents).value, "😀");
    assert.equal(scanWord("$'😀'", 0, stubParseEvents).value, "😀");
    assert.equal(scanWord("$'a\rb'", 0, stubParseEvents).value, "a\rb");
    assert.equal(scanWord("$'\\xff'", 0, stubParseEvents).value, "\uFFFD");
    assert.equal(scanWord("$'\\ufeffhello'", 0, stubParseEvents).value, "\ufeffhello");
    assert.equal(scanWord("$'\\xef\\xbb\\xbfhello'", 0, stubParseEvents).value, "\ufeffhello");
    assert.equal(scanWord("$'\\cA'", 0, stubParseEvents).value, "\x01");
    assert.equal(scanWord("$'\\c?'", 0, stubParseEvents).value, "\x7f");
  });

  it("truncates at first NUL byte across hex, octal, unicode, and control escapes", () => {
    assert.equal(scanWord("$'ab\\x00cd'", 0, stubParseEvents).value, "ab");
    assert.equal(scanWord("$'ab\\000cd'", 0, stubParseEvents).value, "ab");
    assert.equal(scanWord("$'ab\\400cd'", 0, stubParseEvents).value, "ab");
    assert.equal(scanWord("$'ab\\u0000cd'", 0, stubParseEvents).value, "ab");
    assert.equal(scanWord("$'ab\\c@cd'", 0, stubParseEvents).value, "ab");
  });

  it("rejects quote-desync \\c, invalid escapes, and unclosed ANSI-C strings", () => {
    assert.match(scanWord("$'\\c\\\\'", 0, stubParseEvents).error ?? "", /Invalid ANSI-C escape/);
    assert.match(scanWord("$'\\c'", 0, stubParseEvents).error ?? "", /Invalid ANSI-C escape/);
    assert.match(scanWord("$'\\x'", 0, stubParseEvents).error ?? "", /Invalid ANSI-C escape/);
    assert.match(scanWord("$'\\u'", 0, stubParseEvents).error ?? "", /Invalid ANSI-C escape/);
    assert.match(
      scanWord("$'\\U00110000'", 0, stubParseEvents).error ?? "",
      /Invalid ANSI-C escape/,
    );
    assert.match(
      scanWord("$'unclosed", 0, stubParseEvents).error ?? "",
      /Unclosed ANSI-C quoted string/,
    );
  });
});

describe("scanBalancedSpan", () => {
  it("handles literal braces and rejects command-style brace expansions", () => {
    const literalBrace = scanBalancedSpan("${VALUE:-a{b}", 0, "brace", false, stubParseEvents, 2);
    assert.equal(literalBrace?.error, null);
    assert.equal(literalBrace?.raw, "${VALUE:-a{b}");

    const continued = scanBalancedSpan("${\\\n cmd; }", 0, "brace", false, stubParseEvents, 2);
    assert.match(continued?.error ?? "", /command-style/);

    const continuedCrlf = scanBalancedSpan(
      "${\\\r\n cmd; }",
      0,
      "brace",
      false,
      stubParseEvents,
      2,
    );
    assert.match(continuedCrlf?.error ?? "", /command-style/);

    const piped = scanBalancedSpan("${| cmd; }", 0, "brace", false, stubParseEvents, 2);
    assert.match(piped?.error ?? "", /command-style/);
  });

  it("scans expansions inside plain single quotes in arithmetic mode while keeping $'...' opaque", () => {
    const arithmeticCommand = scanBalancedSpan(
      "(( a = '$(printf 1)' ))",
      0,
      "arithmetic",
      false,
      stubParseEvents,
      2,
    );
    assert.equal(arithmeticCommand?.error, null);
    assert.deepEqual(subshellBodies(arithmeticCommand?.subshells ?? []), ["printf 1"]);

    const arithmeticExpansion = scanBalancedSpan(
      "$(( '$(printf 1)' ))",
      0,
      "arithmetic",
      false,
      stubParseEvents,
      3,
    );
    assert.equal(arithmeticExpansion?.error, null);
    assert.deepEqual(subshellBodies(arithmeticExpansion?.subshells ?? []), ["printf 1"]);

    const arithmeticAnsi = scanBalancedSpan(
      "$(( $'$(printf 1)' ))",
      0,
      "arithmetic",
      false,
      stubParseEvents,
      3,
    );
    assert.equal(arithmeticAnsi?.error, null);
    assert.deepEqual(subshellBodies(arithmeticAnsi?.subshells ?? []), []);

    const braceSingle = scanBalancedSpan(
      "${VALUE:-'$(printf 1)'}",
      0,
      "brace",
      false,
      stubParseEvents,
      2,
    );
    assert.equal(braceSingle?.error, null);
    assert.deepEqual(subshellBodies(braceSingle?.subshells ?? []), []);

    const doubleBraceSingle = scanBalancedSpan(
      "${VALUE:-'$(printf 1)'}",
      0,
      "brace",
      true,
      stubParseEvents,
      2,
    );
    assert.equal(doubleBraceSingle?.error, null);
    assert.deepEqual(subshellBodies(doubleBraceSingle?.subshells ?? []), ["printf 1"]);

    const quotedPattern = scanWord('"${value#\'"\'}"', 0, stubParseEvents);
    assert.equal(quotedPattern.error, null);
    assert.deepEqual(subshellBodies(quotedPattern.subshells), []);

    const quotedPatternCommand = scanWord("\"${value#'$(printf 1)'}\"", 0, stubParseEvents);
    assert.equal(quotedPatternCommand.error, null);
    assert.deepEqual(subshellBodies(quotedPatternCommand.subshells), []);

    const replaceQuote = scanWord('"${v//a/\'"\'}"', 0, stubParseEvents);
    assert.equal(replaceQuote.error, null);
    assert.deepEqual(subshellBodies(replaceQuote.subshells), []);

    const replaceLiteral = scanWord("\"${v/a/'$(printf literal)'}\"", 0, stubParseEvents);
    assert.equal(replaceLiteral.error, null);
    assert.deepEqual(subshellBodies(replaceLiteral.subshells), []);

    const replacePatternAndBody = scanWord("\"${value//'/'/'$(printf 1)'}\"", 0, stubParseEvents);
    assert.equal(replacePatternAndBody.error, null);
    assert.deepEqual(subshellBodies(replacePatternAndBody.subshells), []);

    const subscriptedPattern = scanWord('"${arr[$(printf 0)]#\'"\'}"', 0, stubParseEvents);
    assert.equal(subscriptedPattern.error, null);
    assert.deepEqual(subshellBodies(subscriptedPattern.subshells), ["printf 0"]);
  });

  it("returns null for non-arithmetic double-parenthesis subshell fallback", () => {
    const fallback = scanBalancedSpan(
      "((cmd1); (cmd2))",
      0,
      "arithmetic",
      false,
      stubParseEvents,
      2,
    );
    assert.equal(fallback, null);
  });
});

describe("scanWord assignments, continuations, and quoting", () => {
  it("tracks subscripted assignments and reports malformed subscripts", () => {
    const simple = scanWord("values[0]=one", 0, stubParseEvents, true);
    assert.equal(simple.error, null);
    assert.equal(simple.hasBareAssignmentPrefix, true);

    const append = scanWord("values[0]+=one", 0, stubParseEvents, true);
    assert.equal(append.error, null);
    assert.equal(append.hasBareAssignmentPrefix, true);

    const nested = scanWord("a[b[0]]=1", 0, stubParseEvents, true);
    assert.equal(nested.error, null);
    assert.equal(nested.hasBareAssignmentPrefix, true);

    const spaced = scanWord("a[0 + 1]=1", 0, stubParseEvents, true);
    assert.equal(spaced.error, null);
    assert.equal(spaced.hasBareAssignmentPrefix, true);

    const unclosed = scanWord("a[0=1", 0, stubParseEvents, true);
    assert.match(unclosed.error ?? "", /Unclosed array subscript/);

    const empty = scanWord("a[]=1", 0, stubParseEvents, true);
    assert.equal(empty.error, null);
    assert.equal(empty.hasBareAssignmentPrefix, false);
  });

  it("detects continued command substitutions and preserves literal CR inside quotes", () => {
    const continuedLf = scanWord('"$\\\n(printf evil)"', 0, stubParseEvents);
    assert.equal(continuedLf.error, null);
    assert.equal(continuedLf.hadDynamicExpansion, true);
    assert.deepEqual(subshellBodies(continuedLf.subshells), ["printf evil"]);

    const continuedCrlf = scanWord('"$\\\r\n(printf evil)"', 0, stubParseEvents);
    assert.equal(continuedCrlf.error, null);
    assert.equal(continuedCrlf.hadDynamicExpansion, true);
    assert.deepEqual(subshellBodies(continuedCrlf.subshells), ["printf evil"]);

    assert.equal(scanWord("'a\rb'", 0, stubParseEvents).value, "a\rb");
    assert.equal(scanWord('"a\rb"', 0, stubParseEvents).value, "a\rb");
    assert.equal(scanWord("hel\\\r\nlo", 0, stubParseEvents).value, "hello");
    assert.equal(scanWord('"hel\\\r\nlo"', 0, stubParseEvents).value, "hello");
    assert.equal(scanWord("hel\\\rlo", 0, stubParseEvents).value, "hel\rlo");
    assert.match(scanWord("$[1 + 2]", 0, stubParseEvents).error ?? "", /Legacy arithmetic/);
    assert.match(scanWord('"$[1 + 2]"', 0, stubParseEvents).error ?? "", /Legacy arithmetic/);
    assert.match(scanWord("$\\\n[1 + 2]", 0, stubParseEvents).error ?? "", /Legacy arithmetic/);
    const backtickContinuation = scanWord("`echo hel\\\r\nlo`", 0, stubParseEvents);
    assert.equal(backtickContinuation.error, null);
    assert.deepEqual(subshellBodies(backtickContinuation.subshells), ["echo hello"]);
  });
});

describe("scanArrayInitializer and scanConditionalBlock", () => {
  it("supports comments and ANSI-C newlines while rejecting malformed arrays", () => {
    const valid = scanArrayInitializer("(a # comment\n $'\\n' b)", 0, stubParseEvents);
    assert.equal(valid.error, null);
    assert.equal(valid.hadDynamicExpansion, false);

    const indexed = scanArrayInitializer(
      "([1 < 2]=hello [$(printf 0)]=world [a[0]]+=tail [3]=)",
      0,
      stubParseEvents,
    );
    assert.equal(indexed.error, null);
    assert.equal(indexed.hadDynamicExpansion, true);
    assert.deepEqual(subshellBodies(indexed.subshells), ["printf 0"]);

    const indexedEmpty = scanArrayInitializer("([]=hello)", 0, stubParseEvents);
    assert.match(indexedEmpty.error ?? "", /Empty array subscript/);

    const indexedUnclosed = scanArrayInitializer("([1 < 2=hello)", 0, stubParseEvents);
    assert.match(indexedUnclosed.error ?? "", /Unclosed array subscript/);

    const trailingLf = scanArrayInitializer("(a)\\\nextra", 0, stubParseEvents);
    assert.match(trailingLf.error ?? "", /Unexpected trailing character/);

    const trailingCrlf = scanArrayInitializer("(a)\\\r\nextra", 0, stubParseEvents);
    assert.match(trailingCrlf.error ?? "", /Unexpected trailing character/);
  });

  it("validates conditional blocks, skips comments, and rejects empty or semicolon bodies", () => {
    const valid = scanConditionalBlock(
      ' -n "value" # note\n && -n "$(printf ok)" ]]',
      0,
      stubParseEvents,
    );
    assert.equal(valid.error, null);
    assert.deepEqual(subshellBodies(valid.subshells), ["printf ok"]);

    const empty = scanConditionalBlock(" # comment\n ]]", 0, stubParseEvents);
    assert.match(empty.error ?? "", /Empty \[\[ conditional expression/);

    const semicolon = scanConditionalBlock(" -n a; -n b ]]", 0, stubParseEvents);
    assert.match(semicolon.error ?? "", /Unexpected ';'/);
  });
});
