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
import { extractExecutableSqlTemplates } from "./sql-plpgsql-scanner.ts";

const DEFAULT_PRIVILEGE_NON_TABLE =
  /^(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES|TYPES|SCHEMAS|LARGE\s+OBJECTS)\b/i;
const DIRECT_GRANT_NON_TABLE =
  /^(?:ALL\s+(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA\b|(?:SCHEMA|DATABASE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TYPE|DOMAIN|EXTENSION|LANGUAGE|TABLESPACE|FOREIGN\s+DATA\s+WRAPPER|FOREIGN\s+SERVER|PARAMETER|LARGE\s+OBJECT)\b(?:\s+|$))/i;
const EMBEDDED_FORMAT_PLACEHOLDER_PATTERN = /%(?:[1-9][0-9]*\$)?[-+]?[0-9]*[Is]/;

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

function containsFormatPlaceholder(token: string): boolean {
  const raw =
    token.length >= 2 && token.startsWith('"') && token.endsWith('"')
      ? token.slice(1, -1).replaceAll('""', '"')
      : token;
  return EMBEDDED_FORMAT_PLACEHOLDER_PATTERN.test(raw.replaceAll("%%", ""));
}

function isRuntimeGranteeToken(token: string, options: GrantCheckOptions): boolean {
  if (options.matchFormatPlaceholders && containsFormatPlaceholder(token)) {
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
  charLines?: readonly number[],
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
    const line = charLines
      ? (charLines[stmt.startOffset] ?? charLines[charLines.length - 1] ?? 1)
      : lineNumberAt(lineSource, stmt.startOffset);
    violations.push({
      file: filePath,
      line,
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
  for (const template of extractExecutableSqlTemplates(content)) {
    const templateOptions: GrantCheckOptions = {
      ...options,
      matchFormatPlaceholders: template.matchFormatPlaceholders,
    };
    const strippedTemplate = stripSqlCommentsAndStrings(template.text);
    for (const stmt of splitSqlStatements(strippedTemplate)) {
      checkGrantStatement(
        filePath,
        template.text,
        stmt,
        templateOptions,
        violations,
        template.charLines,
      );
    }
  }
}
