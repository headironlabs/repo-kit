import type { GuardrailOpenApiConfig } from "../config.ts";
import { checkRequestBodySchema } from "./openapi-schema.ts";
import { MAX_OPENAPI_NESTING_DEPTH, getOwnProp, isPlainRecord } from "./openapi-walker.ts";

export const DEFAULT_ALLOWED_LEAF_EXTENSIONS = ["webp", "png", "jpg", "jpeg", "ics"] as const;
export const MAX_OPERATION_PARAMETERS = 128;
export const KNOWN_LEAF_EXTENSION_MIMES: ReadonlyMap<string, string> = new Map([
  ["webp", "image/webp"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["ics", "text/calendar"],
]);
const QUERY_PARAM_PATTERN = /^[a-z]+(?:-[a-z0-9]+)*$/;
const INVALID_ORIGIN_PATTERN = /\binvalid_origin\b/i;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/;
const VALID_LOCATIONS = new Set(["path", "query", "header", "cookie"]);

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
  readonly schemaBudget: { count: number };
  readonly ownSchemaMemo: WeakMap<object, boolean>;
  readonly globalSchemaMemo: Map<object, boolean>;
  readonly respMimeMemo: WeakMap<object, ReadonlySet<string>>;
  readonly pushAt: (line: number, rule: string, message: string) => void;
}
export interface OperationContext {
  readonly ctx: OpenApiCheckContext;
  readonly route: string;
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

function pushUnresolved(op: OperationContext, kind: string, ref: string): void {
  op.push("openapi-unresolved-ref", `Unresolved ${kind} $ref "${ref}" in ${op.label}.`);
}

export function resolveComponentRef(
  ctx: OpenApiCheckContext,
  section: ComponentSection,
  node: unknown,
  stopAt?: (target: Record<string, unknown>, refName: string) => boolean,
): ResolvedRef {
  const allowBool = section === "schemas" && ctx.allowBooleanSchemas;
  if (allowBool && typeof node === "boolean") {
    return { target: null, booleanSchema: node, refName: null, unresolvedRef: null };
  }
  const fail = (refName: string | null, unresolvedRef: string): ResolvedRef => ({
    target: null,
    refName,
    unresolvedRef,
  });
  const visited = new Set<string>();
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
    if (!rawTail || rawTokens.some((tok) => !tok || /~(?![01])/.test(tok))) {
      return fail(null, rawRef);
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
        : fail(joined, rawRef);
    }
    lastRefName = joined;
    current = cursor;
    if (stopAt?.(cursor, joined)) break;
  }
  return {
    target: isPlainRecord(current) ? current : null,
    refName: lastRefName,
    unresolvedRef: null,
  };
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
  const seen = new Set<string>();
  const valid: ValidatedParameter[] = [];
  for (const rawParam of listRaw) {
    const resolved = resolveComponentRef(op.ctx, "parameters", rawParam);
    if (resolved.unresolvedRef !== null) {
      pushUnresolved(op, "parameter", resolved.unresolvedRef);
      continue;
    }
    const param = resolved.target;
    const location = param ? getOwnProp(param, "in") : undefined;
    const name = param ? getOwnProp(param, "name") : undefined;
    if (
      !param ||
      typeof location !== "string" ||
      !VALID_LOCATIONS.has(location) ||
      typeof name !== "string" ||
      name === ""
    ) {
      op.push("openapi-path-parameter", `Malformed parameter definition in ${op.label}.`);
      continue;
    }
    const normalizedKey = `${location}:${location === "header" ? name.toLowerCase() : name}`;
    if (seen.has(normalizedKey)) {
      op.push(
        "openapi-path-parameter",
        `Duplicate parameter "${location}:${name}" in ${op.label}.`,
      );
    } else seen.add(normalizedKey);
    valid.push({ normalizedKey, location, name, param });
  }
  return valid;
}

function collectAndValidateParameters(
  op: OperationContext,
  pathParamsRaw: unknown,
  opParamsRaw: unknown,
  expectedPathParams: ReadonlySet<string>,
) {
  const paramCount =
    (Array.isArray(pathParamsRaw) ? pathParamsRaw.length : 0) +
    (Array.isArray(opParamsRaw) ? opParamsRaw.length : 0);
  if (paramCount > MAX_OPERATION_PARAMETERS) {
    exceedBudget(op.line, "parameter", MAX_OPERATION_PARAMETERS);
  }
  const effective = new Map<string, ValidatedParameter>();
  for (const p of validateParameterList(op, pathParamsRaw, "path item").concat(
    validateParameterList(op, opParamsRaw, "operation"),
  )) {
    effective.set(p.normalizedKey, p);
  }
  const actualPathParams = new Set<string>();
  let hasQueryParams = false;
  let hasExpectedUserIdHeader = false;
  for (const { normalizedKey, location, name, param } of effective.values()) {
    if (
      (op.ctx.config.forbidDeprecated ?? true) &&
      !op.isFrozenPath &&
      getOwnProp(param, "deprecated") === true
    ) {
      op.push(
        "openapi-deprecated",
        `Deprecated parameter "${location}:${name}" in ${op.label} is forbidden.`,
      );
    }
    if (location === "path") {
      actualPathParams.add(name);
      if (getOwnProp(param, "required") !== true) {
        op.push(
          "openapi-path-parameter",
          `Path parameter "${name}" in ${op.label} must declare required: true.`,
        );
      }
    } else if (location === "query") {
      hasQueryParams = true;
      if (!op.isFrozenPath && !QUERY_PARAM_PATTERN.test(name)) {
        op.push(
          "openapi-query-case",
          `Query parameter "${name}" in ${op.label} must be lowercase kebab-case.`,
        );
      }
    } else if (normalizedKey === "header:expected-user-id") hasExpectedUserIdHeader = true;
  }
  const hasMismatch =
    expectedPathParams.size !== actualPathParams.size ||
    [...expectedPathParams].some((n) => !actualPathParams.has(n));
  if (hasMismatch) {
    op.push(
      "openapi-path-parameter",
      `Path placeholders and parameters[in=path] mismatch for ${op.label} (route: "${op.route}").`,
    );
  }
  return { hasQueryParams, hasExpectedUserIdHeader };
}

function checkOperationRequestBody(op: OperationContext, rawRequestBody: unknown): void {
  const resolvedBody = resolveComponentRef(op.ctx, "requestBodies", rawRequestBody);
  if (resolvedBody.unresolvedRef !== null) {
    pushUnresolved(op, "requestBody", resolvedBody.unresolvedRef);
    return;
  }
  const content = resolvedBody.target ? getOwnProp(resolvedBody.target, "content") : undefined;
  const mediaKeys = isPlainRecord(content)
    ? Object.keys(content).filter((k) => !k.startsWith("x-"))
    : [];
  if (mediaKeys.length === 0) {
    op.push("openapi-empty-request-body", `requestBody in ${op.label} must declare media content.`);
    return;
  }
  for (const mediaType of mediaKeys) {
    const media = getOwnProp(content as Record<string, unknown>, mediaType);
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
    checkRequestBodySchema(op, schema);
  }
}

function resolveResponse(op: OperationContext, responses: unknown, status: string) {
  const raw = isPlainRecord(responses) ? getOwnProp(responses, status) : undefined;
  const resolved = resolveComponentRef(op.ctx, "responses", raw);
  if (resolved.unresolvedRef === null) return { target: resolved.target, failed: false };
  pushUnresolved(op, "response", resolved.unresolvedRef);
  return { target: null, failed: true };
}

function getResponseMimes(ctx: OpenApiCheckContext, content: Record<string, unknown>) {
  const cached = ctx.respMimeMemo.get(content);
  if (cached !== undefined) return cached;
  const mimes = new Set<string>();
  for (const key of Object.keys(content)) {
    if (key.startsWith("x-")) continue;
    const semi = key.indexOf(";");
    mimes.add((semi === -1 ? key : key.slice(0, semi)).trim().toLowerCase());
  }
  ctx.respMimeMemo.set(content, mimes);
  return mimes;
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
  const op: OperationContext = {
    ctx,
    route,
    label: `${method.toUpperCase()} ${route}`,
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
    if (method !== "get" && method !== "head") {
      op.push("openapi-leaf-extension", `Leaf extension route ${op.label} must be GET or HEAD.`);
    } else if (method === "get") {
      const expectedMime = KNOWN_LEAF_EXTENSION_MIMES.get(parsedRoute.leafExtension);
      if (expectedMime !== undefined) {
        const resp200 = resolveResponse(op, responses, "200");
        const content = resp200.target ? getOwnProp(resp200.target, "content") : undefined;
        const ok = isPlainRecord(content) && getResponseMimes(ctx, content).has(expectedMime);
        if (!resp200.failed && !ok) {
          op.push(
            "openapi-leaf-extension",
            `Leaf extension ${op.label} must declare "${expectedMime}" in 200 response.`,
          );
        }
      }
    }
  }
  const rawBody = getOwnProp(operation, "requestBody");
  if ((method === "get" || method === "head") && rawBody !== undefined) {
    op.push("openapi-method-hygiene", `${op.label} must not declare a requestBody.`);
  } else if (method === "delete" && hasQueryParams && rawBody !== undefined) {
    op.push(
      "openapi-method-hygiene",
      `${op.label} must not declare both query parameters and a requestBody.`,
    );
  }
  if (rawBody !== undefined) checkOperationRequestBody(op, rawBody);
  const isDeprecated = getOwnProp(operation, "deprecated") === true;
  if ((ctx.config.forbidDeprecated ?? true) && isDeprecated && !op.isFrozenPath) {
    const rawOpId = getOwnProp(operation, "operationId");
    const opId = typeof rawOpId === "string" ? rawOpId : "";
    const exempt =
      (opId !== "" && ctx.allowedDeprecatedIds.has(opId)) || ctx.allowedDeprecatedIds.has(op.label);
    if (!exempt) op.push("openapi-deprecated", `Deprecated operation ${op.label} is forbidden.`);
  }
  if (!isDeprecated && !op.isFrozenPath) {
    for (const seg of parsedRoute.staticSegments) {
      if (ctx.bannedActionSegments.has(seg)) {
        op.push(
          "openapi-action-segment",
          `Action-verb segment "${seg}" is forbidden in ${op.label}.`,
        );
      }
    }
  }
  if (
    method === "get" &&
    !op.isFrozenPath &&
    (hasExpectedUserIdHeader || parsedRoute.isDownloadRoute)
  ) {
    const resp403 = resolveResponse(op, responses, "403");
    const raw403 = isPlainRecord(responses) ? getOwnProp(responses, "403") : undefined;
    const siblingOverrides =
      ctx.allowBooleanSchemas &&
      isPlainRecord(raw403) &&
      Object.hasOwn(raw403, "$ref") &&
      Object.hasOwn(raw403, "description");
    const desc = siblingOverrides
      ? getOwnProp(raw403, "description")
      : resp403.target
        ? getOwnProp(resp403.target, "description")
        : undefined;
    if (!resp403.failed && (typeof desc !== "string" || !INVALID_ORIGIN_PATTERN.test(desc))) {
      op.push(
        "openapi-same-origin-download",
        `Same-origin GET ${op.label} must declare 403 invalid_origin.`,
      );
    }
  }
}
