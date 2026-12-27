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
export type ShellEventsParser = (s: string, start: number, stop: boolean) => ParsedShellEvents;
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
const spanError = (error: string, endIndex = 0): SpanResult => ({
  raw: "",
  endIndex,
  subshells: [],
  error,
});

export function skipContinuations(source: string, start: number): number {
  while (source[start] === "\\" && source[start + 1] === "\n") start += 2;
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
  for (let i = contentStart; i < source.length; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === "'") {
      closeQuote = i;
      break;
    }
  }
  if (closeQuote === -1)
    return { value: "", endIndex: source.length, error: "Unclosed ANSI-C quoted string" };
  let value = "";
  let nul = false;
  const push = (chunk: string) => {
    if (nul) return;
    const hit = chunk.indexOf("\0");
    if (hit === -1) value += chunk;
    else {
      value += chunk.slice(0, hit);
      nul = true;
    }
  };
  for (let i = contentStart; i < closeQuote; i += 1) {
    if (source[i] !== "\\") {
      push(source[i]!);
      continue;
    }
    const next = source[++i];
    if (next === undefined || i >= closeQuote) break;
    const hit = ANSI_KEYS.indexOf(next);
    if (hit !== -1) push(ANSI_VALUES[hit]!);
    else if (next === "x" || next === "u" || next === "U") {
      const m = new RegExp(`^[0-9A-Fa-f]{1,${next === "x" ? 2 : next === "u" ? 4 : 8}}`).exec(
        source.slice(i + 1, closeQuote),
      )?.[0];
      const cp = m ? Number.parseInt(m, 16) : -1;
      if (!m || cp > 0x10ffff)
        return { value, endIndex: closeQuote, error: "Invalid ANSI-C escape" };
      push(String.fromCodePoint(cp));
      i += m.length;
    } else if (next >= "0" && next <= "7") {
      const m = /^[0-7]{1,3}/.exec(source.slice(i, closeQuote))![0];
      push(String.fromCharCode(Number.parseInt(m, 8) & 0xff));
      i += m.length - 1;
    } else if (next === "c") {
      if (i + 1 >= closeQuote || source[i + 1] === "\\")
        return { value, endIndex: closeQuote, error: "Invalid ANSI-C escape" };
      push(String.fromCharCode(source[++i]!.charCodeAt(0) & 0x1f));
    } else push(`\\${next}`);
  }
  return { value, endIndex: closeQuote, error: null as string | null };
}

function scanBacktick(source: string, start: number, dq: boolean, parse: ShellEventsParser) {
  let inner = "";
  const escapable = dq ? '$`\\"' : "$`\\";
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[++index];
      if (next === undefined) return spanError("Unclosed backtick substitution", start);
      if (next !== "\n") inner += escapable.includes(next) ? next : `\\${next}`;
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
  const ch = source[index];
  if (ch === "`") return scanBacktick(source, index, doubleQuoted, parse);
  const paren = (body: number, label: string): SpanResult => {
    const p = parse(source, body, true);
    return p.error || !p.closedByParen
      ? spanError(p.error ?? label, index)
      : {
          raw: source.slice(index, p.endIndex + 1),
          endIndex: p.endIndex,
          subshells: [p.events],
          error: null,
        };
  };
  if (allowProcess && (ch === "<" || ch === ">")) {
    const after = skipContinuations(source, index + 1);
    return source[after] === "(" ? paren(after + 1, "Unclosed process substitution") : null;
  }
  if (ch !== "$") return null;
  const first = skipContinuations(source, index + 1);
  const next = source[first];
  if (next === '"')
    return doubleQuoted ? null : spanError('Locale quoting ($"...") is not supported', index);
  if (next === "{") return scanBalancedSpan(source, index, "brace", doubleQuoted, parse, first + 1);
  if (next !== "(") return null;
  const second = skipContinuations(source, first + 1);
  if (source[second] === "(") {
    const arith = scanBalancedSpan(source, index, "arithmetic", false, parse, second + 1);
    if (arith !== null) return arith;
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
      else if (quote === null && (character === '"' || (character === "'" && !inDouble)))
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
      if (next !== "\n") {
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
    const ch = source[index]!;
    if ("&|()<>".includes(ch) && !(ch === "<" || ch === ">")) index += 1;
    else if (ch === ";") return bad("Unexpected ';' in [[ conditional expression");
    else if ((ch === "<" || ch === ">") && source[skipContinuations(source, index + 1)] === "(") {
      const proc = scanNestedExpansion(source, index, false, true, parse)!;
      if (proc.error) return bad(proc.error);
      hasContent = true;
      subshells.push(...proc.subshells);
      index = proc.endIndex + 1;
    } else if (ch === "<" || ch === ">") index += 1;
    else {
      const word = scanWord(source, index, parse);
      if (word.error || word.nextIndex <= index) return bad(word.error ?? `Unexpected '${ch}'`);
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
    const ch = source[index]!;
    if (ch === ")") {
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
      ";&|(".includes(ch) ||
      ((ch === "<" || ch === ">") && source[skipContinuations(source, index + 1)] !== "(")
    )
      return fail(`Unexpected '${ch}' inside array initializer`);
    const element = scanWord(source, index, parse);
    if (element.error || element.nextIndex <= index)
      return fail(element.error ?? `Unexpected '${ch}' inside array initializer`);
    hadDynamicExpansion ||= element.hadDynamicExpansion;
    subshells.push(...element.subshells);
    index = element.nextIndex;
  }
  return fail("Unclosed array initializer");
}
