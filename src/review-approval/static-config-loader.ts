import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { defineRepoKitConfig, type RepoKitConfig } from "../config.ts";
import { isPlainObject } from "../config-validators.ts";
import { readRegularNoFollow } from "./executor-manifest.ts";

const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_AST_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assertValidConfigRelativePath(configRelativePath: string): readonly string[] {
  const invalidPrefix =
    typeof configRelativePath !== "string" ||
    configRelativePath.trim().length === 0 ||
    configRelativePath !== configRelativePath.trim() ||
    ASCII_CONTROL_PATTERN.test(configRelativePath) ||
    configRelativePath.includes("\\") ||
    isAbsolute(configRelativePath) ||
    posix.isAbsolute(configRelativePath) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(configRelativePath) ||
    configRelativePath.endsWith("/");
  if (invalidPrefix) {
    throw new Error(`Invalid config relative path: ${JSON.stringify(configRelativePath)}`);
  }
  const segments = configRelativePath.split("/");
  const hasInvalidSegment = segments.some(
    (segment) => segment.length === 0 || segment === "." || segment === "..",
  );
  if (hasInvalidSegment || posix.normalize(configRelativePath) !== configRelativePath) {
    throw new Error(`Invalid normalized config relative path: ${configRelativePath}`);
  }
  return segments;
}

function resolveCanonicalWorkspaceRoot(workspaceRoot: string): string {
  if (
    typeof workspaceRoot !== "string" ||
    !workspaceRoot.trim() ||
    ASCII_CONTROL_PATTERN.test(workspaceRoot)
  ) {
    throw new Error(`Invalid workspace root: ${JSON.stringify(workspaceRoot)}`);
  }
  const resolvedRoot = resolve(workspaceRoot);
  const rootStatus = lstatSync(resolvedRoot);
  if (rootStatus.isSymbolicLink() || !rootStatus.isDirectory()) {
    throw new Error(`Workspace root must be a regular directory: ${workspaceRoot}`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const canonicalStatus = lstatSync(canonicalRoot);
  if (canonicalStatus.isSymbolicLink() || !canonicalStatus.isDirectory()) {
    throw new Error(`Canonical workspace root must be a regular directory: ${canonicalRoot}`);
  }
  return canonicalRoot;
}

function readSafeConfigSourceText(
  canonicalRoot: string,
  segments: readonly string[],
  configRelativePath: string,
): string {
  let cursor = canonicalRoot;
  let leafStatus: Stats | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    cursor = join(cursor, segments[index]!);
    const entryStatus = lstatSync(cursor);
    if (entryStatus.isSymbolicLink()) {
      throw new Error(`Config path must not traverse symlinks: ${configRelativePath}`);
    }
    const isLeaf = index === segments.length - 1;
    if (isLeaf && (!entryStatus.isFile() || entryStatus.nlink > 1)) {
      throw new Error(`Config path must point to a regular unlinked file: ${configRelativePath}`);
    }
    if (!isLeaf && !entryStatus.isDirectory()) {
      throw new Error(`Config parent path must be a regular directory: ${configRelativePath}`);
    }
    if (isLeaf) leafStatus = entryStatus;
  }
  const realCandidate = realpathSync(cursor);
  const relativePath = relative(canonicalRoot, realCandidate);
  const escapesRoot =
    realCandidate !== cursor ||
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath);
  if (leafStatus === undefined || escapesRoot) {
    throw new Error(`Config path escapes workspace root: ${configRelativePath}`);
  }
  const rawBuffer = readRegularNoFollow(realCandidate, (descriptor) => readFileSync(descriptor));
  if (rawBuffer === null) {
    throw new Error(`Config file could not be read safely: ${configRelativePath}`);
  }
  if (rawBuffer.byteLength > MAX_CONFIG_BYTES) {
    throw new Error(`Config file exceeds maximum allowed size: ${configRelativePath}`);
  }
  if (rawBuffer.includes(0)) {
    throw new Error(`Config file contains binary NUL byte: ${configRelativePath}`);
  }
  try {
    return STRICT_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new Error(`Config file is not valid UTF-8: ${configRelativePath}`);
  }
}

function unwrapStaticAssertion(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isAsExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function validateImportStatement(statement: ts.ImportDeclaration, label: string): boolean {
  const clause = statement.importClause;
  if (!clause) {
    throw new Error(`Config file "${label}" must not contain side-effect imports`);
  }
  if (clause.isTypeOnly) return false;
  if (clause.name !== undefined) {
    throw new Error(`Config file "${label}" must not use runtime default imports`);
  }
  const bindings = clause.namedBindings;
  if (!bindings || ts.isNamespaceImport(bindings)) {
    throw new Error(`Config file "${label}" must not use runtime namespace imports`);
  }
  let importedDefineHelper = false;
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    if (element.propertyName !== undefined || element.name.text !== "defineRepoKitConfig") {
      throw new Error(
        `Config file "${label}" contains disallowed runtime import "${element.name.text}"`,
      );
    }
    importedDefineHelper = true;
  }
  return importedDefineHelper;
}

function readObjectKey(name: ts.PropertyName, label: string): string {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  throw new Error(`Config file "${label}" contains disallowed computed property key`);
}

function evaluateStaticExpression(
  expression: ts.Expression,
  label: string,
  depth: number,
): unknown {
  if (depth > MAX_CONFIG_AST_DEPTH) {
    throw new Error(`Config file "${label}" exceeds maximum nesting depth`);
  }
  const node = unwrapStaticAssertion(expression);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    if (!Number.isFinite(value)) throw new Error(`Config file "${label}" has non-finite number`);
    return value;
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapStaticAssertion(node.operand))
  ) {
    const value = -Number((unwrapStaticAssertion(node.operand) as ts.NumericLiteral).text);
    if (!Number.isFinite(value)) throw new Error(`Config file "${label}" has non-finite number`);
    return value;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((element) => {
      if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) {
        throw new Error(`Config file "${label}" contains disallowed array element syntax`);
      }
      return evaluateStaticExpression(element, label, depth + 1);
    });
  }
  if (ts.isObjectLiteralExpression(node)) {
    const record: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) {
        throw new Error(`Config file "${label}" contains disallowed object property syntax`);
      }
      const key = readObjectKey(property.name, label);
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Config file "${label}" contains forbidden object key "${key}"`);
      }
      if (seenKeys.has(key)) {
        throw new Error(`Config file "${label}" contains duplicate object key "${key}"`);
      }
      seenKeys.add(key);
      Object.defineProperty(record, key, {
        value: evaluateStaticExpression(property.initializer, label, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return record;
  }
  throw new Error(`Config file "${label}" contains disallowed non-literal expression`);
}

function parseStaticConfigObject(
  sourceText: string,
  configRelativePath: string,
): Record<string, unknown> {
  const sourceFile = ts.createSourceFile(
    configRelativePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const parseDiagnostics =
    (sourceFile as { readonly parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (parseDiagnostics.length > 0) {
    throw new Error(`Config file "${configRelativePath}" contains syntax errors`);
  }
  let importedDefineHelper = false;
  let exportAssignment: ts.ExportAssignment | undefined;
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (validateImportStatement(statement, configRelativePath)) importedDefineHelper = true;
      continue;
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      if (exportAssignment !== undefined) {
        throw new Error(`Config file "${configRelativePath}" must contain only one default export`);
      }
      exportAssignment = statement;
      continue;
    }
    throw new Error(`Config file "${configRelativePath}" contains disallowed top-level statement`);
  }
  if (exportAssignment === undefined) {
    throw new Error(`Config file "${configRelativePath}" must have a default export`);
  }
  const exported = unwrapStaticAssertion(exportAssignment.expression);
  let targetExpression = exported;
  if (ts.isCallExpression(exported)) {
    const validCall =
      importedDefineHelper &&
      exported.questionDotToken === undefined &&
      exported.typeArguments === undefined &&
      ts.isIdentifier(exported.expression) &&
      exported.expression.text === "defineRepoKitConfig" &&
      exported.arguments.length === 1 &&
      !ts.isSpreadElement(exported.arguments[0]!);
    if (!validCall) {
      throw new Error(
        `Config file "${configRelativePath}" contains disallowed default export call`,
      );
    }
    targetExpression = unwrapStaticAssertion(exported.arguments[0]!);
  }
  if (!ts.isObjectLiteralExpression(targetExpression)) {
    throw new Error(
      `Config file "${configRelativePath}" default export must be a static object literal`,
    );
  }
  return evaluateStaticExpression(targetExpression, configRelativePath, 0) as Record<
    string,
    unknown
  >;
}

export function readStaticRepoKitConfig(
  workspaceRoot: string,
  configRelativePath = "repo-kit.config.ts",
): Readonly<RepoKitConfig> {
  const segments = assertValidConfigRelativePath(configRelativePath);
  const canonicalRoot = resolveCanonicalWorkspaceRoot(workspaceRoot);
  const sourceText = readSafeConfigSourceText(canonicalRoot, segments, configRelativePath);
  const parsedObject = parseStaticConfigObject(sourceText, configRelativePath);
  const hasSections =
    isPlainObject(parsedObject.identity) &&
    isPlainObject(parsedObject.guardrails) &&
    isPlainObject(parsedObject.guardrails.limits);
  if (!hasSections) {
    throw new Error(
      `Config file "${configRelativePath}" must include identity, guardrails, and limits objects`,
    );
  }
  return defineRepoKitConfig(parsedObject as unknown as RepoKitConfig);
}
