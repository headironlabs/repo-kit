import { LineCounter, isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import type { Document } from "yaml";

export const MAX_YAML_ALIAS_COUNT = 32;
export const MAX_YAML_ALIAS_EXPANSION_NODES = 4_096;
export const MAX_OPENAPI_NESTING_DEPTH = 128;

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

export type ParseIssue = { readonly error: string; readonly errorLine: number };

export const EMPTY_LINES: OpenApiLineLookup = { keyLine: new Map(), valueLine: new Map() };

export function parseFailure(error: string, errorLine = 1): ParsedOpenApiDocument {
  return { doc: null, error, errorLine, lines: EMPTY_LINES };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function encodeOpenApiPath(path: readonly OpenApiPathSegment[]): string {
  return JSON.stringify(path);
}

export function pushReversed<T>(stack: T[], pending: readonly T[]): void {
  for (let i = pending.length - 1; i >= 0; i -= 1) stack.push(pending[i]!);
}

export function depthExceeded(errorLine: number): ParseIssue {
  return {
    error: `OpenAPI document exceeds maximum nesting depth (${MAX_OPENAPI_NESTING_DEPTH}).`,
    errorLine,
  };
}

function rangeLine(lineCounter: LineCounter, node: unknown): number {
  if (node && typeof node === "object" && "range" in node) {
    const range = (node as { readonly range?: readonly number[] | null }).range;
    if (range && typeof range[0] === "number") return lineCounter.linePos(range[0]).line;
  }
  return 1;
}

interface YamlPrepareFrame {
  readonly node: unknown;
  readonly depth: number;
  readonly exit?: boolean;
}

function prepareYamlAst(
  lineCounter: LineCounter,
  root: unknown,
): { readonly issue: ParseIssue | null; readonly aliasTargets: ReadonlyMap<object, object> } {
  const anchors = new Map<string, object>();
  const activeNodes = new Set<object>();
  const aliasTargets = new Map<object, object>();
  const stack: YamlPrepareFrame[] = [{ node: root, depth: 0 }];
  let aliasCount = 0;
  const fail = (error: string, node: unknown) => ({
    issue: { error, errorLine: rangeLine(lineCounter, node) },
    aliasTargets,
  });
  while (stack.length > 0) {
    const { node, depth, exit } = stack.pop()!;
    if (exit) {
      activeNodes.delete(node as object);
      continue;
    }
    if (!node || typeof node !== "object") continue;
    if (depth > MAX_OPENAPI_NESTING_DEPTH) {
      return { issue: depthExceeded(rangeLine(lineCounter, node)), aliasTargets };
    }
    if (isAlias(node)) {
      aliasCount += 1;
      if (aliasCount > MAX_YAML_ALIAS_COUNT) {
        return fail(`YAML alias budget exceeded (${MAX_YAML_ALIAS_COUNT}).`, node);
      }
      const target = anchors.get(node.source);
      if (!target) return fail(`Unresolved YAML alias "*${node.source}".`, node);
      if (activeNodes.has(target)) {
        return fail(
          `Cyclic YAML alias "*${node.source}" is not supported in OpenAPI documents.`,
          node,
        );
      }
      aliasTargets.set(node, target);
      continue;
    }
    if ("anchor" in node && typeof node.anchor === "string" && node.anchor.length > 0) {
      anchors.set(node.anchor, node);
    }
    const pending: YamlPrepareFrame[] = [];
    const pushObj = (value: unknown): void => {
      if (value && typeof value === "object") pending.push({ node: value, depth: depth + 1 });
    };
    if (isMap(node) || isSeq(node)) {
      activeNodes.add(node);
      stack.push({ node, depth, exit: true });
      for (const entry of node.items) {
        if (isMap(node)) {
          if (isPair(entry)) {
            pushObj(entry.key);
            pushObj(entry.value);
          }
        } else {
          pushObj(entry);
        }
      }
    }
    pushReversed(stack, pending);
  }
  return { issue: null, aliasTargets };
}

function resolveYamlKey(
  aliasTargets: ReadonlyMap<object, object>,
  keyNode: unknown,
): string | null {
  let current: unknown = keyNode;
  while (isAlias(current)) current = aliasTargets.get(current);
  return isScalar(current) ? String(current.value) : null;
}

interface YamlWalkFrame {
  readonly node: unknown;
  readonly path: readonly OpenApiPathSegment[];
  readonly aliasDepth: number;
}

function walkYamlRoot(
  aliasTargets: ReadonlyMap<object, object>,
  lineCounter: LineCounter,
  root: unknown,
  keyLine: Map<string, number>,
  valueLine: Map<string, number>,
): ParseIssue | null {
  const stack: YamlWalkFrame[] = [{ node: root, path: [], aliasDepth: 0 }];
  let expandedNodes = 0;
  const failAt = (error: string, node: unknown): ParseIssue => ({
    error,
    errorLine: rangeLine(lineCounter, node),
  });
  const overBudget = (node: unknown): ParseIssue | null =>
    ++expandedNodes > MAX_YAML_ALIAS_EXPANSION_NODES
      ? failAt(
          `YAML alias expansion node budget exceeded (${MAX_YAML_ALIAS_EXPANSION_NODES}).`,
          node,
        )
      : null;
  const pushOrRecord = (
    pending: YamlWalkFrame[],
    item: unknown,
    path: readonly OpenApiPathSegment[],
    aliasDepth: number,
  ): ParseIssue | null => {
    if (isScalar(item) && typeof item.value === "string") {
      if (aliasDepth > 0) {
        const err = overBudget(item);
        if (err) return err;
      }
      valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, item));
    } else if (item) {
      pending.push({ node: item, path, aliasDepth });
    }
    return null;
  };
  while (stack.length > 0) {
    const { node, path, aliasDepth } = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    const nodeErr = aliasDepth > 0 ? overBudget(node) : null;
    if (nodeErr) return nodeErr;
    if (isAlias(node)) {
      if (aliasDepth === 0) {
        const aliasErr = overBudget(node);
        if (aliasErr) return aliasErr;
      }
      const resolved = aliasTargets.get(node);
      if (!resolved) continue;
      if (isScalar(resolved) && typeof resolved.value === "string") {
        valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
      } else {
        stack.push({ node: resolved, path, aliasDepth: aliasDepth + 1 });
      }
      continue;
    }
    const pending: YamlWalkFrame[] = [];
    if (isMap(node)) {
      const seen = new Set<string>();
      for (const pair of node.items) {
        if (!isPair(pair)) continue;
        const entryErr = aliasDepth > 0 ? overBudget(pair.key ?? pair) : null;
        if (entryErr) return entryErr;
        const key = resolveYamlKey(aliasTargets, pair.key);
        if (key === null) {
          return failAt("YAML map keys in OpenAPI documents must be scalars.", pair.key ?? pair);
        }
        if (seen.has(key)) return failAt(`Duplicate YAML key "${key}".`, pair.key ?? pair);
        seen.add(key);
        const nextPath = [...path, key];
        const line = rangeLine(lineCounter, pair.key);
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH) return depthExceeded(line);
        keyLine.set(encodeOpenApiPath(nextPath), line);
        const valErr = pushOrRecord(pending, pair.value, nextPath, aliasDepth);
        if (valErr) return valErr;
      }
    } else if (isSeq(node)) {
      for (let i = 0; i < node.items.length; i += 1) {
        const item = node.items[i];
        const nextPath = [...path, i];
        if (nextPath.length > MAX_OPENAPI_NESTING_DEPTH) {
          return depthExceeded(rangeLine(lineCounter, item));
        }
        const itemErr = pushOrRecord(pending, item, nextPath, aliasDepth);
        if (itemErr) return itemErr;
      }
    } else if (isScalar(node) && typeof node.value === "string") {
      valueLine.set(encodeOpenApiPath(path), rangeLine(lineCounter, node));
    }
    pushReversed(stack, pending);
  }
  return null;
}

export function parseYamlWithMetadata(content: string): ParsedOpenApiDocument {
  const lineCounter = new LineCounter();
  const fail = (message: string, line = 1) =>
    parseFailure(`Failed to parse OpenAPI document: ${message}`, line);
  let doc: Document;
  try {
    doc = parseDocument(content, { lineCounter, uniqueKeys: true, merge: false });
    if (doc.errors.length > 0) {
      return fail(doc.errors[0]!.message, doc.errors[0]!.linePos?.[0]?.line ?? 1);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const keyLine = new Map<string, number>();
  const valueLine = new Map<string, number>();
  if (doc.contents) {
    const prepared = prepareYamlAst(lineCounter, doc.contents);
    if (prepared.issue) return fail(prepared.issue.error, prepared.issue.errorLine);
    const err = walkYamlRoot(prepared.aliasTargets, lineCounter, doc.contents, keyLine, valueLine);
    if (err) return fail(err.error, err.errorLine);
  }
  try {
    const parsed = doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT });
    return {
      doc: isPlainRecord(parsed) ? parsed : null,
      error: null,
      errorLine: 1,
      lines: { keyLine, valueLine },
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
