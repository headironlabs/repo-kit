import { lineNumberAt, type GuardrailViolation } from "./scanners.ts";
import {
  findSqlCloseParen,
  maskSqlQuotesAndParens,
  splitSqlStatements,
  splitTopLevelSqlItems,
  stripSqlCommentsAndStrings,
  unquoteSqlIdentifier,
  type SqlStatementSlice,
} from "./sql-lexer.ts";

const DEFAULT_PRIVILEGE_NON_TABLE =
  /^(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES|TYPES|SCHEMAS|LARGE\s+OBJECTS)\b/i;
const DIRECT_GRANT_NON_TABLE =
  /^(?:ALL\s+(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA\b|(?:SCHEMA|DATABASE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TYPE|DOMAIN|EXTENSION|LANGUAGE|TABLESPACE|FOREIGN\s+DATA\s+WRAPPER|FOREIGN\s+SERVER|PARAMETER|LARGE\s+OBJECT)\b(?:\s+|$))/i;
const FORMAT_PLACEHOLDER_PATTERN = /^%(?:[1-9][0-9]*\$)?[Is]$/;
const EXECUTE_FORMAT_HEADER_PATTERN = /\bEXECUTE\s+format\s*\(/gi;

export interface GrantCheckOptions {
  readonly runtimeGrantees: ReadonlySet<string>;
  readonly checkPublicGrantee: boolean;
  readonly matchFormatPlaceholders?: boolean;
}

function hasExplicitPrivilegeColumnList(text: string, prefixPattern: RegExp): boolean {
  if (!prefixPattern.test(text) || !text.endsWith(")")) return false;
  return findSqlCloseParen(text, text.indexOf("(")) === text.length - 1;
}

function hasBlanketUpdatePrivilege(privilegesSlice: string): boolean {
  return splitTopLevelSqlItems(privilegesSlice).some(({ text }) => {
    if (/^ALL\b/i.test(text)) {
      return !hasExplicitPrivilegeColumnList(text, /^ALL(?:\s+PRIVILEGES)?\s*\(\s*[^)\s]/i);
    }
    if (!/^UPDATE\b/i.test(text)) return false;
    return !hasExplicitPrivilegeColumnList(text, /^UPDATE\s*\(\s*[^)\s]/i);
  });
}

function stripSqlCommentsOnly(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (ch === "-" && next === "-") {
      while (index < source.length && source[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      index += 2;
      let depth = 1;
      while (index < source.length && depth > 0) {
        if (source[index] === "/" && source[index + 1] === "*") {
          out += "  ";
          index += 2;
          depth += 1;
        } else if (source[index] === "*" && source[index + 1] === "/") {
          out += "  ";
          index += 2;
          depth -= 1;
        } else {
          out += source[index] === "\n" ? "\n" : " ";
          index += 1;
        }
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function readSingleQuotedSqlLiteral(
  source: string,
  startIndex: number,
): { readonly text: string; readonly contentStart: number } | null {
  if (source[startIndex] !== "'") return null;
  let index = startIndex + 1;
  let value = "";
  while (index < source.length) {
    const ch = source[index]!;
    if (ch === "'") {
      if (source[index + 1] === "'") {
        value += "'";
        index += 2;
        continue;
      }
      return { text: value, contentStart: startIndex + 1 };
    }
    value += ch;
    index += 1;
  }
  return null;
}

function readDollarQuotedSqlLiteral(
  source: string,
  startIndex: number,
): { readonly text: string; readonly contentStart: number } | null {
  if (source[startIndex] !== "$") return null;
  let endTag = startIndex + 1;
  while (endTag < source.length && /[A-Za-z0-9_]/.test(source[endTag]!)) endTag += 1;
  if (source[endTag] !== "$") return null;
  const tag = source.slice(startIndex, endTag + 1);
  const contentStart = endTag + 1;
  const closingIndex = source.indexOf(tag, contentStart);
  if (closingIndex === -1) return null;
  return { text: source.slice(contentStart, closingIndex), contentStart };
}

function isRuntimeGranteeToken(token: string, options: GrantCheckOptions): boolean {
  if (options.matchFormatPlaceholders && FORMAT_PLACEHOLDER_PATTERN.test(token)) {
    return true;
  }
  if (!token.startsWith('"') && token.toLowerCase() === "public") {
    return options.checkPublicGrantee;
  }
  return options.runtimeGrantees.has(unquoteSqlIdentifier(token));
}

export function checkGrantStatement(
  filePath: string,
  lineSource: string,
  stmt: SqlStatementSlice,
  options: GrantCheckOptions,
  violations: GuardrailViolation[],
  baseOffset = 0,
): void {
  const topMask = maskSqlQuotesAndParens(stmt.text, true);
  let isDefaultPrivileges = false;
  let grantEnd = -1;
  const defaultPriv = /^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.exec(topMask);
  if (defaultPriv) {
    isDefaultPrivileges = true;
    const grantMatch = /\bGRANT\b/i.exec(topMask.slice(defaultPriv[0].length));
    if (!grantMatch) return;
    grantEnd = defaultPriv[0].length + grantMatch.index + grantMatch[0].length;
  } else if (/^GRANT\b/i.test(topMask)) {
    grantEnd = 5;
  } else {
    return;
  }
  const onMatch = /\bON\b/i.exec(topMask.slice(grantEnd));
  if (!onMatch) return;
  const onStart = grantEnd + onMatch.index;
  const onEnd = onStart + onMatch[0].length;
  const toMatch = /\bTO\b/i.exec(topMask.slice(onEnd));
  if (!toMatch) return;
  const toStart = onEnd + toMatch.index;
  const toEnd = toStart + toMatch[0].length;
  const maskedTarget = topMask.slice(onEnd, toStart).trim();
  const nonTablePattern = isDefaultPrivileges
    ? DEFAULT_PRIVILEGE_NON_TABLE
    : DIRECT_GRANT_NON_TABLE;
  if (nonTablePattern.test(maskedTarget)) return;
  const tailMask = topMask.slice(toEnd);
  const optMatch = /\b(?:WITH\s+GRANT\s+OPTION|GRANTED\s+BY)\b/i.exec(tailMask);
  const granteesSlice = stmt.text.slice(
    toEnd,
    optMatch ? toEnd + optMatch.index : stmt.text.length,
  );
  const targetsRuntime = splitTopLevelSqlItems(granteesSlice).some(({ text }) =>
    isRuntimeGranteeToken(text.replace(/^GROUP\s+/i, "").trim(), options),
  );
  if (!targetsRuntime) return;
  const privilegesSlice = stmt.text.slice(grantEnd, onStart).trim();
  if (hasBlanketUpdatePrivilege(privilegesSlice)) {
    violations.push({
      file: filePath,
      line: lineNumberAt(lineSource, baseOffset + stmt.startOffset),
      rule: "sql-blanket-update-grant",
      message: "Grants table-level UPDATE without an explicit column list.",
    });
  }
}

export function checkDynamicGrantTemplates(
  filePath: string,
  content: string,
  options: GrantCheckOptions,
  violations: GuardrailViolation[],
): void {
  const commentsRemoved = stripSqlCommentsOnly(content);
  const templateOptions: GrantCheckOptions = {
    ...options,
    matchFormatPlaceholders: true,
  };
  EXECUTE_FORMAT_HEADER_PATTERN.lastIndex = 0;
  for (const match of commentsRemoved.matchAll(EXECUTE_FORMAT_HEADER_PATTERN)) {
    let cursor = (match.index ?? 0) + match[0].length;
    while (cursor < commentsRemoved.length && /\s/.test(commentsRemoved[cursor]!)) cursor += 1;
    const literal =
      commentsRemoved[cursor] === "'"
        ? readSingleQuotedSqlLiteral(commentsRemoved, cursor)
        : readDollarQuotedSqlLiteral(commentsRemoved, cursor);
    if (!literal) continue;
    const strippedTemplate = stripSqlCommentsAndStrings(literal.text);
    for (const stmt of splitSqlStatements(strippedTemplate)) {
      checkGrantStatement(
        filePath,
        commentsRemoved,
        stmt,
        templateOptions,
        violations,
        literal.contentStart,
      );
    }
  }
}
