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
export interface ParsedShellEvents {
  readonly events: ShellEvent[];
  readonly endIndex: number;
  readonly closedByParen: boolean;
  readonly error: string | null;
}
export type ShellEventsParser = (source: string, start: number, stop: boolean) => ParsedShellEvents;
export interface SpanResult {
  readonly raw: string;
  readonly endIndex: number;
  readonly subshells: ShellEvent[][];
  readonly error: string | null;
}
export interface WordScanResult extends ShellToken {
  readonly hasBareAssignmentPrefix: boolean;
  readonly nextIndex: number;
  readonly subshells: ShellEvent[][];
  readonly error: string | null;
}

const DYNAMIC_DOLLAR = /[A-Za-z_0-9{@*#?$!-]/;
const BARE_ASSIGN_PREFIX = /^(?:[A-Za-z_]|\\\n)(?:[A-Za-z0-9_]|\\\n)*(?:\+|\\\n)?=/;
const ANSI_KEYS = "abeEfnrtv\\'\"?";
const ANSI_VALUES = "\x07\x08\x1b\x1b\f\n\r\t\v\\'\"?";
const spanError = (error: string, endIndex = 0): SpanResult => ({
  raw: "",
  endIndex,
  subshells: [],
  error,
});

export function scanAnsiC(source: string, start: number) {
  let value = "";
  let truncated = false;
  const append = (chunk: string) => {
    if (truncated) return;
    const nulIndex = chunk.indexOf("\0");
    if (nulIndex === -1) value += chunk;
    else {
      value += chunk.slice(0, nulIndex);
      truncated = true;
    }
  };
  for (let index = start + 2; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "'") return { value, endIndex: index, error: null as string | null };
    if (character !== "\\") {
      append(character);
      continue;
    }
    const next = source[++index];
    if (next === undefined) break;
    const hit = ANSI_KEYS.indexOf(next);
    if (hit !== -1) append(ANSI_VALUES[hit]!);
    else if (next === "x" || next === "u" || next === "U") {
      const limit = next === "x" ? 2 : next === "u" ? 4 : 8;
      const digits = new RegExp(`^[0-9A-Fa-f]{1,${limit}}`).exec(source.slice(index + 1))?.[0];
      const codePoint = digits ? Number.parseInt(digits, 16) : -1;
      if (!digits || codePoint > 0x10ffff)
        return { value, endIndex: index, error: "Invalid ANSI-C escape" };
      append(String.fromCodePoint(codePoint));
      index += digits.length;
    } else if (next >= "0" && next <= "7") {
      const digits = /^[0-7]{1,3}/.exec(source.slice(index))![0];
      append(String.fromCharCode(Number.parseInt(digits, 8) & 0xff));
      index += digits.length - 1;
    } else if (next === "c") {
      const control = source[++index];
      if (control === undefined) break;
      append(String.fromCharCode(control.charCodeAt(0) & 0x1f));
    } else append(`\\${next}`);
  }
  return { value, endIndex: source.length, error: "Unclosed ANSI-C quoted string" };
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
      inner += escapable.includes(next) ? next : `\\${next}`;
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

const scanParenSub = (source: string, start: number, label: string, parse: ShellEventsParser) => {
  const parsed = parse(source, start + 2, true);
  return parsed.error || !parsed.closedByParen
    ? spanError(parsed.error ?? label, start)
    : {
        raw: source.slice(start, parsed.endIndex + 1),
        endIndex: parsed.endIndex,
        subshells: [parsed.events],
        error: null,
      };
};

export function scanNestedExpansion(
  source: string,
  index: number,
  doubleQuoted: boolean,
  allowProcess: boolean,
  parse: ShellEventsParser,
): SpanResult | null {
  const character = source[index];
  if (character === "`") return scanBacktick(source, index, doubleQuoted, parse);
  if (allowProcess && (character === "<" || character === ">") && source[index + 1] === "(")
    return scanParenSub(source, index, "Unclosed process substitution", parse);
  if (character !== "$") return null;
  const next = source[index + 1];
  if (next === '"')
    return doubleQuoted ? null : spanError('Locale quoting ($"...") is not supported', index);
  if (next === "{") return scanBalancedSpan(source, index, "brace", doubleQuoted, parse);
  if (next !== "(") return null;
  if (source[index + 2] === "(") {
    const arithmetic = scanBalancedSpan(source, index, "arithmetic", false, parse);
    if (arithmetic !== null) return arithmetic;
  }
  return scanParenSub(source, index, "Unclosed command substitution", parse);
}

export function scanBalancedSpan(
  source: string,
  start: number,
  mode: "brace" | "arithmetic",
  outerDoubleQuoted: boolean,
  parse: ShellEventsParser,
): SpanResult | null {
  const isBrace = mode === "brace";
  const insideDoubleQuotes = isBrace && outerDoubleQuoted;
  const offset = isBrace ? 2 : source.startsWith("$((", start) ? 3 : 2;
  if (isBrace && (source[start + 2] === undefined || " \t\n".includes(source[start + 2]!)))
    return spanError("Unsupported command-style braced parameter expansion", start);
  const subshells: ShellEvent[][] = [];
  let depth = isBrace ? 1 : 2;
  let quote: "'" | '"' | null = null;
  for (let index = start + offset; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
    } else if (character === "\\") {
      if (++index >= source.length)
        return spanError(`Trailing backslash in ${mode} expansion`, index);
    } else if (
      quote === null &&
      !insideDoubleQuotes &&
      character === "$" &&
      source[index + 1] === "'"
    ) {
      const ansi = scanAnsiC(source, index);
      if (ansi.error) return spanError(ansi.error, index);
      index = ansi.endIndex;
    } else {
      const nested = scanNestedExpansion(
        source,
        index,
        quote === '"' || insideDoubleQuotes,
        isBrace && !outerDoubleQuoted && quote === null,
        parse,
      );
      if (nested) {
        if (nested.error) return nested;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (character === quote) quote = null;
      else if (quote === null && (character === '"' || (character === "'" && !insideDoubleQuotes)))
        quote = character;
      else if (!isBrace && quote === null && character === "(") depth += 1;
      else if (quote === null && character === (isBrace ? "}" : ")")) {
        depth -= 1;
        if (isBrace && depth === 0)
          return { raw: source.slice(start, index + 1), endIndex: index, subshells, error: null };
        if (!isBrace && depth === 1)
          return source[index + 1] === ")"
            ? { raw: source.slice(start, index + 2), endIndex: index + 1, subshells, error: null }
            : null;
      }
    }
  }
  return spanError(
    isBrace ? "Unclosed braced parameter expansion" : "Unclosed or unbalanced arithmetic expansion",
    start,
  );
}

export function scanWord(source: string, start: number, parse: ShellEventsParser): WordScanResult {
  const hasBareAssignmentPrefix = BARE_ASSIGN_PREFIX.test(source.slice(start));
  let value = "";
  let quoted: "none" | "single" | "double" = "none";
  let hadDynamicExpansion = false;
  let hadEscape = false;
  let quote: "'" | '"' | null = null;
  const subshells: ShellEvent[][] = [];
  const promote = (next: "single" | "double") => {
    if (next === "double" || quoted === "none") quoted = next;
  };
  const fail = (error: string): WordScanResult => ({
    value,
    quoted,
    hadDynamicExpansion,
    hadEscape,
    hasBareAssignmentPrefix,
    nextIndex: source.length,
    subshells,
    error,
  });
  let index = start;
  for (; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      else value += character;
    } else if (quote === null && character === "$" && source[index + 1] === "'") {
      const ansi = scanAnsiC(source, index);
      if (ansi.error) return fail(ansi.error);
      value += ansi.value;
      promote("single");
      hadEscape = true;
      index = ansi.endIndex;
    } else if (quote === null && (character === "'" || character === '"')) {
      quote = character;
      promote(character === "'" ? "single" : "double");
    } else if (character === "\\") {
      const next = source[++index];
      if (next === undefined) return fail("Trailing lone backslash");
      hadEscape = true;
      if (next !== "\n") value += quote === '"' && !'"\\`$'.includes(next) ? `\\${next}` : next;
    } else {
      const nested = scanNestedExpansion(source, index, quote === '"', quote === null, parse);
      if (nested) {
        if (nested.error) return fail(nested.error);
        value += nested.raw;
        hadDynamicExpansion = true;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (quote === '"' && character === '"') quote = null;
      else if (quote === null && " \t\n;&|()<>".includes(character)) break;
      else {
        if (character === "$" && DYNAMIC_DOLLAR.test(source[index + 1] ?? ""))
          hadDynamicExpansion = true;
        value += character;
      }
    }
  }
  if (quote !== null) return fail(`Unclosed ${quote === "'" ? "single" : "double"}-quoted string`);
  return {
    value,
    quoted,
    hadDynamicExpansion,
    hadEscape,
    hasBareAssignmentPrefix,
    nextIndex: index,
    subshells,
    error: null,
  };
}

export function scanConditionalBlock(source: string, start: number, parse: ShellEventsParser) {
  const subshells: ShellEvent[][] = [];
  for (let index = start; index < source.length;) {
    const character = source[index]!;
    if (" \t\n;&|()".includes(character)) index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else if (character === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if ((character === "<" || character === ">") && source[index + 1] === "(") {
      const process = scanNestedExpansion(source, index, false, true, parse)!;
      if (process.error) return { endIndex: source.length, subshells, error: process.error };
      subshells.push(...process.subshells);
      index = process.endIndex + 1;
    } else if (character === "<" || character === ">") index += 1;
    else {
      const word = scanWord(source, index, parse);
      if (word.error || word.nextIndex <= index)
        return {
          endIndex: source.length,
          subshells,
          error: word.error ?? `Unexpected '${character}'`,
        };
      subshells.push(...word.subshells);
      index = word.nextIndex;
      if (word.value === "]]" && word.quoted === "none" && !word.hadEscape)
        return { endIndex: index, subshells, error: null as string | null };
    }
  }
  return { endIndex: source.length, subshells, error: "Unclosed [[ conditional expression" };
}

export function scanArrayInitializer(source: string, start: number, parse: ShellEventsParser) {
  const subshells: ShellEvent[][] = [];
  let hadDynamicExpansion = false;
  const fail = (error: string) => ({
    ...spanError(error, source.length),
    hadDynamicExpansion: false,
  });
  for (let index = start + 1; index < source.length;) {
    const character = source[index]!;
    if (" \t\n".includes(character)) index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else if (character === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if (character === ")") {
      const after = source[index + 1];
      if (
        after !== undefined &&
        !" \t\n;&|<>()".includes(after) &&
        !(after === "\\" && source[index + 2] === "\n")
      )
        return fail("Unexpected trailing character after array initializer");
      return {
        raw: source.slice(start, index + 1),
        endIndex: index,
        subshells,
        hadDynamicExpansion,
        error: null as string | null,
      };
    } else if (
      ";&|(".includes(character) ||
      ((character === "<" || character === ">") && source[index + 1] !== "(")
    )
      return fail(`Unexpected '${character}' inside array initializer`);
    else {
      const element = scanWord(source, index, parse);
      if (element.error || element.nextIndex <= index)
        return fail(element.error ?? `Unexpected '${character}' inside array initializer`);
      hadDynamicExpansion ||= element.hadDynamicExpansion;
      subshells.push(...element.subshells);
      index = element.nextIndex;
    }
  }
  return fail("Unclosed array initializer");
}
