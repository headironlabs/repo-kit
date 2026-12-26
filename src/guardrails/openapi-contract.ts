import { posix } from "node:path";
import type { GuardrailOpenApiConfig } from "../config.ts";
import { MAX_OPENAPI_NESTING_DEPTH, getOwnProp, isPlainRecord } from "./openapi-walker.ts";

export const DEFAULT_ALLOWED_LEAF_EXTENSIONS = ["webp", "png", "jpg", "jpeg", "ics"] as const;
export const MAX_SCHEMA_EVALUATIONS = 2_048;
export const MAX_FILE_SCHEMA_EVALUATIONS = 65_536;
export const MAX_ROUTE_LENGTH = 512;
export const MAX_ROUTE_SEGMENTS = 64;
export const MAX_FILE_OPERATIONS = 2_048;
export const MAX_OPERATION_PARAMETERS = 128;
export const MAX_FILE_VIOLATIONS = 256;

export class OpenApiBudgetError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(message);
    this.line = line;
  }
}

export function exceedBudget(line: number, kind: string, limit: number): never {
  throw new OpenApiBudgetError(line, `OpenAPI ${kind} budget exceeded (${limit}).`);
}

export const KNOWN_LEAF_EXTENSION_MIMES: ReadonlyMap<string, string> = new Map([
  ["webp", "image/webp"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["ics", "text/calendar"],
]);
const QUERY_PARAM_PATTERN = /^[a-z]+(?:-[a-z0-9]+)*$/;
const OPENAPI_31_PLUS_PATTERN = /^3\.(?:[1-9]|\d{2,})\./;
const INVALID_ORIGIN_PATTERN = /\binvalid_origin\b/i;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;
const VALID_LOCATIONS = new Set(["path", "query", "header", "cookie"]);
const COMBINATOR_KEYS = new Set(["allOf", "anyOf", "oneOf"]);
const SCHEMA_ANNOTATION_KEYS = new Set(
  "description default nullable title summary example examples deprecated externalDocs readOnly writeOnly $comment".split(
    " ",
  ),
);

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
  readonly expectedPathParams: ReadonlySet<string>;
  readonly staticSegments: readonly string[];
  readonly leafExtension: string | null;
}
export interface OpenApiCheckContext {
  readonly filePath: string;
  readonly doc: Record<string, unknown>;
  readonly config: Readonly<GuardrailOpenApiConfig>;
  readonly allowedExts: ReadonlySet<string>;
  readonly bannedActionSegments: ReadonlySet<string>;
  readonly allowedDeprecatedIds: ReadonlySet<string>;
  readonly allowedEmptySchemas: ReadonlySet<string>;
  readonly downloadPatterns: readonly string[];
  readonly schemaBudget: { count: number };
  readonly pushAt: (line: number, rule: string, message: string) => void;
}
interface OperationContext {
  readonly ctx: OpenApiCheckContext;
  readonly route: string;
  readonly methodUpper: string;
  readonly label: string;
  readonly line: number;
  readonly isFrozenPath: boolean;
  readonly push: (rule: string, message: string) => void;
}
interface ValidatedParameter {
  readonly normalizedKey: string;
  readonly location: string;
  readonly name: string;
  readonly param: Record<string, unknown>;
}
interface SchemaEvalState {
  readonly op: OperationContext;
  readonly active: Set<object>;
  readonly memo: Map<object, boolean>;
  evaluations: number;
  aborted: boolean;
}

export function resolveComponentRef(
  doc: Record<string, unknown>,
  section: ComponentSection,
  node: unknown,
  visited = new Set<string>(),
): ResolvedRef {
  const allowBooleanSchemas =
    section === "schemas" && OPENAPI_31_PLUS_PATTERN.test(String(getOwnProp(doc, "openapi") ?? ""));
  const fail = (r: string | null, u: string): ResolvedRef => ({
    target: null,
    refName: r,
    unresolvedRef: u,
  });
  if (allowBooleanSchemas && typeof node === "boolean")
    return { target: null, booleanSchema: node, refName: null, unresolvedRef: null };
  let current: unknown = node;
  let lastRefName: string | null = null;
  let hops = 0;
  while (isPlainRecord(current) && Object.hasOwn(current, "$ref")) {
    const rawRef = getOwnProp(current, "$ref");
    if (typeof rawRef !== "string") return fail(null, String(rawRef));
    const prefix = `#/components/${section}/`;
    if (!rawRef.startsWith(prefix)) return fail(null, rawRef);
    if (visited.has(rawRef)) return fail(null, `${rawRef} (cyclic $ref)`);
    if (hops >= MAX_OPENAPI_NESTING_DEPTH) return fail(null, `${rawRef} (ref depth exceeded)`);
    visited.add(rawRef);
    hops += 1;
    const rawTail = rawRef.slice(prefix.length);
    const rawTokens = rawTail.split("/");
    if (!rawTail || rawTokens.some((tok) => !tok || /~(?![01])/.test(tok)))
      return fail(null, rawRef);
    const decodedTokens = rawTokens.map((tok) => tok.replaceAll("~1", "/").replaceAll("~0", "~"));
    const components = getOwnProp(doc, "components");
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
      return allowBooleanSchemas && typeof cursor === "boolean"
        ? { target: null, booleanSchema: cursor, refName: joined, unresolvedRef: null }
        : fail(joined, rawRef);
    }
    lastRefName = joined;
    current = cursor;
  }
  return isPlainRecord(current)
    ? { target: current, refName: lastRefName, unresolvedRef: null }
    : { target: null, refName: null, unresolvedRef: null };
}

function pushUnresolved(op: OperationContext, kind: string, ref: string): void {
  op.push("openapi-unresolved-ref", `Unresolved ${kind} $ref "${ref}" in ${op.label}.`);
}

function validateParameterList(
  op: OperationContext,
  listRaw: unknown,
  levelLabel: string,
): ValidatedParameter[] {
  if (listRaw === undefined) return [];
  if (!Array.isArray(listRaw)) {
    op.push("openapi-path-parameter", `Malformed ${levelLabel} parameters list in ${op.label}.`);
    return [];
  }
  const levelSeen = new Set<string>();
  const valid: ValidatedParameter[] = [];
  for (const rawParam of listRaw) {
    const resolved = resolveComponentRef(op.ctx.doc, "parameters", rawParam);
    if (resolved.unresolvedRef !== null) {
      pushUnresolved(op, "parameter", resolved.unresolvedRef);
      continue;
    }
    const param = resolved.target;
    const location = param ? getOwnProp(param, "in") : undefined;
    const name = param ? getOwnProp(param, "name") : undefined;
    const validMeta =
      param &&
      typeof location === "string" &&
      VALID_LOCATIONS.has(location) &&
      typeof name === "string" &&
      name !== "";
    if (!validMeta) {
      op.push("openapi-path-parameter", `Malformed parameter definition in ${op.label}.`);
      continue;
    }
    const normalizedKey = `${location}:${location === "header" ? name.toLowerCase() : name}`;
    if (levelSeen.has(normalizedKey))
      op.push(
        "openapi-path-parameter",
        `Duplicate parameter "${location}:${name}" in ${op.label}.`,
      );
    else levelSeen.add(normalizedKey);
    valid.push({ normalizedKey, location, name, param });
  }
  return valid;
}

function collectAndValidateParameters(
  op: OperationContext,
  pathParamsRaw: unknown,
  opParamsRaw: unknown,
  expectedPathParams: ReadonlySet<string>,
): { readonly hasQueryParams: boolean; readonly hasExpectedUserIdHeader: boolean } {
  const paramCount =
    (Array.isArray(pathParamsRaw) ? pathParamsRaw.length : 0) +
    (Array.isArray(opParamsRaw) ? opParamsRaw.length : 0);
  if (paramCount > MAX_OPERATION_PARAMETERS)
    exceedBudget(op.line, "parameter", MAX_OPERATION_PARAMETERS);
  const effective = new Map<string, ValidatedParameter>();
  for (const p of validateParameterList(op, pathParamsRaw, "path item").concat(
    validateParameterList(op, opParamsRaw, "operation"),
  )) {
    effective.set(p.normalizedKey, p);
  }
  const actualPathParams = new Set<string>();
  let hasQueryParams = false;
  let hasExpectedUserIdHeader = false;
  const flag = (cond: boolean, rule: string, msg: string): void => {
    if (cond) op.push(rule, msg);
  };
  for (const { location, name, param } of effective.values()) {
    flag(
      (op.ctx.config.forbidDeprecated ?? true) &&
        !op.isFrozenPath &&
        getOwnProp(param, "deprecated") === true,
      "openapi-deprecated",
      `Deprecated parameter "${location}:${name}" in ${op.label} is forbidden.`,
    );
    if (location === "path") {
      actualPathParams.add(name);
      flag(
        getOwnProp(param, "required") !== true,
        "openapi-path-parameter",
        `Path parameter "${name}" in ${op.label} must declare required: true.`,
      );
    } else if (location === "query") {
      hasQueryParams = true;
      flag(
        !op.isFrozenPath && !QUERY_PARAM_PATTERN.test(name),
        "openapi-query-case",
        `Query parameter "${name}" in ${op.label} must be lowercase kebab-case.`,
      );
    } else if (location === "header" && name.toLowerCase() === "expected-user-id") {
      hasExpectedUserIdHeader = true;
    }
  }
  const hasMismatch =
    expectedPathParams.size !== actualPathParams.size ||
    [...expectedPathParams].some((n) => !actualPathParams.has(n));
  flag(
    hasMismatch,
    "openapi-path-parameter",
    `Path placeholders and parameters[in=path] mismatch for ${op.label} (route: "${op.route}").`,
  );
  return { hasQueryParams, hasExpectedUserIdHeader };
}

function ownSchemaAcceptsEmptyObject(schema: Record<string, unknown>): boolean {
  const nonMetaKeys = Object.keys(schema).filter(
    (key) => !SCHEMA_ANNOTATION_KEYS.has(key) && !COMBINATOR_KEYS.has(key) && !key.startsWith("x-"),
  );
  if (nonMetaKeys.length === 0) return true;
  const schemaType = getOwnProp(schema, "type");
  const hasObjectKey = "properties additionalProperties patternProperties unevaluatedProperties"
    .split(" ")
    .some((k) => Object.hasOwn(schema, k));
  const isObjectLike =
    schemaType === "object" ||
    (Array.isArray(schemaType) && schemaType.includes("object")) ||
    (schemaType === undefined && hasObjectKey);
  if (!isObjectLike) return false;
  const hasEntries = (field: string): boolean => {
    const val = getOwnProp(schema, field);
    return isPlainRecord(val) && Object.keys(val).length > 0;
  };
  if (hasEntries("properties") || hasEntries("patternProperties")) return false;
  const required = getOwnProp(schema, "required");
  const minProps = getOwnProp(schema, "minProperties");
  if (
    (Array.isArray(required) && required.length > 0) ||
    (typeof minProps === "number" && minProps > 0)
  )
    return false;
  const add = getOwnProp(schema, "additionalProperties");
  const uneval = getOwnProp(schema, "unevaluatedProperties");
  return (add === undefined || add === false) && (uneval === undefined || uneval === false);
}

function isSchemaExempt(op: OperationContext, refName: string | null): boolean {
  return (
    refName !== null &&
    (op.ctx.allowedEmptySchemas.has(refName) ||
      op.ctx.allowedEmptySchemas.has(`${op.methodUpper} ${op.route} ${refName}`))
  );
}

function evalSchemaNode(
  state: SchemaEvalState,
  node: unknown,
  depth: number,
): { readonly accepts: boolean; readonly tainted: boolean } {
  const { op } = state;
  const done = (accepts: boolean, tainted = false) => ({ accepts, tainted });
  if (state.aborted) return done(false, true);
  state.evaluations += 1;
  op.ctx.schemaBudget.count += 1;
  if (op.ctx.schemaBudget.count > MAX_FILE_SCHEMA_EVALUATIONS)
    exceedBudget(op.line, "file schema evaluation", MAX_FILE_SCHEMA_EVALUATIONS);
  if (state.evaluations > MAX_SCHEMA_EVALUATIONS || depth > MAX_OPENAPI_NESTING_DEPTH) {
    state.aborted = true;
    const reason =
      state.evaluations > MAX_SCHEMA_EVALUATIONS ? "evaluation budget" : "nesting depth";
    op.push("openapi-parse", `Schema ${reason} exceeded in ${op.label}.`);
    return done(false, true);
  }
  const resolved = resolveComponentRef(op.ctx.doc, "schemas", node);
  if (resolved.unresolvedRef !== null) {
    pushUnresolved(op, "schema", resolved.unresolvedRef);
    return done(false);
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
      !state.aborted && ownSchemaAcceptsEmptyObject(target) && allOfOk && anyOfOk && oneOfOk;
    if (!tainted && !state.aborted) state.memo.set(target, accepts);
    return done(accepts, tainted);
  } finally {
    state.active.delete(target);
  }
}

function checkOperationRequestBody(op: OperationContext, rawRequestBody: unknown): void {
  const resolvedBody = resolveComponentRef(op.ctx.doc, "requestBodies", rawRequestBody);
  if (resolvedBody.unresolvedRef !== null) {
    pushUnresolved(op, "requestBody", resolvedBody.unresolvedRef);
    return;
  }
  const content = resolvedBody.target ? getOwnProp(resolvedBody.target, "content") : undefined;
  const mediaEntries = isPlainRecord(content)
    ? Object.entries(content).filter(([key]) => !key.startsWith("x-"))
    : [];
  if (mediaEntries.length > MAX_OPERATION_PARAMETERS)
    exceedBudget(op.line, "media-type", MAX_OPERATION_PARAMETERS);
  if (mediaEntries.length === 0) {
    op.push("openapi-empty-request-body", `requestBody in ${op.label} must declare media content.`);
    return;
  }
  for (const [mediaType, media] of mediaEntries) {
    const schema = isPlainRecord(media)
      ? (getOwnProp(media, "schema") ?? getOwnProp(media, "itemSchema"))
      : undefined;
    if (schema === undefined) {
      op.push(
        "openapi-empty-request-body",
        `requestBody media "${mediaType}" in ${op.label} must declare a schema.`,
      );
      continue;
    }
    const topRef = resolveComponentRef(op.ctx.doc, "schemas", schema);
    const state: SchemaEvalState = {
      op,
      active: new Set(),
      memo: new Map(),
      evaluations: 0,
      aborted: false,
    };
    const res = evalSchemaNode(state, schema, 0);
    if (!state.aborted && res.accepts) {
      const label = topRef.refName ? ` "${topRef.refName}"` : "";
      op.push(
        "openapi-empty-request-body",
        `Empty object requestBody schema${label} in ${op.label}.`,
      );
    }
  }
}

function resolveResponse(
  op: OperationContext,
  responses: unknown,
  status: string,
): { readonly target: Record<string, unknown> | null; readonly failed: boolean } {
  const raw = isPlainRecord(responses) ? getOwnProp(responses, status) : undefined;
  const resolved = resolveComponentRef(op.ctx.doc, "responses", raw);
  if (resolved.unresolvedRef === null) return { target: resolved.target, failed: false };
  pushUnresolved(op, "response", resolved.unresolvedRef);
  return { target: null, failed: true };
}

export function checkOperationContract(
  ctx: OpenApiCheckContext,
  route: string,
  method: string,
  opLine: number,
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
  parsedRoute: ParsedRoute,
): void {
  const methodUpper = method.toUpperCase();
  const op: OperationContext = {
    ctx,
    route,
    methodUpper,
    label: `${methodUpper} ${route}`,
    line: opLine,
    isFrozenPath: parsedRoute.isFrozenPath,
    push: (rule, message) => ctx.pushAt(opLine, rule, message),
  };
  const { hasQueryParams, hasExpectedUserIdHeader } = collectAndValidateParameters(
    op,
    getOwnProp(pathItem, "parameters"),
    getOwnProp(operation, "parameters"),
    parsedRoute.expectedPathParams,
  );
  const responses = getOwnProp(operation, "responses");
  if (parsedRoute.leafExtension !== null) {
    if (method !== "get" && method !== "head")
      op.push("openapi-leaf-extension", `Leaf extension route ${op.label} must be GET or HEAD.`);
    else if (method === "get") {
      const expectedMime = KNOWN_LEAF_EXTENSION_MIMES.get(parsedRoute.leafExtension);
      if (expectedMime !== undefined) {
        const resp200 = resolveResponse(op, responses, "200");
        const content = resp200.target ? getOwnProp(resp200.target, "content") : undefined;
        const ok =
          isPlainRecord(content) &&
          Object.keys(content).some((k) => k.split(";")[0]!.trim().toLowerCase() === expectedMime);
        if (!resp200.failed && !ok)
          op.push(
            "openapi-leaf-extension",
            `Leaf extension ${op.label} must declare "${expectedMime}" in 200 response.`,
          );
      }
    }
  }
  const rawBody = getOwnProp(operation, "requestBody");
  if ((method === "get" || method === "head") && rawBody !== undefined)
    op.push("openapi-method-hygiene", `${op.label} must not declare a requestBody.`);
  else if (method === "delete" && hasQueryParams && rawBody !== undefined)
    op.push(
      "openapi-method-hygiene",
      `${op.label} must not declare both query parameters and a requestBody.`,
    );
  if (rawBody !== undefined) checkOperationRequestBody(op, rawBody);
  const isDeprecated = getOwnProp(operation, "deprecated") === true;
  const rawOpId = getOwnProp(operation, "operationId");
  const opId = typeof rawOpId === "string" ? rawOpId : "";
  const isExemptDep =
    (opId !== "" && ctx.allowedDeprecatedIds.has(opId)) ||
    ctx.allowedDeprecatedIds.has(`${methodUpper} ${route}`);
  if ((ctx.config.forbidDeprecated ?? true) && isDeprecated && !isExemptDep && !op.isFrozenPath)
    op.push("openapi-deprecated", `Deprecated operation ${op.label} is forbidden.`);
  if (!isDeprecated && !op.isFrozenPath)
    for (const seg of parsedRoute.staticSegments)
      if (ctx.bannedActionSegments.has(seg))
        op.push(
          "openapi-action-segment",
          `Action-verb segment "${seg}" is forbidden in ${op.label}.`,
        );
  const isDownload =
    hasExpectedUserIdHeader || ctx.downloadPatterns.some((pat) => posix.matchesGlob(route, pat));
  if (method === "get" && !op.isFrozenPath && isDownload) {
    const resp403 = resolveResponse(op, responses, "403");
    const desc = resp403.target ? getOwnProp(resp403.target, "description") : undefined;
    if (!resp403.failed && (typeof desc !== "string" || !INVALID_ORIGIN_PATTERN.test(desc)))
      op.push(
        "openapi-same-origin-download",
        `Same-origin GET ${op.label} must declare 403 invalid_origin.`,
      );
  }
}
