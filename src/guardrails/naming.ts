import ts from "typescript";
import type { GuardrailAllowlistEntry, GuardrailNamingConfig } from "../config.ts";
import { checkOpenApiFileNaming } from "./openapi-walker.ts";
import {
  compareViolations,
  lineNumberAt,
  stripRustCommentsAndStrings,
  type GuardrailViolation,
  type TrackedTextFile,
} from "./scanners.ts";
import {
  SQL_RESERVED_KEYWORDS,
  isPostgresRoleOptionKeyword,
  splitSqlStatements,
  stripSqlCommentsAndStrings,
  unquoteSqlIdentifier,
} from "./sql-lexer.ts";

export interface TrackedRawFile {
  readonly path: string;
  readonly raw: Buffer;
}

export const DEFAULT_BANNED_IDENTIFIER_TOKENS = ["admin", "auth", "db"] as const;

const JS_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const RUST_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "const",
  "continue",
  "crate",
  "dyn",
  "else",
  "enum",
  "extern",
  "false",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "pub",
  "ref",
  "return",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "trait",
  "true",
  "type",
  "unsafe",
  "use",
  "where",
  "while",
]);

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:m|c)?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function tokenizeIdentifier(name: string): string[] {
  const isUpper = (ch: string) => ch >= "A" && ch <= "Z";
  const isLower = (ch: string) => ch >= "a" && ch <= "z";
  const isDigit = (ch: string) => ch >= "0" && ch <= "9";
  const isAlpha = (ch: string) => isUpper(ch) || isLower(ch);
  const tokens: string[] = [];
  for (const part of name.split(/[^A-Za-z0-9]+/)) {
    if (!part) continue;
    let start = 0;
    for (let index = 1; index < part.length; index += 1) {
      const prev = part[index - 1]!;
      const cur = part[index]!;
      const next = part[index + 1];
      const startsOAuthHere =
        cur === "O" &&
        part.startsWith("Auth", index + 1) &&
        (index + 5 === part.length || !isLower(part[index + 5]!));
      const keepOAuth =
        prev === "O" &&
        part.startsWith("Auth", index) &&
        (index + 4 === part.length || !isLower(part[index + 4]!));
      const splitCamel = isLower(prev) && isUpper(cur);
      const splitAcronym =
        !keepOAuth && isUpper(prev) && isUpper(cur) && next !== undefined && isLower(next);
      const splitDigit = (isDigit(prev) && isAlpha(cur)) || (isAlpha(prev) && isDigit(cur));
      if (startsOAuthHere || splitCamel || splitAcronym || splitDigit) {
        tokens.push(part.slice(start, index).toLowerCase());
        start = index;
      }
    }
    tokens.push(part.slice(start).toLowerCase());
  }
  return tokens;
}

function isDirectJsxStyleProperty(propertyNode: ts.Node): boolean {
  const objectNode = propertyNode.parent;
  if (!objectNode || !ts.isObjectLiteralExpression(objectNode)) return false;
  let current: ts.Node = objectNode;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isNonNullExpression(current.parent)) &&
    current.parent.expression === current
  ) {
    current = current.parent;
  }
  const expressionNode = current.parent;
  if (!expressionNode || !ts.isJsxExpression(expressionNode)) return false;
  const attribute = expressionNode.parent;
  return Boolean(
    attribute &&
    ts.isJsxAttribute(attribute) &&
    ts.isIdentifier(attribute.name) &&
    attribute.name.text === "style",
  );
}

function isAssignmentTarget(propertyNode: ts.Node): boolean {
  let current: ts.Node = propertyNode;
  while (current.parent) {
    const parent = current.parent;
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.left === current
    ) {
      return true;
    }
    if (
      (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
      parent.initializer === current
    ) {
      return true;
    }
    if (
      ts.isObjectLiteralExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === current) ||
      ((ts.isSpreadAssignment(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isParenthesizedExpression(parent)) &&
        parent.expression === current) ||
      (ts.isShorthandPropertyAssignment(parent) && parent.name === current)
    ) {
      current = parent;
      continue;
    }
    return false;
  }
  return false;
}

export function isDeclaredName(
  node: ts.Node,
  options: { readonly allowJsxStyleProperty?: boolean } = {},
): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return false;
  if (ts.isQualifiedName(parent) || ts.isJsxAttribute(parent)) return false;
  if (
    ts.isJsxOpeningElement(parent) ||
    ts.isJsxClosingElement(parent) ||
    ts.isJsxSelfClosingElement(parent) ||
    ts.isJsxNamespacedName(parent)
  ) {
    return false;
  }
  if (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isExternalModuleReference(parent) ||
    (ts.isModuleDeclaration(parent) && ts.isStringLiteral(node))
  ) {
    return false;
  }
  if (ts.isBindingElement(parent)) return parent.name === node;
  if (ts.isImportSpecifier(parent)) return parent.name === node;
  if (ts.isExportSpecifier(parent) && (parent.propertyName === node || !parent.propertyName)) {
    return false;
  }
  if (
    (ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) &&
    parent.name === node &&
    ((options.allowJsxStyleProperty && isDirectJsxStyleProperty(parent)) ||
      isAssignmentTarget(parent))
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) return true;
  return (
    ts.getNameOfDeclaration(parent as ts.Declaration) === node ||
    (parent as { name?: unknown }).name === node
  );
}

export function staticDeclarationNameText(node: ts.Node): string | null {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) {
    return node.text;
  }
  if (ts.isComputedPropertyName(node)) {
    let expression = node.expression;
    while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
    return ts.isStringLiteralLike(expression) ? expression.text : null;
  }
  return null;
}

function matchesPathPrefix(relPath: string, prefix: string): boolean {
  let end = prefix.length;
  while (end > 0 && prefix[end - 1] === "/") end -= 1;
  const normalized = prefix.slice(0, end);
  return relPath === normalized || relPath.startsWith(`${normalized}/`);
}

function buildBannedTokenSetForPath(
  relPath: string,
  baseTokens: ReadonlySet<string>,
  scoped: Readonly<Record<string, readonly string[]>> | undefined,
): ReadonlySet<string> {
  if (!scoped) return baseTokens;
  let merged: Set<string> | null = null;
  for (const [prefix, tokens] of Object.entries(scoped)) {
    if (!matchesPathPrefix(relPath, prefix)) continue;
    merged ??= new Set(baseTokens);
    for (const token of tokens) merged.add(token.toLowerCase());
  }
  return merged ?? baseTokens;
}

function findBannedToken(
  relPath: string,
  identifier: string,
  bannedTokens: ReadonlySet<string>,
  allowlist: readonly GuardrailAllowlistEntry[],
): string | null {
  if (
    allowlist.some(
      (entry) => matchesPathPrefix(relPath, entry.pathPrefix) && entry.identifier === identifier,
    )
  ) {
    return null;
  }
  for (const token of tokenizeIdentifier(identifier)) {
    if (bannedTokens.has(token)) return token;
  }
  return null;
}

function checkPackageJsonNaming(
  file: TrackedTextFile,
  bannedTokens: ReadonlySet<string>,
  allowlist: readonly GuardrailAllowlistEntry[],
  violations: GuardrailViolation[],
): void {
  const sourceFile = ts.parseJsonText(file.path, file.content);
  if (sourceFile.statements.length === 0) return;
  const rootExpression = sourceFile.statements[0]!.expression;
  if (!ts.isObjectLiteralExpression(rootExpression)) return;
  const inspect = (label: string, value: string, node: ts.Node): void => {
    const banned = findBannedToken(file.path, value, bannedTokens, allowlist);
    if (banned) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      violations.push({
        file: file.path,
        line,
        rule: "identifier-abbreviation",
        message: `${label} "${value}" uses banned abbreviation token "${banned}".`,
      });
    }
  };
  const keyText = (nameNode: ts.PropertyName): string | null =>
    ts.isStringLiteral(nameNode) || ts.isIdentifier(nameNode) ? nameNode.text : null;
  for (const property of rootExpression.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const section = keyText(property.name);
    if (section === "name" && ts.isStringLiteral(property.initializer)) {
      inspect("name", property.initializer.text, property.initializer);
    } else if (
      (section === "scripts" || section === "bin" || section === "exports") &&
      ts.isObjectLiteralExpression(property.initializer)
    ) {
      for (const entry of property.initializer.properties) {
        if (!ts.isPropertyAssignment(entry)) continue;
        const entryKey = keyText(entry.name);
        if (entryKey !== null) inspect(section, entryKey, entry.name);
      }
    }
  }
}

export function checkIdentifierNaming(
  files: readonly TrackedTextFile[],
  config: GuardrailNamingConfig = {},
): GuardrailViolation[] {
  const baseTokens = new Set(
    (config.bannedTokens ?? DEFAULT_BANNED_IDENTIFIER_TOKENS).map((token) => token.toLowerCase()),
  );
  const allowlist = config.allowlist ?? [];
  const violations: GuardrailViolation[] = [];

  for (const file of files) {
    const bannedTokens = buildBannedTokenSetForPath(
      file.path,
      baseTokens,
      config.scopedExtraBannedTokens,
    );
    if (JS_FILE_PATTERN.test(file.path)) {
      const sf = ts.createSourceFile(
        file.path,
        file.content,
        ts.ScriptTarget.Latest,
        true,
        scriptKindFor(file.path),
      );
      const visit = (node: ts.Node): void => {
        if (isDeclaredName(node, { allowJsxStyleProperty: true })) {
          const nameText = staticDeclarationNameText(node);
          if (nameText !== null) {
            const banned = findBannedToken(file.path, nameText, bannedTokens, allowlist);
            if (banned) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
              violations.push({
                file: file.path,
                line,
                rule: "identifier-abbreviation",
                message: `Declared identifier "${nameText}" uses banned abbreviation token "${banned}".`,
              });
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    } else if (/\.rs$/i.test(file.path)) {
      const stripped = stripRustCommentsAndStrings(file.content);
      for (const match of stripped.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
        const word = match[0];
        if (RUST_KEYWORDS.has(word)) continue;
        const banned = findBannedToken(file.path, word, bannedTokens, allowlist);
        if (banned) {
          violations.push({
            file: file.path,
            line: lineNumberAt(stripped, match.index ?? 0),
            rule: "identifier-abbreviation",
            message: `Identifier "${word}" uses banned abbreviation token "${banned}".`,
          });
        }
      }
    } else if (/\.sql$/i.test(file.path)) {
      const stripped = stripSqlCommentsAndStrings(file.content);
      const sqlIdentPattern =
        /(?:"(?:[^"]|"")+"|(?<![A-Za-z0-9_$\x80-\uffff])[A-Za-z_\x80-\uffff][A-Za-z0-9_$\x80-\uffff]*)/g;
      for (const stmt of splitSqlStatements(stripped)) {
        for (const match of stmt.text.matchAll(sqlIdentPattern)) {
          const rawToken = match[0];
          const localOffset = match.index ?? 0;
          const isQuoted = rawToken.startsWith('"');
          const ident = isQuoted ? unquoteSqlIdentifier(rawToken) : rawToken;
          const lowered = ident.toLowerCase();
          if (
            !isQuoted &&
            (SQL_RESERVED_KEYWORDS.has(lowered) ||
              (lowered === "admin" &&
                isPostgresRoleOptionKeyword(stmt.text, localOffset, rawToken.length)))
          ) {
            continue;
          }
          const banned = findBannedToken(file.path, ident, bannedTokens, allowlist);
          if (banned) {
            violations.push({
              file: file.path,
              line: lineNumberAt(stripped, stmt.startOffset + localOffset),
              rule: "identifier-abbreviation",
              message: `Identifier "${ident}" uses banned abbreviation token "${banned}".`,
            });
          }
        }
      }
    } else if (/(?:^|\/)package\.json$/i.test(file.path)) {
      checkPackageJsonNaming(file, bannedTokens, allowlist, violations);
    } else if (/\.(?:json|ya?ml)$/i.test(file.path)) {
      violations.push(
        ...checkOpenApiFileNaming(file, (ident) =>
          findBannedToken(file.path, ident, bannedTokens, allowlist),
        ),
      );
    }
  }
  return violations.sort(compareViolations);
}

export function checkForbiddenRepoTerms(
  files: readonly TrackedRawFile[],
  terms: readonly string[],
): GuardrailViolation[] {
  const normalizedTerms = terms.map((term) => term.toLowerCase()).filter((term) => term.length > 0);
  if (normalizedTerms.length === 0) return [];
  const violations: GuardrailViolation[] = [];
  for (const file of files) {
    if (file.raw.includes(0)) continue;
    const lowered = file.raw.toString("utf8").toLowerCase();
    for (const term of normalizedTerms) {
      const index = lowered.indexOf(term);
      if (index !== -1) {
        violations.push({
          file: file.path,
          line: lineNumberAt(lowered, index),
          rule: "forbidden-repo-term",
          message: `Contains forbidden repository term.`,
        });
      }
    }
  }
  return violations.sort(compareViolations);
}
