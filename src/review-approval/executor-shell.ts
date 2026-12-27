import {
  isBareToken,
  type ShellEvent,
  type ShellOperator,
  type ShellToken,
} from "./executor-shell-unwrap.ts";
export * from "./executor-shell-unwrap.ts";

const REDIRECTION_PATTERN = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||<>|>&|<&|>|<)/;
const DYNAMIC_DOLLAR_PATTERN = /[A-Za-z_0-9{@*#?$!-]/;
const FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ANSI_ESCAPE_KEYS = "abeEfnrtv\\'\"?";
const ANSI_ESCAPE_VALUES = "\x07\x08\x1b\x1b\f\n\r\t\v\\'\"?";
interface SpanResult {
  readonly raw: string;
  readonly endIndex: number;
  readonly subshells: ShellEvent[][];
  readonly error: string | null;
}
interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly expandable: boolean;
}

const spanError = (error: string, endIndex = 0): SpanResult => ({
  raw: "",
  endIndex,
  subshells: [],
  error,
});

function scanAnsiC(source: string, start: number) {
  let value = "";
  for (let index = start + 2; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "'") return { value, endIndex: index, error: null as string | null };
    if (character !== "\\") {
      value += character;
      continue;
    }
    const next = source[++index];
    if (next === undefined) break;
    const escapeIndex = ANSI_ESCAPE_KEYS.indexOf(next);
    if (escapeIndex !== -1) value += ANSI_ESCAPE_VALUES[escapeIndex]!;
    else if (next === "x" || next === "u" || next === "U") {
      const limit = next === "x" ? 2 : next === "u" ? 4 : 8;
      const digits = new RegExp(`^[0-9A-Fa-f]{1,${limit}}`).exec(source.slice(index + 1))?.[0];
      const codePoint = digits ? Number.parseInt(digits, 16) : -1;
      if (!digits || codePoint > 0x10ffff)
        return { value, endIndex: index, error: "Invalid ANSI-C escape" };
      value += String.fromCodePoint(codePoint);
      index += digits.length;
    } else if (next >= "0" && next <= "7") {
      const digits = /^[0-7]{1,3}/.exec(source.slice(index))![0];
      value += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
      index += digits.length - 1;
    } else if (next === "c") {
      const control = source[++index];
      if (control === undefined) break;
      value += String.fromCharCode(control.charCodeAt(0) & 0x1f);
    } else value += `\\${next}`;
  }
  return { value, endIndex: source.length, error: "Unclosed ANSI-C quoted string" };
}

function scanBacktick(source: string, start: number, doubleQuoted: boolean): SpanResult {
  let inner = "";
  const escapable = doubleQuoted ? '$`\\"' : "$`\\";
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[++index];
      if (next === undefined) return spanError("Unclosed backtick substitution", start);
      inner += escapable.includes(next) ? next : `\\${next}`;
    } else if (character === "`") {
      const parsed = parseShellEvents(inner, 0, false);
      if (parsed.error) return spanError(parsed.error, start);
      return {
        raw: source.slice(start, index + 1),
        endIndex: index,
        subshells: [parsed.events],
        error: null,
      };
    } else inner += character;
  }
  return spanError("Unclosed backtick substitution", start);
}

function scanNestedExpansion(
  source: string,
  index: number,
  doubleQuoted: boolean,
): SpanResult | null {
  if (source[index] === "`") return scanBacktick(source, index, doubleQuoted);
  if (source[index] !== "$") return null;
  const next = source[index + 1];
  if (next === '"')
    return doubleQuoted ? null : spanError('Locale quoting ($"...") is not supported', index);
  if (next === "{") return scanBalancedSpan(source, index, "brace");
  if (next === "(") {
    if (source[index + 2] === "(") return scanBalancedSpan(source, index, "arithmetic");
    const parsed = parseShellEvents(source, index + 2, true);
    if (parsed.error || !parsed.closedByParen) {
      return spanError(parsed.error ?? "Unclosed command substitution", index);
    }
    return {
      raw: source.slice(index, parsed.endIndex + 1),
      endIndex: parsed.endIndex,
      subshells: [parsed.events],
      error: null,
    };
  }
  return null;
}

function scanBalancedSpan(source: string, start: number, mode: "brace" | "arithmetic"): SpanResult {
  const isBrace = mode === "brace";
  const offset = isBrace ? 2 : source.startsWith("$((", start) ? 3 : 2;
  if (isBrace && (source[start + 2] === undefined || " \t\n".includes(source[start + 2]!))) {
    return spanError("Unsupported command-style braced parameter expansion", start);
  }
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
    } else if (quote === null && character === "$" && source[index + 1] === "'") {
      const ansi = scanAnsiC(source, index);
      if (ansi.error) return spanError(ansi.error, index);
      index = ansi.endIndex;
    } else {
      const nested = scanNestedExpansion(source, index, quote === '"');
      if (nested) {
        if (nested.error) return nested;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (character === quote) quote = null;
      else if (quote === null && (character === "'" || character === '"')) quote = character;
      else if (quote === null && character === (isBrace ? "{" : "(")) depth += 1;
      else if (quote === null && character === (isBrace ? "}" : ")")) {
        depth -= 1;
        if (isBrace && depth === 0)
          return { raw: source.slice(start, index + 1), endIndex: index, subshells, error: null };
        if (!isBrace && depth === 1 && source[index + 1] === ")") {
          return {
            raw: source.slice(start, index + 2),
            endIndex: index + 1,
            subshells,
            error: null,
          };
        }
        if (!isBrace && depth === 0) break;
      }
    }
  }
  return spanError(
    isBrace ? "Unclosed braced parameter expansion" : "Unclosed or unbalanced arithmetic expansion",
    start,
  );
}

function scanExpandableText(text: string): { subshells: ShellEvent[][]; error: string | null } {
  const subshells: ShellEvent[][] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (character === "\\" && index + 1 < text.length) index += 1;
    else if (character === "$" && text[index + 1] === '"') continue;
    else {
      const nested = scanNestedExpansion(text, index, false);
      if (nested) {
        if (nested.error) return { subshells, error: nested.error };
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      }
    }
  }
  return { subshells, error: null };
}

function scanWord(source: string, start: number) {
  let value = "";
  let quoted: "none" | "single" | "double" = "none";
  let hadDynamicExpansion = false;
  let hadEscape = false;
  let quote: "'" | '"' | null = null;
  const subshells: ShellEvent[][] = [];
  const promote = (next: "single" | "double") => {
    if (next === "double" || quoted === "none") quoted = next;
  };
  const fail = (error: string) => ({
    value,
    quoted,
    hadDynamicExpansion,
    hadEscape,
    nextIndex: source.length,
    subshells,
    error,
  });
  let index = start;
  while (index < source.length) {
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
      const nested = scanNestedExpansion(source, index, quote === '"');
      if (nested) {
        if (nested.error) return fail(nested.error);
        value += nested.raw;
        hadDynamicExpansion = true;
        subshells.push(...nested.subshells);
        index = nested.endIndex;
      } else if (quote === '"' && character === '"') quote = null;
      else if (quote === null && " \t\n;&|()<>".includes(character)) break;
      else {
        if (character === "$" && DYNAMIC_DOLLAR_PATTERN.test(source[index + 1] ?? ""))
          hadDynamicExpansion = true;
        value += character;
      }
    }
    index += 1;
  }
  if (quote !== null) return fail(`Unclosed ${quote === "'" ? "single" : "double"}-quoted string`);
  return {
    value,
    quoted,
    hadDynamicExpansion,
    hadEscape,
    nextIndex: index,
    subshells,
    error: null as string | null,
  };
}

function scanConditionalBlock(source: string, start: number) {
  const subshells: ShellEvent[][] = [];
  for (let index = start; index < source.length;) {
    const character = source[index]!;
    if (" \t\n;&|()<>".includes(character)) index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else {
      const word = scanWord(source, index);
      if (word.error) return { endIndex: source.length, subshells, error: word.error };
      subshells.push(...word.subshells);
      index = word.nextIndex;
      if (word.value === "]]" && word.quoted === "none" && !word.hadEscape)
        return { endIndex: index, subshells, error: null as string | null };
    }
  }
  return { endIndex: source.length, subshells, error: "Unclosed [[ conditional expression" };
}

function consumeHeredocs(source: string, startIndex: number, heredocs: PendingHeredoc[]) {
  let index = startIndex;
  const subshells: ShellEvent[][] = [];
  for (const heredoc of heredocs.splice(0)) {
    const bodyLines: string[] = [];
    let closed = false;
    while (index < source.length) {
      const lineEnd = source.indexOf("\n", index);
      const rawLine = source.slice(index, lineEnd === -1 ? source.length : lineEnd);
      index = lineEnd === -1 ? source.length : lineEnd + 1;
      if ((heredoc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine) === heredoc.delimiter) {
        closed = true;
        break;
      }
      bodyLines.push(rawLine);
    }
    if (!closed)
      return {
        nextIndex: source.length,
        subshells,
        error: `Unterminated heredoc delimiter "${heredoc.delimiter}"`,
      };
    if (heredoc.expandable && bodyLines.length > 0) {
      const expanded = scanExpandableText(bodyLines.join("\n"));
      if (expanded.error) return { nextIndex: source.length, subshells, error: expanded.error };
      subshells.push(...expanded.subshells);
    }
  }
  return { nextIndex: index, subshells, error: null as string | null };
}

function consumeRedirection(source: string, index: number, heredocs: PendingHeredoc[]) {
  const operator = REDIRECTION_PATTERN.exec(source.slice(index, index + 4))![0];
  let cursor = index + operator.length;
  while (source[cursor] === " " || source[cursor] === "\t") cursor += 1;
  const target = scanWord(source, cursor);
  const error = target.error ?? (target.nextIndex === cursor ? "Missing redirection target" : null);
  if (error)
    return { nextIndex: source.length, stdin: false, subshells: [] as ShellEvent[][], error };
  if (operator === "<<" || operator === "<<-") {
    heredocs.push({
      delimiter: target.value,
      stripTabs: operator === "<<-",
      expandable: target.quoted === "none" && !target.hadEscape,
    });
  }
  return {
    nextIndex: target.nextIndex,
    stdin: operator.startsWith("<"),
    subshells: target.subshells,
    error: null as string | null,
  };
}

interface ParsedShellEvents {
  readonly events: ShellEvent[];
  readonly endIndex: number;
  readonly closedByParen: boolean;
  readonly error: string | null;
}

function consumeShellWord(source: string, index: number, tokens: ShellToken[]) {
  const word = scanWord(source, index);
  if (word.error)
    return { nextIndex: source.length, subshells: [] as ShellEvent[][], error: word.error };
  const isDescriptor =
    isBareToken(word) &&
    !word.hadDynamicExpansion &&
    /^[0-9]+$/.test(word.value) &&
    (source[word.nextIndex] === ">" || source[word.nextIndex] === "<") &&
    source[word.nextIndex + 1] !== "(";
  if (isDescriptor)
    return {
      nextIndex: word.nextIndex,
      subshells: [] as ShellEvent[][],
      error: null as string | null,
    };
  if (tokens.length === 0 && word.value === "[[" && isBareToken(word)) {
    const block = scanConditionalBlock(source, word.nextIndex);
    if (block.error)
      return { nextIndex: source.length, subshells: [] as ShellEvent[][], error: block.error };
    tokens.push({ value: "[[", quoted: "none", hadDynamicExpansion: false, hadEscape: false });
    return { nextIndex: block.endIndex, subshells: block.subshells, error: null as string | null };
  }
  tokens.push({
    value: word.value,
    quoted: word.quoted,
    hadDynamicExpansion: word.hadDynamicExpansion,
    hadEscape: word.hadEscape,
  });
  return { nextIndex: word.nextIndex, subshells: word.subshells, error: null as string | null };
}

function parseShellEvents(
  source: string,
  startIndex: number,
  stopAtParen: boolean,
): ParsedShellEvents {
  const events: ShellEvent[] = [];
  let tokens: ShellToken[] = [];
  let stdinRedirect = false;
  let pendingSubshells: ShellEvent[][] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let parenthesisDepth = 0;
  const flush = (): void => {
    if (tokens.length > 0 || stdinRedirect) {
      events.push({ kind: "segment", tokens, stdinRedirect });
      tokens = [];
      stdinRedirect = false;
    }
    for (const inner of pendingSubshells)
      events.push({ kind: "subshellEnter" }, ...inner, { kind: "subshellExit" });
    pendingSubshells = [];
  };
  const fail = (error: string): ParsedShellEvents => {
    events.push({ kind: "syntaxError", message: error });
    return { events, endIndex: source.length, closedByParen: false, error };
  };
  for (let index = startIndex; index < source.length;) {
    const character = source[index]!;
    if (character === " " || character === "\t") index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else if (character === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if (character === "\n") {
      flush();
      events.push({ kind: "operator", operator: "\n" });
      index += 1;
      if (pendingHeredocs.length > 0) {
        const consumed = consumeHeredocs(source, index, pendingHeredocs);
        if (consumed.error) return fail(consumed.error);
        pendingSubshells.push(...consumed.subshells);
        flush();
        index = consumed.nextIndex;
      }
    } else if ((character === "<" || character === ">") && source[index + 1] === "(") {
      return fail("Process substitution is not supported");
    } else if (REDIRECTION_PATTERN.test(source.slice(index, index + 4))) {
      const result = consumeRedirection(source, index, pendingHeredocs);
      if (result.error) return fail(result.error);
      if (result.stdin) stdinRedirect = true;
      pendingSubshells.push(...result.subshells);
      index = result.nextIndex;
    } else if (
      source.startsWith("((", index) &&
      (tokens.length === 0 ||
        (tokens.length === 1 && tokens[0]!.value === "for" && isBareToken(tokens[0]!)))
    ) {
      const arithmetic = scanBalancedSpan(source, index, "arithmetic");
      if (arithmetic.error) return fail(arithmetic.error);
      pendingSubshells.push(...arithmetic.subshells);
      index = arithmetic.endIndex + 1;
    } else if (
      source.startsWith("&&", index) ||
      source.startsWith("||", index) ||
      source.startsWith("|&", index)
    ) {
      flush();
      events.push({
        kind: "operator",
        operator: source.startsWith("|&", index)
          ? "|"
          : (source.slice(index, index + 2) as ShellOperator),
      });
      index += 2;
    } else if (";|&".includes(character)) {
      flush();
      events.push({
        kind: "operator",
        operator: character === "&" ? ";" : (character as ShellOperator),
      });
      index += 1;
    } else if (character === "(") {
      if (
        tokens.length === 1 &&
        isBareToken(tokens[0]!) &&
        FUNCTION_NAME_PATTERN.test(tokens[0]!.value) &&
        /^[ \t]*\)/.test(source.slice(index + 1))
      ) {
        return fail("Function definitions are not supported");
      }
      flush();
      parenthesisDepth += 1;
      events.push({ kind: "subshellEnter" });
      index += 1;
    } else if (character === ")") {
      if (parenthesisDepth === 0) {
        if (!stopAtParen) return fail("Unbalanced closing parenthesis");
        flush();
        if (pendingHeredocs.length > 0)
          return fail(`Unterminated heredoc delimiter "${pendingHeredocs[0]!.delimiter}"`);
        return { events, endIndex: index, closedByParen: true, error: null };
      }
      flush();
      parenthesisDepth -= 1;
      events.push({ kind: "subshellExit" });
      index += 1;
    } else {
      const consumed = consumeShellWord(source, index, tokens);
      if (consumed.error) return fail(consumed.error);
      pendingSubshells.push(...consumed.subshells);
      index = consumed.nextIndex;
    }
  }
  flush();
  if (parenthesisDepth > 0 || stopAtParen) return fail("Unclosed subshell parenthesis");
  if (pendingHeredocs.length > 0)
    return fail(`Unterminated heredoc delimiter "${pendingHeredocs[0]!.delimiter}"`);
  return { events, endIndex: startIndex, closedByParen: false, error: null };
}

export function tokenizeShellEvents(command: string): ShellEvent[] {
  return parseShellEvents(command.replace(/\r\n?/g, "\n"), 0, false).events;
}
