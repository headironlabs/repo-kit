import { posix } from "node:path";
import type { GuardrailOpenApiConfig } from "../config.ts";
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
} from "./openapi-walker.ts";
import { compareViolations, type GuardrailViolation, type TrackedTextFile } from "./scanners.ts";

export { DEFAULT_ALLOWED_LEAF_EXTENSIONS };

export const BANNED_ACTION_SEGMENTS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "delete",
  "list",
  "get",
  "publish",
  "accept",
  "reject",
  "cancel",
  "transfer",
  "solve",
  "generate",
  "approve",
  "run",
  "export",
  "import",
  "check-in",
]);

const OPENAPI_30_HTTP_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;

const PLACEHOLDER_NAME_PATTERN = /^[a-z]+(?:-[a-z]+)*$/;
const STATIC_SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FROZEN_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const OPENAPI_32_VERSION_PATTERN = /^3\.(?:[2-9]|\d{2,})\./;
const BASE_PATH_ITEM_KEYS: ReadonlySet<string> = new Set([
  "$ref",
  "summary",
  "description",
  "servers",
  "parameters",
  ...OPENAPI_30_HTTP_METHODS,
]);
const OPENAPI_32_PATH_ITEM_KEYS: ReadonlySet<string> = new Set([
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

function parseRouteSegments(
  ctx: OpenApiCheckContext,
  route: string,
  routeLine: number,
  violations: GuardrailViolation[],
): ParsedRoute | null {
  const push = (rule: string, message: string): void => {
    violations.push({ file: ctx.filePath, line: routeLine, rule, message });
  };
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
        push(
          "openapi-leaf-extension",
          `Route "${route}" uses extension segment "${segment}" outside leaf position.`,
        );
      } else {
        const dotIndex = segment.lastIndexOf(".");
        const ext = segment.slice(dotIndex + 1);
        if (!ctx.allowedExts.has(ext)) {
          push(
            "openapi-leaf-extension",
            `Route "${route}" uses disallowed leaf extension ".${ext}".`,
          );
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
          `Path placeholder "${stem}" in "${route}" must be ${isFrozenPath ? "alphanumeric/underscore/hyphen" : "lowercase kebab-case"}.`,
        );
      } else if (expectedPathParams.has(inner)) {
        push("openapi-path-segment", `Duplicate path placeholder "{${inner}}" in "${route}".`);
      } else {
        expectedPathParams.add(inner);
      }
    } else if (!(isFrozenPath ? FROZEN_SEGMENT_PATTERN : STATIC_SEGMENT_PATTERN).test(stem)) {
      push(
        "openapi-path-segment",
        `Static segment "${stem}" in "${route}" must be ${isFrozenPath ? "alphanumeric/underscore/hyphen" : "lowercase kebab-case"}.`,
      );
    } else {
      staticSegments.push(stem);
    }
  }
  return { isFrozenPath, expectedPathParams, staticSegments, leafExtension };
}

export function checkOpenApiFile(
  filePath: string,
  content: string,
  config: Readonly<GuardrailOpenApiConfig>,
): GuardrailViolation[] {
  const { doc, error, errorLine, lines } = parseOpenApiDocument(filePath, content, true);
  if (error !== null || doc === null) {
    return [
      { file: filePath, line: errorLine, rule: "openapi-parse", message: error ?? "Invalid spec." },
    ];
  }
  const paths = getOwnProp(doc, "paths");
  const routeEntries = isPlainRecord(paths)
    ? Object.entries(paths).filter(([key]) => !key.startsWith("x-"))
    : [];
  if (routeEntries.length === 0) {
    const pathsLine = lines.keyLine.get(encodeOpenApiPath(["paths"])) ?? 1;
    return [
      {
        file: filePath,
        line: pathsLine,
        rule: "openapi-parse",
        message: 'OpenAPI document must contain a non-empty "paths" object.',
      },
    ];
  }
  const isOpenApi32Plus = OPENAPI_32_VERSION_PATTERN.test(String(getOwnProp(doc, "openapi") ?? ""));
  const allowedPathItemKeys = isOpenApi32Plus ? OPENAPI_32_PATH_ITEM_KEYS : BASE_PATH_ITEM_KEYS;
  const methodsToCheck = isOpenApi32Plus ? OPENAPI_HTTP_METHODS : OPENAPI_30_HTTP_METHODS;
  const exempt = config.frozenCompatExemptions;
  const requiredPrefixes = asStringList(config.requiredPathPrefixes, "requiredPathPrefixes");
  const exemptPrefixes = asStringList(exempt?.pathPrefixes, "frozenCompatExemptions.pathPrefixes");
  const exts = asStringList(config.allowedLeafExtensions, "allowedLeafExtensions");
  const effectiveExts =
    config.allowedLeafExtensions === undefined ? DEFAULT_ALLOWED_LEAF_EXTENSIONS : exts;
  const ctx: OpenApiCheckContext = {
    filePath,
    doc,
    config: {
      ...config,
      requiredPathPrefixes: requiredPrefixes,
      frozenCompatExemptions:
        exempt === undefined ? undefined : { ...exempt, pathPrefixes: exemptPrefixes },
    },
    allowedExts: new Set(effectiveExts.map((ext) => ext.replace(/^\./, "").toLowerCase())),
    bannedActionSegments: new Set([
      ...BANNED_ACTION_SEGMENTS,
      ...asStringList(config.extraBannedActionSegments, "extraBannedActionSegments"),
    ]),
    allowedDeprecatedIds: new Set(
      asStringList(exempt?.deprecatedOperationIds, "frozenCompatExemptions.deprecatedOperationIds"),
    ),
    allowedEmptySchemas: new Set(
      asStringList(
        exempt?.emptyRequestBodySchemas,
        "frozenCompatExemptions.emptyRequestBodySchemas",
      ),
    ),
    downloadPatterns: asStringList(
      config.sameOriginDownloadPathPatterns,
      "sameOriginDownloadPathPatterns",
    ),
  };
  const violations: GuardrailViolation[] = [];
  const pushAt = (line: number, rule: string, message: string): void => {
    violations.push({ file: filePath, line, rule, message });
  };
  const checkOp = (
    route: string,
    method: string,
    opPath: readonly string[],
    fallbackLine: number,
    pathItem: Record<string, unknown>,
    rawOp: unknown,
    parsedRoute: ParsedRoute,
  ): void => {
    const opLine = lines.keyLine.get(encodeOpenApiPath(opPath)) ?? fallbackLine;
    if (!isPlainRecord(rawOp)) {
      pushAt(
        opLine,
        "openapi-parse",
        `Operation ${method.toUpperCase()} "${route}" must be an object.`,
      );
      return;
    }
    checkOperationContract(
      ctx,
      route,
      method.toLowerCase(),
      opLine,
      pathItem,
      rawOp,
      parsedRoute,
      violations,
    );
  };
  for (const [route, rawPathItem] of routeEntries) {
    const rLine = lines.keyLine.get(encodeOpenApiPath(["paths", route])) ?? 1;
    const parsedRoute = parseRouteSegments(ctx, route, rLine, violations);
    if (!isPlainRecord(rawPathItem)) {
      pushAt(rLine, "openapi-parse", `Path item for "${route}" must be an object.`);
      continue;
    }
    let pathItem = rawPathItem;
    if (Object.hasOwn(rawPathItem, "$ref")) {
      const pathItemRef = getOwnProp(rawPathItem, "$ref");
      if (typeof pathItemRef !== "string") {
        pushAt(rLine, "openapi-parse", `Path item $ref in "${route}" must be a string.`);
        continue;
      }
      const resolved = resolveComponentRef(doc, "pathItems", rawPathItem);
      if (resolved.unresolvedRef !== null || !resolved.target) {
        pushAt(
          rLine,
          "openapi-unresolved-ref",
          `Unresolved pathItem $ref "${resolved.unresolvedRef ?? pathItemRef}" in "${route}".`,
        );
        continue;
      }
      pathItem = { ...resolved.target, ...rawPathItem };
    }
    for (const key of Object.keys(pathItem)) {
      if (!key.startsWith("x-") && !allowedPathItemKeys.has(key)) {
        const keyLine = lines.keyLine.get(encodeOpenApiPath(["paths", route, key])) ?? rLine;
        pushAt(keyLine, "openapi-parse", `Unknown path item key "${key}" in "${route}".`);
      }
    }
    if (!parsedRoute) continue;
    for (const method of methodsToCheck) {
      const rawOp = getOwnProp(pathItem, method);
      if (rawOp !== undefined) {
        checkOp(route, method, ["paths", route, method], rLine, pathItem, rawOp, parsedRoute);
      }
    }
    const additional = isOpenApi32Plus ? getOwnProp(pathItem, "additionalOperations") : undefined;
    if (additional === undefined) continue;
    if (!isPlainRecord(additional)) {
      pushAt(rLine, "openapi-parse", `additionalOperations in "${route}" must be an object.`);
      continue;
    }
    for (const [methodName, rawOp] of Object.entries(additional)) {
      checkOp(
        route,
        methodName,
        ["paths", route, "additionalOperations", methodName],
        rLine,
        pathItem,
        rawOp,
        parsedRoute,
      );
    }
  }
  return violations.sort(compareViolations);
}

export function checkOpenApiGuardrails(
  files: readonly TrackedTextFile[],
  config: Readonly<GuardrailOpenApiConfig>,
): GuardrailViolation[] {
  const specGlobs = asStringList(config.specGlobs, "specGlobs");
  const matched = files.filter((file) =>
    specGlobs.some((glob) => posix.matchesGlob(file.path, glob)),
  );
  if (matched.length === 0) {
    return [
      {
        file: specGlobs[0] ?? "openapi.json",
        line: 1,
        rule: "openapi-missing-spec",
        message: "No tracked files matched guardrails.openapi.specGlobs.",
      },
    ];
  }
  const violations: GuardrailViolation[] = [];
  for (const file of matched) {
    violations.push(...checkOpenApiFile(file.path, file.content, config));
  }
  return violations.sort(compareViolations);
}
