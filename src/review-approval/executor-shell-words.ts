export interface ShellToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
  readonly hadDynamicExpansion: boolean;
  readonly hadNonGlobDynamicExpansion?: boolean;
  readonly hasNonPathDynamicExpansion?: boolean;
  readonly pathSafeValue?: string;
  readonly hadEscape?: boolean;
  readonly hasBareAssignmentPrefix?: boolean;
}
export type ShellOperator = ";" | "&&" | "||" | "|" | "\n";
export type ShellEvent =
  | {
      readonly kind: "segment";
      readonly tokens: readonly ShellToken[];
      readonly stdinRedirect: boolean;
    }
  | { readonly kind: "redirect"; readonly operator: string; readonly target: ShellToken }
  | { readonly kind: "operator"; readonly operator: ShellOperator }
  | { readonly kind: "subshellEnter" }
  | { readonly kind: "subshellExit" }
  | { readonly kind: "branchEnter" }
  | { readonly kind: "branchExit" }
  | { readonly kind: "syntaxError"; readonly message: string };
export interface TokenizeShellOptions {
  readonly shfmtBinaryPath?: string;
  readonly installDirectory?: string;
  readonly workspaceRoot?: string;
}
export type SyntaxNode = Record<string, unknown>;
export type WalkContext = {
  readonly events: ShellEvent[];
  readonly binaryPath: string;
  readonly depth: number;
};
export type WordFlags = {
  readonly arithmetic: boolean;
  readonly doubleQuoted: boolean;
  readonly parameterExpansion: boolean;
  readonly assignmentValue: boolean;
};
export type WordAccumulator = {
  value: string;
  pathSafeValue: string;
  hadDynamicExpansion: boolean;
  hadNonGlobDynamicExpansion: boolean;
  hasNonPathDynamicExpansion: boolean;
  hadEscape: boolean;
};
export interface WordWalkCallbacks {
  readonly parseEmbedded: (text: string, allowProcess: boolean, context: WalkContext) => void;
  readonly walkSubshell: (statements: readonly SyntaxNode[], context: WalkContext) => void;
  readonly walkExpression: (
    node: SyntaxNode,
    context: WalkContext,
    kind: "Arithm" | "Test",
  ) => void;
}

export const PLAIN_WORD_FLAGS: WordFlags = {
  arithmetic: false,
  doubleQuoted: false,
  parameterExpansion: false,
  assignmentValue: false,
};
export const ARITHMETIC_WORD_FLAGS: WordFlags = { ...PLAIN_WORD_FLAGS, arithmetic: true };
export const ASSIGNMENT_WORD_FLAGS: WordFlags = { ...PLAIN_WORD_FLAGS, assignmentValue: true };

const EMBEDDED_SUBSTITUTION_PATTERN = /\$\(|\$\{|`/;
const PROCESS_SUBSTITUTION_PATTERN = /[<>]\(/;
const BRACE_EXPANSION_PATTERN = /\{(?:[^{}]*,[^{}]*|[^{}]*\.\.[^{}]*)\}/;
const TRAILING_DOLLAR_PATTERN = /(?:^|[^\\])(?:\\\\)*\$$/;
const TILDE_PREFIX_PATTERN = /^~[^/\\:]*(?:$|\/|:)/;
const ANSI_ESCAPE_PATTERN =
  /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c(?:\\\\|[\s\S])|.)/g;
const ANSI_ESCAPE_CODES = new Map<string, number>(
  "a:7,b:8,e:27,E:27,f:12,n:10,r:13,t:9,v:11,\\:92,':39,\":34,?:63"
    .split(",")
    .map((entry) => [entry[0]!, Number(entry.slice(2))]),
);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

export const isRecord = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const collectNodes = (value: unknown): SyntaxNode[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export const literalValue = (value: unknown): string | undefined =>
  isRecord(value) ? asString(value.Value) : undefined;
export const bareToken = (value: string): ShellToken => ({
  value,
  quoted: "none",
  hadDynamicExpansion: false,
});

export function sanitizeErrorMessage(rawMessage: string, fallback: string): string {
  const firstLine = rawMessage
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  return firstLine.length > 200 ? `${firstLine.slice(0, 200)}...` : firstLine;
}

export function recordSyntaxError(context: WalkContext, message: string): void {
  context.events.push({
    kind: "syntaxError",
    message: sanitizeErrorMessage(message, "Unsupported shell syntax"),
  });
}

function appendUtf8(target: number[], text: string): void {
  for (const byte of textEncoder.encode(text)) target.push(byte);
}

export function decodeAnsiC(sourceText: string): string {
  const bytes: number[] = [];
  let cursor = 0;
  for (const match of sourceText.matchAll(ANSI_ESCAPE_PATTERN)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex > cursor) appendUtf8(bytes, sourceText.slice(cursor, matchIndex));
    const escapeSequence = match[1]!;
    const leadCharacter = escapeSequence[0]!;
    if (ANSI_ESCAPE_CODES.has(escapeSequence)) {
      bytes.push(ANSI_ESCAPE_CODES.get(escapeSequence)!);
    } else if (leadCharacter === "x" && escapeSequence.length > 1) {
      bytes.push(Number.parseInt(escapeSequence.slice(1), 16));
    } else if ((leadCharacter === "u" || leadCharacter === "U") && escapeSequence.length > 1) {
      const codePoint = Number.parseInt(escapeSequence.slice(1), 16);
      appendUtf8(bytes, codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : "\uFFFD");
    } else if (leadCharacter >= "0" && leadCharacter <= "7") {
      bytes.push(Number.parseInt(escapeSequence, 8) & 0xff);
    } else if (
      leadCharacter === "c" &&
      (escapeSequence.length === 2 || escapeSequence === "c\\\\")
    ) {
      bytes.push(escapeSequence[1] === "?" ? 0x7f : escapeSequence.charCodeAt(1) & 0x1f);
    } else {
      appendUtf8(bytes, `\\${escapeSequence}`);
    }
    cursor = matchIndex + match[0].length;
  }
  if (cursor < sourceText.length) appendUtf8(bytes, sourceText.slice(cursor));
  const nulIndex = bytes.indexOf(0);
  return textDecoder.decode(Uint8Array.from(nulIndex >= 0 ? bytes.slice(0, nulIndex) : bytes));
}

const PLAIN_PARAM_EXPANSION_KEYS = new Set([
  "Type",
  "Pos",
  "End",
  "Dollar",
  "Short",
  "Rbrace",
  "Param",
]);

function isPlainPathParameterExpansion(part: SyntaxNode): boolean {
  return (
    literalValue(part.Param) === "PATH" &&
    Object.keys(part).every((key) => PLAIN_PARAM_EXPANSION_KEYS.has(key))
  );
}

function scanLiteral(sourceText: string, flags: WordFlags, accumulator: WordAccumulator): void {
  if (
    !flags.doubleQuoted &&
    accumulator.value.length === 0 &&
    TILDE_PREFIX_PATTERN.test(sourceText)
  ) {
    accumulator.hadDynamicExpansion = true;
    accumulator.hadNonGlobDynamicExpansion = true;
    accumulator.hasNonPathDynamicExpansion = true;
  }
  for (let index = 0; index < sourceText.length; index += 1) {
    const character = sourceText[index]!;
    const nextCharacter = sourceText[index + 1];
    if (
      character === "\\" &&
      nextCharacter &&
      (!flags.doubleQuoted || '\\"$`'.includes(nextCharacter))
    ) {
      if (nextCharacter === "$") accumulator.hasNonPathDynamicExpansion = true;
      accumulator.value += nextCharacter;
      accumulator.pathSafeValue += nextCharacter;
      accumulator.hadEscape = true;
      index += 1;
      continue;
    }
    if (
      flags.assignmentValue &&
      !flags.doubleQuoted &&
      character === ":" &&
      TILDE_PREFIX_PATTERN.test(sourceText.slice(index + 1))
    ) {
      accumulator.hadDynamicExpansion = true;
      accumulator.hadNonGlobDynamicExpansion = true;
      accumulator.hasNonPathDynamicExpansion = true;
    }
    if (!flags.doubleQuoted && "*?[".includes(character)) {
      accumulator.hadDynamicExpansion = true;
      accumulator.hasNonPathDynamicExpansion = true;
      if (character === "[") accumulator.hadNonGlobDynamicExpansion = true;
    }
    if (character === "$") accumulator.hasNonPathDynamicExpansion = true;
    accumulator.value += character;
    accumulator.pathSafeValue += character;
  }
  if (!flags.doubleQuoted && BRACE_EXPANSION_PATTERN.test(sourceText.replace(/\\./g, ""))) {
    accumulator.hadDynamicExpansion = true;
    accumulator.hadNonGlobDynamicExpansion = true;
    accumulator.hasNonPathDynamicExpansion = true;
  }
}

type ContinuationMatch = { readonly text: string } | { readonly error: string };

export function collectContinuationSubstitutions(
  parts: readonly SyntaxNode[],
): ContinuationMatch[] {
  const results: ContinuationMatch[] = [];
  for (let index = 0; index + 1 < parts.length; index += 1) {
    if (parts[index]!.Type !== "Lit" || parts[index + 1]!.Type !== "Lit") continue;
    const nextText = asString(parts[index + 1]!.Value) ?? "";
    if (!TRAILING_DOLLAR_PATTERN.test(asString(parts[index]!.Value) ?? "")) continue;
    if (!/^[({]/.test(nextText)) continue;
    let merged = `$${nextText}`;
    let followIndex = index + 2;
    while (followIndex < parts.length && parts[followIndex]?.Type === "Lit") {
      merged += asString(parts[followIndex]!.Value) ?? "";
      followIndex += 1;
    }
    results.push(
      followIndex < parts.length
        ? { error: "Unsupported continuation-split substitution containing nested AST parts" }
        : { text: merged },
    );
  }
  return results;
}

export function walkWordParts(
  parts: readonly SyntaxNode[],
  context: WalkContext,
  flags: WordFlags,
  callbacks: WordWalkCallbacks,
  accumulator?: WordAccumulator,
): void {
  for (const item of collectContinuationSubstitutions(parts)) {
    if (accumulator) {
      accumulator.hadDynamicExpansion = true;
      accumulator.hadNonGlobDynamicExpansion = true;
      accumulator.hasNonPathDynamicExpansion = true;
    }
    if ("error" in item) recordSyntaxError(context, item.error);
    else callbacks.parseEmbedded(item.text, false, context);
  }
  for (const part of parts) {
    const partType = asString(part.Type);
    if (partType === "Lit") {
      const sourceText = asString(part.Value) ?? "";
      if (accumulator) scanLiteral(sourceText, flags, accumulator);
      if (
        flags.parameterExpansion &&
        !flags.doubleQuoted &&
        PROCESS_SUBSTITUTION_PATTERN.test(sourceText)
      ) {
        callbacks.parseEmbedded(sourceText, true, context);
      }
    } else if (partType === "SglQuoted") {
      const rawText = asString(part.Value) ?? "";
      const decodedText = part.Dollar === true ? decodeAnsiC(rawText) : rawText;
      if (accumulator) {
        if (decodedText.includes("$")) accumulator.hasNonPathDynamicExpansion = true;
        accumulator.value += decodedText;
        accumulator.pathSafeValue += decodedText;
      }
      if (
        (flags.arithmetic || (flags.doubleQuoted && flags.parameterExpansion)) &&
        EMBEDDED_SUBSTITUTION_PATTERN.test(decodedText)
      ) {
        callbacks.parseEmbedded(decodedText, false, context);
      }
    } else if (partType === "DblQuoted") {
      walkWordParts(
        collectNodes(part.Parts),
        context,
        { ...flags, doubleQuoted: true },
        callbacks,
        accumulator,
      );
    } else if (partType === "CmdSubst" || partType === "ProcSubst") {
      if (accumulator) {
        accumulator.hadDynamicExpansion = true;
        accumulator.hadNonGlobDynamicExpansion = true;
        accumulator.hasNonPathDynamicExpansion = true;
      }
      callbacks.walkSubshell(collectNodes(part.Stmts), context);
    } else if (partType === "ParamExp") {
      if (accumulator) {
        accumulator.hadDynamicExpansion = true;
        accumulator.hadNonGlobDynamicExpansion = true;
        if (isPlainPathParameterExpansion(part)) accumulator.pathSafeValue += "$PATH";
        else accumulator.hasNonPathDynamicExpansion = true;
      }
      walkParameterExpansion(part, context, flags, callbacks);
    } else if (partType === "ArithmExp") {
      if (accumulator) {
        accumulator.hadDynamicExpansion = true;
        accumulator.hadNonGlobDynamicExpansion = true;
        accumulator.hasNonPathDynamicExpansion = true;
      }
      if (isRecord(part.X)) callbacks.walkExpression(part.X, context, "Arithm");
    } else if (partType === "ExtGlob") {
      if (accumulator) {
        accumulator.hadDynamicExpansion = true;
        accumulator.hadNonGlobDynamicExpansion = true;
        accumulator.hasNonPathDynamicExpansion = true;
      }
      const pattern = literalValue(part.Pattern) ?? "";
      if (EMBEDDED_SUBSTITUTION_PATTERN.test(pattern))
        callbacks.parseEmbedded(pattern, false, context);
    } else if (partType === "BraceExp") {
      if (accumulator) {
        accumulator.hadDynamicExpansion = true;
        accumulator.hadNonGlobDynamicExpansion = true;
        accumulator.hasNonPathDynamicExpansion = true;
      }
      for (const element of collectNodes(part.Elems))
        walkWordParts(collectNodes(element.Parts), context, flags, callbacks);
    } else {
      recordSyntaxError(context, `Unsupported shfmt word part type: ${partType ?? "unknown"}`);
    }
  }
}

function walkParameterExpansion(
  part: SyntaxNode,
  context: WalkContext,
  flags: WordFlags,
  callbacks: WordWalkCallbacks,
): void {
  const parameterFlags: WordFlags = {
    ...PLAIN_WORD_FLAGS,
    doubleQuoted: flags.doubleQuoted,
    parameterExpansion: true,
  };
  if (isRecord(part.Index)) callbacks.walkExpression(part.Index, context, "Arithm");
  if (isRecord(part.Slice)) {
    for (const expression of [part.Slice.Offset, part.Slice.Length]) {
      if (isRecord(expression)) callbacks.walkExpression(expression, context, "Arithm");
    }
  }
  const nestedWords = [part.Repl, part.Exp]
    .filter(isRecord)
    .flatMap((section) => [section.Orig, section.With, section.Word]);
  for (const word of nestedWords) {
    if (isRecord(word)) walkWordParts(collectNodes(word.Parts), context, parameterFlags, callbacks);
  }
}
