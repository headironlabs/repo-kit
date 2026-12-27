import {
  scanArrayInitializer,
  scanBalancedSpan,
  scanConditionalBlock,
  scanWord,
  skipContinuations,
  skipTrivia,
  type ParsedShellEvents,
  type ShellEvent,
  type ShellOperator,
  type ShellToken,
  type WordScanResult,
} from "./executor-shell-spans.ts";

export type { ShellEvent, ShellOperator, ShellToken };
export const CONTROL_FLOW_PREFIX_KEYWORDS = new Set(
  "! if then elif else while until do {".split(" "),
);
export const isBareToken = (token: ShellToken): boolean =>
  token.quoted === "none" && !token.hadEscape;

const CASE_TERMINATORS = ";;& ;; ;&".split(" ");
const REDIRECTION_OPERATORS = "<<< <<- << &>> &> >> >| <> >& <& > <".split(" ");
const CONTROL_OPERATORS = "&& || |& ; | &".split(" ");
const DESCRIPTOR_PATTERN = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const ARRAY_ASSIGN_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*\+?=$/;
const ASSIGNMENT_DECLARATIONS = new Set("local declare typeset readonly export".split(" "));
const DECLARATION_FLAG_PATTERN = /^(?:[-+][A-Za-z]+|--)$/;
const COMPOUND_KEYWORDS = new Set("{ [[ if for while until case select".split(" "));
const RESERVED_WORDS = new Set([
  ...CONTROL_FLOW_PREFIX_KEYWORDS,
  ...COMPOUND_KEYWORDS,
  ..."done esac fi function in time }".split(" "),
]);
type CaseFrame = {
  readonly depth: number;
  expectingPattern: boolean;
  sawOpen: boolean;
  hasPattern: boolean;
};
type LoopState = "none" | "afterKeyword" | "afterName" | "inList" | "afterArithmetic";
type ParserState = {
  events: ShellEvent[];
  tokens: ShellToken[];
  stdinRedirect: boolean;
  pendingDescriptor: string | null;
  pendingSubshells: ShellEvent[][];
  depth: number;
  subshellHasCommand: boolean[];
  caseStack: CaseFrame[];
  caseHeader: { sawSubject: boolean } | null;
  loopHeader: LoopState;
};
type Step = { readonly nextIndex: number; readonly error: string | null };
const ok = (nextIndex: number): Step => ({ nextIndex, error: null });
const err = (source: string, error: string): Step => ({ nextIndex: source.length, error });
const isPrefix = (t: ShellToken) => isBareToken(t) && CONTROL_FLOW_PREFIX_KEYWORDS.has(t.value);
const isBare = (t: ShellToken, value: string) => isBareToken(t) && t.value === value;
const bare = (v: string): ShellToken => ({
  value: v,
  quoted: "none",
  hadDynamicExpansion: false,
  hadEscape: false,
});
const toToken = (w: WordScanResult): ShellToken => ({
  value: w.value,
  quoted: w.quoted,
  hadDynamicExpansion: w.hadDynamicExpansion,
  hadEscape: w.hadEscape,
  ...(w.hasBareAssignmentPrefix ? { hasBareAssignmentPrefix: true } : {}),
});
const pushWord = (s: ParserState, w: WordScanResult) => (
  s.tokens.push(toToken(w)),
  s.pendingSubshells.push(...w.subshells),
  ok(w.nextIndex)
);
const pushBare = (s: ParserState, v: string, next: number) => (s.tokens.push(bare(v)), ok(next));
const markActive = (s: ParserState) => {
  if (s.subshellHasCommand.length > 0) s.subshellHasCommand[s.subshellHasCommand.length - 1] = true;
};

function matchToken(source: string, start: number, candidates: readonly string[]) {
  for (const candidate of candidates) {
    let cursor = start;
    let offset = 0;
    for (; offset < candidate.length; offset += 1) {
      cursor = skipContinuations(source, cursor);
      if (source[cursor++] !== candidate[offset]) break;
    }
    if (offset === candidate.length) return { text: candidate, endIndex: cursor };
  }
  return null;
}

const leadingPrefixes = (tokens: readonly ShellToken[]) => {
  const i = tokens.findIndex((t) => !isPrefix(t));
  return i === -1 ? tokens.length : i;
};
const isFunctionPrefix = (tokens: readonly ShellToken[], i = leadingPrefixes(tokens)) =>
  i + 1 < tokens.length &&
  isBare(tokens[i]!, "function") &&
  isBareToken(tokens[i + 1]!) &&
  FUNCTION_NAME_PATTERN.test(tokens[i + 1]!.value) &&
  tokens.slice(i + 2).every(isPrefix);
const isCmdPos = (tokens: readonly ShellToken[]) =>
  tokens.every(isPrefix) || isFunctionPrefix(tokens);
const isFnHeaderPrefix = (tokens: readonly ShellToken[], i = leadingPrefixes(tokens)) =>
  i === tokens.length ||
  (isBare(tokens[i]!, "function") &&
    (i + 1 === tokens.length || (isFunctionPrefix(tokens, i) && isBare(tokens.at(-1)!, "{"))));
const isSubshellPrefix = (tokens: readonly ShellToken[], i = leadingPrefixes(tokens)) =>
  isCmdPos(tokens) ||
  (i < tokens.length &&
    isBare(tokens[i]!, "time") &&
    (i + 1 === tokens.length || (i + 2 === tokens.length && isBare(tokens[i + 1]!, "-p"))));
function isAssignContext(tokens: readonly ShellToken[]): boolean {
  let sawDecl = false;
  for (
    let i = leadingPrefixes(tokens) + (isFunctionPrefix(tokens) ? 2 : 0);
    i < tokens.length;
    i += 1
  ) {
    const t = tokens[i]!;
    if (isPrefix(t)) continue;
    if (isBareToken(t) && ASSIGNMENT_DECLARATIONS.has(t.value)) sawDecl = true;
    else if (
      !t.hasBareAssignmentPrefix &&
      !(sawDecl && isBareToken(t) && DECLARATION_FLAG_PATTERN.test(t.value))
    )
      return false;
  }
  return true;
}
function hasCompoundOpener(source: string, index: number): boolean {
  const cursor = skipTrivia(source, index, true);
  if (cursor >= source.length) return false;
  if (source[cursor] === "(") return true;
  const w = scanWord(source, cursor, parseShellEvents);
  return !w.error && w.nextIndex > cursor && isBareToken(w) && COMPOUND_KEYWORDS.has(w.value);
}

function flushState(s: ParserState, emit = true): void {
  if (emit && (s.tokens.length > 0 || s.stdinRedirect)) {
    markActive(s);
    s.events.push({ kind: "segment", tokens: s.tokens, stdinRedirect: s.stdinRedirect });
  }
  if (s.pendingSubshells.length > 0) markActive(s);
  Object.assign(s, { tokens: [], stdinRedirect: false, pendingDescriptor: null });
  for (const inner of s.pendingSubshells)
    s.events.push({ kind: "subshellEnter" }, ...inner, { kind: "subshellExit" });
  s.pendingSubshells = [];
}
const emitOp = (s: ParserState, op: ShellOperator) => {
  flushState(s);
  s.loopHeader = "none";
  s.events.push({ kind: "operator", operator: op });
};
const enterSubshell = (s: ParserState) => {
  markActive(s);
  flushState(s);
  s.loopHeader = "none";
  s.depth += 1;
  s.subshellHasCommand.push(false);
  s.events.push({ kind: "subshellEnter" });
};

function tryFnHeader(source: string, w: WordScanResult, s: ParserState): Step | null {
  const hasKw = s.tokens.length > 0 && isBare(s.tokens.at(-1)!, "function");
  if (
    !isFnHeaderPrefix(s.tokens) ||
    !isBareToken(w) ||
    w.hadDynamicExpansion ||
    !FUNCTION_NAME_PATTERN.test(w.value) ||
    (!hasKw && RESERVED_WORDS.has(w.value))
  )
    return null;
  const open = skipTrivia(source, w.nextIndex, false);
  const close = source[open] === "(" ? skipTrivia(source, open + 1, false) : -1;
  if (close === -1 || source[close] !== ")")
    return hasKw && !hasCompoundOpener(source, w.nextIndex)
      ? err(source, "Expected compound command after function name")
      : null;
  const body = skipTrivia(source, close + 1, true);
  if (!hasCompoundOpener(source, body)) return err(source, "Expected compound command after ()");
  if (!hasKw) s.tokens.push(bare("function"));
  return pushBare(s, w.value, body);
}

function consumeWord(source: string, index: number, s: ParserState): Step {
  const top = s.caseStack.at(-1);
  const inPat = top?.depth === s.depth && top.expectingPattern;
  const word = scanWord(source, index, parseShellEvents, !inPat && isAssignContext(s.tokens));
  if (word.error || word.nextIndex <= index)
    return err(source, word.error ?? `Unexpected '${source[index]}'`);
  if (inPat) {
    if (top.hasPattern) return err(source, "Expected '|' or ')' in case pattern");
    if (!top.sawOpen && isBare(word, "esac")) {
      s.caseStack.pop();
      return pushBare(s, "esac", word.nextIndex);
    }
    top.hasPattern = true;
    s.pendingSubshells.push(...word.subshells);
    return ok(word.nextIndex);
  }
  const nextPos = skipContinuations(source, word.nextIndex);
  const nextChar = source[nextPos];
  if (
    isBareToken(word) &&
    !word.hadDynamicExpansion &&
    DESCRIPTOR_PATTERN.test(word.value) &&
    (nextChar === ">" || nextChar === "<") &&
    source[skipContinuations(source, nextPos + 1)] !== "("
  ) {
    s.pendingDescriptor = word.value;
    return ok(word.nextIndex);
  }
  s.pendingDescriptor = null;
  const header = tryFnHeader(source, word, s);
  if (header) return header;
  if (source[word.nextIndex] === "(") {
    if (isPrefix(word) || isBare(word, "for")) {
      if (isCmdPos(s.tokens) && isBare(word, "for")) s.loopHeader = "afterKeyword";
      pushWord(s, word);
      return ok(word.nextIndex);
    }
    if (
      !isAssignContext(s.tokens) ||
      !isBareToken(word) ||
      !ARRAY_ASSIGN_NAME_PATTERN.test(word.value)
    )
      return err(source, "Unexpected '(' following word");
    const arr = scanArrayInitializer(source, word.nextIndex, parseShellEvents);
    if (arr.error) return err(source, arr.error);
    s.tokens.push({
      ...toToken(word),
      value: `${word.value}${arr.raw}`,
      hadDynamicExpansion: word.hadDynamicExpansion || arr.hadDynamicExpansion,
      hasBareAssignmentPrefix: true,
    });
    s.pendingSubshells.push(...word.subshells, ...arr.subshells);
    return ok(arr.endIndex + 1);
  }
  if (s.caseHeader) {
    pushWord(s, word);
    if (!s.caseHeader.sawSubject) s.caseHeader.sawSubject = true;
    else if (isBare(word, "in")) {
      s.caseHeader = null;
      flushState(s);
      s.caseStack.push({
        depth: s.depth,
        expectingPattern: true,
        sawOpen: false,
        hasPattern: false,
      });
    } else return err(source, "Expected 'in' in case statement");
    return ok(word.nextIndex);
  }
  if (
    isCmdPos(s.tokens) &&
    isBare(word, "[[") &&
    (nextChar === undefined || " \t\n(".includes(nextChar))
  ) {
    const block = scanConditionalBlock(source, word.nextIndex, parseShellEvents);
    if (block.error) return err(source, block.error);
    s.pendingSubshells.push(...block.subshells);
    return pushBare(s, "[[", block.endIndex);
  }
  if (s.tokens.length === 0 && isBare(word, "esac")) {
    if (!top || top.depth !== s.depth)
      return err(source, "Unexpected 'esac' outside case statement");
    s.caseStack.pop();
    return pushBare(s, "esac", word.nextIndex);
  }
  if ((s.loopHeader === "afterName" || s.loopHeader === "afterArithmetic") && isBare(word, "do")) {
    emitOp(s, ";");
    return pushBare(s, "do", word.nextIndex);
  }
  if (isCmdPos(s.tokens) && isBare(word, "case")) s.caseHeader = { sawSubject: false };
  else if (isCmdPos(s.tokens) && (isBare(word, "for") || isBare(word, "select")))
    s.loopHeader = "afterKeyword";
  else if (s.loopHeader === "afterKeyword") s.loopHeader = "afterName";
  else if (s.loopHeader === "afterName" && isBare(word, "in")) s.loopHeader = "inList";
  return pushWord(s, word);
}

function stepCasePattern(source: string, index: number, top: CaseFrame, s: ParserState): Step {
  const ch = source[index]!;
  if (ch === "(" && !top.sawOpen && !top.hasPattern) {
    top.sawOpen = true;
    return ok(index + 1);
  }
  if (ch === "|" && !matchToken(source, index, ["||", "|&"])) {
    if (!top.hasPattern) return err(source, "Empty case pattern before '|'");
    Object.assign(top, { sawOpen: true, hasPattern: false });
    return ok(index + 1);
  }
  if (ch === ")") {
    if (!top.hasPattern) return err(source, "Empty case pattern before ')'");
    flushState(s, false);
    Object.assign(top, { expectingPattern: false, sawOpen: false, hasPattern: false });
    return ok(index + 1);
  }
  return ";&|(".includes(ch) ||
    ((ch === "<" || ch === ">") && source[skipContinuations(source, index + 1)] !== "(")
    ? err(source, `Unexpected '${ch}' in case pattern`)
    : consumeWord(source, index, s);
}

function stepCommand(source: string, index: number, s: ParserState): Step {
  const ch = source[index]!;
  const term = matchToken(source, index, CASE_TERMINATORS);
  if (term) {
    const top = s.caseStack.at(-1);
    if (!top || top.depth !== s.depth || top.expectingPattern)
      return err(source, "Unexpected case terminator");
    emitOp(s, ";");
    Object.assign(top, { expectingPattern: true, sawOpen: false, hasPattern: false });
    return ok(term.endIndex);
  }
  const isProc = (ch === "<" || ch === ">") && source[skipContinuations(source, index + 1)] === "(";
  const redir = isProc ? null : matchToken(source, index, REDIRECTION_OPERATORS);
  const ctrl = matchToken(source, index, CONTROL_OPERATORS);
  if (s.caseHeader && (redir || ctrl || ch === "("))
    return err(source, "Expected 'in' in case statement");
  if (redir) {
    if (redir.text === "<<" || redir.text === "<<-")
      return err(
        source,
        "Multiline heredocs (<<, <<-) are not supported in frozen executor scripts",
      );
    const desc = s.pendingDescriptor;
    s.pendingDescriptor = null;
    const cursor = skipTrivia(source, redir.endIndex, false);
    const target =
      cursor >= source.length || source[cursor] === "#"
        ? null
        : scanWord(source, cursor, parseShellEvents);
    if (!target || target.error || target.nextIndex === cursor)
      return err(source, target?.error ?? "Missing redirection target");
    if (desc === null ? redir.text.startsWith("<") : /^0+$/.test(desc)) s.stdinRedirect = true;
    markActive(s);
    s.pendingSubshells.push(...target.subshells);
    return ok(target.nextIndex);
  }
  const dbl = matchToken(source, index, ["(("]);
  if (dbl && s.tokens.every((t) => isPrefix(t) || isBare(t, "for"))) {
    const arith = scanBalancedSpan(
      source,
      index,
      "arithmetic",
      false,
      parseShellEvents,
      dbl.endIndex,
    );
    if (arith?.error) return err(source, arith.error);
    if (!arith) return (enterSubshell(s), ok(index + 1));
    markActive(s);
    s.pendingSubshells.push(...arith.subshells);
    if (s.loopHeader === "afterKeyword") s.loopHeader = "afterArithmetic";
    return ok(arith.endIndex + 1);
  }
  if (ctrl)
    return (
      emitOp(s, ctrl.text === "|&" ? "|" : ctrl.text === "&" ? ";" : (ctrl.text as ShellOperator)),
      ok(ctrl.endIndex)
    );
  if (ch === "(")
    return isSubshellPrefix(s.tokens)
      ? (enterSubshell(s), ok(index + 1))
      : err(source, "Unexpected '('");
  return consumeWord(source, index, s);
}

function parseShellEvents(source: string, start: number, stopAtParen: boolean): ParsedShellEvents {
  const s: ParserState = {
    events: [],
    tokens: [],
    stdinRedirect: false,
    pendingDescriptor: null,
    pendingSubshells: [],
    depth: 0,
    subshellHasCommand: [],
    caseStack: [],
    caseHeader: null,
    loopHeader: "none",
  };
  const fail = (error: string): ParsedShellEvents => {
    s.events.push({ kind: "syntaxError", message: error });
    return { events: s.events, endIndex: source.length, closedByParen: false, error };
  };
  for (let index = start; index < source.length;) {
    index = skipTrivia(source, index, false);
    if (index >= source.length) break;
    const ch = source[index]!;
    const top = s.caseStack.at(-1);
    const inPat = top?.depth === s.depth && top.expectingPattern;
    if (ch === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if (ch === "\n") {
      if (!inPat && !s.caseHeader && s.loopHeader !== "afterName") emitOp(s, "\n");
      index += 1;
    } else if (inPat || ch !== ")") {
      const step = inPat ? stepCasePattern(source, index, top, s) : stepCommand(source, index, s);
      if (step.error) return fail(step.error);
      index = step.nextIndex;
    } else {
      if (top?.depth === s.depth) return fail("Unclosed case statement");
      if (s.depth === 0) {
        if (!stopAtParen) return fail("Unbalanced closing parenthesis");
        flushState(s);
        return s.caseStack.length > 0 || s.caseHeader
          ? fail("Unclosed case statement")
          : { events: s.events, endIndex: index, closedByParen: true, error: null };
      }
      flushState(s);
      if (!s.subshellHasCommand.pop()) return fail("Empty subshell");
      s.loopHeader = "none";
      s.depth -= 1;
      s.events.push({ kind: "subshellExit" });
      index += 1;
    }
  }
  flushState(s);
  if (s.caseStack.length > 0 || s.caseHeader) return fail("Unclosed case statement");
  if (s.depth > 0 || stopAtParen) return fail("Unclosed subshell parenthesis");
  return { events: s.events, endIndex: start, closedByParen: false, error: null };
}

export function tokenizeShellEvents(source: string): ShellEvent[] {
  return parseShellEvents(source.replace(/\r\n?/g, "\n"), 0, false).events;
}
