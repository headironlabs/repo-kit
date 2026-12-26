import { posix } from "node:path";
import ts from "typescript";
import { LineCounter, isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import type { Document } from "yaml";

export const MAX_YAML_ALIAS_COUNT = 32;
export const MAX_OPENAPI_NESTING_DEPTH = 128;

const OPENAPI_VERSION_PATTERN = /^3\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
type ParseIssue = { readonly error: string; readonly errorLine: number };

const EMPTY_LINES: OpenApiLineLookup = { keyLine: new Map(), valueLine: new Map() };
const NOT_OPENAPI: ParsedOpenApiDocument = {
  doc: null,
  error: null,
  errorLine: 1,
  lines: EMPTY_LINES,
};

function pushReversed<T>(stack: T[], pending: readonly T[]): void {
  for (let i = pending.length - 1; i >= 0; i -= 1) stack.push(pending[i]!);
}

export type OpenApiPathSegment = string | number;

export interface OpenApiLineLookup {
  readonly keyLine: ReadonlyMap<string, number>;
  readonly valueLine: ReadonlyMap<string, number>;
}

export interface ParsedOpenApiDocument {
  readonly doc: Record<string, unknown> | null;
  readonly error: string | null;
  readonly errorLine: number;
  readonly lines: OpenApiLineLookup;
}

function parseFailure(error: string, errorLine = 1): ParsedOpenApiDocument {
  return { doc: null, error, errorLine, lines: EMPTY_LINES };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function getOwnProp(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export function encodeOpenApiPath(path: readonly OpenApiPathSegment[]): string {
  return JSON.stringify(path);
}

function skipJsonTrivia(content: string, start: number): number {
  let index = start;
  while (index < content.length) {
    const ch = content[index];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") index += 1;
    else if (ch === "/" && content[index + 1] === "/") {
      const nextLf = content.indexOf("\n", index + 2);
      index = nextLf === -1 ? content.length : nextLf + 1;
    } else if (ch === "/" && content[index + 1] === "*") {
      const closeComment = content.indexOf("*/", index + 2);
      index = closeComment === -1 ? content.length : closeComment + 2;
    } else break;
  }
  return index;
}

function scanJsonStringEnd(content: string, quoteStart: number): number {
  let index = quoteStart + 1;
  while (index < content.length) {
    if (content[index] === "\\") index += 2;
    else if (content[index] === '"') return index + 1;
    else index += 1;
  }
  return -1;
}

function decodeJsonQuotedString(raw: string): string | null {
  if (!raw.includes("\\")) return raw.slice(1, -1);
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function hasJsonOpenApiHeaderHint(content: string): boolean {
  let index = content.startsWith("\uFEFF") ? 1 : 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  while ((index = skipJsonTrivia(content, index)) < content.length) {
    const ch = content[index];
    if (ch === "{") {
      braceDepth += 1;
      index += 1;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      index += 1;
    } else if (ch === "[") {
      bracketDepth += 1;
      index += 1;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      index += 1;
    } else if (ch === '"') {
      const end = scanJsonStringEnd(content, index);
      if (end === -1) break;
      if (
        braceDepth === 1 &&
        bracketDepth === 0 &&
        decodeJsonQuotedString(content.slice(index, end)) === "openapi" &&
        content[skipJsonTrivia(content, end)] === ":"
      ) {
        return true;
      }
      index = end;
    } else {
      index += 1;
    }
  }
  return false;
}

function hasYamlOpenApiHeaderHint(content: string): boolean {
  let lineStart = content.startsWith("\uFEFF") ? 1 : 0;
  let checkedFirstContent = false;
  while (lineStart < content.length) {
    const lfIndex = content.indexOf("\n", lineStart);
    const rawEnd = lfIndex === -1 ? content.length : lfIndex;
    const lineEnd = rawEnd > lineStart && content[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    if (!checkedFirstContent) {
      let firstNonWs = lineStart;
      while (firstNonWs < lineEnd && (content[firstNonWs] === " " || content[firstNonWs] === "\t"))
        firstNonWs += 1;
      if (firstNonWs < lineEnd && content[firstNonWs] !== "#") {
        const trimmedLine = content.slice(firstNonWs, lineEnd);
        if (trimmedLine === "---" || trimmedLine.startsWith("--- ")) {
          if (lfIndex === -1) break;
          lineStart = lfIndex + 1;
          continue;
        }
        checkedFirstContent = true;
        if (trimmedLine.startsWith("{")) {
          const rest = content.slice(firstNonWs);
          return (
            rest.includes('"openapi"') ||
            rest.includes("'openapi'") ||
            /(?:^|[\s,{])openapi[ \t]*:/.test(rest)
          );
        }
      }
    }
    const ch = content[lineStart];
    if (ch !== undefined && ch !== "#" && ch !== " " && ch !== "\t") {
      let keyEnd = lineStart;
      let key = "";
      if (ch === '"' || ch === "'") {
        const closeQuote = content.indexOf(ch, lineStart + 1);
        if (closeQuote !== -1 && closeQuote < lineEnd) {
          key = content.slice(lineStart + 1, closeQuote);
          keyEnd = closeQuote + 1;
        }
      } else {
        while (keyEnd < lineEnd && /[A-Za-z0-9_-]/.test(content[keyEnd]!)) keyEnd += 1;
        key = content.slice(lineStart, keyEnd);
      }
      if (key === "openapi") {
        while (keyEnd < lineEnd && (content[keyEnd] === " " || content[keyEnd] === "\t"))
          keyEnd += 1;
        if (content[keyEnd] === ":") return true;
      }
    }
    if (lfIndex === -1) break;
    lineStart = lfIndex + 1;
  }
  return false;
}

function depthExceeded(errorLine: number): ParseIssue {
  return {
    error: `OpenAPI document exceeds maximum nesting depth (${MAX_OPENAPI_NESTING_DEPTH}).`,
    errorLine,
  };
}

function jsonNodeLine(sourceFile: ts.JsonSourceFile, node: ts.Node): number {
  return ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile)).line + 1;
}

function walkJsonRoot(
  sourceFile: ts.JsonSourceFile,
  root: ts.Node,
  keyLine: Map<string, number>,
  valueLine: Map<string, number>,
): ParseIssue | null {
  const stack: Array<{ readonly node: ts.Node; readonly path: readonly OpenApiPathSegment[] }> = [
    { node: root, path: [] },
  ];
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    const pending: typeof stack = [];
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set<string>();
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = prop.name;
        const key =
          ts.isStringLiteral(name) ||
          ts.isNoSubstitutionTemplateLiteral(name) ||
          ts.isIdentifier(name)
            ? name.text
            : name.getText(sourceFile);
        const line = jsonNodeLine(sourceFile, name);
        if (seen.has(key)) return { error: `Duplicate JSON key "${key}".`, errorLine: line };
        seen.add(key);
        const nextPath = [...path, key];
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH) return depthExceeded(line);
        const encoded = encodeOpenApiPath(nextPath);
        keyLine.set(encoded, line);
        if (ts.isStringLiteral(prop.initializer))
          valueLine.set(encoded, jsonNodeLine(sourceFile, prop.initializer));
        else pending.push({ node: prop.initializer, path: nextPath });
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (let i = 0; i < node.elements.length; i += 1) {
        const element = node.elements[i]!;
        const nextPath = [...path, i];
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH)
          return depthExceeded(jsonNodeLine(sourceFile, element));
        if (ts.isStringLiteral(element))
          valueLine.set(encodeOpenApiPath(nextPath), jsonNodeLine(sourceFile, element));
        else pending.push({ node: element, path: nextPath });
      }
    }
    pushReversed(stack, pending);
  }
  return null;
}

function jsonSyntaxErrorLine(filePath: string, content: string, message: string): number {
  try {
    const parsedConfig = ts.parseConfigFileTextToJson(filePath, content);
    const sourceFile = ts.parseJsonText(filePath, content);
    if (parsedConfig.error && typeof parsedConfig.error.start === "number") {
      return ts.getLineAndCharacterOfPosition(sourceFile, parsedConfig.error.start).line + 1;
    }
    const lineMatch = /\bline (\d+)\b/i.exec(message);
    if (lineMatch) return Number(lineMatch[1]);
    const posMatch = /\bposition (\d+)\b/i.exec(message);
    if (posMatch) {
      const offset = Math.min(Number(posMatch[1]), content.length);
      return ts.getLineAndCharacterOfPosition(sourceFile, offset).line + 1;
    }
  } catch {
    return 1;
  }
  return 1;
}

function parseJsonWithMetadata(filePath: string, content: string): ParsedOpenApiDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return parseFailure(
      `Failed to parse OpenAPI document: ${message}`,
      jsonSyntaxErrorLine(filePath, content, message),
    );
  }
  let sourceFile: ts.JsonSourceFile;
  try {
    sourceFile = ts.parseJsonText(filePath, content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return parseFailure(`Failed to parse OpenAPI document: ${message}`);
  }
  const keyLine = new Map<string, number>();
  const valueLine = new Map<string, number>();
  if (sourceFile.statements[0]) {
    const err = walkJsonRoot(sourceFile, sourceFile.statements[0].expression, keyLine, valueLine);
    if (err) return parseFailure(`Failed to parse OpenAPI document: ${err.error}`, err.errorLine);
  }
  return {
    doc: isPlainRecord(parsed) ? parsed : null,
    error: null,
    errorLine: 1,
    lines: { keyLine, valueLine },
  };
}

function rangeLine(lineCounter: LineCounter, node: unknown): number {
  if (node && typeof node === "object" && "range" in node) {
    const range = (node as { readonly range?: readonly number[] | null }).range;
    if (range && typeof range[0] === "number") return lineCounter.linePos(range[0]).line;
  }
  return 1;
}

function resolveYamlKey(doc: Document, keyNode: unknown): string | null {
  let current: unknown = keyNode;
  const seen = new Set<unknown>();
  while (isAlias(current)) {
    if (seen.has(current)) return null;
    seen.add(current);
    current = current.resolve(doc);
  }
  return isScalar(current) ? String(current.value) : null;
}

interface YamlWalkFrame {
  readonly node: unknown;
  readonly path: readonly OpenApiPathSegment[];
  readonly ancestors: ReadonlySet<unknown>;
}

function walkYamlRoot(
  doc: Document,
  lineCounter: LineCounter,
  root: unknown,
  keyLine: Map<string, number>,
  valueLine: Map<string, number>,
): ParseIssue | null {
  const stack: YamlWalkFrame[] = [{ node: root, path: [], ancestors: new Set() }];
  while (stack.length > 0) {
    const { node, path, ancestors } = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    if (isAlias(node)) {
      if (ancestors.has(node)) continue;
      const resolved = node.resolve(doc);
      if (!resolved) continue;
      if (isScalar(resolved) && typeof resolved.value === "string")
        valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
      else stack.push({ node: resolved, path, ancestors: new Set(ancestors).add(node) });
      continue;
    }
    const pending: YamlWalkFrame[] = [];
    if (isMap(node)) {
      for (const pair of node.items) {
        if (!isPair(pair)) continue;
        const key = resolveYamlKey(doc, pair.key);
        if (key === null) continue;
        const nextPath = [...path, key];
        const line = rangeLine(lineCounter, pair.key);
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH) return depthExceeded(line);
        const encoded = encodeOpenApiPath(nextPath);
        keyLine.set(encoded, line);
        if (isScalar(pair.value) && typeof pair.value.value === "string")
          valueLine.set(encoded, rangeLine(lineCounter, pair.value));
        else if (pair.value) pending.push({ node: pair.value, path: nextPath, ancestors });
      }
    } else if (isSeq(node)) {
      for (let i = 0; i < node.items.length; i += 1) {
        const item = node.items[i];
        const nextPath = [...path, i];
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH)
          return depthExceeded(rangeLine(lineCounter, item));
        if (isScalar(item) && typeof item.value === "string")
          valueLine.set(encodeOpenApiPath(nextPath), rangeLine(lineCounter, item));
        else if (item) pending.push({ node: item, path: nextPath, ancestors });
      }
    } else if (isScalar(node) && typeof node.value === "string") {
      valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
    }
    pushReversed(stack, pending);
  }
  return null;
}

function parseYamlWithMetadata(content: string): ParsedOpenApiDocument {
  const lineCounter = new LineCounter();
  let doc: Document;
  let parsed: unknown;
  try {
    doc = parseDocument(content, { lineCounter, uniqueKeys: true, merge: false });
    if (doc.errors.length > 0) {
      const first = doc.errors[0]!;
      return parseFailure(
        `Failed to parse OpenAPI document: ${first.message}`,
        first.linePos?.[0]?.line ?? 1,
      );
    }
    parsed = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return parseFailure(`Failed to parse OpenAPI document: ${message}`);
  }
  const keyLine = new Map<string, number>();
  const valueLine = new Map<string, number>();
  if (doc.contents) {
    const err = walkYamlRoot(doc, lineCounter, doc.contents, keyLine, valueLine);
    if (err) return parseFailure(`Failed to parse OpenAPI document: ${err.error}`, err.errorLine);
  }
  return {
    doc: isPlainRecord(parsed) ? parsed : null,
    error: null,
    errorLine: 1,
    lines: { keyLine, valueLine },
  };
}

export function parseOpenApiDocument(
  filePath: string,
  content: string,
  requireSpec = false,
): ParsedOpenApiDocument {
  if (!requireSpec && /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/i.test(filePath)) {
    return NOT_OPENAPI;
  }
  const isNamedOpenApi = requireSpec || /openapi/i.test(posix.basename(filePath));
  const isJson = /\.json$/i.test(filePath);
  if (!isJson && !isNamedOpenApi && !hasYamlOpenApiHeaderHint(content)) return NOT_OPENAPI;
  if (isJson && !isNamedOpenApi && !hasJsonOpenApiHeaderHint(content)) return NOT_OPENAPI;
  const result = isJson ? parseJsonWithMetadata(filePath, content) : parseYamlWithMetadata(content);
  if (result.error !== null) return result;
  if (result.doc === null) {
    return isNamedOpenApi
      ? parseFailure("OpenAPI root document must be a JSON/YAML object.")
      : NOT_OPENAPI;
  }
  const version = getOwnProp(result.doc, "openapi");
  if (typeof version !== "string") {
    return isNamedOpenApi
      ? parseFailure('OpenAPI document must declare a string "openapi" version.')
      : NOT_OPENAPI;
  }
  if (!OPENAPI_VERSION_PATTERN.test(version)) {
    const versionLine = result.lines.valueLine.get(encodeOpenApiPath(["openapi"])) ?? 1;
    return parseFailure(`Unsupported OpenAPI version "${version}" (expected 3.x.y).`, versionLine);
  }
  return result;
}
