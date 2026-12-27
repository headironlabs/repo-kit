import {
  scanArrayInitializer,
  scanBalancedSpan,
  scanConditionalBlock,
  scanWord,
  type ParsedShellEvents,
  type ShellEvent,
  type ShellOperator,
  type ShellToken,
  type WordScanResult,
} from "./executor-shell-spans.ts";

export type { ShellEvent, ShellOperator, ShellToken };
export const CONTROL_FLOW_PREFIX_KEYWORDS = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "{",
]);
export const isBareToken = (token: ShellToken): boolean =>
  token.quoted === "none" && !token.hadEscape;

const REDIRECTION_PATTERN = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||<>|>&|<&|>|<)/;
const DESCRIPTOR_PATTERN = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ARRAY_ASSIGN_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;
const ASSIGNMENT_DECLARATIONS = new Set(["local", "declare", "typeset", "readonly", "export"]);
const DECLARATION_FLAG_PATTERN = /^-(?:[A-Za-z]+|-)$/;
const EMPTY_PARENS_PATTERN = /^\([ \t]*\)/;
const COMPOUND_OPENER_PATTERN =
  /^(?:\{|\(|\[\[|\(\(|(?:if|for|while|until|case|select)(?=$|[ \t\n;&|()<>]))/;

interface CaseFrame {
  readonly depth: number;
  expectingPattern: boolean;
  sawOpen: boolean;
  hasPattern: boolean;
}
type LoopState = "none" | "afterKeyword" | "afterName" | "inList" | "afterArithmetic";
interface ParserState {
  events: ShellEvent[];
  tokens: ShellToken[];
  stdinRedirect: boolean;
  pendingSubshells: ShellEvent[][];
  depth: number;
  caseStack: CaseFrame[];
  caseHeader: { sawSubject: boolean } | null;
  loopHeader: LoopState;
}
type Step = { readonly nextIndex: number; readonly error: string | null };
const ok = (nextIndex: number): Step => ({ nextIndex, error: null });
const failStep = (source: string, error: string): Step => ({ nextIndex: source.length, error });
const isPrefix = (token: ShellToken) =>
  isBareToken(token) && CONTROL_FLOW_PREFIX_KEYWORDS.has(token.value);
const isAtCommandPosition = (tokens: readonly ShellToken[]) => tokens.every(isPrefix);
const bare = (value: string): ShellToken => ({
  value,
  quoted: "none",
  hadDynamicExpansion: false,
  hadEscape: false,
});
const toToken = (word: WordScanResult): ShellToken => ({
  value: word.value,
  quoted: word.quoted,
  hadDynamicExpansion: word.hadDynamicExpansion,
  hadEscape: word.hadEscape,
  ...(word.hasBareAssignmentPrefix ? { hasBareAssignmentPrefix: true } : {}),
});

function isFunctionHeaderPrefix(tokens: readonly ShellToken[]): boolean {
  let index = 0;
  while (index < tokens.length && isPrefix(tokens[index]!)) index += 1;
  return (
    index === tokens.length ||
    (index === tokens.length - 1 &&
      isBareToken(tokens[index]!) &&
      tokens[index]!.value === "function")
  );
}

function isAssignmentContext(tokens: readonly ShellToken[]): boolean {
  let sawDeclaration = false;
  for (const token of tokens) {
    if (isPrefix(token)) continue;
    if (isBareToken(token) && ASSIGNMENT_DECLARATIONS.has(token.value)) sawDeclaration = true;
    else if (
      !token.hasBareAssignmentPrefix &&
      !(sawDeclaration && isBareToken(token) && DECLARATION_FLAG_PATTERN.test(token.value))
    )
      return false;
  }
  return true;
}

function skipSpaces(source: string, start: number, includeNewlines: boolean): number {
  let cursor = start;
  while (cursor < source.length) {
    const character = source[cursor]!;
    if ((includeNewlines ? " \t\n" : " \t").includes(character)) cursor += 1;
    else if (character === "\\" && source[cursor + 1] === "\n") cursor += 2;
    else if (includeNewlines && character === "#")
      while (cursor < source.length && source[cursor] !== "\n") cursor += 1;
    else break;
  }
  return cursor;
}

function flushState(state: ParserState, emitSegment = true): void {
  if (emitSegment && (state.tokens.length > 0 || state.stdinRedirect))
    state.events.push({
      kind: "segment",
      tokens: state.tokens,
      stdinRedirect: state.stdinRedirect,
    });
  state.tokens = [];
  state.stdinRedirect = false;
  for (const inner of state.pendingSubshells)
    state.events.push({ kind: "subshellEnter" }, ...inner, { kind: "subshellExit" });
  state.pendingSubshells = [];
}

function emitOperator(state: ParserState, operator: ShellOperator): void {
  flushState(state);
  state.loopHeader = "none";
  state.events.push({ kind: "operator", operator });
}

function enterSubshell(state: ParserState): void {
  flushState(state);
  state.loopHeader = "none";
  state.depth += 1;
  state.events.push({ kind: "subshellEnter" });
}

function consumeAdjacentParen(source: string, word: WordScanResult, state: ParserState): Step {
  if (isPrefix(word) && word.value !== "{") {
    state.tokens.push(toToken(word));
    state.pendingSubshells.push(...word.subshells);
    return ok(word.nextIndex);
  }
  const emptyParens = EMPTY_PARENS_PATTERN.exec(source.slice(word.nextIndex));
  if (
    emptyParens &&
    isFunctionHeaderPrefix(state.tokens) &&
    isBareToken(word) &&
    !word.hadDynamicExpansion &&
    FUNCTION_NAME_PATTERN.test(word.value)
  ) {
    const afterParens = word.nextIndex + emptyParens[0].length;
    if (!COMPOUND_OPENER_PATTERN.test(source.slice(skipSpaces(source, afterParens, true))))
      return failStep(source, "Expected compound command after ()");
    const last = state.tokens.at(-1);
    if (!last || !isBareToken(last) || last.value !== "function")
      state.tokens.push(bare("function"));
    state.tokens.push(bare(word.value));
    return ok(afterParens);
  }
  if (
    isAssignmentContext(state.tokens) &&
    isBareToken(word) &&
    ARRAY_ASSIGN_NAME_PATTERN.test(word.value)
  ) {
    const array = scanArrayInitializer(source, word.nextIndex, parseShellEvents);
    if (array.error) return failStep(source, array.error);
    state.tokens.push({
      ...toToken(word),
      value: `${word.value}${array.raw}`,
      hadDynamicExpansion: word.hadDynamicExpansion || array.hadDynamicExpansion,
      hasBareAssignmentPrefix: true,
    });
    state.pendingSubshells.push(...word.subshells, ...array.subshells);
    return ok(array.endIndex + 1);
  }
  return failStep(source, "Unexpected '(' following word");
}

function consumeWord(source: string, index: number, state: ParserState): Step {
  const word = scanWord(source, index, parseShellEvents);
  if (word.error) return failStep(source, word.error);
  if (word.nextIndex <= index) return failStep(source, `Unexpected '${source[index]}'`);
  const topCase = state.caseStack.at(-1);
  if (topCase?.depth === state.depth && topCase.expectingPattern) {
    if (!topCase.sawOpen && !topCase.hasPattern && isBareToken(word) && word.value === "esac") {
      state.caseStack.pop();
      state.tokens.push(bare("esac"));
      return ok(word.nextIndex);
    }
    topCase.hasPattern = true;
    state.pendingSubshells.push(...word.subshells);
    return ok(word.nextIndex);
  }
  if (
    isBareToken(word) &&
    !word.hadDynamicExpansion &&
    DESCRIPTOR_PATTERN.test(word.value) &&
    (source[word.nextIndex] === ">" || source[word.nextIndex] === "<") &&
    source[word.nextIndex + 1] !== "("
  )
    return ok(word.nextIndex);
  if (source[word.nextIndex] === "(") return consumeAdjacentParen(source, word, state);
  if (state.caseHeader) {
    state.tokens.push(toToken(word));
    state.pendingSubshells.push(...word.subshells);
    if (!state.caseHeader.sawSubject) state.caseHeader.sawSubject = true;
    else if (isBareToken(word) && word.value === "in") {
      state.caseHeader = null;
      flushState(state);
      state.caseStack.push({
        depth: state.depth,
        expectingPattern: true,
        sawOpen: false,
        hasPattern: false,
      });
    } else return failStep(source, "Expected 'in' in case statement");
    return ok(word.nextIndex);
  }
  if (
    isAtCommandPosition(state.tokens) &&
    isBareToken(word) &&
    word.value === "[[" &&
    (word.nextIndex === source.length || " \t\n".includes(source[word.nextIndex]!))
  ) {
    const block = scanConditionalBlock(source, word.nextIndex, parseShellEvents);
    if (block.error) return failStep(source, block.error);
    state.tokens.push(bare("[["));
    state.pendingSubshells.push(...block.subshells);
    return ok(block.endIndex);
  }
  if (state.tokens.length === 0 && isBareToken(word) && word.value === "esac") {
    if (!topCase || topCase.depth !== state.depth)
      return failStep(source, "Unexpected 'esac' outside case statement");
    state.caseStack.pop();
    state.tokens.push(bare("esac"));
    return ok(word.nextIndex);
  }
  if (
    (state.loopHeader === "afterName" || state.loopHeader === "afterArithmetic") &&
    isBareToken(word) &&
    word.value === "do"
  ) {
    emitOperator(state, ";");
    state.tokens.push(bare("do"));
    return ok(word.nextIndex);
  }
  if (isAtCommandPosition(state.tokens) && isBareToken(word) && word.value === "case")
    state.caseHeader = { sawSubject: false };
  else if (
    isAtCommandPosition(state.tokens) &&
    isBareToken(word) &&
    (word.value === "for" || word.value === "select")
  )
    state.loopHeader = "afterKeyword";
  else if (state.loopHeader === "afterKeyword") state.loopHeader = "afterName";
  else if (state.loopHeader === "afterName" && isBareToken(word) && word.value === "in")
    state.loopHeader = "inList";
  state.tokens.push(toToken(word));
  state.pendingSubshells.push(...word.subshells);
  return ok(word.nextIndex);
}

function stepCasePattern(source: string, index: number, top: CaseFrame, state: ParserState): Step {
  const character = source[index]!;
  if (character === "(" && !top.sawOpen && !top.hasPattern) {
    top.sawOpen = true;
    return ok(index + 1);
  }
  if (character === "|" && source[index + 1] !== "|" && source[index + 1] !== "&") {
    if (!top.hasPattern) return failStep(source, "Empty case pattern before '|'");
    top.hasPattern = false;
    return ok(index + 1);
  }
  if (character === ")") {
    if (!top.hasPattern) return failStep(source, "Empty case pattern before ')'");
    flushState(state, false);
    Object.assign(top, { expectingPattern: false, sawOpen: false, hasPattern: false });
    return ok(index + 1);
  }
  return ";&|(".includes(character) ||
    ((character === "<" || character === ">") && source[index + 1] !== "(")
    ? failStep(source, `Unexpected '${character}' in case pattern`)
    : consumeWord(source, index, state);
}

function stepCommand(source: string, index: number, state: ParserState): Step {
  const character = source[index]!;
  const isProcess = (character === "<" || character === ">") && source[index + 1] === "(";
  if (
    source.startsWith(";;&", index) ||
    source.startsWith(";;", index) ||
    source.startsWith(";&", index)
  ) {
    const top = state.caseStack.at(-1);
    if (!top || top.depth !== state.depth || top.expectingPattern)
      return failStep(source, "Unexpected case terminator");
    emitOperator(state, ";");
    Object.assign(top, { expectingPattern: true, sawOpen: false, hasPattern: false });
    return ok(index + (source.startsWith(";;&", index) ? 3 : 2));
  }
  if (!isProcess && REDIRECTION_PATTERN.test(source.slice(index, index + 4))) {
    const operator = REDIRECTION_PATTERN.exec(source.slice(index, index + 4))![0];
    if (operator === "<<" || operator === "<<-")
      return failStep(
        source,
        "Multiline heredocs (<<, <<-) are not supported in frozen executor scripts",
      );
    const cursor = skipSpaces(source, index + operator.length, false);
    if (cursor >= source.length || source[cursor] === "#")
      return failStep(source, "Missing redirection target");
    const target = scanWord(source, cursor, parseShellEvents);
    const error =
      target.error ?? (target.nextIndex === cursor ? "Missing redirection target" : null);
    if (error) return failStep(source, error);
    if (operator.startsWith("<")) state.stdinRedirect = true;
    state.pendingSubshells.push(...target.subshells);
    return ok(target.nextIndex);
  }
  if (
    source.startsWith("((", index) &&
    state.tokens.every((token) => isPrefix(token) || (isBareToken(token) && token.value === "for"))
  ) {
    const arith = scanBalancedSpan(source, index, "arithmetic", false, parseShellEvents);
    if (arith?.error) return failStep(source, arith.error);
    if (arith) {
      state.pendingSubshells.push(...arith.subshells);
      if (state.loopHeader === "afterKeyword") state.loopHeader = "afterArithmetic";
      return ok(arith.endIndex + 1);
    }
    enterSubshell(state);
    return ok(index + 1);
  }
  if (
    source.startsWith("&&", index) ||
    source.startsWith("||", index) ||
    source.startsWith("|&", index)
  ) {
    if (state.caseHeader) return failStep(source, "Expected 'in' in case statement");
    emitOperator(
      state,
      source.startsWith("|&", index) ? "|" : (source.slice(index, index + 2) as ShellOperator),
    );
    return ok(index + 2);
  }
  if (";|&".includes(character)) {
    if (state.caseHeader) return failStep(source, "Expected 'in' in case statement");
    emitOperator(state, character === "&" ? ";" : (character as ShellOperator));
    return ok(index + 1);
  }
  if (character === "(") {
    if (state.caseHeader) return failStep(source, "Expected 'in' in case statement");
    enterSubshell(state);
    return ok(index + 1);
  }
  return consumeWord(source, index, state);
}

function parseShellEvents(source: string, start: number, stopAtParen: boolean): ParsedShellEvents {
  const state: ParserState = {
    events: [],
    tokens: [],
    stdinRedirect: false,
    pendingSubshells: [],
    depth: 0,
    caseStack: [],
    caseHeader: null,
    loopHeader: "none",
  };
  const fail = (error: string): ParsedShellEvents => {
    state.events.push({ kind: "syntaxError", message: error });
    return { events: state.events, endIndex: source.length, closedByParen: false, error };
  };
  for (let index = start; index < source.length;) {
    const character = source[index]!;
    const top = state.caseStack.at(-1);
    const inPattern = top?.depth === state.depth && top.expectingPattern;
    if (character === " " || character === "\t") index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else if (character === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if (character === "\n") {
      if (!inPattern && !state.caseHeader) emitOperator(state, "\n");
      index += 1;
    } else if (inPattern) {
      const step = stepCasePattern(source, index, top, state);
      if (step.error) return fail(step.error);
      index = step.nextIndex;
    } else if (character === ")") {
      if (top?.depth === state.depth) return fail("Unclosed case statement");
      if (state.depth === 0) {
        if (!stopAtParen) return fail("Unbalanced closing parenthesis");
        flushState(state);
        return state.caseStack.length > 0 || state.caseHeader
          ? fail("Unclosed case statement")
          : { events: state.events, endIndex: index, closedByParen: true, error: null };
      }
      flushState(state);
      state.loopHeader = "none";
      state.depth -= 1;
      state.events.push({ kind: "subshellExit" });
      index += 1;
    } else {
      const step = stepCommand(source, index, state);
      if (step.error) return fail(step.error);
      index = step.nextIndex;
    }
  }
  flushState(state);
  if (state.caseStack.length > 0 || state.caseHeader) return fail("Unclosed case statement");
  if (state.depth > 0 || stopAtParen) return fail("Unclosed subshell parenthesis");
  return { events: state.events, endIndex: start, closedByParen: false, error: null };
}

export function tokenizeShellEvents(source: string): ShellEvent[] {
  return parseShellEvents(source.replace(/\r\n?/g, "\n"), 0, false).events;
}
