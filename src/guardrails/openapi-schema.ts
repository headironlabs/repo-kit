import {
  exceedBudget,
  resolveComponentRef,
  type OpenApiCheckContext,
  type OperationContext,
} from "./openapi-contract.ts";
import { MAX_OPENAPI_NESTING_DEPTH, getOwnProp, isPlainRecord } from "./openapi-walker.ts";

export const MAX_SCHEMA_EVALUATIONS = 2_048;
export const MAX_FILE_SCHEMA_EVALUATIONS = 65_536;

const COMBINATOR_KEYS = new Set(["allOf", "anyOf", "oneOf"]);
const SCHEMA_ANNOTATION_KEYS = new Set(
  "description default nullable title summary example examples deprecated externalDocs readOnly writeOnly $comment".split(
    " ",
  ),
);
const OBJECT_SCHEMA_KEYS =
  "properties additionalProperties patternProperties unevaluatedProperties required minProperties".split(
    " ",
  );

interface EvalResult {
  readonly accepts: boolean;
  readonly tainted: boolean;
}

interface SchemaEvalState {
  readonly op: OperationContext;
  readonly active: Set<object>;
  readonly memo: Map<object, boolean>;
  evaluations: number;
  aborted: boolean;
}

function hasAnyOwnKey(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const key in value) if (Object.hasOwn(value, key)) return true;
  return false;
}

function ownSchemaAcceptsEmptyObject(
  ctx: OpenApiCheckContext,
  schema: Record<string, unknown>,
  ignoreRef = false,
): boolean {
  const cached = ignoreRef ? undefined : ctx.ownSchemaMemo.get(schema);
  if (cached !== undefined) return cached;
  const compute = (): boolean => {
    const keys = Object.keys(schema).filter((k) => !(ignoreRef && k === "$ref"));
    const hasNonMeta = keys.some(
      (k) => !SCHEMA_ANNOTATION_KEYS.has(k) && !COMBINATOR_KEYS.has(k) && !k.startsWith("x-"),
    );
    if (!hasNonMeta) return true;
    const schemaType = getOwnProp(schema, "type");
    const hasObjectKey = OBJECT_SCHEMA_KEYS.some((k) => Object.hasOwn(schema, k));
    const isObjectLike =
      schemaType === "object" ||
      (Array.isArray(schemaType) && schemaType.includes("object")) ||
      (schemaType === undefined && hasObjectKey);
    if (!isObjectLike) return false;
    if (
      hasAnyOwnKey(getOwnProp(schema, "properties")) ||
      hasAnyOwnKey(getOwnProp(schema, "patternProperties"))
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
  if (!ignoreRef) ctx.ownSchemaMemo.set(schema, result);
  return result;
}

function isSchemaExempt(op: OperationContext, refName: string | null): boolean {
  if (refName === null || op.ctx.allowedEmptySchemas.size === 0) return false;
  if (op.ctx.allowedEmptySchemas.has(refName)) return true;
  return op.ctx.hasScopedEmptySchemas && op.ctx.allowedEmptySchemas.has(`${op.label} ${refName}`);
}

function evalCombinators(
  state: SchemaEvalState,
  target: Record<string, unknown>,
  depth: number,
): EvalResult {
  let tainted = false;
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
  return { accepts: !state.aborted && allOfOk && anyOfOk && oneOfOk, tainted };
}

function hasRefSiblings(node: unknown): node is Record<string, unknown> {
  if (!isPlainRecord(node) || !Object.hasOwn(node, "$ref")) return false;
  return Object.keys(node).some(
    (k) => k !== "$ref" && !SCHEMA_ANNOTATION_KEYS.has(k) && !k.startsWith("x-"),
  );
}

function evalSchemaNode(state: SchemaEvalState, node: unknown, depth: number): EvalResult {
  const { op } = state;
  const done = (accepts: boolean, tainted = false): EvalResult => ({ accepts, tainted });
  if (state.aborted) return done(false, true);
  state.evaluations += 1;
  op.ctx.schemaBudget.count += 1;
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
  if (op.ctx.allowBooleanSchemas && hasRefSiblings(node)) {
    const refOnly = { $ref: getOwnProp(node, "$ref") };
    const refRes = evalSchemaNode(state, refOnly, depth + 1);
    const combRes = evalCombinators(state, node, depth);
    const accepts =
      !state.aborted &&
      refRes.accepts &&
      ownSchemaAcceptsEmptyObject(op.ctx, node, true) &&
      combRes.accepts;
    return done(accepts, refRes.tainted || combRes.tainted);
  }
  const resolved = resolveComponentRef(op.ctx, "schemas", node);
  if (resolved.unresolvedRef !== null) {
    op.push(
      "openapi-unresolved-ref",
      `Unresolved schema $ref "${resolved.unresolvedRef}" in ${op.label}.`,
    );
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
  try {
    const combRes = evalCombinators(state, target, depth);
    const accepts =
      !state.aborted && ownSchemaAcceptsEmptyObject(op.ctx, target) && combRes.accepts;
    if (!combRes.tainted && !state.aborted) state.memo.set(target, accepts);
    return done(accepts, combRes.tainted);
  } finally {
    state.active.delete(target);
  }
}

export function checkRequestBodySchema(op: OperationContext, schema: unknown): void {
  const memo = op.ctx.hasScopedEmptySchemas ? new Map<object, boolean>() : op.ctx.globalSchemaMemo;
  const state: SchemaEvalState = { op, active: new Set(), memo, evaluations: 0, aborted: false };
  const res = evalSchemaNode(state, schema, 0);
  if (!state.aborted && res.accepts) {
    const topRef = resolveComponentRef(op.ctx, "schemas", schema);
    const label = topRef.refName ? ` "${topRef.refName}"` : "";
    op.push(
      "openapi-empty-request-body",
      `Empty object requestBody schema${label} in ${op.label}.`,
    );
  }
}
