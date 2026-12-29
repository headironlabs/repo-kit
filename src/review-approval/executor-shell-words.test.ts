import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ASSIGNMENT_WORD_FLAGS,
  PLAIN_WORD_FLAGS,
  asString,
  bareToken,
  collectContinuationSubstitutions,
  collectNodes,
  decodeAnsiC,
  isRecord,
  literalValue,
  recordSyntaxError,
  sanitizeErrorMessage,
  walkWordParts,
  type SyntaxNode,
  type WalkContext,
  type WordAccumulator,
  type WordFlags,
  type WordWalkCallbacks,
} from "./executor-shell-words.ts";

function createTestContext(): WalkContext {
  return { events: [], binaryPath: "/test/shfmt", depth: 0 };
}

function createCallbacks(recorded: string[]): WordWalkCallbacks {
  return {
    parseEmbedded: (text, allowProcess) => {
      recorded.push(`embedded:${allowProcess ? "process" : "command"}:${text}`);
    },
    walkSubshell: (statements) => {
      recorded.push(`subshell:${statements.length}`);
    },
    walkExpression: (_node, _context, kind) => {
      recorded.push(`expression:${kind}`);
    },
  };
}

function scanParts(parts: readonly SyntaxNode[], flags: WordFlags = PLAIN_WORD_FLAGS) {
  const context = createTestContext();
  const recorded: string[] = [];
  const accumulator: WordAccumulator = {
    value: "",
    pathSafeValue: "",
    hadDynamicExpansion: false,
    hadNonGlobDynamicExpansion: false,
    hasNonPathDynamicExpansion: false,
    hadEscape: false,
  };
  walkWordParts(parts, context, flags, createCallbacks(recorded), accumulator);
  return { accumulator, context, recorded };
}

describe("decodeAnsiC", () => {
  it("decodes control escapes including backslash and DEL while preserving trailing \\c", () => {
    assert.equal(decodeAnsiC("\\c\\\\"), "\u001c");
    assert.equal(decodeAnsiC("\\c\\\\x"), "\u001cx");
    assert.equal(decodeAnsiC("\\c\\\\\\\\"), "\u001c\\");
    assert.equal(decodeAnsiC("\\c?"), "\u007f");
    assert.equal(decodeAnsiC("\\cA"), "\u0001");
    assert.equal(decodeAnsiC("tail\\c"), "tail\\c");
    assert.equal(decodeAnsiC("\\\\c\\\\"), "\\c\\");
  });

  it("preserves invalid hex/unicode escapes and decodes UTF-8 byte sequences", () => {
    assert.equal(decodeAnsiC("\\xZ\\uZ\\UZ"), "\\xZ\\uZ\\UZ");
    assert.equal(decodeAnsiC("\\x"), "\\x");
    assert.equal(decodeAnsiC("\\u"), "\\u");
    assert.equal(decodeAnsiC("\\U"), "\\U");
    assert.equal(decodeAnsiC("\\xc3\\xa9"), "é");
    assert.equal(decodeAnsiC("\\101\\u00e9\\U0001f600\\U00110000"), "Aé\u{1f600}\uFFFD");
    assert.equal(decodeAnsiC("\\n\\t\\r\\'\\\"\\?\\\\"), "\n\t\r'\"?\\");
  });

  it("preserves leading BOM, truncates on NUL, and handles 200,000-byte input", () => {
    assert.equal(decodeAnsiC("\ufeffok"), "\ufeffok");
    assert.equal(decodeAnsiC("\\uFEFFok"), "\ufeffok");
    assert.equal(decodeAnsiC("keep\\0drop"), "keep");
    assert.equal(decodeAnsiC("keep\\x00drop"), "keep");
    const largeInput = "a".repeat(200_000);
    assert.equal(decodeAnsiC(`${largeInput}\\nend`), `${largeInput}\nend`);
  });
});

describe("walkWordParts tilde and literal scanning", () => {
  it("flags tilde prefixes and assignment-colon tildes while keeping escaped/quoted forms literal", () => {
    const dynamicCases = ["~", "~/work", "~root", "~root/work", "~+", "~-", "~1", "~+1", "~-1"];
    for (const sample of dynamicCases) {
      const outcome = scanParts([{ Type: "Lit", Value: sample }]);
      assert.equal(outcome.accumulator.hadDynamicExpansion, true, `expected dynamic: ${sample}`);
    }

    const assignmentColon = scanParts(
      [
        { Type: "ParamExp", Param: { Value: "X" } },
        { Type: "Lit", Value: ":~root/bin" },
      ],
      ASSIGNMENT_WORD_FLAGS,
    );
    assert.equal(assignmentColon.accumulator.hadDynamicExpansion, true);

    const assignmentStart = scanParts([{ Type: "Lit", Value: "~bar:/baz" }], ASSIGNMENT_WORD_FLAGS);
    assert.equal(assignmentStart.accumulator.hadDynamicExpansion, true);

    const assignmentAfterLiteral = scanParts(
      [{ Type: "Lit", Value: "prefix:~root/bin" }],
      ASSIGNMENT_WORD_FLAGS,
    );
    assert.equal(assignmentAfterLiteral.accumulator.hadDynamicExpansion, true);

    const escapedTilde = scanParts([{ Type: "Lit", Value: "~\\user" }]);
    assert.equal(escapedTilde.accumulator.hadDynamicExpansion, false);
    assert.equal(escapedTilde.accumulator.value, "~user");
    assert.equal(escapedTilde.accumulator.hadEscape, true);

    const quotedTilde = scanParts([
      { Type: "DblQuoted", Parts: [{ Type: "Lit", Value: "~root" }] },
    ]);
    assert.equal(quotedTilde.accumulator.hadDynamicExpansion, false);
    assert.equal(quotedTilde.accumulator.value, "~root");
  });

  it("walks nested parts, decodes ANSI-C single quotes, and reports unsupported part types", () => {
    const ansiPart = scanParts([{ Type: "SglQuoted", Dollar: true, Value: "\\c\\\\done" }]);
    assert.equal(ansiPart.accumulator.value, "\u001cdone");

    const braced = scanParts([{ Type: "Lit", Value: "{alpha,beta}" }]);
    assert.equal(braced.accumulator.hadDynamicExpansion, true);

    const compound = scanParts([
      { Type: "CmdSubst", Stmts: [{}] },
      { Type: "ArithmExp", X: { Type: "Word" } },
      { Type: "ExtGlob", Pattern: { Value: "$(nested)" } },
      { Type: "UnknownPart" },
    ]);
    assert.equal(compound.accumulator.hadDynamicExpansion, true);
    assert.deepEqual(compound.recorded, [
      "subshell:1",
      "expression:Arithm",
      "embedded:command:$(nested)",
    ]);
    assert.equal(compound.context.events.length, 1);
    assert.equal(compound.context.events[0]?.kind, "syntaxError");
  });

  it("detects continuation-split substitutions and rejects nested AST continuations", () => {
    const merged = collectContinuationSubstitutions([
      { Type: "Lit", Value: "$" },
      { Type: "Lit", Value: "(echo ok)" },
    ]);
    assert.deepEqual(merged, [{ text: "$(echo ok)" }]);

    const nestedError = collectContinuationSubstitutions([
      { Type: "Lit", Value: "$" },
      { Type: "Lit", Value: "(echo " },
      { Type: "ParamExp" },
    ]);
    assert.equal(nestedError.length, 1);
    assert.ok(nestedError[0] && "error" in nestedError[0]);

    const outcome = scanParts([
      { Type: "Lit", Value: "$" },
      { Type: "Lit", Value: "(run_inner)" },
    ]);
    assert.equal(outcome.accumulator.hadDynamicExpansion, true);
    assert.deepEqual(outcome.recorded, ["embedded:command:$(run_inner)"]);
  });
});

describe("executor-shell-words helper invariants", () => {
  it("sanitizes error messages and records syntax errors cleanly", () => {
    assert.equal(sanitizeErrorMessage(" \x07first\nsecond ", "fallback"), "first");
    assert.equal(sanitizeErrorMessage("\n\t\x1b", "fallback"), "fallback");
    const longLine = "x".repeat(250);
    assert.equal(sanitizeErrorMessage(longLine, "fallback"), `${"x".repeat(200)}...`);

    const context = createTestContext();
    recordSyntaxError(context, "\x00bad\nsyntax");
    assert.deepEqual(context.events, [{ kind: "syntaxError", message: "bad" }]);
  });

  it("validates record, node, string, literal, and bare token helpers", () => {
    assert.equal(isRecord({ key: "value" }), true);
    assert.equal(isRecord(null), false);
    assert.equal(isRecord([]), false);
    assert.deepEqual(collectNodes([{ Type: "Lit" }, "skip", null, []]), [{ Type: "Lit" }]);
    assert.equal(asString("hello"), "hello");
    assert.equal(asString(42), undefined);
    assert.equal(literalValue({ Value: "token" }), "token");
    assert.equal(literalValue({ Value: 123 }), undefined);
    assert.equal(literalValue("token"), undefined);
    assert.deepEqual(bareToken("echo"), {
      value: "echo",
      quoted: "none",
      hadDynamicExpansion: false,
    });
  });

  it("tracks plain PATH parameter expansions separately from non-PATH dynamic parts", () => {
    const plainShort = scanParts([
      { Type: "Lit", Value: "/opt/bin:" },
      { Type: "ParamExp", Short: true, Param: { Value: "PATH" } },
    ]);
    assert.equal(plainShort.accumulator.hadDynamicExpansion, true);
    assert.equal(plainShort.accumulator.hasNonPathDynamicExpansion, false);
    assert.equal(plainShort.accumulator.pathSafeValue, "/opt/bin:$PATH");
    assert.equal(plainShort.accumulator.value, "/opt/bin:");

    const plainBraced = scanParts([
      { Type: "ParamExp", Rbrace: 6, Param: { Value: "PATH" } },
      { Type: "Lit", Value: ":/usr/bin" },
    ]);
    assert.equal(plainBraced.accumulator.hasNonPathDynamicExpansion, false);
    assert.equal(plainBraced.accumulator.pathSafeValue, "$PATH:/usr/bin");

    for (const part of [
      { Type: "ParamExp", Param: { Value: "PATH" }, Exp: { Op: ":-" } },
      { Type: "ParamExp", Param: { Value: "PATH" }, Repl: { Orig: {} } },
      { Type: "ParamExp", Param: { Value: "PATH" }, Length: true },
      { Type: "ParamExp", Param: { Value: "PATH" }, Excl: true },
      { Type: "ParamExp", Param: { Value: "PATH" }, Index: { Type: "Word" } },
      { Type: "ParamExp", Short: true, Param: { Value: "PWD" } },
      { Type: "CmdSubst", Stmts: [{}] },
    ] as const) {
      const outcome = scanParts([part]);
      assert.equal(
        outcome.accumulator.hasNonPathDynamicExpansion,
        true,
        `expected non-PATH dynamic for ${JSON.stringify(part)}`,
      );
    }

    const literalDollarSplit = scanParts([
      { Type: "DblQuoted", Parts: [{ Type: "Lit", Value: "\\$" }] },
      { Type: "DblQuoted", Parts: [{ Type: "Lit", Value: "PATH" }] },
    ]);
    assert.equal(literalDollarSplit.accumulator.hasNonPathDynamicExpansion, true);

    const singleQuotedDollar = scanParts([{ Type: "SglQuoted", Value: "$PATH:/usr/bin" }]);
    assert.equal(singleQuotedDollar.accumulator.hasNonPathDynamicExpansion, true);
  });
});
