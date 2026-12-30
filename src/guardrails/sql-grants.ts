import { lineNumberAt, type GuardrailViolation } from "./scanners.ts";
import {
  findSqlCloseParen,
  maskSqlQuotesAndParens,
  splitTopLevelSqlItems,
  unquoteSqlIdentifier,
  type SqlStatementSlice,
} from "./sql-lexer.ts";

const DEFAULT_PRIVILEGE_NON_TABLE =
  /^(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES|TYPES|SCHEMAS|LARGE\s+OBJECTS)\b/i;
const DIRECT_GRANT_NON_TABLE =
  /^(?:ALL\s+(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA\b|(?:SCHEMA|DATABASE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TYPE|DOMAIN|EXTENSION|LANGUAGE|TABLESPACE|FOREIGN\s+DATA\s+WRAPPER|FOREIGN\s+SERVER|PARAMETER|LARGE\s+OBJECT)\b(?:\s+|$))/i;
const DYNAMIC_GRANT_PATTERN =
  /\b(?:ALTER\s+DEFAULT\s+PRIVILEGES\b[^;']*?\s+)?GRANT\s+([^;']+?)\s+ON\s+([^;']+?)\s+TO\s+%(?:I|s)\b/gi;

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

export function checkGrantStatement(
  filePath: string,
  stripped: string,
  runtimeGrantees: ReadonlySet<string>,
  stmt: SqlStatementSlice,
  violations: GuardrailViolation[],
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
  const targetsRuntime = splitTopLevelSqlItems(granteesSlice).some(({ text }) => {
    const token = text.replace(/^GROUP\s+/i, "").trim();
    if (!token.startsWith('"') && token.toLowerCase() === "public") {
      return runtimeGrantees.size > 0;
    }
    return runtimeGrantees.has(unquoteSqlIdentifier(token));
  });
  if (!targetsRuntime) return;
  const privilegesSlice = stmt.text.slice(grantEnd, onStart).trim();
  if (hasBlanketUpdatePrivilege(privilegesSlice)) {
    violations.push({
      file: filePath,
      line: lineNumberAt(stripped, stmt.startOffset),
      rule: "sql-blanket-update-grant",
      message: "Grants table-level UPDATE without an explicit column list.",
    });
  }
}

export function checkDynamicGrantTemplates(
  filePath: string,
  content: string,
  violations: GuardrailViolation[],
): void {
  const commentsRemoved = stripSqlCommentsOnly(content);
  DYNAMIC_GRANT_PATTERN.lastIndex = 0;
  for (const match of commentsRemoved.matchAll(DYNAMIC_GRANT_PATTERN)) {
    const rawMatch = match[0];
    const isDefaultPrivileges = /^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(rawMatch);
    const privilegesSlice = (match[1] ?? "").trim();
    const targetSlice = (match[2] ?? "").trim();
    const nonTablePattern = isDefaultPrivileges
      ? DEFAULT_PRIVILEGE_NON_TABLE
      : DIRECT_GRANT_NON_TABLE;
    if (nonTablePattern.test(targetSlice)) continue;
    if (hasBlanketUpdatePrivilege(privilegesSlice)) {
      violations.push({
        file: filePath,
        line: lineNumberAt(commentsRemoved, match.index ?? 0),
        rule: "sql-blanket-update-grant",
        message: "Grants table-level UPDATE without an explicit column list.",
      });
    }
  }
}
