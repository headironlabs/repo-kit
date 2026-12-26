import {
  MAX_OPENAPI_NESTING_DEPTH,
  MAX_YAML_ALIAS_COUNT,
  MAX_YAML_ALIAS_EXPANSION_NODES,
  encodeOpenApiPath,
  getOwnProp,
  isPlainRecord,
  parseOpenApiDocument,
  type OpenApiLineLookup,
  type OpenApiPathSegment,
  type ParsedOpenApiDocument,
} from "./openapi-parse.ts";
import type { GuardrailViolation, TrackedTextFile } from "./scanners.ts";

export {
  MAX_OPENAPI_NESTING_DEPTH,
  MAX_YAML_ALIAS_COUNT,
  MAX_YAML_ALIAS_EXPANSION_NODES,
  encodeOpenApiPath,
  getOwnProp,
  isPlainRecord,
  parseOpenApiDocument,
  type OpenApiLineLookup,
  type OpenApiPathSegment,
  type ParsedOpenApiDocument,
};

export const OPENAPI_HTTP_METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
  "query",
] as const;

const SINGLE_SCHEMA_KEYWORDS = [
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "additionalItems",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contentSchema",
] as const;
const SCHEMA_ARRAY_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems", "items"] as const;
const SCHEMA_MAP_KEYWORDS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
] as const;
const LINK_PARAM_LOCATION_PREFIX = /^(?:path|query|header|cookie)\./;

export interface OpenApiIdentifierSite {
  readonly kind: "key" | "value";
  readonly path: readonly OpenApiPathSegment[];
}

interface WalkerContext {
  readonly reportHere: (role: string, value: string, kind: "key" | "value") => void;
  readonly reportChild: (
    role: string,
    key: OpenApiPathSegment,
    value: string,
    kind: "key" | "value",
  ) => void;
  readonly withSegment: (segment: OpenApiPathSegment, run: () => void) => void;
  readonly enter: (role: string, node: unknown) => node is Record<string, unknown>;
  readonly reportStringArray: (role: string, key: OpenApiPathSegment, value: unknown) => void;
}

function walkSub(
  ctx: WalkerContext,
  node: Record<string, unknown>,
  field: string,
  fn: (ctx: WalkerContext, value: unknown) => void,
): void {
  const value = getOwnProp(node, field);
  if (value !== undefined) ctx.withSegment(field, () => fn(ctx, value));
}

function walkNamedMap(
  ctx: WalkerContext,
  map: unknown,
  role: string,
  fn: (ctx: WalkerContext, value: unknown) => void,
): void {
  if (!isPlainRecord(map)) return;
  for (const [key, value] of Object.entries(map)) {
    ctx.withSegment(key, () => {
      ctx.reportHere(role, key, "key");
      fn(ctx, value);
    });
  }
}

function walkNamedField(
  ctx: WalkerContext,
  node: Record<string, unknown>,
  field: string,
  role: string,
  fn: (ctx: WalkerContext, value: unknown) => void,
): void {
  const map = getOwnProp(node, field);
  if (isPlainRecord(map)) ctx.withSegment(field, () => walkNamedMap(ctx, map, role, fn));
}

function walkListField(
  ctx: WalkerContext,
  node: Record<string, unknown>,
  field: string,
  fn: (ctx: WalkerContext, item: unknown) => void,
): void {
  const list = getOwnProp(node, field);
  if (!Array.isArray(list)) return;
  ctx.withSegment(field, () => {
    for (let i = 0; i < list.length; i += 1) ctx.withSegment(i, () => fn(ctx, list[i]));
  });
}

function reportKeys(ctx: WalkerContext, map: unknown, role: string): void {
  if (!isPlainRecord(map)) return;
  for (const key of Object.keys(map)) ctx.reportChild(role, key, key, "key");
}

function reportStringProp(
  ctx: WalkerContext,
  node: Record<string, unknown>,
  field: string,
  role: string,
): void {
  const value = getOwnProp(node, field);
  if (typeof value === "string") ctx.reportChild(role, field, value, "value");
}

function walkServerObject(ctx: WalkerContext, server: unknown): void {
  if (!ctx.enter("server", server)) return;
  const variables = getOwnProp(server, "variables");
  if (isPlainRecord(variables)) {
    ctx.withSegment("variables", () => reportKeys(ctx, variables, "variable"));
  }
}

function walkSecurityItem(ctx: WalkerContext, requirement: unknown): void {
  if (!isPlainRecord(requirement)) return;
  for (const [schemeName, scopes] of Object.entries(requirement)) {
    ctx.reportChild("security", schemeName, schemeName, "key");
    ctx.reportStringArray("scope", schemeName, scopes);
  }
}

function walkExamplesKeys(ctx: WalkerContext, examples: unknown): void {
  reportKeys(ctx, examples, "examples");
}

function walkSchema(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("schema", node)) return;
  for (const mapKey of SCHEMA_MAP_KEYWORDS) {
    walkNamedField(ctx, node, mapKey, mapKey, walkSchema);
  }
  const dependentRequired = getOwnProp(node, "dependentRequired");
  if (isPlainRecord(dependentRequired)) {
    ctx.withSegment("dependentRequired", () => {
      for (const [key, list] of Object.entries(dependentRequired)) {
        ctx.reportChild("dependentRequired", key, key, "key");
        ctx.reportStringArray("dependentRequired", key, list);
      }
    });
  }
  const dependencies = getOwnProp(node, "dependencies");
  if (isPlainRecord(dependencies)) {
    ctx.withSegment("dependencies", () => {
      for (const [key, value] of Object.entries(dependencies)) {
        ctx.reportChild("dependencies", key, key, "key");
        if (Array.isArray(value)) ctx.reportStringArray("dependencies", key, value);
        else ctx.withSegment(key, () => walkSchema(ctx, value));
      }
    });
  }
  ctx.reportStringArray("required", "required", getOwnProp(node, "required"));
  const xml = getOwnProp(node, "xml");
  if (isPlainRecord(xml)) {
    ctx.withSegment("xml", () => reportStringProp(ctx, xml, "name", "xml"));
  }
  const discriminator = getOwnProp(node, "discriminator");
  if (isPlainRecord(discriminator)) {
    ctx.withSegment("discriminator", () => {
      reportStringProp(ctx, discriminator, "propertyName", "discriminator");
      const mapping = getOwnProp(discriminator, "mapping");
      if (isPlainRecord(mapping)) {
        ctx.withSegment("mapping", () => reportKeys(ctx, mapping, "mapping"));
      }
    });
  }
  for (const key of SINGLE_SCHEMA_KEYWORDS) {
    const sub = getOwnProp(node, key);
    if (isPlainRecord(sub)) ctx.withSegment(key, () => walkSchema(ctx, sub));
  }
  for (const key of SCHEMA_ARRAY_KEYWORDS) {
    walkListField(ctx, node, key, walkSchema);
  }
}

function walkContent(ctx: WalkerContext, content: unknown): void {
  if (!isPlainRecord(content)) return;
  for (const [mediaKey, mediaType] of Object.entries(content)) {
    ctx.withSegment(mediaKey, () => walkMediaType(ctx, mediaType));
  }
}

function walkEncodingFields(ctx: WalkerContext, node: Record<string, unknown>): void {
  walkNamedField(ctx, node, "encoding", "encoding", walkEncoding);
  walkListField(ctx, node, "prefixEncoding", walkEncoding);
  walkSub(ctx, node, "itemEncoding", walkEncoding);
}

function walkEncoding(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("encoding", node)) return;
  walkNamedField(ctx, node, "headers", "headers", walkParameterOrHeader);
  walkEncodingFields(ctx, node);
}

function walkMediaType(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("mediaType", node)) return;
  walkSub(ctx, node, "schema", walkSchema);
  walkSub(ctx, node, "itemSchema", walkSchema);
  walkSub(ctx, node, "examples", walkExamplesKeys);
  walkEncodingFields(ctx, node);
}

function walkParameterOrHeader(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("parameter", node)) return;
  reportStringProp(ctx, node, "name", "parameter");
  walkSub(ctx, node, "schema", walkSchema);
  walkSub(ctx, node, "content", walkContent);
  walkSub(ctx, node, "examples", walkExamplesKeys);
}

function walkRequestBody(ctx: WalkerContext, node: unknown): void {
  if (ctx.enter("requestBody", node)) walkSub(ctx, node, "content", walkContent);
}

function walkLink(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("link", node)) return;
  reportStringProp(ctx, node, "operationId", "operationId");
  walkSub(ctx, node, "server", walkServerObject);
  const parameters = getOwnProp(node, "parameters");
  if (isPlainRecord(parameters)) {
    ctx.withSegment("parameters", () => {
      for (const key of Object.keys(parameters)) {
        ctx.reportChild("parameters", key, key.replace(LINK_PARAM_LOCATION_PREFIX, ""), "key");
      }
    });
  }
}

function walkResponse(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("response", node)) return;
  walkNamedField(ctx, node, "headers", "headers", walkParameterOrHeader);
  walkSub(ctx, node, "content", walkContent);
  walkNamedField(ctx, node, "links", "links", walkLink);
}

function walkCallback(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("callback", node)) return;
  for (const [expression, pathItem] of Object.entries(node)) {
    if (!expression.startsWith("x-"))
      ctx.withSegment(expression, () => walkPathItem(ctx, pathItem));
  }
}

function walkOperation(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("operation", node)) return;
  reportStringProp(ctx, node, "operationId", "operationId");
  ctx.reportStringArray("tag", "tags", getOwnProp(node, "tags"));
  walkListField(ctx, node, "servers", walkServerObject);
  walkListField(ctx, node, "security", walkSecurityItem);
  walkListField(ctx, node, "parameters", walkParameterOrHeader);
  walkSub(ctx, node, "requestBody", walkRequestBody);
  const responses = getOwnProp(node, "responses");
  if (isPlainRecord(responses)) {
    ctx.withSegment("responses", () => {
      for (const [statusKey, response] of Object.entries(responses)) {
        if (!statusKey.startsWith("x-"))
          ctx.withSegment(statusKey, () => walkResponse(ctx, response));
      }
    });
  }
  walkNamedField(ctx, node, "callbacks", "callbacks", walkCallback);
}

function walkPathItem(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("pathItem", node)) return;
  walkListField(ctx, node, "servers", walkServerObject);
  walkListField(ctx, node, "parameters", walkParameterOrHeader);
  for (const method of OPENAPI_HTTP_METHODS) walkSub(ctx, node, method, walkOperation);
  walkNamedField(ctx, node, "additionalOperations", "additionalOperations", walkOperation);
}

function walkSecurityScheme(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("securityScheme", node)) return;
  reportStringProp(ctx, node, "name", "securityScheme");
  const flows = getOwnProp(node, "flows");
  if (isPlainRecord(flows)) {
    ctx.withSegment("flows", () => {
      for (const [flowName, flow] of Object.entries(flows)) {
        if (flowName.startsWith("x-") || !isPlainRecord(flow)) continue;
        const scopes = getOwnProp(flow, "scopes");
        if (isPlainRecord(scopes)) {
          ctx.withSegment(flowName, () =>
            ctx.withSegment("scopes", () => reportKeys(ctx, scopes, "scopes")),
          );
        }
      }
    });
  }
}

const COMPONENT_WALKERS = new Map<string, (ctx: WalkerContext, value: unknown) => void>([
  ["schemas", walkSchema],
  ["responses", walkResponse],
  ["parameters", walkParameterOrHeader],
  ["headers", walkParameterOrHeader],
  ["examples", () => undefined],
  ["requestBodies", walkRequestBody],
  ["securitySchemes", walkSecurityScheme],
  ["links", walkLink],
  ["callbacks", walkCallback],
  ["pathItems", walkPathItem],
]);

export function walkOpenApiIdentifiers(
  doc: Record<string, unknown>,
  onIdentifier: (role: string, name: string, site: OpenApiIdentifierSite) => void,
): void {
  const seenByRole = new Map<string, Set<object>>();
  const path: OpenApiPathSegment[] = [];
  const ctx: WalkerContext = {
    reportHere: (role, value, kind) => onIdentifier(role, value, { kind, path: path.slice() }),
    reportChild: (role, key, value, kind) =>
      onIdentifier(role, value, { kind, path: [...path, key] }),
    withSegment: (segment, run) => {
      if (path.length >= MAX_OPENAPI_NESTING_DEPTH) {
        throw new RangeError(
          `OpenAPI document exceeds maximum nesting depth (${MAX_OPENAPI_NESTING_DEPTH}).`,
        );
      }
      path.push(segment);
      try {
        run();
      } finally {
        path.pop();
      }
    },
    enter: (role, node): node is Record<string, unknown> => {
      if (!isPlainRecord(node)) return false;
      let bucket = seenByRole.get(role);
      if (!bucket) {
        bucket = new Set<object>();
        seenByRole.set(role, bucket);
      }
      if (bucket.has(node)) return false;
      bucket.add(node);
      return true;
    },
    reportStringArray: (role, key, value) => {
      if (!Array.isArray(value)) return;
      ctx.withSegment(key, () => {
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          if (typeof item === "string") ctx.reportChild(role, i, item, "value");
        }
      });
    },
  };
  walkListField(ctx, doc, "servers", walkServerObject);
  walkListField(ctx, doc, "security", walkSecurityItem);
  walkListField(ctx, doc, "tags", (inner, tag) => {
    if (isPlainRecord(tag)) reportStringProp(inner, tag, "name", "tag");
  });
  const paths = getOwnProp(doc, "paths");
  if (isPlainRecord(paths)) {
    ctx.withSegment("paths", () => {
      for (const [route, pathItem] of Object.entries(paths)) {
        if (route.startsWith("x-")) continue;
        ctx.withSegment(route, () => {
          for (const segment of route.split("/").filter(Boolean)) {
            ctx.reportHere("path", segment, "key");
          }
          walkPathItem(ctx, pathItem);
        });
      }
    });
  }
  walkNamedField(ctx, doc, "webhooks", "webhooks", walkPathItem);
  const components = getOwnProp(doc, "components");
  if (isPlainRecord(components)) {
    ctx.withSegment("components", () => {
      for (const [sectionName, section] of Object.entries(components)) {
        const walkEntry = COMPONENT_WALKERS.get(sectionName);
        if (!walkEntry || !isPlainRecord(section)) continue;
        ctx.withSegment(sectionName, () => walkNamedMap(ctx, section, sectionName, walkEntry));
      }
    });
  }
}

export function checkOpenApiFileNaming(
  file: TrackedTextFile,
  checkName: (identifier: string) => string | null,
): GuardrailViolation[] {
  const { doc, error, errorLine, lines } = parseOpenApiDocument(file.path, file.content, false);
  if (error !== null) {
    return [{ file: file.path, line: errorLine, rule: "openapi-parse", message: error }];
  }
  if (doc === null) return [];
  const violations: GuardrailViolation[] = [];
  walkOpenApiIdentifiers(doc, (role, value, site) => {
    const banned = checkName(value);
    if (banned !== null) {
      const encoded = encodeOpenApiPath(site.path);
      const line =
        (site.kind === "key" ? lines.keyLine.get(encoded) : lines.valueLine.get(encoded)) ?? 1;
      violations.push({
        file: file.path,
        line,
        rule: "identifier-abbreviation",
        message: `OpenAPI ${role} "${value}" uses banned abbreviation token "${banned}".`,
      });
    }
  });
  return violations;
}
