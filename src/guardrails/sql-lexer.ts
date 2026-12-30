import { preserveNewlines } from "./scanners.ts";

export interface SqlStatementSlice {
  readonly text: string;
  readonly startOffset: number;
}

export interface SqlTextSlice {
  readonly text: string;
  readonly offset: number;
}

export function isSqlIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$\x80-\uffff]/.test(ch);
}

export function isSqlIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_\x80-\uffff]/.test(ch);
}

function isDollarTagCont(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_\x80-\uffff]/.test(ch);
}

export function skipSqlDoubleQuoted(text: string, quoteStart: number): number {
  let cursor = quoteStart + 1;
  while (cursor < text.length) {
    if (text[cursor] === '"' && text[cursor + 1] === '"') {
      cursor += 2;
      continue;
    }
    if (text[cursor] === '"') return cursor + 1;
    cursor += 1;
  }
  return text.length;
}

export function matchDollarQuoteTagEnd(source: string, dollarIndex: number): number {
  if (isSqlIdentChar(source[dollarIndex - 1])) return -1;
  const next = source[dollarIndex + 1];
  if (next === "$") return dollarIndex + 2;
  if (!isSqlIdentStart(next)) return -1;
  let cursor = dollarIndex + 2;
  while (cursor < source.length && isDollarTagCont(source[cursor])) cursor += 1;
  return source[cursor] === "$" ? cursor + 1 : -1;
}

function readSingleQuotedEnd(source: string, bodyStart: number, allowBackslash: boolean): number {
  let cursor = bodyStart;
  while (cursor < source.length) {
    if (allowBackslash && source[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === "'" && source[cursor + 1] === "'") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === "'") return cursor + 1;
    cursor += 1;
  }
  return source.length;
}

export function unquoteSqlIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed.toLowerCase();
}

export function stripSqlCommentsAndStrings(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (ch === "-" && next === "-") {
      const end = source.indexOf("\n", index);
      if (end === -1) return out + preserveNewlines(source.slice(index));
      out += preserveNewlines(source.slice(index, end)) + "\n";
      index = end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === "/" && source[cursor + 1] === "*") {
          depth += 1;
          cursor += 2;
        } else if (source[cursor] === "*" && source[cursor + 1] === "/") {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      out += preserveNewlines(source.slice(index, cursor));
      index = cursor;
      continue;
    }
    if (ch === '"') {
      const end = skipSqlDoubleQuoted(source, index);
      out += source.slice(index, end);
      index = end;
      continue;
    }
    if ((ch === "E" || ch === "e") && next === "'" && !isSqlIdentChar(source[index - 1])) {
      const end = readSingleQuotedEnd(source, index + 2, true);
      out += preserveNewlines(source.slice(index, end));
      index = end;
      continue;
    }
    if (
      (ch === "B" || ch === "b" || ch === "X" || ch === "x" || ch === "N" || ch === "n") &&
      next === "'" &&
      !isSqlIdentChar(source[index - 1])
    ) {
      const end = readSingleQuotedEnd(source, index + 2, false);
      out += preserveNewlines(source.slice(index, end));
      index = end;
      continue;
    }
    if (ch === "'") {
      const end = readSingleQuotedEnd(source, index + 1, false);
      out += preserveNewlines(source.slice(index, end));
      index = end;
      continue;
    }
    if (ch === "$") {
      const tagEnd = matchDollarQuoteTagEnd(source, index);
      if (tagEnd !== -1) {
        const tag = source.slice(index, tagEnd);
        const closeIndex = source.indexOf(tag, tagEnd);
        const end = closeIndex === -1 ? source.length : closeIndex + tag.length;
        out += preserveNewlines(source.slice(index, end));
        index = end;
        continue;
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

export function splitSqlStatements(stripped: string): SqlStatementSlice[] {
  const statements: SqlStatementSlice[] = [];
  let start = 0;
  let index = 0;
  while (index <= stripped.length) {
    if (index < stripped.length && stripped[index] === '"') {
      index = skipSqlDoubleQuoted(stripped, index);
      continue;
    }
    if (index === stripped.length || stripped[index] === ";") {
      let firstNonWs = start;
      while (firstNonWs < index && /\s/.test(stripped[firstNonWs]!)) firstNonWs += 1;
      if (firstNonWs < index) {
        statements.push({
          text: stripped.slice(firstNonWs, index).trimEnd(),
          startOffset: firstNonWs,
        });
      }
      start = index + 1;
    }
    index += 1;
  }
  return statements;
}

export function findSqlCloseParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === '"') {
      index = skipSqlDoubleQuoted(text, index) - 1;
      continue;
    }
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  return -1;
}

export function findNextTopLevelSqlChar(
  text: string,
  fromIndex: number,
  target: "(" | ";",
): number {
  for (let index = fromIndex; index < text.length; index += 1) {
    if (text[index] === '"') {
      index = skipSqlDoubleQuoted(text, index) - 1;
      continue;
    }
    if (text[index] === target) return index;
  }
  return -1;
}

export function splitTopLevelSqlItems(body: string): SqlTextSlice[] {
  const items: SqlTextSlice[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index <= body.length; index += 1) {
    if (index < body.length && body[index] === '"') {
      index = skipSqlDoubleQuoted(body, index) - 1;
      continue;
    }
    const ch = body[index];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (index === body.length || (ch === "," && depth === 0)) {
      let firstNonWs = start;
      while (firstNonWs < index && /\s/.test(body[firstNonWs]!)) firstNonWs += 1;
      const trimmed = body.slice(firstNonWs, index).trimEnd();
      if (trimmed.length > 0) items.push({ text: trimmed, offset: firstNonWs });
      start = index + 1;
    }
  }
  return items;
}

export function maskSqlQuotesAndParens(text: string, maskParens: boolean): string {
  let out = "";
  let parenDepth = 0;
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '"') {
      const end = skipSqlDoubleQuoted(text, index);
      out += preserveNewlines(text.slice(index, end));
      index = end;
      continue;
    }
    if (maskParens && ch === "(") {
      parenDepth += 1;
      out += " ";
    } else if (maskParens && ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      out += " ";
    } else if (maskParens && parenDepth > 0) {
      out += ch === "\n" ? "\n" : " ";
    } else {
      out += ch;
    }
    index += 1;
  }
  return out;
}

export function readQualifiedSqlTargetAt(
  text: string,
  fromIndex: number,
): { parts: string[]; end: number } | null {
  const parts: string[] = [];
  let cursor = fromIndex;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    let partEnd = -1;
    if (ch === '"') {
      partEnd = skipSqlDoubleQuoted(text, cursor);
    } else if (isSqlIdentStart(ch) && ch !== "$") {
      partEnd = cursor + 1;
      while (partEnd < text.length && isSqlIdentChar(text[partEnd])) partEnd += 1;
    } else {
      return null;
    }
    parts.push(text.slice(cursor, partEnd).trim());
    cursor = partEnd;
    let afterWs = cursor;
    while (afterWs < text.length && /\s/.test(text[afterWs]!)) afterWs += 1;
    if (text[afterWs] !== ".") return { parts, end: cursor };
    cursor = afterWs + 1;
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1;
  }
  return parts.length > 0 ? { parts, end: cursor } : null;
}

export function collectQueryScopes(masked: string): SqlStatementSlice[] {
  const scopes: SqlStatementSlice[] = [];
  const stack: Array<{ text: string; startOffset: number }> = [{ text: "", startOffset: 0 }];
  for (let index = 0; index < masked.length; index += 1) {
    const ch = masked[index]!;
    if (ch === "(") {
      stack[stack.length - 1]!.text += " ";
      stack.push({ text: "", startOffset: index + 1 });
    } else if (ch === ")") {
      if (stack.length > 1) scopes.push(stack.pop()!);
      stack[stack.length - 1]!.text += " ";
    } else {
      stack[stack.length - 1]!.text += ch;
    }
  }
  while (stack.length > 0) scopes.push(stack.pop()!);
  return scopes;
}

export const SQL_RESERVED_KEYWORDS: ReadonlySet<string> = new Set(
  [
    "select from where create alter drop table column index schema database role user group",
    "grant revoke with option primary foreign key references unique check constraint default",
    "not null true false and or in is as on to by for order limit offset fetch first next rows",
    "only update insert into values delete returning join left right inner outer cross having",
    "union all distinct case when then else end cast exists like ilike between asc desc nulls",
    "last cascade restrict set add rename if begin commit rollback transaction function",
    "procedure trigger view sequence type domain extension privileges public current_user",
    "session_user authorization",
  ]
    .join(" ")
    .split(" "),
);

export function isPostgresRoleOptionKeyword(
  stmtText: string,
  localOffset: number,
  tokenLength: number,
): boolean {
  const stmtMask = maskSqlQuotesAndParens(stmtText, true);
  if (stmtMask[localOffset] === " ") return false;
  if (
    /^(?:GRANT|REVOKE)\b/i.test(stmtMask) &&
    /^\s+(?:OPTION|TRUE|FALSE)\b/i.test(stmtMask.slice(localOffset + tokenLength))
  ) {
    return true;
  }
  const createRole = /^CREATE\s+(?:ROLE|USER|GROUP)\s+/i.exec(stmtMask);
  if (createRole) {
    const target = readQualifiedSqlTargetAt(stmtText, createRole[0].length);
    return target !== null && localOffset >= target.end;
  }
  return false;
}
