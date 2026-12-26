import {
  MAX_OPERATION_PARAMETERS,
  MAX_PARAM_NAME_LENGTH,
  chargeWork,
  exceedBudget,
  ownKeys,
  strUnits,
} from "./openapi-budget.ts";
import {
  evalSchemaNode,
  pushUnresolved,
  resolveComponentRef,
  type OpenApiCheckContext,
  type OperationContext,
  type ParsedRoute,
  type SchemaEvalState,
  type ValidatedParameter,
} from "./openapi-schema.ts";
import { getOwnProp, isPlainRecord } from "./openapi-walker.ts";

export {
  resolveComponentRef,
  type ComponentSection,
  type OpenApiCheckContext,
  type ParsedRoute,
  type ResolvedRef,
  type ValidatedParameter,
} from "./openapi-schema.ts";

export const DEFAULT_ALLOWED_LEAF_EXTENSIONS = ["webp", "png", "jpg", "jpeg", "ics"] as const;
export const KNOWN_LEAF_EXTENSION_MIMES: ReadonlyMap<string, string> = new Map([
  ["webp", "image/webp"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["ics", "text/calendar"],
]);
const QUERY_PARAM_PATTERN = /^[a-z]+(?:-[a-z0-9]+)*$/;
const INVALID_ORIGIN_PATTERN = /\binvalid_origin\b/i;
const VALID_LOCATIONS = new Set(["path", "query", "header", "cookie"]);

function getValidatedParameter(
  op: OperationContext,
  param: Record<string, unknown>,
): ValidatedParameter | false {
  const cached = op.ctx.paramMemo.get(param);
  if (cached !== undefined) return cached;
  const location = getOwnProp(param, "in");
  const name = getOwnProp(param, "name");
  const validMeta =
    typeof location === "string" &&
    VALID_LOCATIONS.has(location) &&
    typeof name === "string" &&
    name !== "";
  if (!validMeta) {
    op.ctx.paramMemo.set(param, false);
    return false;
  }
  if (name.length > MAX_PARAM_NAME_LENGTH) {
    exceedBudget(op.line, "parameter name", MAX_PARAM_NAME_LENGTH);
  }
  chargeWork(op.ctx.work, op.line, strUnits(name));
  const normalizedKey = `${location}:${location === "header" ? name.toLowerCase() : name}`;
  const entry: ValidatedParameter = {
    normalizedKey,
    location,
    name,
    param,
    validQueryCase: location !== "query" || QUERY_PARAM_PATTERN.test(name),
    isExpectedUserId: normalizedKey === "header:expected-user-id",
  };
  op.ctx.paramMemo.set(param, entry);
  return entry;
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
    chargeWork(op.ctx.work, op.line, 1);
    const resolved = resolveComponentRef(op.ctx, op.line, "parameters", rawParam);
    if (resolved.unresolvedRef !== null) {
      pushUnresolved(op, "parameter", resolved.unresolvedRef);
      continue;
    }
    const entry = resolved.target ? getValidatedParameter(op, resolved.target) : false;
    if (!entry) {
      op.push("openapi-path-parameter", `Malformed parameter definition in ${op.label}.`);
      continue;
    }
    if (levelSeen.has(entry.normalizedKey)) {
      op.push(
        "openapi-path-parameter",
        `Duplicate parameter "${entry.location}:${entry.name}" in ${op.label}.`,
      );
    } else {
      levelSeen.add(entry.normalizedKey);
    }
    valid.push(entry);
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
  const flag = (cond: boolean, rule: string, msg: string): void => {
    if (cond) op.push(rule, msg);
  };
  for (const entry of effective.values()) {
    flag(
      (op.ctx.config.forbidDeprecated ?? true) &&
        !op.isFrozenPath &&
        getOwnProp(entry.param, "deprecated") === true,
      "openapi-deprecated",
      `Deprecated parameter "${entry.location}:${entry.name}" in ${op.label} is forbidden.`,
    );
    if (entry.location === "path") {
      actualPathParams.add(entry.name);
      flag(
        getOwnProp(entry.param, "required") !== true,
        "openapi-path-parameter",
        `Path parameter "${entry.name}" in ${op.label} must declare required: true.`,
      );
    } else if (entry.location === "query") {
      hasQueryParams = true;
      flag(
        !op.isFrozenPath && !entry.validQueryCase,
        "openapi-query-case",
        `Query parameter "${entry.name}" in ${op.label} must be lowercase kebab-case.`,
      );
    } else if (entry.isExpectedUserId) {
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

function getMediaKeys(op: OperationContext, content: Record<string, unknown>): readonly string[] {
  const cached = op.ctx.mediaKeysMemo.get(content);
  if (cached !== undefined) return cached;
  const keys = ownKeys(op.ctx.work, op.line, content, {
    skipExtensions: true,
    cap: MAX_OPERATION_PARAMETERS,
    capKind: "media-type",
  });
  op.ctx.mediaKeysMemo.set(content, keys);
  return keys;
}

function checkOperationRequestBody(op: OperationContext, rawRequestBody: unknown): void {
  const resolvedBody = resolveComponentRef(op.ctx, op.line, "requestBodies", rawRequestBody);
  if (resolvedBody.unresolvedRef !== null) {
    pushUnresolved(op, "requestBody", resolvedBody.unresolvedRef);
    return;
  }
  const content = resolvedBody.target ? getOwnProp(resolvedBody.target, "content") : undefined;
  const mediaKeys = isPlainRecord(content) ? getMediaKeys(op, content) : [];
  if (mediaKeys.length === 0) {
    op.push("openapi-empty-request-body", `requestBody in ${op.label} must declare media content.`);
    return;
  }
  const memo =
    op.ctx.allowedEmptySchemas.size === 0 ? op.ctx.globalSchemaMemo : new Map<object, boolean>();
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
    const state: SchemaEvalState = { op, active: new Set(), memo, evaluations: 0, aborted: false };
    const res = evalSchemaNode(state, schema, 0);
    if (!state.aborted && res.accepts) {
      const topRef = resolveComponentRef(op.ctx, op.line, "schemas", schema);
      const label = topRef.refName ? ` "${topRef.refName}"` : "";
      op.push(
        "openapi-empty-request-body",
        `Empty object requestBody schema${label} in ${op.label}.`,
      );
    }
  }
}

function resolveResponse(op: OperationContext, responses: unknown, status: string) {
  const raw = isPlainRecord(responses) ? getOwnProp(responses, status) : undefined;
  const resolved = resolveComponentRef(op.ctx, op.line, "responses", raw);
  if (resolved.unresolvedRef === null) return { target: resolved.target, failed: false };
  pushUnresolved(op, "response", resolved.unresolvedRef);
  return { target: null, failed: true };
}

function getResponseMimes(
  op: OperationContext,
  content: Record<string, unknown>,
): ReadonlySet<string> {
  const cached = op.ctx.respMimeMemo.get(content);
  if (cached !== undefined) return cached;
  const mimes = new Set<string>();
  for (const key of getMediaKeys(op, content)) {
    const semi = key.indexOf(";");
    const normalized = (semi === -1 ? key : key.slice(0, semi)).trim().toLowerCase();
    mimes.add(normalized);
  }
  op.ctx.respMimeMemo.set(content, mimes);
  return mimes;
}

function hasInvalidOrigin403(op: OperationContext, target: Record<string, unknown>): boolean {
  const cached = op.ctx.resp403Memo.get(target);
  if (cached !== undefined) return cached;
  const desc = getOwnProp(target, "description");
  if (typeof desc === "string") chargeWork(op.ctx.work, op.line, strUnits(desc));
  const ok = typeof desc === "string" && INVALID_ORIGIN_PATTERN.test(desc);
  op.ctx.resp403Memo.set(target, ok);
  return ok;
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
    if (method !== "get" && method !== "head") {
      op.push("openapi-leaf-extension", `Leaf extension route ${op.label} must be GET or HEAD.`);
    } else if (method === "get") {
      const expectedMime = KNOWN_LEAF_EXTENSION_MIMES.get(parsedRoute.leafExtension);
      if (expectedMime !== undefined) {
        const resp200 = resolveResponse(op, responses, "200");
        const content = resp200.target ? getOwnProp(resp200.target, "content") : undefined;
        const ok = isPlainRecord(content) && getResponseMimes(op, content).has(expectedMime);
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
    const isExemptDep =
      ctx.allowedDeprecatedIds.size > 0 &&
      ((opId !== "" && ctx.allowedDeprecatedIds.has(opId)) ||
        ctx.allowedDeprecatedIds.has(op.label));
    if (!isExemptDep) {
      op.push("openapi-deprecated", `Deprecated operation ${op.label} is forbidden.`);
    }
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
    if (!resp403.failed && (!resp403.target || !hasInvalidOrigin403(op, resp403.target))) {
      op.push(
        "openapi-same-origin-download",
        `Same-origin GET ${op.label} must declare 403 invalid_origin.`,
      );
    }
  }
}
