import { posix } from "node:path";
import type { GuardrailOpenApiConfig } from "../config.ts";
import { MAX_OPENAPI_NESTING_DEPTH, getOwnProp, isPlainRecord } from "./openapi-walker.ts";
import type { GuardrailViolation } from "./scanners.ts";

export const DEFAULT_ALLOWED_LEAF_EXTENSIONS = ["webp", "png", "jpg", "jpeg", "ics"] as const;

export const KNOWN_LEAF_EXTENSION_MIMES: ReadonlyMap<string, string> = new Map<string, string>([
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
const COMBINATOR_KEYS = new Set(["allOf", "anyOf", "oneOf"]);
const SCHEMA_ANNOTATION_KEYS = new Set([
  "description",
  "default",
  "nullable",
  "title",
  "summary",
  "example",
  "examples",
  "deprecated",
  "externalDocs",
  "readOnly",
  "writeOnly",
  "$comment",
]);

export type ComponentSection =
  "schemas" | "parameters" | "requestBodies" | "responses" | "pathItems";

export interface ResolvedRef {
  readonly target: Record<string, unknown> | null;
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
}

interface OperationContext {
  readonly ctx: OpenApiCheckContext;
  readonly route: string;
  readonly methodUpper: string;
  readonly label: string;
  readonly isFrozenPath: boolean;
  readonly push: (rule: string, message: string) => void;
}

interface ValidatedParameter {
  readonly normalizedKey: string;
  readonly location: string;
  readonly name: string;
  readonly param: Record<string, unknown>;
}

export function resolveComponentRef(
  doc: Record<string, unknown>,
  section: ComponentSection,
  node: unknown,
  visited = new Set<string>(),
): ResolvedRef {
  let current: unknown = node;
  let lastRefName: string | null = null;
  let hops = 0;
  while (isPlainRecord(current) && Object.hasOwn(current, "$ref")) {
    const rawRef = getOwnProp(current, "$ref");
    if (typeof rawRef !== "string") {
      return { target: null, refName: null, unresolvedRef: String(rawRef) };
    }
    const prefix = `#/components/${section}/`;
    if (!rawRef.startsWith(prefix)) return { target: null, refName: null, unresolvedRef: rawRef };
    if (visited.has(rawRef)) {
      return { target: null, refName: null, unresolvedRef: `${rawRef} (cyclic $ref)` };
    }
    if (hops >= MAX_OPENAPI_NESTING_DEPTH) {
      return { target: null, refName: null, unresolvedRef: `${rawRef} (ref depth exceeded)` };
    }
    visited.add(rawRef);
    hops += 1;
    const rawTail = rawRef.slice(prefix.length);
    const rawTokens = rawTail.split("/");
    if (
      rawTail.length === 0 ||
      rawTokens.some((tok) => tok.length === 0 || /~(?![01])/.test(tok))
    ) {
      return { target: null, refName: null, unresolvedRef: rawRef };
    }
    const decodedTokens = rawTokens.map((tok) => tok.replaceAll("~1", "/").replaceAll("~0", "~"));
    const components = getOwnProp(doc, "components");
    let cursor: unknown = isPlainRecord(components) ? getOwnProp(components, section) : undefined;
    for (const tok of decodedTokens) {
      if (isPlainRecord(cursor)) cursor = getOwnProp(cursor, tok);
      else if (Array.isArray(cursor) && ARRAY_INDEX_PATTERN.test(tok)) cursor = cursor[Number(tok)];
      else {
        cursor = undefined;
        break;
      }
    }
    if (!isPlainRecord(cursor)) {
      return { target: null, refName: decodedTokens.join("/"), unresolvedRef: rawRef };
    }
    lastRefName = decodedTokens.join("/");
    current = cursor;
  }
  return isPlainRecord(current)
    ? { target: current, refName: lastRefName, unresolvedRef: null }
    : { target: null, refName: null, unresolvedRef: null };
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
      op.push(
        "openapi-unresolved-ref",
        `Unresolved parameter $ref "${resolved.unresolvedRef}" in ${op.label}.`,
      );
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
      !name
    ) {
      op.push("openapi-path-parameter", `Malformed parameter definition in ${op.label}.`);
      continue;
    }
    const normalizedKey = `${location}:${location === "header" ? name.toLowerCase() : name}`;
    if (levelSeen.has(normalizedKey)) {
      op.push(
        "openapi-path-parameter",
        `Duplicate parameter "${location}:${name}" in ${op.label}.`,
      );
    } else {
      levelSeen.add(normalizedKey);
    }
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
  const effective = new Map<string, ValidatedParameter>();
  for (const param of validateParameterList(op, pathParamsRaw, "path item")) {
    effective.set(param.normalizedKey, param);
  }
  for (const param of validateParameterList(op, opParamsRaw, "operation")) {
    effective.set(param.normalizedKey, param);
  }
  const actualPathParams = new Set<string>();
  let hasQueryParams = false;
  let hasExpectedUserIdHeader = false;
  for (const { location, name, param } of effective.values()) {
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
    } else if (location === "header" && name.toLowerCase() === "expected-user-id") {
      hasExpectedUserIdHeader = true;
    }
  }
  const missing = [...expectedPathParams].filter((name) => !actualPathParams.has(name));
  const extra = [...actualPathParams].filter((name) => !expectedPathParams.has(name));
  if (missing.length > 0 || extra.length > 0) {
    op.push(
      "openapi-path-parameter",
      `Path placeholders and parameters[in=path] mismatch for ${op.label} (route: "${op.route}").`,
    );
  }
  return { hasQueryParams, hasExpectedUserIdHeader };
}

function ownSchemaAcceptsEmptyObject(schema: Record<string, unknown>): boolean {
  const nonMetaKeys = Object.keys(schema).filter(
    (key) => !SCHEMA_ANNOTATION_KEYS.has(key) && !COMBINATOR_KEYS.has(key) && !key.startsWith("x-"),
  );
  if (nonMetaKeys.length === 0) return true;
  const schemaType = getOwnProp(schema, "type");
  const isObjectLike =
    schemaType === "object" ||
    (Array.isArray(schemaType) && schemaType.includes("object")) ||
    (schemaType === undefined &&
      (Object.hasOwn(schema, "properties") ||
        Object.hasOwn(schema, "additionalProperties") ||
        Object.hasOwn(schema, "patternProperties") ||
        Object.hasOwn(schema, "unevaluatedProperties")));
  if (!isObjectLike) return false;
  const hasEntries = (field: string): boolean => {
    const val = getOwnProp(schema, field);
    return isPlainRecord(val) && Object.keys(val).length > 0;
  };
  if (hasEntries("properties") || hasEntries("patternProperties")) return false;
  const required = getOwnProp(schema, "required");
  const minProperties = getOwnProp(schema, "minProperties");
  if (
    (Array.isArray(required) && required.length > 0) ||
    (typeof minProperties === "number" && minProperties > 0)
  ) {
    return false;
  }
  const additional = getOwnProp(schema, "additionalProperties");
  const unevaluated = getOwnProp(schema, "unevaluatedProperties");
  return (
    (additional === undefined || additional === false) &&
    (unevaluated === undefined || unevaluated === false)
  );
}

function isSchemaExempt(op: OperationContext, refName: string | null): boolean {
  return (
    refName !== null &&
    (op.ctx.allowedEmptySchemas.has(refName) ||
      op.ctx.allowedEmptySchemas.has(`${op.methodUpper} ${op.route} ${refName}`))
  );
}

function schemaAcceptsEmptyObject(
  op: OperationContext,
  node: unknown,
  activeObjects: ReadonlySet<object>,
  visitedRefs: ReadonlySet<string>,
  depth: number,
): boolean {
  if (depth > MAX_OPENAPI_NESTING_DEPTH) {
    op.push("openapi-parse", `Schema nesting depth exceeded in ${op.label}.`);
    return false;
  }
  const resolved = resolveComponentRef(op.ctx.doc, "schemas", node, new Set(visitedRefs));
  if (resolved.unresolvedRef !== null) {
    op.push(
      "openapi-unresolved-ref",
      `Unresolved schema $ref "${resolved.unresolvedRef}" in ${op.label}.`,
    );
    return false;
  }
  const target = resolved.target;
  if (!target || activeObjects.has(target) || isSchemaExempt(op, resolved.refName)) return false;
  const nextActive = new Set(activeObjects);
  nextActive.add(target);
  const evalList = (key: string, mode: "every" | "some" | "one"): boolean => {
    const list = getOwnProp(target, key);
    if (!Array.isArray(list) || list.length === 0) return true;
    const matches = list.filter((branch) =>
      schemaAcceptsEmptyObject(op, branch, nextActive, visitedRefs, depth + 1),
    ).length;
    if (mode === "every") return matches === list.length;
    return mode === "one" ? matches === 1 : matches >= 1;
  };
  const allOfAccepts = evalList("allOf", "every");
  const anyOfAccepts = evalList("anyOf", "some");
  const oneOfAccepts = evalList("oneOf", "one");
  return ownSchemaAcceptsEmptyObject(target) && allOfAccepts && anyOfAccepts && oneOfAccepts;
}

function checkOperationRequestBody(op: OperationContext, rawRequestBody: unknown): void {
  const resolvedBody = resolveComponentRef(op.ctx.doc, "requestBodies", rawRequestBody);
  if (resolvedBody.unresolvedRef !== null) {
    op.push(
      "openapi-unresolved-ref",
      `Unresolved requestBody $ref "${resolvedBody.unresolvedRef}" in ${op.label}.`,
    );
    return;
  }
  const content = resolvedBody.target ? getOwnProp(resolvedBody.target, "content") : undefined;
  const mediaEntries = isPlainRecord(content)
    ? Object.entries(content).filter(([key]) => !key.startsWith("x-"))
    : [];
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
    if (schemaAcceptsEmptyObject(op, schema, new Set(), new Set(), 0)) {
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
  op.push(
    "openapi-unresolved-ref",
    `Unresolved response $ref "${resolved.unresolvedRef}" in ${op.label}.`,
  );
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
  violations: GuardrailViolation[],
): void {
  const methodUpper = method.toUpperCase();
  const op: OperationContext = {
    ctx,
    route,
    methodUpper,
    label: `${methodUpper} ${route}`,
    isFrozenPath: parsedRoute.isFrozenPath,
    push: (rule, message) => violations.push({ file: ctx.filePath, line: opLine, rule, message }),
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
        const ok =
          isPlainRecord(content) &&
          Object.keys(content).some((k) => k.split(";")[0]!.trim().toLowerCase() === expectedMime);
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
  const rawOpId = getOwnProp(operation, "operationId");
  const opId = typeof rawOpId === "string" ? rawOpId : "";
  const isExemptDep =
    (opId !== "" && ctx.allowedDeprecatedIds.has(opId)) ||
    ctx.allowedDeprecatedIds.has(`${methodUpper} ${route}`);
  if ((ctx.config.forbidDeprecated ?? true) && isDeprecated && !isExemptDep && !op.isFrozenPath) {
    op.push("openapi-deprecated", `Deprecated operation ${op.label} is forbidden.`);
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
    (hasExpectedUserIdHeader || ctx.downloadPatterns.some((pat) => posix.matchesGlob(route, pat)))
  ) {
    const resp403 = resolveResponse(op, responses, "403");
    const desc = resp403.target ? getOwnProp(resp403.target, "description") : undefined;
    if (!resp403.failed && (typeof desc !== "string" || !INVALID_ORIGIN_PATTERN.test(desc))) {
      op.push(
        "openapi-same-origin-download",
        `Same-origin GET ${op.label} must declare 403 invalid_origin.`,
      );
    }
  }
}
