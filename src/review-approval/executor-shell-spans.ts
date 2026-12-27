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
  hadDynamicExpansion?: boolean;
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
const isContinuationAt = (source: string, index: number) =>
  source[index] === "\r" && source[index + 1] === "\n";
const spanError = (error: string, endIndex: number): SpanResult => ({
  raw: "",
  endIndex,
  subshells: [],
  error,
});
const spanOk = (
  raw: string,
  endIndex: number,
  subshells: ShellEvent[][],
  hadDynamicExpansion = false,
): SpanResult => ({ raw, endIndex, subshells, error: null, hadDynamicExpansion });

export function skipContinuations(source: string, start: number): number {
  while (
    source[start] === "\\" &&
    (source[start + 1] === "\n" || isContinuationAt(source, start + 1))
  )
    start += source[start + 1] === "\n" ? 2 : 3;
  return start;
}
export function skipTrivia(source: string, start: number, newlines: boolean): number {
  while (start < source.length) {
    start = skipContinuations(source, start);
    if ((newlines ? " \t\n" : " \t").includes(source[start]!)) start += 1;
    else if (newlines && source[start] === "#")
      while (start < source.length && source[start] !== "\n") start += 1;
    else break;
  }
  return start;
}

function scanAnsiC(source: string, contentStart: number) {
  const bytes: number[] = [];
  let terminatedByNul = false;
  const fail = (error: string, endIndex = source.length) => ({
    value: "",
    endIndex,
    error: error as string | null,
  });
  const pushByte = (byte: number) => {
    if (terminatedByNul) return;
    if ((byte & 0xff) === 0) terminatedByNul = true;
    else bytes.push(byte & 0xff);
  };
  const pushText = (text: string) => {
    if (!terminatedByNul) utf8Encoder.encode(text).forEach(pushByte);
  };
  for (let index = contentStart; index < source.length; index += 1) {
    const current = source[index]!;
    if (current === "'")
      return { value: utf8Decoder.decode(Uint8Array.from(bytes)), endIndex: index, error: null };
    if (current !== "\\") {
      let runEnd = index + 1;
      while (runEnd < source.length && source[runEnd] !== "\\" && source[runEnd] !== "'")
        runEnd += 1;
      pushText(source.slice(index, runEnd));
      index = runEnd - 1;
      continue;
    }
    const next = source[++index];
    if (next === undefined) break;
    const hit = ANSI_KEYS.indexOf(next);
    if (hit !== -1) pushText(ANSI_VALUES[hit]!);
    else if ("xuU".includes(next)) {
      const limit = next === "x" ? 2 : next === "u" ? 4 : 8;
      const matched = new RegExp(`^[0-9A-Fa-f]{1,${limit}}`).exec(source.slice(index + 1))?.[0];
      const codePoint = matched ? Number.parseInt(matched, 16) : -1;
      if (!matched || (next !== "x" && codePoint > 0x10ffff))
        return fail("Invalid ANSI-C escape", index);
      if (next === "x") pushByte(codePoint);
      else pushText(String.fromCodePoint(codePoint));
      index += matched.length;
    } else if (next >= "0" && next <= "7") {
      const matched = /^[0-7]{1,3}/.exec(source.slice(index))![0];
      pushByte(Number.parseInt(matched, 8));
      index += matched.length - 1;
    } else if (next === "c") {
      const controlChar = source[++index];
      if (!controlChar || controlChar === "\\" || controlChar === "'")
        return fail("Invalid ANSI-C escape", index);
      pushByte(controlChar === "?" ? 0x7f : controlChar.charCodeAt(0) & 0x1f);
    } else pushText(`\\${next}`);
  }
  return fail("Unclosed ANSI-C quoted string");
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
        : spanOk(source.slice(start, index + 1), index, [parsed.events]);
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
  const character = source[index] ?? "";
  if (character === "`") return scanBacktick(source, index, doubleQuoted, parse);
  const paren = (body: number, label: string): SpanResult => {
    const parsed = parse(source, body, true);
    return parsed.error || !parsed.closedByParen
      ? spanError(parsed.error ?? label, index)
      : spanOk(source.slice(index, parsed.endIndex + 1), parsed.endIndex, [parsed.events]);
  };
  const first = skipContinuations(source, index + 1);
  if (allowProcess && "<>".includes(character))
    return source[first] === "(" ? paren(first + 1, "Unclosed process substitution") : null;
  if (character !== "$") return null;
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

function detectBracePattern(source: string, contentStart: number, parse: ShellEventsParser) {
  let cursor = skipContinuations(source, contentStart);
  const nextAfter = skipContinuations(source, cursor + 1);
  if (source[cursor] === "!" || (source[cursor] === "#" && source[nextAfter] !== "#"))
    cursor = nextAfter;
  const head = source[cursor] ?? "";
  if (/[A-Za-z_0-9]/.test(head)) {
    const body = /[0-9]/.test(head) ? /[0-9]/ : /[A-Za-z0-9_]/;
    do cursor = skipContinuations(source, cursor + 1);
    while (body.test(source[cursor] ?? ""));
  } else if ("@*#?$!-".includes(head)) cursor = skipContinuations(source, cursor + 1);
  else return null;
  if (source[cursor] === "[") {
    const bracket = scanBalancedSpan(source, cursor, "bracket", false, parse, cursor + 1);
    if (!bracket || bracket.error) return null;
    cursor = skipContinuations(source, bracket.endIndex + 1);
  }
  const operator = source[cursor];
  if (operator && "#%^,".includes(operator)) return ["pattern", cursor, cursor + 1] as const;
  if (operator !== "/") return null;
  const next = skipContinuations(source, cursor + 1);
  return [
    "replacePattern",
    cursor,
    "/#%".includes(source[next] ?? "") ? next + 1 : cursor + 1,
  ] as const;
}

export function scanBalancedSpan(
  source: string,
  start: number,
  mode: "brace" | "arithmetic" | "bracket",
  outerDoubleQuoted: boolean,
  parse: ShellEventsParser,
  contentStart: number,
): SpanResult | null {
  const isBrace = mode === "brace";
  const inDouble = isBrace && outerDoubleQuoted;
  if (isBrace && " \t\n|".includes(source[skipContinuations(source, contentStart)] ?? "\n"))
    return spanError("Unsupported command-style braced parameter expansion", start);
  const pattern = isBrace ? detectBracePattern(source, contentStart, parse) : null;
  let phase: "none" | "pattern" | "replacePattern" = "none";
  let hadDynamicExpansion = false;
  const subshells: ShellEvent[][] = [];
  const finish = (end: number) =>
    spanOk(source.slice(start, end + 1), end, subshells, hadDynamicExpansion);
  let depth = mode === "arithmetic" ? 2 : 1;
  let quote: "'" | '"' | null = null;
  const close = isBrace ? "}" : mode === "bracket" ? "]" : ")";
  const open = mode === "bracket" ? "[" : "(";
  for (let index = contentStart; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (pattern && index === pattern[1]) phase = pattern[0];
    else if (
      pattern &&
      phase === "replacePattern" &&
      !quote &&
      character === "/" &&
      index >= pattern[2]
    )
      phase = "none";
    const allowSingle = !inDouble || phase !== "none";
    const afterDollar = character === "$" ? skipContinuations(source, index + 1) : -1;
    if (character === "\\") {
      if (++index >= source.length)
        return spanError(`Trailing backslash in ${mode} expansion`, index);
      if (isContinuationAt(source, index)) index += 1;
    } else if (quote === null && allowSingle && afterDollar !== -1 && source[afterDollar] === "'") {
      const ansi = scanAnsiC(source, afterDollar + 1);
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
        hadDynamicExpansion = true;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (character === quote) quote = null;
      else if (
        quote === null &&
        (character === '"' || (character === "'" && mode !== "arithmetic" && allowSingle))
      )
        quote = character;
      else if (!isBrace && quote === null && character === open) depth += 1;
      else if (quote === null && character === close) {
        depth -= 1;
        if (mode !== "arithmetic" && depth === 0) return finish(index);
        if (mode === "arithmetic" && depth === 1) {
          const next = skipContinuations(source, index + 1);
          return source[next] === ")" ? finish(next) : null;
        }
      } else if (afterDollar !== -1 && DYNAMIC_DOLLAR.test(source[afterDollar] ?? ""))
        hadDynamicExpansion = true;
    }
  }
  return spanError(
    `Unclosed ${mode === "brace" ? "braced parameter expansion" : mode === "bracket" ? "array subscript" : "or unbalanced arithmetic expansion"}`,
    start,
  );
}

interface AssignTracker {
  stage: "start" | "name" | "sub" | "post" | "plus" | "done" | "bad";
  depth: number;
  subChars: number;
}
function stepAssign(tracker: AssignTracker, character: string): void {
  if (tracker.stage === "done" || tracker.stage === "bad") return;
  if (tracker.stage === "start") tracker.stage = /[A-Za-z_]/.test(character) ? "name" : "bad";
  else if (tracker.stage === "name") {
    if (/[A-Za-z0-9_]/.test(character)) return;
    if (character === "[") Object.assign(tracker, { depth: 1, subChars: 0, stage: "sub" });
    else tracker.stage = character === "+" ? "plus" : character === "=" ? "done" : "bad";
  } else if (tracker.stage === "sub") {
    if (character === "[") tracker.depth += 1;
    else if (character === "]" && --tracker.depth === 0) {
      tracker.stage = tracker.subChars > 0 ? "post" : "bad";
      return;
    }
    tracker.subChars += 1;
  } else if (tracker.stage === "post" && character === "+") tracker.stage = "plus";
  else tracker.stage = character === "=" ? "done" : "bad";
}

export function scanWord(
  source: string,
  start: number,
  parse: ShellEventsParser,
  allowSubscript = false,
): WordScanResult {
  let [value, hadDynamicExpansion, hadEscape] = ["", false, false];
  let quoted: "none" | "single" | "double" = "none";
  let quote: "'" | '"' | null = null;
  const assign: AssignTracker = { stage: "start", depth: 0, subChars: 0 };
  const subshells: ShellEvent[][] = [];
  const promote = (next: "single" | "double") =>
    next === "double" || quoted === "none" ? (quoted = next) : null;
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
    if ("&|()".includes(character)) index += 1;
    else if (character === ";") return bad("Unexpected ';' in [[ conditional expression");
    else if ("<>".includes(character) && source[skipContinuations(source, index + 1)] === "(") {
      const process = scanNestedExpansion(source, index, false, true, parse)!;
      if (process.error) return bad(process.error);
      hasContent = true;
      subshells.push(...process.subshells);
      index = process.endIndex + 1;
    } else if ("<>".includes(character)) index += 1;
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
          error: hasContent ? null : "Empty [[ conditional expression",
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
  const merge = (dynamic: boolean | undefined, nested: ShellEvent[][]) => {
    hadDynamicExpansion ||= Boolean(dynamic);
    subshells.push(...nested);
  };
  for (let index = start + 1; index < source.length;) {
    index = skipTrivia(source, index, true);
    if (index >= source.length) break;
    const character = source[index]!;
    let [wordStart, allowEmpty] = [index, false];
    if (character === ")") {
      const after = source[skipContinuations(source, index + 1)];
      if (after !== undefined && !" \t\n;&|<>()".includes(after))
        return fail("Unexpected trailing character after array initializer");
      return spanOk(source.slice(start, index + 1), index, subshells, hadDynamicExpansion);
    }
    if (character === "[") {
      const bracket = scanBalancedSpan(source, index, "bracket", false, parse, index + 1);
      if (!bracket || bracket.error) return fail(bracket?.error ?? "Unclosed array subscript");
      const after = skipContinuations(source, bracket.endIndex + 1);
      const opEnd = source[after] === "+" ? skipContinuations(source, after + 1) : after;
      if (source[opEnd] === "=") {
        if (bracket.endIndex === index + 1) return fail("Empty array subscript");
        merge(bracket.hadDynamicExpansion, bracket.subshells);
        [wordStart, allowEmpty] = [opEnd + 1, true];
      }
    }
    const unexpected = `Unexpected '${character}' inside array initializer`;
    if (
      !allowEmpty &&
      (";&|(".includes(character) ||
        ("<>".includes(character) && source[skipContinuations(source, index + 1)] !== "("))
    )
      return fail(unexpected);
    const element = scanWord(source, wordStart, parse);
    if (element.error || (!allowEmpty && element.nextIndex <= wordStart))
      return fail(element.error ?? unexpected);
    merge(element.hadDynamicExpansion, element.subshells);
    index = element.nextIndex;
  }
  return fail("Unclosed array initializer");
}
