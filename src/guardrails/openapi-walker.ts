import { posix } from "node:path";
import { parse as parseYaml } from "yaml";
import type { GuardrailViolation, TrackedTextFile } from "./scanners.ts";

export const MAX_YAML_ALIAS_COUNT = 32;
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

const OPENAPI_VERSION_PATTERN = /^3\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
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

interface WalkerContext {
  readonly report: (role: string, value: string) => void;
  readonly enter: (role: string, node: unknown) => node is Record<string, unknown>;
  readonly reportStringArray: (role: string, value: unknown) => void;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function getOwnProp(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasYamlOpenApiHeaderHint(content: string): boolean {
  let lineStart = content.startsWith("\uFEFF") ? 1 : 0;
  let checkedFirstContent = false;
  while (lineStart < content.length) {
    const lfIndex = content.indexOf("\n", lineStart);
    const rawEnd = lfIndex === -1 ? content.length : lfIndex;
    const lineEnd = rawEnd > lineStart && content[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    if (!checkedFirstContent) {
      let firstNonWs = lineStart;
      while (
        firstNonWs < lineEnd &&
        (content[firstNonWs] === " " || content[firstNonWs] === "\t")
      ) {
        firstNonWs += 1;
      }
      if (firstNonWs < lineEnd && content[firstNonWs] !== "#") {
        const trimmedLine = content.slice(firstNonWs, lineEnd);
        if (trimmedLine === "---" || trimmedLine.startsWith("--- ")) {
          if (lfIndex === -1) break;
          lineStart = lfIndex + 1;
          continue;
        }
        checkedFirstContent = true;
        if (trimmedLine.startsWith("{")) {
          const rest = content.slice(firstNonWs);
          return (
            rest.includes('"openapi"') ||
            rest.includes("'openapi'") ||
            /(?:^|[\s,{])openapi[ \t]*:/.test(rest)
          );
        }
      }
    }
    const ch = content[lineStart];
    if (ch !== undefined && ch !== "#" && ch !== " " && ch !== "\t") {
      let keyEnd = lineStart;
      let key = "";
      if (ch === '"' || ch === "'") {
        const closeQuote = content.indexOf(ch, lineStart + 1);
        if (closeQuote !== -1 && closeQuote < lineEnd) {
          key = content.slice(lineStart + 1, closeQuote);
          keyEnd = closeQuote + 1;
        }
      } else {
        while (keyEnd < lineEnd && /[A-Za-z0-9_-]/.test(content[keyEnd]!)) keyEnd += 1;
        key = content.slice(lineStart, keyEnd);
      }
      if (key === "openapi") {
        while (keyEnd < lineEnd && (content[keyEnd] === " " || content[keyEnd] === "\t")) {
          keyEnd += 1;
        }
        if (content[keyEnd] === ":") return true;
      }
    }
    if (lfIndex === -1) break;
    lineStart = lfIndex + 1;
  }
  return false;
}

export function parseOpenApiDocument(
  filePath: string,
  content: string,
  requireSpec = false,
): { readonly doc: Record<string, unknown> | null; readonly error: string | null } {
  if (!requireSpec && /(?:^|\/)(?:package\.json|pnpm-lock\.yaml)$/i.test(filePath)) {
    return { doc: null, error: null };
  }
  const baseName = posix.basename(filePath);
  const isNamedOpenApi = requireSpec || /openapi/i.test(baseName);
  const isJson = /\.json$/i.test(filePath);
  if (!isJson && !isNamedOpenApi && !hasYamlOpenApiHeaderHint(content)) {
    return { doc: null, error: null };
  }
  if (isJson && !isNamedOpenApi && !content.includes('"openapi"')) {
    return { doc: null, error: null };
  }
  let parsed: unknown;
  try {
    parsed = isJson
      ? JSON.parse(content)
      : parseYaml(content, { maxAliasCount: MAX_YAML_ALIAS_COUNT, uniqueKeys: true, merge: false });
  } catch (error) {
    if (!isNamedOpenApi && isJson) return { doc: null, error: null };
    const message = error instanceof Error ? error.message : String(error);
    return { doc: null, error: `Failed to parse OpenAPI document: ${message}` };
  }
  if (!isPlainRecord(parsed)) {
    return isNamedOpenApi
      ? { doc: null, error: "OpenAPI root document must be a JSON/YAML object." }
      : { doc: null, error: null };
  }
  const version = getOwnProp(parsed, "openapi");
  if (typeof version !== "string") {
    if (requireSpec) {
      return { doc: null, error: 'OpenAPI document must declare a string "openapi" version.' };
    }
    return !isNamedOpenApi ? { doc: null, error: null } : { doc: parsed, error: null };
  }
  if (requireSpec && !OPENAPI_VERSION_PATTERN.test(version)) {
    return { doc: null, error: `Unsupported OpenAPI version "${version}" (expected 3.x.y).` };
  }
  return { doc: parsed, error: null };
}

function walkServers(ctx: WalkerContext, servers: unknown): void {
  if (!Array.isArray(servers)) return;
  for (const server of servers) {
    if (!ctx.enter("server", server)) continue;
    const variables = getOwnProp(server, "variables");
    if (isPlainRecord(variables)) {
      for (const key of Object.keys(variables)) ctx.report("variable", key);
    }
  }
}

function walkSecurity(ctx: WalkerContext, security: unknown): void {
  if (!Array.isArray(security)) return;
  for (const requirement of security) {
    if (!isPlainRecord(requirement)) continue;
    for (const [schemeName, scopes] of Object.entries(requirement)) {
      ctx.report("security", schemeName);
      ctx.reportStringArray("scope", scopes);
    }
  }
}

function walkExamplesKeys(ctx: WalkerContext, examples: unknown): void {
  if (!isPlainRecord(examples)) return;
  for (const key of Object.keys(examples)) ctx.report("examples", key);
}

function walkSchema(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("schema", node)) return;
  for (const mapKey of SCHEMA_MAP_KEYWORDS) {
    const map = getOwnProp(node, mapKey);
    if (!isPlainRecord(map)) continue;
    for (const [key, value] of Object.entries(map)) {
      ctx.report(mapKey, key);
      walkSchema(ctx, value);
    }
  }
  const dependentRequired = getOwnProp(node, "dependentRequired");
  if (isPlainRecord(dependentRequired)) {
    for (const [key, list] of Object.entries(dependentRequired)) {
      ctx.report("dependentRequired", key);
      ctx.reportStringArray("dependentRequired", list);
    }
  }
  const dependencies = getOwnProp(node, "dependencies");
  if (isPlainRecord(dependencies)) {
    for (const [key, value] of Object.entries(dependencies)) {
      ctx.report("dependencies", key);
      if (Array.isArray(value)) ctx.reportStringArray("dependencies", value);
      else walkSchema(ctx, value);
    }
  }
  ctx.reportStringArray("required", getOwnProp(node, "required"));
  const xml = getOwnProp(node, "xml");
  if (isPlainRecord(xml)) {
    const xmlName = getOwnProp(xml, "name");
    if (typeof xmlName === "string") ctx.report("xml", xmlName);
  }
  const discriminator = getOwnProp(node, "discriminator");
  if (isPlainRecord(discriminator)) {
    const propName = getOwnProp(discriminator, "propertyName");
    if (typeof propName === "string") ctx.report("discriminator", propName);
    const mapping = getOwnProp(discriminator, "mapping");
    if (isPlainRecord(mapping)) {
      for (const key of Object.keys(mapping)) ctx.report("mapping", key);
    }
  }
  for (const key of SINGLE_SCHEMA_KEYWORDS) {
    const sub = getOwnProp(node, key);
    if (isPlainRecord(sub)) walkSchema(ctx, sub);
  }
  for (const key of SCHEMA_ARRAY_KEYWORDS) {
    const value = getOwnProp(node, key);
    if (Array.isArray(value)) {
      for (const item of value) walkSchema(ctx, item);
    }
  }
}

function walkContent(ctx: WalkerContext, content: unknown): void {
  if (!isPlainRecord(content)) return;
  for (const mediaType of Object.values(content)) walkMediaType(ctx, mediaType);
}

function walkEncodingFields(ctx: WalkerContext, node: Record<string, unknown>): void {
  const encodingMap = getOwnProp(node, "encoding");
  if (isPlainRecord(encodingMap)) {
    for (const [key, encoding] of Object.entries(encodingMap)) {
      ctx.report("encoding", key);
      walkEncoding(ctx, encoding);
    }
  }
  const prefixEncoding = getOwnProp(node, "prefixEncoding");
  if (Array.isArray(prefixEncoding)) {
    for (const encoding of prefixEncoding) walkEncoding(ctx, encoding);
  }
  walkEncoding(ctx, getOwnProp(node, "itemEncoding"));
}

function walkEncoding(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("encoding", node)) return;
  const headers = getOwnProp(node, "headers");
  if (isPlainRecord(headers)) {
    for (const [key, header] of Object.entries(headers)) {
      ctx.report("headers", key);
      walkParameterOrHeader(ctx, header);
    }
  }
  walkEncodingFields(ctx, node);
}

function walkMediaType(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("mediaType", node)) return;
  walkSchema(ctx, getOwnProp(node, "schema"));
  walkSchema(ctx, getOwnProp(node, "itemSchema"));
  walkExamplesKeys(ctx, getOwnProp(node, "examples"));
  walkEncodingFields(ctx, node);
}

function walkParameterOrHeader(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("parameter", node)) return;
  const name = getOwnProp(node, "name");
  if (typeof name === "string") ctx.report("parameter", name);
  walkSchema(ctx, getOwnProp(node, "schema"));
  walkContent(ctx, getOwnProp(node, "content"));
  walkExamplesKeys(ctx, getOwnProp(node, "examples"));
}

function walkRequestBody(ctx: WalkerContext, node: unknown): void {
  if (ctx.enter("requestBody", node)) walkContent(ctx, getOwnProp(node, "content"));
}

function walkLink(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("link", node)) return;
  const operationId = getOwnProp(node, "operationId");
  if (typeof operationId === "string") ctx.report("operationId", operationId);
  const server = getOwnProp(node, "server");
  if (isPlainRecord(server)) walkServers(ctx, [server]);
  const parameters = getOwnProp(node, "parameters");
  if (isPlainRecord(parameters)) {
    for (const key of Object.keys(parameters)) {
      ctx.report("parameters", key.replace(LINK_PARAM_LOCATION_PREFIX, ""));
    }
  }
}

function walkResponse(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("response", node)) return;
  const headers = getOwnProp(node, "headers");
  if (isPlainRecord(headers)) {
    for (const [key, header] of Object.entries(headers)) {
      ctx.report("headers", key);
      walkParameterOrHeader(ctx, header);
    }
  }
  walkContent(ctx, getOwnProp(node, "content"));
  const links = getOwnProp(node, "links");
  if (isPlainRecord(links)) {
    for (const [key, link] of Object.entries(links)) {
      ctx.report("links", key);
      walkLink(ctx, link);
    }
  }
}

function walkCallback(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("callback", node)) return;
  for (const pathItem of Object.values(node)) walkPathItem(ctx, pathItem);
}

function walkOperation(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("operation", node)) return;
  const operationId = getOwnProp(node, "operationId");
  if (typeof operationId === "string") ctx.report("operationId", operationId);
  ctx.reportStringArray("tag", getOwnProp(node, "tags"));
  walkServers(ctx, getOwnProp(node, "servers"));
  walkSecurity(ctx, getOwnProp(node, "security"));
  const parameters = getOwnProp(node, "parameters");
  if (Array.isArray(parameters)) {
    for (const param of parameters) walkParameterOrHeader(ctx, param);
  }
  walkRequestBody(ctx, getOwnProp(node, "requestBody"));
  const responses = getOwnProp(node, "responses");
  if (isPlainRecord(responses)) {
    for (const response of Object.values(responses)) walkResponse(ctx, response);
  }
  const callbacks = getOwnProp(node, "callbacks");
  if (isPlainRecord(callbacks)) {
    for (const [key, callback] of Object.entries(callbacks)) {
      ctx.report("callbacks", key);
      walkCallback(ctx, callback);
    }
  }
}

function walkPathItem(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("pathItem", node)) return;
  walkServers(ctx, getOwnProp(node, "servers"));
  const parameters = getOwnProp(node, "parameters");
  if (Array.isArray(parameters)) {
    for (const param of parameters) walkParameterOrHeader(ctx, param);
  }
  for (const method of OPENAPI_HTTP_METHODS) walkOperation(ctx, getOwnProp(node, method));
  const additional = getOwnProp(node, "additionalOperations");
  if (isPlainRecord(additional)) {
    for (const [methodName, operation] of Object.entries(additional)) {
      ctx.report("additionalOperations", methodName);
      walkOperation(ctx, operation);
    }
  }
}

function walkSecurityScheme(ctx: WalkerContext, node: unknown): void {
  if (!ctx.enter("securityScheme", node)) return;
  const name = getOwnProp(node, "name");
  if (typeof name === "string") ctx.report("securityScheme", name);
  const flows = getOwnProp(node, "flows");
  if (isPlainRecord(flows)) {
    for (const flow of Object.values(flows)) {
      if (!isPlainRecord(flow)) continue;
      const scopes = getOwnProp(flow, "scopes");
      if (isPlainRecord(scopes)) {
        for (const scope of Object.keys(scopes)) ctx.report("scopes", scope);
      }
    }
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
  onIdentifier: (role: string, name: string) => void,
): void {
  const seenByRole = new Map<string, Set<object>>();
  const ctx: WalkerContext = {
    report: onIdentifier,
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
    reportStringArray: (role, value) => {
      if (!Array.isArray(value)) return;
      for (const item of value) {
        if (typeof item === "string") onIdentifier(role, item);
      }
    },
  };
  walkServers(ctx, getOwnProp(doc, "servers"));
  walkSecurity(ctx, getOwnProp(doc, "security"));
  const tags = getOwnProp(doc, "tags");
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (isPlainRecord(tag)) {
        const tagName = getOwnProp(tag, "name");
        if (typeof tagName === "string") ctx.report("tag", tagName);
      }
    }
  }
  const paths = getOwnProp(doc, "paths");
  if (isPlainRecord(paths)) {
    for (const [route, pathItem] of Object.entries(paths)) {
      for (const segment of route.split("/").filter(Boolean)) ctx.report("path", segment);
      walkPathItem(ctx, pathItem);
    }
  }
  const webhooks = getOwnProp(doc, "webhooks");
  if (isPlainRecord(webhooks)) {
    for (const [key, pathItem] of Object.entries(webhooks)) {
      ctx.report("webhooks", key);
      walkPathItem(ctx, pathItem);
    }
  }
  const components = getOwnProp(doc, "components");
  if (isPlainRecord(components)) {
    for (const [sectionName, section] of Object.entries(components)) {
      if (!isPlainRecord(section)) continue;
      const walkEntry = COMPONENT_WALKERS.get(sectionName);
      for (const [key, value] of Object.entries(section)) {
        ctx.report(sectionName, key);
        if (walkEntry) walkEntry(ctx, value);
      }
    }
  }
}

export function checkOpenApiFileNaming(
  file: TrackedTextFile,
  checkName: (identifier: string) => string | null,
): GuardrailViolation[] {
  const { doc, error } = parseOpenApiDocument(file.path, file.content, false);
  if (error !== null) {
    return [{ file: file.path, line: 1, rule: "openapi-parse", message: error }];
  }
  if (doc === null) return [];
  const violations: GuardrailViolation[] = [];
  walkOpenApiIdentifiers(doc, (role, value) => {
    const banned = checkName(value);
    if (banned !== null) {
      violations.push({
        file: file.path,
        line: 1,
        rule: "identifier-abbreviation",
        message: `OpenAPI ${role} "${value}" uses banned abbreviation token "${banned}".`,
      });
    }
  });
  return violations;
}
