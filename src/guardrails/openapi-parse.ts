import { posix } from "node:path";
import ts from "typescript";
import { LineCounter, isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import type { Document } from "yaml";

export const MAX_YAML_ALIAS_COUNT = 32;

const OPENAPI_VERSION_PATTERN = /^3\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const EMPTY_LINE_MAP: ReadonlyMap<string, number> = new Map();
const EMPTY_LINES: OpenApiLineLookup = { keyLine: EMPTY_LINE_MAP, valueLine: EMPTY_LINE_MAP };
const NOT_OPENAPI: ParsedOpenApiDocument = {
  doc: null,
  error: null,
  errorLine: 1,
  lines: EMPTY_LINES,
};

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

function jsonNodeLine(sourceFile: ts.JsonSourceFile, node: ts.Node): number {
  return ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile)).line + 1;
}

function walkJsonNode(
  sourceFile: ts.JsonSourceFile,
  node: ts.Node,
  path: readonly OpenApiPathSegment[],
  keyLine: Map<string, number>,
  valueLine: Map<string, number>,
): { readonly error: string; readonly errorLine: number } | null {
  if (ts.isObjectLiteralExpression(node)) {
    const seen = new Set<string>();
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key =
        ts.isStringLiteral(prop.name) ||
        ts.isNoSubstitutionTemplateLiteral(prop.name) ||
        ts.isIdentifier(prop.name)
          ? prop.name.text
          : prop.name.getText(sourceFile);
      const line = jsonNodeLine(sourceFile, prop.name);
      if (seen.has(key)) return { error: `Duplicate JSON key "${key}".`, errorLine: line };
      seen.add(key);
      const nextPath = [...path, key];
      keyLine.set(encodeOpenApiPath(nextPath), line);
      if (ts.isStringLiteral(prop.initializer)) {
        valueLine.set(encodeOpenApiPath(nextPath), jsonNodeLine(sourceFile, prop.initializer));
      } else {
        const err = walkJsonNode(sourceFile, prop.initializer, nextPath, keyLine, valueLine);
        if (err) return err;
      }
    }
  } else if (ts.isArrayLiteralExpression(node)) {
    for (let i = 0; i < node.elements.length; i += 1) {
      const element = node.elements[i]!;
      const nextPath = [...path, i];
      if (ts.isStringLiteral(element)) {
        valueLine.set(encodeOpenApiPath(nextPath), jsonNodeLine(sourceFile, element));
      } else {
        const err = walkJsonNode(sourceFile, element, nextPath, keyLine, valueLine);
        if (err) return err;
      }
    }
  }
  return null;
}

function parseJsonWithMetadata(filePath: string, content: string): ParsedOpenApiDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const parsedConfig = ts.parseConfigFileTextToJson(filePath, content);
    const sourceFile = ts.parseJsonText(filePath, content);
    const lineMatch = /\bline (\d+)\b/i.exec(message);
    const posMatch = /\bposition (\d+)\b/i.exec(message);
    let errorLine = 1;
    if (parsedConfig.error && typeof parsedConfig.error.start === "number") {
      errorLine = ts.getLineAndCharacterOfPosition(sourceFile, parsedConfig.error.start).line + 1;
    } else if (lineMatch) {
      errorLine = Number(lineMatch[1]);
    } else if (posMatch) {
      errorLine = ts.getLineAndCharacterOfPosition(sourceFile, Number(posMatch[1])).line + 1;
    }
    return parseFailure(`Failed to parse OpenAPI document: ${message}`, errorLine);
  }
  const sourceFile = ts.parseJsonText(filePath, content);
  const keyLine = new Map<string, number>();
  const valueLine = new Map<string, number>();
  if (sourceFile.statements[0]) {
    const dup = walkJsonNode(
      sourceFile,
      sourceFile.statements[0].expression,
      [],
      keyLine,
      valueLine,
    );
    if (dup) return parseFailure(`Failed to parse OpenAPI document: ${dup.error}`, dup.errorLine);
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

function walkYamlNode(
  doc: Document,
  lineCounter: LineCounter,
  node: unknown,
  path: readonly OpenApiPathSegment[],
  ancestors: ReadonlySet<unknown>,
  keyLine: Map<string, number>,
  valueLine: Map<string, number>,
): void {
  if (!node || typeof node !== "object") return;
  if (isAlias(node)) {
    if (ancestors.has(node)) return;
    const resolved = node.resolve(doc);
    if (!resolved) return;
    if (isScalar(resolved) && typeof resolved.value === "string") {
      valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
      return;
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(node);
    walkYamlNode(doc, lineCounter, resolved, path, nextAncestors, keyLine, valueLine);
  } else if (isMap(node)) {
    for (const pair of node.items) {
      if (!isPair(pair)) continue;
      const key = resolveYamlKey(doc, pair.key);
      if (key === null) continue;
      const nextPath = [...path, key];
      keyLine.set(encodeOpenApiPath(nextPath), rangeLine(lineCounter, pair.key));
      if (isScalar(pair.value) && typeof pair.value.value === "string") {
        valueLine.set(encodeOpenApiPath(nextPath), rangeLine(lineCounter, pair.value));
      } else if (pair.value) {
        walkYamlNode(doc, lineCounter, pair.value, nextPath, ancestors, keyLine, valueLine);
      }
    }
  } else if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i += 1) {
      const item = node.items[i];
      const nextPath = [...path, i];
      if (isScalar(item) && typeof item.value === "string") {
        valueLine.set(encodeOpenApiPath(nextPath), rangeLine(lineCounter, item));
      } else if (item) {
        walkYamlNode(doc, lineCounter, item, nextPath, ancestors, keyLine, valueLine);
      }
    }
  } else if (isScalar(node) && typeof node.value === "string") {
    valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
  }
}

function parseYamlWithMetadata(content: string): ParsedOpenApiDocument {
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter, uniqueKeys: true, merge: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    return parseFailure(
      `Failed to parse OpenAPI document: ${first.message}`,
      first.linePos?.[0]?.line ?? 1,
    );
  }
  let parsed: unknown;
  try {
    parsed = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return parseFailure(`Failed to parse OpenAPI document: ${message}`);
  }
  const keyLine = new Map<string, number>();
  const valueLine = new Map<string, number>();
  if (doc.contents) walkYamlNode(doc, lineCounter, doc.contents, [], new Set(), keyLine, valueLine);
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
