import type { GuardrailOpenApiConfig } from "../config.ts";
import {
  MAX_FILE_OPERATIONS,
  MAX_FILE_VIOLATIONS,
  MAX_METHOD_NAME_LENGTH,
  MAX_OPENAPI_SPEC_FILES,
  MAX_OPERATION_PARAMETERS,
  MAX_ROUTE_LENGTH,
  MAX_ROUTE_SEGMENTS,
  MAX_TOTAL_OPENAPI_VIOLATIONS,
  MAX_TOTAL_OPENAPI_WORK,
  OpenApiBudgetError,
  chargeWork,
  compilePosixGlobs,
  exceedBudget,
  ownKeys,
  strUnits,
  type OpenApiWorkTracker,
} from "./openapi-budget.ts";
import {
  DEFAULT_ALLOWED_LEAF_EXTENSIONS,
  checkOperationContract,
  resolveComponentRef,
  type OpenApiCheckContext,
  type ParsedRoute,
} from "./openapi-contract.ts";
import {
  OPENAPI_HTTP_METHODS,
  encodeOpenApiPath,
  getOwnProp,
  isPlainRecord,
  parseOpenApiDocument,
  type OpenApiLineLookup,
} from "./openapi-walker.ts";
import { compareViolations, type GuardrailViolation, type TrackedTextFile } from "./scanners.ts";

export { DEFAULT_ALLOWED_LEAF_EXTENSIONS, MAX_OPENAPI_SPEC_FILES, MAX_TOTAL_OPENAPI_VIOLATIONS };

export const BANNED_ACTION_SEGMENTS: ReadonlySet<string> = new Set(
  "create update delete list get publish accept reject cancel transfer solve generate approve run export import check-in".split(
    " ",
  ),
);

const OPENAPI_30_HTTP_METHODS = "get put post delete options head patch trace".split(" ");
const PLACEHOLDER_NAME_PATTERN = /^[a-z]+(?:-[a-z]+)*$/;
const STATIC_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FROZEN_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const OPENAPI_31_VERSION_PATTERN = /^3\.(?:[1-9]|\d{2,})\./;
const OPENAPI_32_VERSION_PATTERN = /^3\.(?:[2-9]|\d{2,})\./;
const BASE_PATH_ITEM_KEYS = new Set([
  ..."$ref summary description servers parameters".split(" "),
  ...OPENAPI_30_HTTP_METHODS,
]);
const OPENAPI_32_PATH_ITEM_KEYS = new Set([
  ...BASE_PATH_ITEM_KEYS,
  "query",
  "additionalOperations",
]);

function asStringList(value: readonly string[] | undefined, label: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`Invalid ${label}: expected string array.`);
  }
  return value;
}

function matchRoutePrefix(route: string, prefixes: readonly string[]): string | null {
  let best: string | null = null;
  for (const rawPrefix of prefixes) {
    const clean =
      rawPrefix === "/" ? "" : rawPrefix.endsWith("/") ? rawPrefix.slice(0, -1) : rawPrefix;
    const matches =
      route === clean ||
      (clean === "" && route === "/") ||
      (route.startsWith(`${clean}/`) && route.length > clean.length + 1);
    if (matches && (best === null || clean.length > best.length)) best = clean;
  }
  return best;
}

function singleViolation(file: string, line: number, rule: string, message: string) {
  return [{ file, line, rule, message }];
}

function parseRouteSegments(
  ctx: OpenApiCheckContext,
  route: string,
  routeLine: number,
): ParsedRoute | null {
  if (route.length > MAX_ROUTE_LENGTH) exceedBudget(routeLine, "route length", MAX_ROUTE_LENGTH);
  chargeWork(ctx.work, routeLine, strUnits(route));
  let rawSegments = 0;
  for (const part of route.split("/")) if (part !== "") rawSegments += 1;
  if (rawSegments > MAX_ROUTE_SEGMENTS) {
    exceedBudget(routeLine, "route segment", MAX_ROUTE_SEGMENTS);
  }
  const push = (rule: string, message: string): void => ctx.pushAt(routeLine, rule, message);
  if (route.includes("//") || (route.length > 1 && route.endsWith("/"))) {
    push("openapi-path-segment", `Route "${route}" has empty or trailing path segments.`);
  }
  const requiredPrefix = matchRoutePrefix(route, ctx.config.requiredPathPrefixes);
  const exemptPrefix = matchRoutePrefix(
    route,
    ctx.config.frozenCompatExemptions?.pathPrefixes ?? [],
  );
  if (requiredPrefix === null && exemptPrefix === null) {
    push("openapi-path-prefix", `Route "${route}" does not start with a required path prefix.`);
    return null;
  }
  const isFrozenPath =
    exemptPrefix !== null &&
    (requiredPrefix === null || exemptPrefix.length >= requiredPrefix.length);
  const segLabel = isFrozenPath ? "alphanumeric/underscore/hyphen" : "lowercase kebab-case";
  const matchedPrefix = isFrozenPath ? exemptPrefix : requiredPrefix!;
  const suffix = route.slice(matchedPrefix.length).replace(/^\//, "");
  const segments = suffix === "" ? [] : suffix.split("/");
  const expectedPathParams = new Set<string>();
  const staticSegments: string[] = [];
  let leafExtension: string | null = null;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment === "") continue;
    const isLast = index + 1 === segments.length;
    let stem = segment;
    if (segment.includes(".")) {
      if (!isLast) {
        const msg = `Route "${route}" uses extension segment "${segment}" outside leaf position.`;
        push("openapi-leaf-extension", msg);
      } else {
        const dotIndex = segment.lastIndexOf(".");
        const ext = segment.slice(dotIndex + 1);
        if (!ctx.allowedExts.has(ext)) {
          const msg = `Route "${route}" uses disallowed leaf extension ".${ext}".`;
          push("openapi-leaf-extension", msg);
        } else {
          leafExtension = ext;
          stem = segment.slice(0, dotIndex);
        }
      }
    }
    if (stem.includes("{") || stem.includes("}")) {
      const inner = stem.startsWith("{") && stem.endsWith("}") ? stem.slice(1, -1) : "";
      const validPattern = isFrozenPath ? FROZEN_SEGMENT_PATTERN : PLACEHOLDER_NAME_PATTERN;
      if (!inner || inner.includes("{") || inner.includes("}") || !validPattern.test(inner)) {
        push(
          "openapi-path-segment",
          `Path placeholder "${stem}" in "${route}" must be ${segLabel}.`,
        );
      } else if (expectedPathParams.has(inner)) {
        push("openapi-path-segment", `Duplicate path placeholder "{${inner}}" in "${route}".`);
      } else {
        expectedPathParams.add(inner);
      }
    } else if (!(isFrozenPath ? FROZEN_SEGMENT_PATTERN : STATIC_SEGMENT_PATTERN).test(stem)) {
      push("openapi-path-segment", `Static segment "${stem}" in "${route}" must be ${segLabel}.`);
    } else {
      staticSegments.push(stem);
    }
  }
  return {
    isFrozenPath,
    isDownloadRoute: !isFrozenPath && ctx.matchesDownloadRoute(route),
    expectedPathParams,
    staticSegments,
    leafExtension,
  };
}

function buildOpenApiContext(
  filePath: string,
  doc: Record<string, unknown>,
  config: Readonly<GuardrailOpenApiConfig>,
  work: OpenApiWorkTracker,
  pushAt: (line: number, rule: string, message: string) => void,
): OpenApiCheckContext {
  const ex = config.frozenCompatExemptions;
  const setOf = (v: readonly string[] | undefined, k: string) => new Set(asStringList(v, k));
  const req = asStringList(config.requiredPathPrefixes, "requiredPathPrefixes");
  const exPre = asStringList(ex?.pathPrefixes, "frozenCompatExemptions.pathPrefixes");
  const exts = asStringList(config.allowedLeafExtensions, "allowedLeafExtensions");
  const effExts =
    config.allowedLeafExtensions === undefined ? DEFAULT_ALLOWED_LEAF_EXTENSIONS : exts;
  const extra = asStringList(config.extraBannedActionSegments, "extraBannedActionSegments");
  const dl = asStringList(config.sameOriginDownloadPathPatterns, "sameOriginDownloadPathPatterns");
  const dep = setOf(ex?.deprecatedOperationIds, "frozenCompatExemptions.deprecatedOperationIds");
  const empty = setOf(
    ex?.emptyRequestBodySchemas,
    "frozenCompatExemptions.emptyRequestBodySchemas",
  );
  const version = String(getOwnProp(doc, "openapi") ?? "");
  return {
    filePath,
    doc,
    config: {
      ...config,
      requiredPathPrefixes: req,
      frozenCompatExemptions: ex && { ...ex, pathPrefixes: exPre },
    },
    allowBooleanSchemas: OPENAPI_31_VERSION_PATTERN.test(version),
    allowedExts: new Set(effExts.map((ext) => ext.replace(/^\./, "").toLowerCase())),
    bannedActionSegments: new Set([...BANNED_ACTION_SEGMENTS, ...extra]),
    allowedDeprecatedIds: dep,
    allowedEmptySchemas: empty,
    hasScopedEmptySchemas: [...empty].some((entry) => entry.includes(" ")),
    matchesDownloadRoute: compilePosixGlobs(dl),
    schemaBudget: { count: 0 },
    work,
    refMemo: new Map(),
    ownSchemaMemo: new WeakMap(),
    globalSchemaMemo: new Map(),
    mediaKeysMemo: new WeakMap(),
    respMimeMemo: new WeakMap(),
    resp403Memo: new WeakMap(),
    paramMemo: new WeakMap(),
    pushAt,
  };
}

function checkRouteEntry(
  ctx: OpenApiCheckContext,
  lines: OpenApiLineLookup,
  route: string,
  rawPathItem: unknown,
  isOpenApi32Plus: boolean,
  opBudget: { count: number },
): void {
  const allowedPathItemKeys = isOpenApi32Plus ? OPENAPI_32_PATH_ITEM_KEYS : BASE_PATH_ITEM_KEYS;
  const methodsToCheck = isOpenApi32Plus ? OPENAPI_HTTP_METHODS : OPENAPI_30_HTTP_METHODS;
  const rLine = lines.keyLine.get(encodeOpenApiPath(["paths", route])) ?? 1;
  const parsedRoute = parseRouteSegments(ctx, route, rLine);
  if (!isPlainRecord(rawPathItem)) {
    ctx.pushAt(rLine, "openapi-parse", `Path item for "${route}" must be an object.`);
    return;
  }
  const keyOpts = { cap: MAX_OPERATION_PARAMETERS, capKind: "path-item key" };
  let pathItem = rawPathItem;
  if (Object.hasOwn(rawPathItem, "$ref")) {
    const pathItemRef = getOwnProp(rawPathItem, "$ref");
    if (typeof pathItemRef !== "string") {
      ctx.pushAt(rLine, "openapi-parse", `Path item $ref in "${route}" must be a string.`);
      return;
    }
    const resolved = resolveComponentRef(ctx, rLine, "pathItems", rawPathItem);
    if (resolved.unresolvedRef !== null || !resolved.target) {
      ctx.pushAt(
        rLine,
        "openapi-unresolved-ref",
        `Unresolved pathItem $ref "${resolved.unresolvedRef ?? pathItemRef}" in "${route}".`,
      );
      return;
    }
    ownKeys(ctx.work, rLine, resolved.target, keyOpts);
    ownKeys(ctx.work, rLine, rawPathItem, keyOpts);
    pathItem = { ...resolved.target, ...rawPathItem };
  }
  for (const key of ownKeys(ctx.work, rLine, pathItem, keyOpts)) {
    if (!key.startsWith("x-") && !allowedPathItemKeys.has(key)) {
      const keyLine = lines.keyLine.get(encodeOpenApiPath(["paths", route, key])) ?? rLine;
      ctx.pushAt(keyLine, "openapi-parse", `Unknown path item key "${key}" in "${route}".`);
    }
  }
  if (!parsedRoute) return;
  const checkOp = (method: string, opPath: readonly string[], rawOp: unknown): void => {
    if (method.length === 0 || method.length > MAX_METHOD_NAME_LENGTH) {
      exceedBudget(rLine, "method name", MAX_METHOD_NAME_LENGTH);
    }
    const opLine = lines.keyLine.get(encodeOpenApiPath(opPath)) ?? rLine;
    chargeWork(ctx.work, opLine, 1);
    if ((opBudget.count += 1) > MAX_FILE_OPERATIONS) {
      exceedBudget(opLine, "operation", MAX_FILE_OPERATIONS);
    }
    if (!isPlainRecord(rawOp)) {
      ctx.pushAt(
        opLine,
        "openapi-parse",
        `Operation ${method.toUpperCase()} "${route}" must be an object.`,
      );
      return;
    }
    checkOperationContract(ctx, route, method.toLowerCase(), opLine, pathItem, rawOp, parsedRoute);
  };
  for (const method of methodsToCheck) {
    const rawOp = getOwnProp(pathItem, method);
    if (rawOp !== undefined) checkOp(method, ["paths", route, method], rawOp);
  }
  const additional = isOpenApi32Plus ? getOwnProp(pathItem, "additionalOperations") : undefined;
  if (additional === undefined) return;
  if (!isPlainRecord(additional)) {
    ctx.pushAt(rLine, "openapi-parse", `additionalOperations in "${route}" must be an object.`);
    return;
  }
  const additionalKeys = ownKeys(ctx.work, rLine, additional, {
    cap: MAX_FILE_OPERATIONS,
    capKind: "operation",
  });
  for (const methodName of additionalKeys) {
    const opPath = ["paths", route, "additionalOperations", methodName];
    checkOp(methodName, opPath, getOwnProp(additional, methodName));
  }
}

export function checkOpenApiFile(
  filePath: string,
  content: string,
  config: Readonly<GuardrailOpenApiConfig>,
  totalWork?: { count: number },
): GuardrailViolation[] {
  const { doc, error, errorLine, lines } = parseOpenApiDocument(filePath, content, true);
  if (error !== null || doc === null) {
    return singleViolation(filePath, errorLine, "openapi-parse", error ?? "Invalid spec.");
  }
  const paths = getOwnProp(doc, "paths");
  const pathsLine = lines.keyLine.get(encodeOpenApiPath(["paths"])) ?? 1;
  const isOpenApi32Plus = OPENAPI_32_VERSION_PATTERN.test(String(getOwnProp(doc, "openapi") ?? ""));
  const work: OpenApiWorkTracker = { fileWork: 0, totalWork };
  const violations: GuardrailViolation[] = [];
  const pushAt = (line: number, rule: string, message: string): void => {
    if (violations.length >= MAX_FILE_VIOLATIONS) {
      exceedBudget(line, "diagnostic", MAX_FILE_VIOLATIONS);
    }
    violations.push({ file: filePath, line, rule, message });
  };
  const ctx = buildOpenApiContext(filePath, doc, config, work, pushAt);
  const opBudget = { count: 0 };
  try {
    const routes = isPlainRecord(paths)
      ? ownKeys(work, pathsLine, paths, {
          skipExtensions: true,
          cap: MAX_FILE_OPERATIONS,
          capKind: "route",
        })
      : [];
    if (routes.length === 0) {
      const msg = 'OpenAPI document must contain a non-empty "paths" object.';
      return singleViolation(filePath, pathsLine, "openapi-parse", msg);
    }
    for (const route of routes) {
      checkRouteEntry(
        ctx,
        lines,
        route,
        getOwnProp(paths as Record<string, unknown>, route),
        isOpenApi32Plus,
        opBudget,
      );
    }
  } catch (err) {
    if (err instanceof OpenApiBudgetError) {
      return singleViolation(filePath, err.line, "openapi-parse", err.message);
    }
    throw err;
  }
  return violations.sort(compareViolations);
}

export function checkOpenApiGuardrails(
  files: readonly TrackedTextFile[],
  config: Readonly<GuardrailOpenApiConfig>,
): GuardrailViolation[] {
  const specGlobs = asStringList(config.specGlobs, "specGlobs");
  const matchesSpec = compilePosixGlobs(specGlobs);
  const matched = files.filter((file) => matchesSpec(file.path));
  if (matched.length === 0) {
    const msg = "No tracked files matched guardrails.openapi.specGlobs.";
    return singleViolation(specGlobs[0] ?? "openapi.json", 1, "openapi-missing-spec", msg);
  }
  if (matched.length > MAX_OPENAPI_SPEC_FILES) {
    const msg = `OpenAPI spec file budget exceeded (${MAX_OPENAPI_SPEC_FILES}).`;
    return singleViolation(matched[0]!.path, 1, "openapi-parse", msg);
  }
  const totalWork = { count: 0 };
  const violations: GuardrailViolation[] = [];
  for (const file of matched) {
    if (totalWork.count > MAX_TOTAL_OPENAPI_WORK) break;
    for (const hit of checkOpenApiFile(file.path, file.content, config, totalWork)) {
      if (violations.length >= MAX_TOTAL_OPENAPI_VIOLATIONS) {
        const msg = `OpenAPI aggregate diagnostic budget exceeded (${MAX_TOTAL_OPENAPI_VIOLATIONS}).`;
        violations.push({ file: hit.file, line: hit.line, rule: "openapi-parse", message: msg });
        return violations.sort(compareViolations);
      }
      violations.push(hit);
    }
  }
  return violations.sort(compareViolations);
}
