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
const VALID_LOCATIONS = new Set(["path", "query", "header", "cookie"]);
const SCHEMA_ANNOTATION_KEYS = new Set([
  "description",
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
  readonly method: string;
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
  while (isPlainRecord(current) && typeof getOwnProp(current, "$ref") === "string") {
    const ref = getOwnProp(current, "$ref") as string;
    const prefix = `#/components/${section}/`;
    if (!ref.startsWith(prefix)) return { target: null, refName: null, unresolvedRef: ref };
    if (visited.has(ref)) {
      return { target: null, refName: null, unresolvedRef: `${ref} (cyclic $ref)` };
    }
    if (hops >= MAX_OPENAPI_NESTING_DEPTH) {
      return { target: null, refName: null, unresolvedRef: `${ref} (ref depth exceeded)` };
    }
    visited.add(ref);
    hops += 1;
    const rawName = ref.slice(prefix.length);
    if (rawName.length === 0 || rawName.includes("/") || /~(?![01])/.test(rawName)) {
      return { target: null, refName: null, unresolvedRef: ref };
    }
    const decodedName = rawName.replaceAll("~1", "/").replaceAll("~0", "~");
    const components = getOwnProp(doc, "components");
    const bucket = isPlainRecord(components) ? getOwnProp(components, section) : undefined;
    const next = isPlainRecord(bucket) ? getOwnProp(bucket, decodedName) : undefined;
    if (!isPlainRecord(next)) {
      return { target: null, refName: decodedName, unresolvedRef: ref };
    }
    lastRefName = decodedName;
    current = next;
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
    if (location === "path" && getOwnProp(param, "required") !== true) {
      op.push(
        "openapi-path-parameter",
        `Path parameter "${name}" in ${op.label} must declare required: true.`,
      );
    } else if (location === "query" && !op.isFrozenPath && !QUERY_PARAM_PATTERN.test(name)) {
      op.push(
        "openapi-query-case",
        `Query parameter "${name}" in ${op.label} must be lowercase kebab-case.`,
      );
    }
    valid.push({ normalizedKey, location, name });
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
  for (const param of effective.values()) {
    if (param.location === "path") actualPathParams.add(param.name);
    else if (param.location === "query") hasQueryParams = true;
    else if (param.location === "header" && param.name.toLowerCase() === "expected-user-id") {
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

function isDirectlyEmptyObjectSchema(schema: Record<string, unknown>): boolean {
  const keys = Object.keys(schema).filter(
    (key) => !SCHEMA_ANNOTATION_KEYS.has(key) && !key.startsWith("x-"),
  );
  if (keys.length === 0) return true;
  const schemaType = getOwnProp(schema, "type");
  const isObjectLike =
    schemaType === "object" ||
    (schemaType === undefined &&
      (Object.hasOwn(schema, "properties") || Object.hasOwn(schema, "additionalProperties")));
  if (!isObjectLike) return false;
  const hasEntries = (field: string): boolean => {
    const val = getOwnProp(schema, field);
    return isPlainRecord(val) && Object.keys(val).length > 0;
  };
  if (hasEntries("properties") || hasEntries("patternProperties")) return false;
  const additional = getOwnProp(schema, "additionalProperties");
  const unevaluated = getOwnProp(schema, "unevaluatedProperties");
  if (
    (additional !== undefined && additional !== false) ||
    (unevaluated !== undefined && unevaluated !== false)
  ) {
    return false;
  }
  return !["oneOf", "anyOf", "allOf"].some((key) => {
    const branch = getOwnProp(schema, key);
    return Array.isArray(branch) && branch.length > 0;
  });
}

function isSchemaExempt(op: OperationContext, refName: string | null): boolean {
  return (
    refName !== null &&
    (op.ctx.allowedEmptySchemas.has(refName) ||
      op.ctx.allowedEmptySchemas.has(`${op.methodUpper} ${op.route} ${refName}`))
  );
}

function evaluateRequestBodySchema(
  op: OperationContext,
  node: unknown,
  visitedObjects: Set<object>,
  visitedRefs: Set<string>,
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
  if (!target || visitedObjects.has(target)) return false;
  visitedObjects.add(target);
  const reportEmpty = (): void => {
    if (!isSchemaExempt(op, resolved.refName)) {
      op.push(
        "openapi-empty-request-body",
        `Empty object requestBody schema${resolved.refName ? ` "${resolved.refName}"` : ""} in ${op.label}.`,
      );
    }
  };
  const allOf = getOwnProp(target, "allOf");
  if (Array.isArray(allOf) && allOf.length > 0) {
    let allEmpty = true;
    for (const branch of allOf) {
      if (!evaluateRequestBodySchema(op, branch, visitedObjects, visitedRefs, depth + 1)) {
        allEmpty = false;
      }
    }
    if (allEmpty) reportEmpty();
    return allEmpty;
  }
  if (isDirectlyEmptyObjectSchema(target)) {
    reportEmpty();
    return true;
  }
  for (const key of ["oneOf", "anyOf"] as const) {
    const variants = getOwnProp(target, key);
    if (!Array.isArray(variants)) continue;
    for (const variant of variants) {
      evaluateRequestBodySchema(op, variant, visitedObjects, visitedRefs, depth + 1);
    }
  }
  return false;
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
    evaluateRequestBodySchema(op, schema, new Set<object>(), new Set<string>(), 0);
  }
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
    method,
    methodUpper,
    label: `${methodUpper} ${route}`,
    line: opLine,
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
        const raw200 = isPlainRecord(responses) ? getOwnProp(responses, "200") : undefined;
        const resp200 = resolveComponentRef(ctx.doc, "responses", raw200);
        if (resp200.unresolvedRef !== null) {
          op.push(
            "openapi-unresolved-ref",
            `Unresolved response $ref "${resp200.unresolvedRef}" in ${op.label}.`,
          );
        } else {
          const content = resp200.target ? getOwnProp(resp200.target, "content") : undefined;
          const matchesMime =
            isPlainRecord(content) &&
            Object.keys(content).some(
              (key) => key.split(";")[0]!.trim().toLowerCase() === expectedMime,
            );
          if (!matchesMime) {
            op.push(
              "openapi-leaf-extension",
              `Leaf extension ${op.label} must declare "${expectedMime}" in 200 response.`,
            );
          }
        }
      }
    }
  }
  const rawRequestBody = getOwnProp(operation, "requestBody");
  if ((method === "get" || method === "head") && rawRequestBody !== undefined) {
    op.push("openapi-method-hygiene", `${op.label} must not declare a requestBody.`);
  } else if (method === "delete" && hasQueryParams && rawRequestBody !== undefined) {
    op.push(
      "openapi-method-hygiene",
      `${op.label} must not declare both query parameters and a requestBody.`,
    );
  }
  if (rawRequestBody !== undefined) checkOperationRequestBody(op, rawRequestBody);
  const isDeprecated =
    getOwnProp(operation, "deprecated") === true || getOwnProp(pathItem, "deprecated") === true;
  const opId =
    typeof getOwnProp(operation, "operationId") === "string"
      ? (getOwnProp(operation, "operationId") as string)
      : "";
  const isExemptDeprecated =
    (opId !== "" && ctx.allowedDeprecatedIds.has(opId)) ||
    ctx.allowedDeprecatedIds.has(`${methodUpper} ${route}`);
  if (
    (ctx.config.forbidDeprecated ?? true) &&
    isDeprecated &&
    !isExemptDeprecated &&
    !op.isFrozenPath
  ) {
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
    const raw403 = isPlainRecord(responses) ? getOwnProp(responses, "403") : undefined;
    const resp403 = resolveComponentRef(ctx.doc, "responses", raw403);
    if (resp403.unresolvedRef !== null) {
      op.push(
        "openapi-unresolved-ref",
        `Unresolved response $ref "${resp403.unresolvedRef}" in ${op.label}.`,
      );
    } else {
      const desc = resp403.target ? getOwnProp(resp403.target, "description") : undefined;
      if (typeof desc !== "string" || !INVALID_ORIGIN_PATTERN.test(desc)) {
        op.push(
          "openapi-same-origin-download",
          `Same-origin GET ${op.label} must declare 403 invalid_origin.`,
        );
      }
    }
  }
}
