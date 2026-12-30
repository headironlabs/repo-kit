import {
  isSqlIdentChar,
  isSqlIdentStart,
  matchDollarQuoteTagEnd,
  skipSqlDoubleQuoted,
} from "./sql-lexer.ts";

export interface ExecutableSqlTemplate {
  readonly text: string;
  readonly charLines: readonly number[];
  readonly matchFormatPlaceholders: boolean;
}

type SqlToken =
  | {
      readonly kind: "string";
      readonly text: string;
      readonly charLines: number[];
      readonly newlineBefore: boolean;
    }
  | { readonly kind: "word"; readonly lower: string }
  | { readonly kind: "punct"; readonly value: string }
  | { readonly kind: "concat" }
  | { readonly kind: "other" };

const MAX_ROUTINE_DEPTH = 2;
const STATEMENT_HEAD_KEYWORDS = new Set(["begin", "then", "else", "loop"]);
const SIMPLE_ESCAPES = new Map<string, string>([
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

function buildInitialLineMap(source: string): number[] {
  const lines: number[] = new Array(source.length);
  let line = 1;
  for (let index = 0; index < source.length; index += 1) {
    lines[index] = line;
    if (source[index] === "\n") line += 1;
  }
  return lines;
}

function appendDecodedUnits(
  chars: string[],
  charLines: number[],
  decoded: string,
  line: number,
): void {
  chars.push(decoded);
  for (let offset = 0; offset < decoded.length; offset += 1) {
    charLines.push(line);
  }
}

function readEscapeSequence(
  source: string,
  slashIndex: number,
): { readonly decoded: string; readonly nextIndex: number } {
  const next = source[slashIndex + 1];
  if (next === undefined) return { decoded: "", nextIndex: slashIndex + 1 };
  const mapped = SIMPLE_ESCAPES.get(next);
  if (mapped !== undefined) return { decoded: mapped, nextIndex: slashIndex + 2 };
  if (next === "x") {
    const slice = source.slice(slashIndex + 2, slashIndex + 4);
    const match = /^[0-9a-fA-F]{1,2}/.exec(slice);
    if (match) {
      return {
        decoded: String.fromCodePoint(Number.parseInt(match[0], 16)),
        nextIndex: slashIndex + 2 + match[0].length,
      };
    }
  }
  if (next === "u" || next === "U") {
    const expected = next === "u" ? 4 : 8;
    const slice = source.slice(slashIndex + 2, slashIndex + 2 + expected);
    if (slice.length === expected && /^[0-9a-fA-F]+$/.test(slice)) {
      const codePoint = Number.parseInt(slice, 16);
      if (codePoint <= 0x10ffff) {
        return {
          decoded: String.fromCodePoint(codePoint),
          nextIndex: slashIndex + 2 + expected,
        };
      }
    }
  }
  const octal = /^[0-7]{1,3}/.exec(source.slice(slashIndex + 1, slashIndex + 4));
  if (octal) {
    return {
      decoded: String.fromCodePoint(Number.parseInt(octal[0], 8) & 0xff),
      nextIndex: slashIndex + 1 + octal[0].length,
    };
  }
  return { decoded: next, nextIndex: slashIndex + 2 };
}

function readSingleQuotedToken(
  source: string,
  parentLines: readonly number[],
  bodyStart: number,
  allowBackslash: boolean,
  newlineBefore: boolean,
): { readonly token: SqlToken; readonly nextIndex: number } {
  const chars: string[] = [];
  const charLines: number[] = [];
  let cursor = bodyStart;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    const line = parentLines[cursor] ?? 1;
    if (allowBackslash && ch === "\\") {
      const escape = readEscapeSequence(source, cursor);
      appendDecodedUnits(chars, charLines, escape.decoded, line);
      cursor = escape.nextIndex;
      continue;
    }
    if (ch === "'") {
      if (source[cursor + 1] === "'") {
        appendDecodedUnits(chars, charLines, "'", line);
        cursor += 2;
        continue;
      }
      return {
        token: { kind: "string", text: chars.join(""), charLines, newlineBefore },
        nextIndex: cursor + 1,
      };
    }
    appendDecodedUnits(chars, charLines, ch, line);
    cursor += 1;
  }
  return {
    token: { kind: "string", text: chars.join(""), charLines, newlineBefore },
    nextIndex: source.length,
  };
}

function skipBlockComment(
  source: string,
  startIndex: number,
): {
  readonly nextIndex: number;
  readonly sawNewline: boolean;
} {
  let depth = 1;
  let cursor = startIndex + 2;
  let sawNewline = false;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === "/" && source[cursor + 1] === "*") {
      depth += 1;
      cursor += 2;
    } else if (source[cursor] === "*" && source[cursor + 1] === "/") {
      depth -= 1;
      cursor += 2;
    } else {
      if (source[cursor] === "\n") sawNewline = true;
      cursor += 1;
    }
  }
  return { nextIndex: cursor, sawNewline };
}

function scanWordOrPrefixedString(
  source: string,
  parentLines: readonly number[],
  index: number,
  newlineBefore: boolean,
): { readonly token: SqlToken; readonly nextIndex: number } {
  const ch = source[index]!;
  const next = source[index + 1];
  const prevIdent = isSqlIdentChar(source[index - 1]);
  if (!prevIdent && next === "'") {
    if (ch === "E" || ch === "e") {
      return readSingleQuotedToken(source, parentLines, index + 2, true, newlineBefore);
    }
    if (ch === "N" || ch === "n") {
      return readSingleQuotedToken(source, parentLines, index + 2, false, newlineBefore);
    }
    if (ch === "B" || ch === "b" || ch === "X" || ch === "x") {
      const ignored = readSingleQuotedToken(source, parentLines, index + 2, false, newlineBefore);
      return { token: { kind: "other" }, nextIndex: ignored.nextIndex };
    }
  }
  if (!prevIdent && (ch === "U" || ch === "u") && next === "&" && source[index + 2] === "'") {
    return readSingleQuotedToken(source, parentLines, index + 3, false, newlineBefore);
  }
  let end = index + 1;
  while (end < source.length && isSqlIdentChar(source[end])) end += 1;
  return { token: { kind: "word", lower: source.slice(index, end).toLowerCase() }, nextIndex: end };
}

function mergeAdjacentStringTokens(rawTokens: readonly SqlToken[]): SqlToken[] {
  const merged: SqlToken[] = [];
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index]!;
    if (token.kind !== "string") {
      merged.push(token);
      continue;
    }
    const previous = merged[merged.length - 1];
    if (previous?.kind === "string" && token.newlineBefore) {
      merged[merged.length - 1] = {
        kind: "string",
        text: previous.text + token.text,
        charLines: [...previous.charLines, ...token.charLines],
        newlineBefore: previous.newlineBefore,
      };
      continue;
    }
    if (
      previous?.kind === "concat" &&
      merged.length >= 2 &&
      merged[merged.length - 2]?.kind === "string"
    ) {
      const left = merged[merged.length - 2] as Extract<SqlToken, { kind: "string" }>;
      merged.pop();
      merged[merged.length - 1] = {
        kind: "string",
        text: left.text + token.text,
        charLines: [...left.charLines, ...token.charLines],
        newlineBefore: left.newlineBefore,
      };
      continue;
    }
    merged.push(token);
  }
  return merged;
}

function tokenizeSql(source: string, parentLines: readonly number[]): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;
  let newlineBefore = false;
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (/\s/.test(ch)) {
      if (ch === "\n") newlineBefore = true;
      index += 1;
      continue;
    }
    if (ch === "-" && next === "-") {
      const lineEnd = source.indexOf("\n", index + 2);
      newlineBefore = lineEnd !== -1;
      index = lineEnd === -1 ? source.length : lineEnd + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const skipped = skipBlockComment(source, index);
      newlineBefore = newlineBefore || skipped.sawNewline;
      index = skipped.nextIndex;
      continue;
    }
    if (ch === '"') {
      index = skipSqlDoubleQuoted(source, index);
      tokens.push({ kind: "other" });
      newlineBefore = false;
      continue;
    }
    if (ch === "'") {
      const scanned = readSingleQuotedToken(source, parentLines, index + 1, false, newlineBefore);
      tokens.push(scanned.token);
      index = scanned.nextIndex;
      newlineBefore = false;
      continue;
    }
    if (ch === "$") {
      const tagEnd = matchDollarQuoteTagEnd(source, index);
      if (tagEnd !== -1) {
        const tag = source.slice(index, tagEnd);
        const closeIndex = source.indexOf(tag, tagEnd);
        const bodyEnd = closeIndex === -1 ? source.length : closeIndex;
        tokens.push({
          kind: "string",
          text: source.slice(tagEnd, bodyEnd),
          charLines: parentLines.slice(tagEnd, bodyEnd),
          newlineBefore,
        });
        index = closeIndex === -1 ? source.length : closeIndex + tag.length;
        newlineBefore = false;
        continue;
      }
    }
    if (ch === "|" && next === "|") {
      tokens.push({ kind: "concat" });
      index += 2;
      newlineBefore = false;
      continue;
    }
    if (ch === ">" && next === ">") {
      tokens.push({ kind: "punct", value: ">>" });
      index += 2;
      newlineBefore = false;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ";" || ch === "," || ch === ".") {
      tokens.push({ kind: "punct", value: ch });
      index += 1;
      newlineBefore = false;
      continue;
    }
    if (isSqlIdentStart(ch)) {
      const scanned = scanWordOrPrefixedString(source, parentLines, index, newlineBefore);
      tokens.push(scanned.token);
      index = scanned.nextIndex;
      newlineBefore = false;
      continue;
    }
    tokens.push({ kind: "other" });
    index += 1;
    newlineBefore = false;
  }
  return mergeAdjacentStringTokens(tokens);
}

function splitTopLevelTokenStatements(tokens: readonly SqlToken[]): SqlToken[][] {
  const statements: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === "(") depth += 1;
    else if (token.kind === "punct" && token.value === ")") depth = Math.max(0, depth - 1);
    else if (token.kind === "punct" && token.value === ";" && depth === 0) {
      if (current.length > 0) statements.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

function isTokenAt(
  tokens: readonly SqlToken[],
  index: number,
  kind: "word" | "punct",
  value: string,
): boolean {
  const token = tokens[index];
  if (!token || token.kind !== kind) return false;
  return kind === "word"
    ? (token as Extract<SqlToken, { kind: "word" }>).lower === value
    : (token as Extract<SqlToken, { kind: "punct" }>).value === value;
}

function isStatementHead(tokens: readonly SqlToken[], index: number): boolean {
  if (index === 0) return true;
  const previous = tokens[index - 1]!;
  if (previous.kind === "punct" && (previous.value === ";" || previous.value === ">>")) {
    return true;
  }
  return previous.kind === "word" && STATEMENT_HEAD_KEYWORDS.has(previous.lower);
}

function collectRoutineBodies(
  statements: readonly SqlToken[][],
): Array<Extract<SqlToken, { kind: "string" }>> {
  const bodies: Array<Extract<SqlToken, { kind: "string" }>> = [];
  for (const stmt of statements) {
    if (isTokenAt(stmt, 0, "word", "do")) {
      let depth = 0;
      for (let index = 1; index < stmt.length; index += 1) {
        const token = stmt[index]!;
        if (token.kind === "punct" && token.value === "(") depth += 1;
        else if (token.kind === "punct" && token.value === ")") depth = Math.max(0, depth - 1);
        else if (
          token.kind === "string" &&
          depth === 0 &&
          !isTokenAt(stmt, index - 1, "word", "language")
        ) {
          bodies.push(token);
        }
      }
      continue;
    }
    if (!isTokenAt(stmt, 0, "word", "create")) continue;
    let cursor = 1;
    if (isTokenAt(stmt, cursor, "word", "or") && isTokenAt(stmt, cursor + 1, "word", "replace")) {
      cursor += 2;
    }
    if (
      !isTokenAt(stmt, cursor, "word", "function") &&
      !isTokenAt(stmt, cursor, "word", "procedure")
    ) {
      continue;
    }
    let depth = 0;
    for (let index = cursor + 1; index < stmt.length; index += 1) {
      const token = stmt[index]!;
      if (token.kind === "punct" && token.value === "(") depth += 1;
      else if (token.kind === "punct" && token.value === ")") depth = Math.max(0, depth - 1);
      else if (token.kind === "string" && depth === 0 && isTokenAt(stmt, index - 1, "word", "as")) {
        bodies.push(token);
      }
    }
  }
  return bodies;
}

function isQuoteIdentCall(tokens: readonly SqlToken[], startIndex: number): boolean {
  let cursor = startIndex;
  if (
    isTokenAt(tokens, cursor, "word", "pg_catalog") &&
    isTokenAt(tokens, cursor + 1, "punct", ".")
  ) {
    cursor += 2;
  }
  return (
    isTokenAt(tokens, cursor, "word", "quote_ident") && isTokenAt(tokens, cursor + 1, "punct", "(")
  );
}

function scanRoutineBody(
  body: Extract<SqlToken, { kind: "string" }>,
  depth: number,
  templates: ExecutableSqlTemplate[],
): void {
  const tokens = tokenizeSql(body.text, body.charLines);
  for (let index = 0; index < tokens.length; index += 1) {
    if (!isTokenAt(tokens, index, "word", "execute") || !isStatementHead(tokens, index)) continue;
    let cursor = index + 1;
    if (isTokenAt(tokens, cursor, "punct", "(")) cursor += 1;
    let formatCursor = cursor;
    if (
      isTokenAt(tokens, formatCursor, "word", "pg_catalog") &&
      isTokenAt(tokens, formatCursor + 1, "punct", ".")
    ) {
      formatCursor += 2;
    }
    if (
      isTokenAt(tokens, formatCursor, "word", "format") &&
      isTokenAt(tokens, formatCursor + 1, "punct", "(")
    ) {
      const argument = tokens[formatCursor + 2];
      if (argument?.kind === "string") {
        templates.push({
          text: argument.text,
          charLines: argument.charLines,
          matchFormatPlaceholders: true,
        });
      }
      continue;
    }
    const direct = tokens[cursor];
    if (direct?.kind !== "string") continue;
    if (tokens[cursor + 1]?.kind === "concat" && isQuoteIdentCall(tokens, cursor + 2)) {
      const trailingLine = direct.charLines[direct.charLines.length - 1] ?? 1;
      templates.push({
        text: `${direct.text}%I`,
        charLines: [...direct.charLines, trailingLine, trailingLine],
        matchFormatPlaceholders: true,
      });
    } else {
      templates.push({
        text: direct.text,
        charLines: direct.charLines,
        matchFormatPlaceholders: false,
      });
    }
  }
  if (depth >= MAX_ROUTINE_DEPTH) return;
  for (const nested of collectRoutineBodies(splitTopLevelTokenStatements(tokens))) {
    scanRoutineBody(nested, depth + 1, templates);
  }
}

export function extractExecutableSqlTemplates(content: string): ExecutableSqlTemplate[] {
  const templates: ExecutableSqlTemplate[] = [];
  const topTokens = tokenizeSql(content, buildInitialLineMap(content));
  for (const body of collectRoutineBodies(splitTopLevelTokenStatements(topTokens))) {
    scanRoutineBody(body, 0, templates);
  }
  return templates;
}
