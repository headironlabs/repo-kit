import { lstatSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { defineRepoKitConfig, type RepoKitConfig } from "./config.ts";
import { isPlainObject } from "./config-validators.ts";
import { readRegularFileBytesNoFollow } from "./fs-security.ts";

export { defineRepoKitConfig, type RepoKitConfig } from "./config.ts";

export interface StaticConfigSourceSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface LoadedStaticRepoKitConfig {
  readonly config: Readonly<RepoKitConfig>;
  readonly sourceText: string;
  readonly forbiddenRepoTermSpans: readonly StaticConfigSourceSpan[];
}

const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_AST_DEPTH = 64;
const MAX_EVALUATED_AST_NODES = 10_000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface StaticEvalContext {
  readonly sourceFile: ts.SourceFile;
  readonly label: string;
  readonly constants: Map<string, ts.Expression>;
  readonly budget: { count: number };
}

interface StaticEvalResult {
  readonly value: unknown;
  readonly termSpans: StaticConfigSourceSpan[];
}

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
  // Reject a symlinked workspaceRoot leaf while allowing OS prefixes (e.g. /var -> /private/var).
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
  const rawBuffer = readRegularFileBytesNoFollow(realCandidate, {
    maxBytes: MAX_CONFIG_BYTES,
    disallowHardLinks: true,
    label: configRelativePath,
  });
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

function isForbiddenTermsPath(pathSegments: readonly string[]): boolean {
  return (
    pathSegments.length === 3 &&
    pathSegments[0] === "guardrails" &&
    pathSegments[1] === "naming" &&
    pathSegments[2] === "forbiddenRepoTerms"
  );
}

function evaluateStaticExpression(
  expression: ts.Expression,
  context: StaticEvalContext,
  depth: number,
  pathSegments: readonly string[],
  captureTermSpans: boolean,
): StaticEvalResult {
  const { label, sourceFile } = context;
  context.budget.count += 1;
  if (context.budget.count > MAX_EVALUATED_AST_NODES) {
    throw new Error(`Config file "${label}" exceeds maximum evaluated AST node budget`);
  }
  if (depth > MAX_CONFIG_AST_DEPTH) {
    throw new Error(`Config file "${label}" exceeds maximum nesting depth`);
  }
  const node = unwrapStaticAssertion(expression);
  if (ts.isIdentifier(node)) {
    const binding = context.constants.get(node.text);
    if (binding !== undefined) {
      return evaluateStaticExpression(binding, context, depth + 1, pathSegments, captureTermSpans);
    }
    throw new Error(`Config file "${label}" contains disallowed identifier "${node.text}"`);
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    const termSpans = captureTermSpans
      ? [{ start: node.getStart(sourceFile), end: node.getEnd(), text: node.text }]
      : [];
    return { value: node.text, termSpans };
  }
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    if (!Number.isFinite(value)) throw new Error(`Config file "${label}" has non-finite number`);
    return { value, termSpans: [] };
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(unwrapStaticAssertion(node.operand))
  ) {
    const value = -Number((unwrapStaticAssertion(node.operand) as ts.NumericLiteral).text);
    if (!Number.isFinite(value)) throw new Error(`Config file "${label}" has non-finite number`);
    return { value, termSpans: [] };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return { value: true, termSpans: [] };
  if (node.kind === ts.SyntaxKind.FalseKeyword) return { value: false, termSpans: [] };
  if (node.kind === ts.SyntaxKind.NullKeyword) return { value: null, termSpans: [] };
  if (ts.isArrayLiteralExpression(node)) {
    const collectedSpans: StaticConfigSourceSpan[] = [];
    const values = node.elements.map((element) => {
      if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) {
        throw new Error(`Config file "${label}" contains disallowed array element syntax`);
      }
      const item = evaluateStaticExpression(element, context, depth + 1, [], captureTermSpans);
      if (item.termSpans.length > 0) collectedSpans.push(...item.termSpans);
      return item.value;
    });
    return { value: values, termSpans: collectedSpans };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const record: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    const collectedSpans: StaticConfigSourceSpan[] = [];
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
      const nextPath = [...pathSegments, key];
      const nextCapture = captureTermSpans || isForbiddenTermsPath(nextPath);
      const entry = evaluateStaticExpression(
        property.initializer,
        context,
        depth + 1,
        nextPath,
        nextCapture,
      );
      if (entry.termSpans.length > 0) collectedSpans.push(...entry.termSpans);
      Object.defineProperty(record, key, {
        value: entry.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { value: record, termSpans: collectedSpans };
  }
  throw new Error(`Config file "${label}" contains disallowed non-literal expression`);
}

function registerConstDeclaration(
  statement: ts.VariableStatement,
  context: StaticEvalContext,
): void {
  const { label } = context;
  if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) {
    throw new Error(`Config file "${label}" only permits const variable declarations`);
  }
  for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) {
      throw new Error(`Config file "${label}" contains unsupported const declaration`);
    }
    const name = declaration.name.text;
    if (name === "defineRepoKitConfig" || FORBIDDEN_KEYS.has(name) || context.constants.has(name)) {
      throw new Error(`Config file "${label}" contains invalid or duplicate const "${name}"`);
    }
    evaluateStaticExpression(declaration.initializer, context, 0, [], false);
    context.constants.set(name, declaration.initializer);
  }
}

function deduplicateSourceSpans(
  spans: readonly StaticConfigSourceSpan[],
): StaticConfigSourceSpan[] {
  const seen = new Set<string>();
  const unique: StaticConfigSourceSpan[] = [];
  for (const span of spans) {
    const key = `${span.start}:${span.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(span);
  }
  return unique;
}

function parseStaticConfigObject(
  sourceText: string,
  configRelativePath: string,
): {
  readonly parsedObject: Record<string, unknown>;
  readonly forbiddenRepoTermSpans: readonly StaticConfigSourceSpan[];
} {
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
  const context: StaticEvalContext = {
    sourceFile,
    label: configRelativePath,
    constants: new Map(),
    budget: { count: 0 },
  };
  let importedDefineHelper = false;
  let exportAssignment: ts.ExportAssignment | undefined;
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (validateImportStatement(statement, configRelativePath)) importedDefineHelper = true;
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      registerConstDeclaration(statement, context);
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
  const rootEval = evaluateStaticExpression(targetExpression, context, 0, [], false);
  if (!isPlainObject(rootEval.value)) {
    throw new Error(`Config file "${configRelativePath}" must export a plain RepoKitConfig object`);
  }
  const forbiddenTerms = (
    rootEval.value.guardrails as { naming?: { forbiddenRepoTerms?: unknown } } | undefined
  )?.naming?.forbiddenRepoTerms;
  const termSet = new Set(
    Array.isArray(forbiddenTerms)
      ? forbiddenTerms
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.toLowerCase())
      : [],
  );
  const directTermSpans = deduplicateSourceSpans(
    rootEval.termSpans.filter((span) => termSet.has(span.text.toLowerCase())),
  );
  return { parsedObject: rootEval.value, forbiddenRepoTermSpans: directTermSpans };
}

export function readStaticRepoKitConfigWithSpans(
  workspaceRoot: string,
  configRelativePath = "repo-kit.config.ts",
): LoadedStaticRepoKitConfig {
  const segments = assertValidConfigRelativePath(configRelativePath);
  const canonicalRoot = resolveCanonicalWorkspaceRoot(workspaceRoot);
  const sourceText = readSafeConfigSourceText(canonicalRoot, segments, configRelativePath);
  const { parsedObject, forbiddenRepoTermSpans } = parseStaticConfigObject(
    sourceText,
    configRelativePath,
  );
  const hasSections =
    isPlainObject(parsedObject.identity) &&
    isPlainObject(parsedObject.guardrails) &&
    isPlainObject(parsedObject.guardrails.limits);
  if (!hasSections) {
    throw new Error(
      `Config file "${configRelativePath}" must include identity, guardrails, and limits objects`,
    );
  }
  return {
    config: defineRepoKitConfig(parsedObject as unknown as RepoKitConfig),
    sourceText,
    forbiddenRepoTermSpans,
  };
}

export function readStaticRepoKitConfig(
  workspaceRoot: string,
  configRelativePath = "repo-kit.config.ts",
): Readonly<RepoKitConfig> {
  return readStaticRepoKitConfigWithSpans(workspaceRoot, configRelativePath).config;
}

export async function loadRepoKitConfig(
  workspaceRoot: string,
  configRelativePath = "repo-kit.config.ts",
): Promise<Readonly<RepoKitConfig>> {
  return readStaticRepoKitConfig(workspaceRoot, configRelativePath);
}
