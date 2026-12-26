import type { GuardrailOpenApiConfig } from "../config.ts";
import {
  MAX_FILE_SCHEMA_EVALUATIONS,
  MAX_REF_LENGTH,
  MAX_SCHEMA_EVALUATIONS,
  chargeWork,
  exceedBudget,
  hasOwnEntry,
  ownKeys,
  strUnits,
  type OpenApiWorkTracker,
} from "./openapi-budget.ts";
import { MAX_OPENAPI_NESTING_DEPTH, getOwnProp, isPlainRecord } from "./openapi-walker.ts";

const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;
const COMBINATOR_KEYS = new Set(["allOf", "anyOf", "oneOf"]);
const SCHEMA_ANNOTATION_KEYS = new Set(
  "description default nullable title summary example examples deprecated externalDocs readOnly writeOnly $comment".split(
    " ",
  ),
);
const OBJECT_SCHEMA_KEYS =
  "properties additionalProperties patternProperties unevaluatedProperties".split(" ");

export type ComponentSection =
  "schemas" | "parameters" | "requestBodies" | "responses" | "pathItems";
export interface ResolvedRef {
  readonly target: Record<string, unknown> | null;
  readonly booleanSchema?: boolean;
  readonly refName: string | null;
  readonly unresolvedRef: string | null;
}
export interface ParsedRoute {
  readonly isFrozenPath: boolean;
  readonly isDownloadRoute: boolean;
  readonly expectedPathParams: ReadonlySet<string>;
  readonly staticSegments: readonly string[];
  readonly leafExtension: string | null;
}
export interface ValidatedParameter {
  readonly normalizedKey: string;
  readonly location: string;
  readonly name: string;
  readonly param: Record<string, unknown>;
  readonly validQueryCase: boolean;
  readonly isExpectedUserId: boolean;
}
export interface OpenApiCheckContext {
  readonly filePath: string;
  readonly doc: Record<string, unknown>;
  readonly config: Readonly<GuardrailOpenApiConfig>;
  readonly allowBooleanSchemas: boolean;
  readonly allowedExts: ReadonlySet<string>;
  readonly bannedActionSegments: ReadonlySet<string>;
  readonly allowedDeprecatedIds: ReadonlySet<string>;
  readonly allowedEmptySchemas: ReadonlySet<string>;
  readonly hasScopedEmptySchemas: boolean;
  readonly matchesDownloadRoute: (route: string) => boolean;
  readonly schemaBudget: { count: number };
  readonly work: OpenApiWorkTracker;
  readonly refMemo: Map<string, ResolvedRef>;
  readonly ownSchemaMemo: WeakMap<object, boolean>;
  readonly globalSchemaMemo: Map<object, boolean>;
  readonly mediaKeysMemo: WeakMap<object, readonly string[]>;
  readonly respMimeMemo: WeakMap<object, ReadonlySet<string>>;
  readonly resp403Memo: WeakMap<object, boolean>;
  readonly paramMemo: WeakMap<object, ValidatedParameter | false>;
  readonly pushAt: (line: number, rule: string, message: string) => void;
}
export interface OperationContext {
  readonly ctx: OpenApiCheckContext;
  readonly route: string;
  readonly methodUpper: string;
  readonly label: string;
  readonly line: number;
  readonly isFrozenPath: boolean;
  readonly push: (rule: string, message: string) => void;
}
export interface SchemaEvalState {
  readonly op: OperationContext;
  readonly active: Set<object>;
  readonly memo: Map<object, boolean>;
  evaluations: number;
  aborted: boolean;
}

export function pushUnresolved(op: OperationContext, kind: string, ref: string): void {
  op.push("openapi-unresolved-ref", `Unresolved ${kind} $ref "${ref}" in ${op.label}.`);
}

function truncateRefLabel(rawRef: string): string {
  return rawRef.length > MAX_REF_LENGTH ? `${rawRef.slice(0, 64)}...` : rawRef;
}

function resolveRefChain(
  ctx: OpenApiCheckContext,
  line: number,
  section: ComponentSection,
  initialRef: string,
): ResolvedRef {
  const allowBool = section === "schemas" && ctx.allowBooleanSchemas;
  const fail = (refName: string | null, unresolvedRef: string): ResolvedRef => ({
    target: null,
    refName,
    unresolvedRef,
  });
  const prefix = `#/components/${section}/`;
  const visited = new Set<string>();
  let rawRef = initialRef;
  let lastRefName: string | null = null;
  let hops = 0;
  while (true) {
    if (!rawRef.startsWith(prefix)) return fail(null, truncateRefLabel(rawRef));
    if (visited.has(rawRef)) return fail(null, `${truncateRefLabel(rawRef)} (cyclic $ref)`);
    if (hops >= MAX_OPENAPI_NESTING_DEPTH) {
      return fail(null, `${truncateRefLabel(rawRef)} (ref depth exceeded)`);
    }
    visited.add(rawRef);
    hops += 1;
    const rawTail = rawRef.slice(prefix.length);
    const rawTokens = rawTail.split("/");
    if (!rawTail || rawTokens.some((tok) => !tok || /~(?![01])/.test(tok))) {
      return fail(null, truncateRefLabel(rawRef));
    }
    const decodedTokens = rawTokens.map((tok) => tok.replaceAll("~1", "/").replaceAll("~0", "~"));
    const components = getOwnProp(ctx.doc, "components");
    let cursor: unknown = isPlainRecord(components) ? getOwnProp(components, section) : undefined;
    for (const tok of decodedTokens) {
      cursor = isPlainRecord(cursor)
        ? getOwnProp(cursor, tok)
        : Array.isArray(cursor) && ARRAY_INDEX_PATTERN.test(tok)
          ? cursor[Number(tok)]
          : undefined;
      if (cursor === undefined) break;
    }
    const joined = decodedTokens.join("/");
    if (!isPlainRecord(cursor)) {
      return allowBool && typeof cursor === "boolean"
        ? { target: null, booleanSchema: cursor, refName: joined, unresolvedRef: null }
        : fail(joined, truncateRefLabel(rawRef));
    }
    lastRefName = joined;
    if (!Object.hasOwn(cursor, "$ref")) {
      return { target: cursor, refName: lastRefName, unresolvedRef: null };
    }
    const nextRef = getOwnProp(cursor, "$ref");
    if (typeof nextRef !== "string") {
      return fail(lastRefName, String(nextRef).slice(0, MAX_REF_LENGTH));
    }
    chargeWork(ctx.work, line, 1 + strUnits(nextRef));
    if (nextRef.length > MAX_REF_LENGTH) return fail(lastRefName, truncateRefLabel(nextRef));
    rawRef = nextRef;
  }
}

export function resolveComponentRef(
  ctx: OpenApiCheckContext,
  line: number,
  section: ComponentSection,
  node: unknown,
): ResolvedRef {
  chargeWork(ctx.work, line, 1);
  if (section === "schemas" && ctx.allowBooleanSchemas && typeof node === "boolean") {
    return { target: null, booleanSchema: node, refName: null, unresolvedRef: null };
  }
  if (!isPlainRecord(node) || !Object.hasOwn(node, "$ref")) {
    return isPlainRecord(node)
      ? { target: node, refName: null, unresolvedRef: null }
      : { target: null, refName: null, unresolvedRef: null };
  }
  const rawRef = getOwnProp(node, "$ref");
  if (typeof rawRef !== "string") {
    return { target: null, refName: null, unresolvedRef: String(rawRef).slice(0, MAX_REF_LENGTH) };
  }
  chargeWork(ctx.work, line, strUnits(rawRef));
  if (rawRef.length > MAX_REF_LENGTH) {
    return { target: null, refName: null, unresolvedRef: truncateRefLabel(rawRef) };
  }
  const cacheKey = `${section}:${rawRef}`;
  const cached = ctx.refMemo.get(cacheKey);
  if (cached !== undefined) return cached;
  const resolved = resolveRefChain(ctx, line, section, rawRef);
  ctx.refMemo.set(cacheKey, resolved);
  return resolved;
}

export function ownSchemaAcceptsEmptyObject(
  ctx: OpenApiCheckContext,
  line: number,
  schema: Record<string, unknown>,
): boolean {
  const cached = ctx.ownSchemaMemo.get(schema);
  if (cached !== undefined) return cached;
  const compute = (): boolean => {
    const keys = ownKeys(ctx.work, line, schema);
    const hasNonMeta = keys.some(
      (key) =>
        !SCHEMA_ANNOTATION_KEYS.has(key) && !COMBINATOR_KEYS.has(key) && !key.startsWith("x-"),
    );
    if (!hasNonMeta) return true;
    const schemaType = getOwnProp(schema, "type");
    if (Array.isArray(schemaType)) chargeWork(ctx.work, line, schemaType.length);
    const hasObjectKey = OBJECT_SCHEMA_KEYS.some((k) => Object.hasOwn(schema, k));
    const isObjectLike =
      schemaType === "object" ||
      (Array.isArray(schemaType) && schemaType.includes("object")) ||
      (schemaType === undefined && hasObjectKey);
    if (!isObjectLike) return false;
    if (
      hasOwnEntry(ctx.work, line, getOwnProp(schema, "properties")) ||
      hasOwnEntry(ctx.work, line, getOwnProp(schema, "patternProperties"))
    ) {
      return false;
    }
    const required = getOwnProp(schema, "required");
    const minProps = getOwnProp(schema, "minProperties");
    if (
      (Array.isArray(required) && required.length > 0) ||
      (typeof minProps === "number" && minProps > 0)
    ) {
      return false;
    }
    const add = getOwnProp(schema, "additionalProperties");
    const uneval = getOwnProp(schema, "unevaluatedProperties");
    return (add === undefined || add === false) && (uneval === undefined || uneval === false);
  };
  const result = compute();
  ctx.ownSchemaMemo.set(schema, result);
  return result;
}

function isSchemaExempt(op: OperationContext, refName: string | null): boolean {
  if (refName === null || op.ctx.allowedEmptySchemas.size === 0) return false;
  if (op.ctx.allowedEmptySchemas.has(refName)) return true;
  if (!op.ctx.hasScopedEmptySchemas) return false;
  chargeWork(op.ctx.work, op.line, strUnits(refName));
  return op.ctx.allowedEmptySchemas.has(`${op.label} ${refName}`);
}

export function evalSchemaNode(
  state: SchemaEvalState,
  node: unknown,
  depth: number,
): { readonly accepts: boolean; readonly tainted: boolean } {
  const { op } = state;
  const done = (accepts: boolean, tainted = false) => ({ accepts, tainted });
  if (state.aborted) return done(false, true);
  state.evaluations += 1;
  op.ctx.schemaBudget.count += 1;
  chargeWork(op.ctx.work, op.line, 1);
  if (op.ctx.schemaBudget.count > MAX_FILE_SCHEMA_EVALUATIONS) {
    exceedBudget(op.line, "file schema evaluation", MAX_FILE_SCHEMA_EVALUATIONS);
  }
  if (state.evaluations > MAX_SCHEMA_EVALUATIONS || depth > MAX_OPENAPI_NESTING_DEPTH) {
    state.aborted = true;
    const reason =
      state.evaluations > MAX_SCHEMA_EVALUATIONS ? "evaluation budget" : "nesting depth";
    op.push("openapi-parse", `Schema ${reason} exceeded in ${op.label}.`);
    return done(false, true);
  }
  const resolved = resolveComponentRef(op.ctx, op.line, "schemas", node);
  if (resolved.unresolvedRef !== null) {
    pushUnresolved(op, "schema", resolved.unresolvedRef);
    return done(false, true);
  }
  if (isSchemaExempt(op, resolved.refName)) return done(false);
  if (typeof resolved.booleanSchema === "boolean") return done(resolved.booleanSchema);
  const target = resolved.target;
  if (!target) {
    state.aborted = true;
    op.push("openapi-parse", `Malformed requestBody schema in ${op.label}.`);
    return done(false, true);
  }
  if (state.active.has(target)) return done(false, true);
  const cached = state.memo.get(target);
  if (cached !== undefined) return done(cached);
  state.active.add(target);
  let tainted = false;
  try {
    const evalList = (key: string, mode: "every" | "some" | "one"): boolean => {
      const list = getOwnProp(target, key);
      if (!Array.isArray(list) || list.length === 0) return true;
      let matches = 0;
      for (const branch of list) {
        if (state.aborted) return ((tainted = true), false);
        const res = evalSchemaNode(state, branch, depth + 1);
        tainted ||= res.tainted;
        if (res.accepts) matches += 1;
      }
      return mode === "every"
        ? matches === list.length
        : mode === "one"
          ? matches === 1
          : matches >= 1;
    };
    const allOfOk = evalList("allOf", "every");
    const anyOfOk = evalList("anyOf", "some");
    const oneOfOk = evalList("oneOf", "one");
    const accepts =
      !state.aborted &&
      ownSchemaAcceptsEmptyObject(op.ctx, op.line, target) &&
      allOfOk &&
      anyOfOk &&
      oneOfOk;
    if (!tainted && !state.aborted) state.memo.set(target, accepts);
    return done(accepts, tainted);
  } finally {
    state.active.delete(target);
  }
}
