export interface ShellToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
  readonly hadDynamicExpansion: boolean;
  readonly hadEscape: boolean;
  readonly hasBareAssignmentPrefix?: boolean;
}
export type ShellOperator = ";" | "&&" | "||" | "|" | "\n";
export type ShellEvent =
  | { readonly kind: "segment"; readonly tokens: ShellToken[]; readonly stdinRedirect: boolean }
  | { readonly kind: "operator"; readonly operator: ShellOperator }
  | { readonly kind: "subshellEnter" }
  | { readonly kind: "subshellExit" }
  | { readonly kind: "syntaxError"; readonly message: string };
export type ParsedShellEvents = {
  events: ShellEvent[];
  endIndex: number;
  closedByParen: boolean;
  error: string | null;
};
export type ShellEventsParser = (
  source: string,
  start: number,
  stopAtParen: boolean,
) => ParsedShellEvents;
export type SpanResult = {
  raw: string;
  endIndex: number;
  subshells: ShellEvent[][];
  error: string | null;
};
export type WordScanResult = ShellToken & {
  hasBareAssignmentPrefix: boolean;
  nextIndex: number;
  subshells: ShellEvent[][];
  error: string | null;
};

const DYNAMIC_DOLLAR = /[A-Za-z_0-9{@*#?$!-]/;
const ANSI_KEYS = "abeEfnrtv\\'\"?";
const ANSI_VALUES = "\x07\x08\x1b\x1b\f\n\r\t\v\\'\"?";
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const spanError = (error: string, endIndex = 0): SpanResult => ({
  raw: "",
  endIndex,
  subshells: [],
  error,
});

export function skipContinuations(source: string, start: number): number {
  while (source[start] === "\\") {
    if (source[start + 1] === "\n") start += 2;
    else if (source[start + 1] === "\r" && source[start + 2] === "\n") start += 3;
    else break;
  }
  return start;
}
export function skipTrivia(source: string, start: number, newlines: boolean): number {
  while (start < source.length) {
    start = skipContinuations(source, start);
    const character = source[start]!;
    if ((newlines ? " \t\n" : " \t").includes(character)) start += 1;
    else if (newlines && character === "#")
      while (start < source.length && source[start] !== "\n") start += 1;
    else break;
  }
  return start;
}

function scanAnsiC(source: string, contentStart: number) {
  let closeQuote = -1;
  for (let index = contentStart; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "'") {
      closeQuote = index;
      break;
    }
  }
  if (closeQuote === -1)
    return { value: "", endIndex: source.length, error: "Unclosed ANSI-C quoted string" };
  const bytes: number[] = [];
  let terminatedByNul = false;
  const pushByte = (byte: number) => {
    if (terminatedByNul) return;
    const normalized = byte & 0xff;
    if (normalized === 0) terminatedByNul = true;
    else bytes.push(normalized);
  };
  const pushText = (text: string) => {
    if (terminatedByNul) return;
    for (const byte of utf8Encoder.encode(text)) pushByte(byte);
  };
  for (let index = contentStart; index < closeQuote; index += 1) {
    if (source[index] !== "\\") {
      let runEnd = index + 1;
      while (runEnd < closeQuote && source[runEnd] !== "\\") runEnd += 1;
      pushText(source.slice(index, runEnd));
      index = runEnd - 1;
      continue;
    }
    const next = source[++index];
    if (next === undefined || index >= closeQuote) break;
    const hit = ANSI_KEYS.indexOf(next);
    if (hit !== -1) pushText(ANSI_VALUES[hit]!);
    else if (next === "x") {
      const matched = /^[0-9A-Fa-f]{1,2}/.exec(source.slice(index + 1, closeQuote))?.[0];
      if (!matched) return { value: "", endIndex: closeQuote, error: "Invalid ANSI-C escape" };
      pushByte(Number.parseInt(matched, 16));
      index += matched.length;
    } else if (next === "u" || next === "U") {
      const maxDigits = next === "u" ? 4 : 8;
      const matched = new RegExp(`^[0-9A-Fa-f]{1,${maxDigits}}`).exec(
        source.slice(index + 1, closeQuote),
      )?.[0];
      const codePoint = matched ? Number.parseInt(matched, 16) : -1;
      if (!matched || codePoint > 0x10ffff)
        return { value: "", endIndex: closeQuote, error: "Invalid ANSI-C escape" };
      pushText(String.fromCodePoint(codePoint));
      index += matched.length;
    } else if (next >= "0" && next <= "7") {
      const matched = /^[0-7]{1,3}/.exec(source.slice(index, closeQuote))![0];
      pushByte(Number.parseInt(matched, 8));
      index += matched.length - 1;
    } else if (next === "c") {
      const controlChar = source[index + 1];
      if (controlChar === undefined || index + 1 >= closeQuote || controlChar === "\\")
        return { value: "", endIndex: closeQuote, error: "Invalid ANSI-C escape" };
      pushByte(controlChar === "?" ? 0x7f : controlChar.charCodeAt(0) & 0x1f);
      index += 1;
    } else pushText(`\\${next}`);
  }
  return {
    value: utf8Decoder.decode(Uint8Array.from(bytes)),
    endIndex: closeQuote,
    error: null as string | null,
  };
}

function scanBacktick(
  source: string,
  start: number,
  doubleQuoted: boolean,
  parse: ShellEventsParser,
) {
  let inner = "";
  const escapable = doubleQuoted ? '$`\\"' : "$`\\";
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[++index];
      if (next === undefined) return spanError("Unclosed backtick substitution", start);
      if (next === "\r" && source[index + 1] === "\n") index += 1;
      else if (next !== "\n") inner += escapable.includes(next) ? next : `\\${next}`;
    } else if (character === "`") {
      const parsed = parse(inner, 0, false);
      return parsed.error
        ? spanError(parsed.error, start)
        : {
            raw: source.slice(start, index + 1),
            endIndex: index,
            subshells: [parsed.events],
            error: null,
          };
    } else inner += character;
  }
  return spanError("Unclosed backtick substitution", start);
}

export function scanNestedExpansion(
  source: string,
  index: number,
  doubleQuoted: boolean,
  allowProcess: boolean,
  parse: ShellEventsParser,
): SpanResult | null {
  const character = source[index];
  if (character === "`") return scanBacktick(source, index, doubleQuoted, parse);
  const paren = (body: number, label: string): SpanResult => {
    const parsed = parse(source, body, true);
    return parsed.error || !parsed.closedByParen
      ? spanError(parsed.error ?? label, index)
      : {
          raw: source.slice(index, parsed.endIndex + 1),
          endIndex: parsed.endIndex,
          subshells: [parsed.events],
          error: null,
        };
  };
  if (allowProcess && (character === "<" || character === ">")) {
    const after = skipContinuations(source, index + 1);
    return source[after] === "(" ? paren(after + 1, "Unclosed process substitution") : null;
  }
  if (character !== "$") return null;
  const first = skipContinuations(source, index + 1);
  const next = source[first];
  if (next === '"')
    return doubleQuoted ? null : spanError('Locale quoting ($"...") is not supported', index);
  if (next === "{") return scanBalancedSpan(source, index, "brace", doubleQuoted, parse, first + 1);
  if (next !== "(") return null;
  const second = skipContinuations(source, first + 1);
  if (source[second] === "(") {
    const arithmetic = scanBalancedSpan(source, index, "arithmetic", false, parse, second + 1);
    if (arithmetic !== null) return arithmetic;
  }
  return paren(first + 1, "Unclosed command substitution");
}

export function scanBalancedSpan(
  source: string,
  start: number,
  mode: "brace" | "arithmetic",
  outerDoubleQuoted: boolean,
  parse: ShellEventsParser,
  contentStart: number,
): SpanResult | null {
  const isBrace = mode === "brace";
  const inDouble = isBrace && outerDoubleQuoted;
  if (isBrace) {
    const first = source[skipContinuations(source, contentStart)];
    if (first === undefined || " \t\n|".includes(first))
      return spanError("Unsupported command-style braced parameter expansion", start);
  }
  const subshells: ShellEvent[][] = [];
  let depth = isBrace ? 1 : 2;
  let quote: "'" | '"' | null = null;
  for (let index = contentStart; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
    } else if (character === "\\") {
      if (++index >= source.length)
        return spanError(`Trailing backslash in ${mode} expansion`, index);
      if (source[index] === "\r" && source[index + 1] === "\n") index += 1;
    } else if (
      quote === null &&
      !inDouble &&
      character === "$" &&
      source[skipContinuations(source, index + 1)] === "'"
    ) {
      const ansi = scanAnsiC(source, skipContinuations(source, index + 1) + 1);
      if (ansi.error) return spanError(ansi.error, index);
      index = ansi.endIndex;
    } else {
      const nested = scanNestedExpansion(
        source,
        index,
        quote === '"' || inDouble,
        isBrace && !outerDoubleQuoted && quote === null,
        parse,
      );
      if (nested) {
        if (nested.error) return nested;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (character === quote) quote = null;
      else if (quote === null && (character === '"' || (character === "'" && isBrace && !inDouble)))
        quote = character;
      else if (!isBrace && quote === null && character === "(") depth += 1;
      else if (quote === null && character === (isBrace ? "}" : ")")) {
        depth -= 1;
        if (isBrace && depth === 0)
          return { raw: source.slice(start, index + 1), endIndex: index, subshells, error: null };
        if (!isBrace && depth === 1) {
          const next = skipContinuations(source, index + 1);
          return source[next] === ")"
            ? { raw: source.slice(start, next + 1), endIndex: next, subshells, error: null }
            : null;
        }
      }
    }
  }
  return spanError(
    isBrace ? "Unclosed braced parameter expansion" : "Unclosed or unbalanced arithmetic expansion",
    start,
  );
}

interface AssignTracker {
  stage: "start" | "name" | "sub" | "post" | "plus" | "done" | "bad";
  depth: number;
  hasSub: boolean;
  subChars: number;
}
function stepAssign(tracker: AssignTracker, character: string): void {
  const { stage } = tracker;
  if (stage === "done" || stage === "bad") return;
  if (stage === "start") tracker.stage = /[A-Za-z_]/.test(character) ? "name" : "bad";
  else if (stage === "name") {
    if (/[A-Za-z0-9_]/.test(character)) return;
    if (character === "[" && !tracker.hasSub)
      Object.assign(tracker, { hasSub: true, depth: 1, subChars: 0, stage: "sub" });
    else tracker.stage = character === "+" ? "plus" : character === "=" ? "done" : "bad";
  } else if (stage === "sub") {
    if (character === "[") tracker.depth += 1;
    else if (character === "]" && --tracker.depth === 0) {
      tracker.stage = tracker.subChars > 0 ? "post" : "bad";
      return;
    }
    tracker.subChars += 1;
  } else if (stage === "post")
    tracker.stage = character === "+" ? "plus" : character === "=" ? "done" : "bad";
  else tracker.stage = character === "=" ? "done" : "bad";
}

export function scanWord(
  source: string,
  start: number,
  parse: ShellEventsParser,
  allowSubscript = false,
): WordScanResult {
  let value = "";
  let quoted: "none" | "single" | "double" = "none";
  let hadDynamicExpansion = false;
  let hadEscape = false;
  let quote: "'" | '"' | null = null;
  const assign: AssignTracker = { stage: "start", depth: 0, hasSub: false, subChars: 0 };
  const subshells: ShellEvent[][] = [];
  const promote = (next: "single" | "double") => {
    if (next === "double" || quoted === "none") quoted = next;
  };
  const bump = (length: number) => {
    if (assign.stage === "sub") assign.subChars += length;
    else if (assign.stage !== "done") assign.stage = "bad";
  };
  const out = (error: string | null, nextIndex = source.length): WordScanResult => ({
    value,
    quoted,
    hadDynamicExpansion,
    hadEscape,
    hasBareAssignmentPrefix: assign.stage === "done",
    nextIndex,
    subshells,
    error,
  });
  let index = start;
  for (; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      else {
        value += character;
        if (assign.stage === "sub") assign.subChars += 1;
      }
      continue;
    }
    const afterDollar = character === "$" ? skipContinuations(source, index + 1) : -1;
    if (quote === null && afterDollar !== -1 && source[afterDollar] === "'") {
      const ansi = scanAnsiC(source, afterDollar + 1);
      if (ansi.error) return out(ansi.error);
      value += ansi.value;
      promote("single");
      hadEscape = true;
      bump(ansi.value.length);
      index = ansi.endIndex;
    } else if (quote === null && (character === "'" || character === '"')) {
      quote = character;
      promote(character === "'" ? "single" : "double");
      bump(0);
    } else if (character === "\\") {
      const next = source[++index];
      if (next === undefined) return out("Trailing lone backslash");
      if (next === "\r" && source[index + 1] === "\n") index += 1;
      else if (next !== "\n") {
        hadEscape = true;
        value += quote === '"' && !'"\\`$'.includes(next) ? `\\${next}` : next;
        bump(1);
      }
    } else {
      const nested = scanNestedExpansion(source, index, quote === '"', quote === null, parse);
      if (nested) {
        if (nested.error) return out(nested.error);
        value += nested.raw;
        hadDynamicExpansion = true;
        bump(nested.raw.length);
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (quote === '"' && character === '"') quote = null;
      else if (
        quote === null &&
        " \t\n;&|()<>".includes(character) &&
        !(allowSubscript && assign.stage === "sub" && assign.depth > 0 && character !== "\n")
      )
        break;
      else {
        if (character === "$" && DYNAMIC_DOLLAR.test(source[afterDollar] ?? ""))
          hadDynamicExpansion = true;
        if (quote === null) stepAssign(assign, character);
        else if (assign.stage === "sub") assign.subChars += 1;
        value += character;
      }
    }
  }
  if (quote !== null) return out(`Unclosed ${quote === "'" ? "single" : "double"}-quoted string`);
  if (allowSubscript && assign.stage === "sub" && assign.depth > 0)
    return out("Unclosed array subscript");
  return out(null, index);
}

export function scanConditionalBlock(source: string, start: number, parse: ShellEventsParser) {
  const subshells: ShellEvent[][] = [];
  let hasContent = false;
  const bad = (error: string) => ({ endIndex: source.length, subshells, error });
  for (let index = start; index < source.length;) {
    index = skipTrivia(source, index, true);
    if (index >= source.length) break;
    const character = source[index]!;
    if ("&|()<>".includes(character) && !(character === "<" || character === ">")) index += 1;
    else if (character === ";") return bad("Unexpected ';' in [[ conditional expression");
    else if (
      (character === "<" || character === ">") &&
      source[skipContinuations(source, index + 1)] === "("
    ) {
      const processSubstitution = scanNestedExpansion(source, index, false, true, parse)!;
      if (processSubstitution.error) return bad(processSubstitution.error);
      hasContent = true;
      subshells.push(...processSubstitution.subshells);
      index = processSubstitution.endIndex + 1;
    } else if (character === "<" || character === ">") index += 1;
    else {
      const word = scanWord(source, index, parse);
      if (word.error || word.nextIndex <= index)
        return bad(word.error ?? `Unexpected '${character}'`);
      subshells.push(...word.subshells);
      index = word.nextIndex;
      if (word.value === "]]" && word.quoted === "none" && !word.hadEscape)
        return {
          endIndex: index,
          subshells,
          error: hasContent ? (null as string | null) : "Empty [[ conditional expression",
        };
      hasContent = true;
    }
  }
  return bad("Unclosed [[ conditional expression");
}

export function scanArrayInitializer(source: string, start: number, parse: ShellEventsParser) {
  const subshells: ShellEvent[][] = [];
  let hadDynamicExpansion = false;
  const fail = (error: string) => ({ ...spanError(error, source.length), hadDynamicExpansion });
  for (let index = start + 1; index < source.length;) {
    index = skipTrivia(source, index, true);
    if (index >= source.length) break;
    const character = source[index]!;
    if (character === ")") {
      const after = source[skipContinuations(source, index + 1)];
      if (after !== undefined && !" \t\n;&|<>()".includes(after))
        return fail("Unexpected trailing character after array initializer");
      return {
        raw: source.slice(start, index + 1),
        endIndex: index,
        subshells,
        hadDynamicExpansion,
        error: null as string | null,
      };
    }
    if (
      ";&|(".includes(character) ||
      ((character === "<" || character === ">") &&
        source[skipContinuations(source, index + 1)] !== "(")
    )
      return fail(`Unexpected '${character}' inside array initializer`);
    const element = scanWord(source, index, parse);
    if (element.error || element.nextIndex <= index)
      return fail(element.error ?? `Unexpected '${character}' inside array initializer`);
    hadDynamicExpansion ||= element.hadDynamicExpansion;
    subshells.push(...element.subshells);
    index = element.nextIndex;
  }
  return fail("Unclosed array initializer");
}
