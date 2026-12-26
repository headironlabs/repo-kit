import assert from "node:assert/strict";
import test from "node:test";
import { checkIdentifierNaming, checkOpenApiFileNaming, tokenizeIdentifier } from "./index.ts";

const BANNED = ["ad" + "min", "au" + "th", "d" + "b"] as const;
const BANNED_SET = new Set<string>(BANNED);

function findFirstBanned(value: string): string | null {
  return tokenizeIdentifier(value).find((token) => BANNED_SET.has(token)) ?? null;
}

test("OpenAPI role-typed walker matches YAML and JSON identically and protects prototype keys", () => {
  const [first, second, third] = [BANNED[1], BANNED[2], BANNED[0]];
  const yaml = [
    "openapi: 3.1.0",
    `tags: [{ name: ${third} }]`,
    "paths:",
    `  "/api/v1/${third}":`,
    "    get:",
    "      operationId: |",
    `        get_${second}_state`,
    "      parameters:",
    `        - { name: "${first}-header", in: header }`,
    "      responses:",
    '        "200":',
    `          headers: { X-${first}-Token: { schema: { type: string } } }`,
    `          content: { application/json: { examples: { ${third}Example: { value: { ok: true } } } } }`,
    "components:",
    "  schemas:",
    `    ${third}Payload:`,
    "      allOf:",
    `        - { properties: { ${first}Field: { type: string }, state: { type: string, description: "Current state, ${second}: optional" } } }`,
    `      patternProperties: { "^x-${second}-": { type: string } }`,
    `  parameters: { ${first}Header: { in: header } }`,
    `  securitySchemes: { ${first}: { type: oauth2, flows: { clientCredentials: { scopes: { ${third}: "Manage" } } } } }`,
    `  requestBodies: { ${second}Body: { required: true } }`,
    `  toString: { x: 1 }`,
    `webhooks: { ${first}Event: { post: {} } }`,
  ].join("\n");
  const json = JSON.stringify({
    openapi: "3.1.0",
    tags: [{ name: third }],
    paths: {
      [`/api/v1/${third}`]: {
        get: {
          operationId: `get_${second}_state`,
          parameters: [{ name: `${first}-header`, in: "header" }],
          responses: {
            "200": {
              headers: { [`X-${first}-Token`]: {} },
              content: {
                "application/json": {
                  examples: { [`${third}Example`]: { value: { ok: true } } },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        [`${third}Payload`]: {
          allOf: [
            {
              properties: {
                [`${first}Field`]: { type: "string" },
                state: { type: "string", description: `Current state, ${second}: optional` },
              },
            },
          ],
          patternProperties: { [`^x-${second}-`]: { type: "string" } },
        },
      },
      parameters: { [`${first}Header`]: { in: "header" } },
      securitySchemes: {
        [first]: {
          type: "oauth2",
          flows: { clientCredentials: { scopes: { [third]: "Manage" } } },
        },
      },
      requestBodies: { [`${second}Body`]: { required: true } },
      toString: { x: 1 },
    },
    webhooks: { [`${first}Event`]: { post: {} } },
  });
  const yamlHits = checkOpenApiFileNaming({ path: "openapi.yaml", content: yaml }, findFirstBanned);
  const jsonHits = checkOpenApiFileNaming({ path: "openapi.json", content: json }, findFirstBanned);
  assert.equal(yamlHits.length, 14);
  assert.equal(jsonHits.length, 14);
  assert.ok(yamlHits.every((hit) => hit.rule === "identifier-abbreviation"));
  assert.ok(jsonHits.every((hit) => hit.rule === "identifier-abbreviation"));
});

test("OpenAPI parser fails closed on malformed input, alias bombs, handles BOM, and ignores non-OpenAPI files", () => {
  assert.equal(
    checkOpenApiFileNaming(
      { path: "openapi.yaml", content: "openapi: [unclosed" },
      findFirstBanned,
    )[0]?.rule,
    "openapi-parse",
  );
  assert.equal(
    checkOpenApiFileNaming({ path: "openapi.yaml", content: "- a\n- b\n" }, findFirstBanned)[0]
      ?.rule,
    "openapi-parse",
  );
  assert.equal(
    checkOpenApiFileNaming({ path: "openapi.json", content: "{ bad" }, findFirstBanned)[0]?.rule,
    "openapi-parse",
  );
  const aliasBomb = [
    "openapi: 3.1.0",
    "a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]",
    "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
    "c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
    "d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
  ].join("\n");
  assert.equal(
    checkOpenApiFileNaming({ path: "openapi.yaml", content: aliasBomb }, findFirstBanned)[0]?.rule,
    "openapi-parse",
  );

  const bomSpec = `\uFEFF---\nopenapi: 3.1.0\ntags:\n  - name: ${BANNED[0]}\n`;
  const bomHits = checkIdentifierNaming([{ path: "api/spec.yaml", content: bomSpec }], {
    bannedTokens: BANNED,
  });
  assert.equal(bomHits.length, 1);
  assert.equal(bomHits[0]?.rule, "identifier-abbreviation");

  const workflowWithIndentedKey = [
    "name: Deploy",
    "jobs:",
    "  build:",
    "    env:",
    "      openapi: true",
    "    a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]",
    "    b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
    "    c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]",
    "    d: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]",
  ].join("\n");
  assert.deepEqual(
    checkIdentifierNaming(
      [
        { path: ".github/workflows/ci.yml", content: "name: CI\non: push\n" },
        { path: ".github/workflows/deploy.yml", content: workflowWithIndentedKey },
        { path: "tsconfig.json", content: '{"compilerOptions":{"strict":true}}' },
        { path: "pnpm-lock.yaml", content: "openapi: 3.1.0\n" },
      ],
      { bannedTokens: BANNED },
    ),
    [],
  );
});

test("OpenAPI walker skips literal sample payloads while checking links, xml names, and encodings", () => {
  const [first, second, third] = [BANNED[1], BANNED[2], BANNED[0]];
  const spec = {
    openapi: "3.1.0",
    components: {
      links: {
        FollowUp: {
          parameters: { [`path.${third}`]: "$response.body#/id" },
          requestBody: { [first]: "ignored" },
          server: {
            url: `https://{${second}}.example.invalid`,
            variables: { [second]: { default: "service" } },
          },
        },
      },
      requestBodies: {
        NestedForm: {
          content: {
            "multipart/form-data": { encoding: { part: { encoding: { [first]: {} } } } },
          },
        },
      },
      examples: {
        SampleItem: { value: { tags: [third], [first]: true }, dataValue: { [second]: "ignored" } },
      },
      schemas: {
        Payload: {
          type: "object",
          xml: { name: third },
          example: { tags: [third], [first]: "ignored" },
          default: { [second]: "ignored" },
          enum: [{ [third]: 1 }],
          const: { [first]: 1 },
          properties: {
            value: { type: "object", properties: { [first]: { type: "string" } } },
            default: { type: "object", properties: { [second]: { type: "string" } } },
          },
        },
      },
    },
  };
  const hits = checkOpenApiFileNaming(
    { path: "openapi.json", content: JSON.stringify(spec) },
    findFirstBanned,
  );
  assert.equal(hits.length, 6);
});
