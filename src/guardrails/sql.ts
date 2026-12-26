import type { GuardrailSqlConfig } from "../config.ts";
import {
  compareViolations,
  lineNumberAt,
  type GuardrailViolation,
  type TrackedTextFile,
} from "./scanners.ts";
import {
  collectQueryScopes,
  findNextTopLevelSqlChar,
  findSqlCloseParen,
  maskSqlQuotesAndParens,
  readQualifiedSqlTargetAt,
  splitSqlStatements,
  splitTopLevelSqlItems,
  stripSqlCommentsAndStrings,
  unquoteSqlIdentifier,
  type SqlStatementSlice,
} from "./sql-lexer.ts";

export {
  splitSqlStatements,
  stripSqlCommentsAndStrings,
  unquoteSqlIdentifier,
  type SqlStatementSlice,
};

const SQL_TABLE_CONSTRAINT_KEYWORDS = new Set([
  "constraint",
  "primary",
  "unique",
  "check",
  "foreign",
  "exclude",
  "like",
]);

const IRREGULAR_PLURAL_TABLES = new Set([
  "people",
  "children",
  "men",
  "women",
  "criteria",
  "phenomena",
  "data",
  "media",
  "alumni",
  "fungi",
  "radii",
  "stimuli",
  "syllabi",
  "bacteria",
  "strata",
  "memoranda",
  "feet",
  "teeth",
  "geese",
  "mice",
  "oxen",
]);

const BOOLEAN_PREFIX_PATTERN = /^(?:is|has|can)_/i;
const DEFAULT_PRIVILEGE_NON_TABLE =
  /^(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES|TYPES|SCHEMAS|LARGE\s+OBJECTS)\b/i;
const DIRECT_GRANT_NON_TABLE =
  /^(?:ALL\s+(?:SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA\b|(?:SCHEMA|DATABASE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE|TYPE|DOMAIN|EXTENSION|LANGUAGE|TABLESPACE|FOREIGN\s+DATA\s+WRAPPER|FOREIGN\s+SERVER|PARAMETER|LARGE\s+OBJECT)\b(?:\s+|$))/i;

const SQL_IDENT_PART = '(?:"(?:[^"]|"")+"|[A-Za-z_\\x80-\\uffff][A-Za-z0-9_$\\x80-\\uffff]*)';
const CREATE_TABLE_HEADER_PATTERN =
  /\bCREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|FOREIGN)\s+)?TABLE\b/gi;
const IF_NOT_EXISTS_PREFIX_PATTERN = /^IF\s+NOT\s+EXISTS\s+/i;
const ALTER_TABLE_HEADER_PATTERN =
  /^ALTER\s+(?:FOREIGN\s+)?TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?/i;
const RENAME_TABLE_PATTERN = new RegExp(`^RENAME\\s+TO\\s+(${SQL_IDENT_PART})$`, "i");
const SET_SCHEMA_PATTERN = new RegExp(`^SET\\s+SCHEMA\\s+(${SQL_IDENT_PART})$`, "i");
const ADD_COLUMN_PATTERN = new RegExp(
  `^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_IDENT_PART})\\s+`,
  "i",
);
const RENAME_COLUMN_PATTERN = new RegExp(
  `^RENAME\\s+(?:COLUMN\\s+)?${SQL_IDENT_PART}\\s+TO\\s+(${SQL_IDENT_PART})$`,
  "i",
);
const COLUMN_DECL_PATTERN = new RegExp(`^(${SQL_IDENT_PART})\\s+`);
const BARE_IDENT_PATTERN = new RegExp(`^(${SQL_IDENT_PART})$`);
const SELECT_CLAUSE_END_PATTERN =
  /\b(?:FROM|WHERE|GROUP|HAVING|WINDOW|UNION|INTERSECT|EXCEPT|ORDER|LIMIT|FETCH|FOR)\b/i;
const SELECT_ALIAS_PATTERN = new RegExp(`\\bAS\\s+(${SQL_IDENT_PART})\\s*$`, "i");
const BARE_COLUMN_REF_PATTERN = new RegExp(
  `^(?:${SQL_IDENT_PART}\\s*\\.\\s*)*(${SQL_IDENT_PART})$`,
);

function validateSqlTableTarget(
  ctx: SqlCheckContext,
  parts: readonly string[],
  rawTarget: string,
  line: number,
  checkPlural: boolean,
  violations: GuardrailViolation[],
): void {
  if (parts.length !== 2) {
    violations.push({
      file: ctx.filePath,
      line,
      rule: "sql-schema",
      message: `Table "${rawTarget}" must be schema-qualified.`,
    });
    return;
  }
  const schema = unquoteSqlIdentifier(parts[0]!);
  const table = unquoteSqlIdentifier(parts[1]!);
  if (!ctx.allowedSchemas.has(schema)) {
    violations.push({
      file: ctx.filePath,
      line,
      rule: "sql-schema",
      message: `Schema "${schema}" is not in allowedSchemas.`,
    });
  }
  if (checkPlural && ctx.enforcePlural && !isValidPluralTableName(table)) {
    violations.push({
      file: ctx.filePath,
      line,
      rule: "sql-table-name",
      message: `Table "${rawTarget}" must be a single lowercase plural word.`,
    });
  }
}

function checkCtasOutputLabels(
  ctx: SqlCheckContext,
  queryStart: number,
  queryEnd: number,
  violations: GuardrailViolation[],
): void {
  let cursor = queryStart;
  while (cursor < queryEnd && /\s/.test(ctx.stripped[cursor]!)) cursor += 1;
  let end = queryEnd;
  while (ctx.stripped[cursor] === "(") {
    const closeParen = findSqlCloseParen(ctx.stripped, cursor);
    if (closeParen === -1 || closeParen >= queryEnd) return;
    cursor += 1;
    end = closeParen;
    while (cursor < end && /\s/.test(ctx.stripped[cursor]!)) cursor += 1;
  }
  const maskedSelect = maskSqlQuotesAndParens(ctx.stripped.slice(cursor, end), true);
  const selectMatch = /^SELECT\s+(?:ALL\s+|DISTINCT(?:\s+ON\b)?\s+)?/i.exec(maskedSelect);
  if (!selectMatch) return;
  const listStart = cursor + selectMatch[0].length;
  const endMatch = SELECT_CLAUSE_END_PATTERN.exec(maskedSelect.slice(selectMatch[0].length));
  const listEnd = endMatch ? listStart + endMatch.index : end;
  for (const item of splitTopLevelSqlItems(ctx.stripped.slice(listStart, listEnd))) {
    const aliasMatch = SELECT_ALIAS_PATTERN.exec(item.text);
    const bareMatch = aliasMatch ? null : BARE_COLUMN_REF_PATTERN.exec(item.text);
    const rawCol = aliasMatch?.[1] ?? bareMatch?.[1];
    if (!rawCol) continue;
    const col = unquoteSqlIdentifier(rawCol);
    if (BOOLEAN_PREFIX_PATTERN.test(col)) {
      violations.push({
        file: ctx.filePath,
        line: lineNumberAt(ctx.stripped, listStart + item.offset),
        rule: "sql-boolean-prefix",
        message: `Column "${col}" uses forbidden boolean prefix.`,
      });
    }
  }
}

export function isValidPluralTableName(table: string): boolean {
  if (!/^[a-z]+$/.test(table) || table.length < 2) return false;
  return (
    IRREGULAR_PLURAL_TABLES.has(table) || (table.endsWith("s") && !/(?:ss|us|is)$/.test(table))
  );
}

interface SqlCheckContext {
  readonly filePath: string;
  readonly stripped: string;
  readonly allowedSchemas: ReadonlySet<string>;
  readonly runtimeGrantees: ReadonlySet<string>;
  readonly enforcePlural: boolean;
  readonly forbidBooleanPrefix: boolean;
  readonly enforceLockOrder: boolean;
}

function hasExplicitPrivilegeColumnList(text: string, prefixPattern: RegExp): boolean {
  if (!prefixPattern.test(text) || !text.endsWith(")")) return false;
  return findSqlCloseParen(text, text.indexOf("(")) === text.length - 1;
}

function checkCreateTableStatements(ctx: SqlCheckContext, violations: GuardrailViolation[]): void {
  const topMask = maskSqlQuotesAndParens(ctx.stripped, true);
  CREATE_TABLE_HEADER_PATTERN.lastIndex = 0;
  for (const match of topMask.matchAll(CREATE_TABLE_HEADER_PATTERN)) {
    const offset = match.index ?? 0;
    let afterHeader = offset + match[0].length;
    while (afterHeader < ctx.stripped.length && /\s/.test(ctx.stripped[afterHeader]!)) {
      afterHeader += 1;
    }
    const ifNotExists = IF_NOT_EXISTS_PREFIX_PATTERN.exec(ctx.stripped.slice(afterHeader));
    if (ifNotExists) afterHeader += ifNotExists[0].length;
    const parsedTarget = readQualifiedSqlTargetAt(ctx.stripped, afterHeader);
    if (!parsedTarget) continue;
    const rawTarget = ctx.stripped.slice(afterHeader, parsedTarget.end).trim();
    const line = lineNumberAt(ctx.stripped, offset);
    validateSqlTableTarget(ctx, parsedTarget.parts, rawTarget, line, true, violations);
    if (!ctx.forbidBooleanPrefix) continue;
    const semi = findNextTopLevelSqlChar(ctx.stripped, parsedTarget.end, ";");
    const stmtEnd = semi === -1 ? ctx.stripped.length : semi;
    const openParen = findNextTopLevelSqlChar(ctx.stripped, parsedTarget.end, "(");
    const hasParenBeforeSemi = openParen !== -1 && openParen < stmtEnd;
    const beforeParenEnd = hasParenBeforeSemi ? openParen : stmtEnd;
    const beforeParenMask = maskSqlQuotesAndParens(
      ctx.stripped.slice(parsedTarget.end, beforeParenEnd),
      true,
    );
    if (/\bPARTITION\s+OF\b/i.test(beforeParenMask)) continue;
    const asMatch = /\bAS\b/i.exec(beforeParenMask);
    if (asMatch && (!hasParenBeforeSemi || asMatch.index < openParen - parsedTarget.end)) {
      checkCtasOutputLabels(
        ctx,
        parsedTarget.end + asMatch.index + asMatch[0].length,
        stmtEnd,
        violations,
      );
      continue;
    }
    if (!hasParenBeforeSemi) continue;
    const closeParen = findSqlCloseParen(ctx.stripped, openParen);
    if (closeParen === -1) continue;
    const afterParenMask = maskSqlQuotesAndParens(
      ctx.stripped.slice(closeParen + 1, stmtEnd),
      true,
    );
    const isCtasWithCols = /^\s*AS\b/i.test(afterParenMask);
    for (const item of splitTopLevelSqlItems(ctx.stripped.slice(openParen + 1, closeParen))) {
      const colMatch = isCtasWithCols
        ? BARE_IDENT_PATTERN.exec(item.text)
        : COLUMN_DECL_PATTERN.exec(item.text);
      const rawCol = colMatch?.[1];
      if (!rawCol) continue;
      if (
        !isCtasWithCols &&
        !rawCol.startsWith('"') &&
        SQL_TABLE_CONSTRAINT_KEYWORDS.has(rawCol.toLowerCase())
      ) {
        continue;
      }
      const col = unquoteSqlIdentifier(rawCol);
      if (BOOLEAN_PREFIX_PATTERN.test(col)) {
        violations.push({
          file: ctx.filePath,
          line: lineNumberAt(ctx.stripped, openParen + 1 + item.offset),
          rule: "sql-boolean-prefix",
          message: `Column "${col}" uses forbidden boolean prefix.`,
        });
      }
    }
  }
}

function checkAlterTableStatement(
  ctx: SqlCheckContext,
  stmt: SqlStatementSlice,
  violations: GuardrailViolation[],
): void {
  const header = ALTER_TABLE_HEADER_PATTERN.exec(stmt.text);
  if (!header) return;
  if (/^ALL\s+IN\s+TABLESPACE\b/i.test(stmt.text.slice(header[0].length))) return;
  const parsedTarget = readQualifiedSqlTargetAt(stmt.text, header[0].length);
  if (!parsedTarget) return;
  const rawTarget = stmt.text.slice(header[0].length, parsedTarget.end).trim();
  validateSqlTableTarget(
    ctx,
    parsedTarget.parts,
    rawTarget,
    lineNumberAt(ctx.stripped, stmt.startOffset),
    false,
    violations,
  );
  let actionsStart = parsedTarget.end;
  while (actionsStart < stmt.text.length && /\s/.test(stmt.text[actionsStart]!)) actionsStart += 1;
  if (stmt.text[actionsStart] === "*") {
    actionsStart += 1;
    while (actionsStart < stmt.text.length && /\s/.test(stmt.text[actionsStart]!))
      actionsStart += 1;
  }
  for (const action of splitTopLevelSqlItems(stmt.text.slice(actionsStart))) {
    const actionLine = lineNumberAt(ctx.stripped, stmt.startOffset + actionsStart + action.offset);
    const tableRename = RENAME_TABLE_PATTERN.exec(action.text);
    if (tableRename?.[1]) {
      const table = unquoteSqlIdentifier(tableRename[1]);
      if (ctx.enforcePlural && !isValidPluralTableName(table)) {
        violations.push({
          file: ctx.filePath,
          line: actionLine,
          rule: "sql-table-name",
          message: `Table "${tableRename[1]}" must be a single lowercase plural word.`,
        });
      }
      continue;
    }
    const setSchema = SET_SCHEMA_PATTERN.exec(action.text);
    if (setSchema?.[1]) {
      const schema = unquoteSqlIdentifier(setSchema[1]);
      if (!ctx.allowedSchemas.has(schema)) {
        violations.push({
          file: ctx.filePath,
          line: actionLine,
          rule: "sql-schema",
          message: `Schema "${schema}" is not in allowedSchemas.`,
        });
      }
      continue;
    }
    if (!ctx.forbidBooleanPrefix) continue;
    const addMatch = ADD_COLUMN_PATTERN.exec(action.text);
    const renameMatch = RENAME_COLUMN_PATTERN.exec(action.text);
    const rawCol = addMatch?.[1] ?? renameMatch?.[1];
    if (!rawCol) continue;
    if (
      addMatch !== null &&
      !rawCol.startsWith('"') &&
      SQL_TABLE_CONSTRAINT_KEYWORDS.has(rawCol.toLowerCase())
    ) {
      continue;
    }
    const col = unquoteSqlIdentifier(rawCol);
    if (BOOLEAN_PREFIX_PATTERN.test(col)) {
      violations.push({
        file: ctx.filePath,
        line: actionLine,
        rule: "sql-boolean-prefix",
        message: `Column "${col}" uses forbidden boolean prefix.`,
      });
    }
  }
}

function checkGrantStatement(
  ctx: SqlCheckContext,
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
      return ctx.runtimeGrantees.size > 0;
    }
    return ctx.runtimeGrantees.has(unquoteSqlIdentifier(token));
  });
  if (!targetsRuntime) return;
  const privilegesSlice = stmt.text.slice(grantEnd, onStart).trim();
  const hasBlanketUpdate = splitTopLevelSqlItems(privilegesSlice).some(({ text }) => {
    if (/^ALL\b/i.test(text)) {
      return !hasExplicitPrivilegeColumnList(text, /^ALL(?:\s+PRIVILEGES)?\s*\(\s*[^)\s]/i);
    }
    if (!/^UPDATE\b/i.test(text)) return false;
    return !hasExplicitPrivilegeColumnList(text, /^UPDATE\s*\(\s*[^)\s]/i);
  });
  if (hasBlanketUpdate) {
    violations.push({
      file: ctx.filePath,
      line: lineNumberAt(ctx.stripped, stmt.startOffset),
      rule: "sql-blanket-update-grant",
      message: "Grants table-level UPDATE without an explicit column list.",
    });
  }
}

export function checkSqlFile(
  filePath: string,
  content: string,
  config: Readonly<GuardrailSqlConfig>,
): GuardrailViolation[] {
  const ctx: SqlCheckContext = {
    filePath,
    stripped: stripSqlCommentsAndStrings(content),
    allowedSchemas: new Set(config.allowedSchemas),
    runtimeGrantees: new Set(
      config.runtimeGrantees.map((grantee) => unquoteSqlIdentifier(grantee)),
    ),
    enforcePlural: config.enforcePluralTableNames ?? true,
    forbidBooleanPrefix: config.forbidBooleanColumnPrefixes ?? true,
    enforceLockOrder: config.enforceLockOrderBy ?? true,
  };
  const violations: GuardrailViolation[] = [];
  checkCreateTableStatements(ctx, violations);
  for (const stmt of splitSqlStatements(ctx.stripped)) {
    checkAlterTableStatement(ctx, stmt, violations);
    if (ctx.enforceLockOrder) {
      const masked = maskSqlQuotesAndParens(stmt.text, false);
      for (const scope of collectQueryScopes(masked)) {
        if (
          /(?:\bLIMIT\b|\bFETCH\s+(?:FIRST|NEXT)\b)/i.test(scope.text) &&
          /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i.test(scope.text) &&
          !/\bORDER\s+BY\b/i.test(scope.text)
        ) {
          violations.push({
            file: ctx.filePath,
            line: lineNumberAt(ctx.stripped, stmt.startOffset + scope.startOffset),
            rule: "sql-limit-for-update",
            message: "Query uses LIMIT/FETCH with FOR UPDATE without top-level ORDER BY.",
          });
        }
      }
    }
    checkGrantStatement(ctx, stmt, violations);
  }
  return violations.sort(compareViolations);
}

export function checkSqlGuardrails(
  files: readonly TrackedTextFile[],
  config: Readonly<GuardrailSqlConfig>,
): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  for (const file of files) {
    if (!/\.sql$/i.test(file.path)) continue;
    violations.push(...checkSqlFile(file.path, file.content, config));
  }
  return violations.sort(compareViolations);
}
