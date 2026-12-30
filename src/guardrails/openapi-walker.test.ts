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

test("OpenAPI parser rejects duplicate JSON keys, broken inferred JSON, and Swagger 2.0", () => {
  const dupJson = JSON.stringify({ openapi: "3.1.0", paths: {} }).replace(
    '"paths":{}',
    '"paths":{},"paths":{}',
  );
  const dupHit = checkOpenApiFileNaming(
    { path: "openapi.json", content: dupJson },
    findFirstBanned,
  );
  assert.equal(dupHit.length, 1);
  assert.equal(dupHit[0]?.rule, "openapi-parse");
  assert.match(dupHit[0]?.message ?? "", /Duplicate JSON key "paths"/);

  const dupEscaped = '{\n  "openapi": "3.1.0",\n  "paths": {},\n  "\\u0070aths": {}\n}';
  const dupEscapedHit = checkOpenApiFileNaming(
    { path: "openapi.json", content: dupEscaped },
    findFirstBanned,
  );
  assert.equal(dupEscapedHit[0]?.rule, "openapi-parse");
  assert.equal(dupEscapedHit[0]?.line, 4);

  const brokenInferred = '{\n  "openapi": "3.1.0",\n  "paths": {\n';
  const brokenInferredHit = checkOpenApiFileNaming(
    { path: "api/spec.json", content: brokenInferred },
    findFirstBanned,
  );
  assert.equal(brokenInferredHit[0]?.rule, "openapi-parse");

  const jsoncTsconfig = '{\n  // "openapi": "3.1.0"\n  "compilerOptions": { "strict": true },\n}';
  assert.deepEqual(
    checkOpenApiFileNaming({ path: "tsconfig.json", content: jsoncTsconfig }, findFirstBanned),
    [],
  );

  const namedSwagger = JSON.stringify({ swagger: "2.0", info: { title: "Legacy" }, paths: {} });
  assert.equal(
    checkOpenApiFileNaming({ path: "openapi.json", content: namedSwagger }, findFirstBanned)[0]
      ?.rule,
    "openapi-parse",
  );
  const badVersionYaml = 'openapi: "2.0"\ninfo:\n  title: Legacy\n';
  const badVersionHit = checkOpenApiFileNaming(
    { path: "api/spec.yaml", content: badVersionYaml },
    findFirstBanned,
  );
  assert.equal(badVersionHit[0]?.rule, "openapi-parse");
  assert.equal(badVersionHit[0]?.line, 1);
});

test("OpenAPI walker reports exact 1-based lines and skips x- specification extensions", () => {
  const [first, second, third] = [BANNED[1], BANNED[2], BANNED[0]];
  const yaml = [
    "openapi: 3.1.0",
    "info:",
    "  title: Ledger",
    "paths:",
    `  x-${third}-ext:`,
    `    get: { operationId: ignored_${third} }`,
    "  /items:",
    "    get:",
    `      operationId: get_${second}`,
    "      responses:",
    `        x-${first}-meta: { description: ignored }`,
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                type: object",
    "                properties:",
    `                  ${first}Token: { type: string }`,
    "      callbacks:",
    "        onEvent:",
    `          x-${third}-hook: { post: { operationId: ignored_${third}_hook } }`,
    '          "{$request.body#/url}":',
    "            post:",
    `              operationId: notify_${first}`,
    "components:",
    `  x-${third}-section:`,
    `    ${second}Entry: { type: string }`,
    "  securitySchemes:",
    "    oauth:",
    "      type: oauth2",
    "      flows:",
    `        x-${first}-flow: { scopes: { ${third}: ignored } }`,
  ].join("\n");
  const yamlHits = checkOpenApiFileNaming({ path: "openapi.yaml", content: yaml }, findFirstBanned);
  assert.deepEqual(
    yamlHits.map((hit) => hit.line),
    [9, 19, 25],
  );

  const json = [
    "{",
    '  "openapi": "3.1.0",',
    '  "paths": {',
    '    "/items": {',
    '      "get": {',
    `        "operationId": "get_${second}",`,
    '        "responses": {',
    '          "200": {',
    '            "headers": {',
    `              "X-${first}": {}`,
    "            }",
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n");
  const jsonHits = checkOpenApiFileNaming({ path: "openapi.json", content: json }, findFirstBanned);
  assert.deepEqual(
    jsonHits.map((hit) => hit.line),
    [6, 10],
  );
});

test("OpenAPI parser bounds deep JSON and YAML nesting without overflowing the stack", () => {
  const deepJson150 = `{"openapi":"3.1.0","x":${"[".repeat(150)}${"]".repeat(150)}}`;
  const json150Hit = checkOpenApiFileNaming(
    { path: "openapi.json", content: deepJson150 },
    findFirstBanned,
  );
  assert.equal(json150Hit.length, 1);
  assert.equal(json150Hit[0]?.rule, "openapi-parse");
  assert.match(json150Hit[0]?.message ?? "", /maximum nesting depth/);

  const deepJson15000 = `{"openapi":"3.1.0","x":${"[".repeat(15000)}${"]".repeat(15000)}}`;
  const json15000Hit = checkOpenApiFileNaming(
    { path: "openapi.json", content: deepJson15000 },
    findFirstBanned,
  );
  assert.equal(json15000Hit.length, 1);
  assert.equal(json15000Hit[0]?.rule, "openapi-parse");

  const yamlLines = ["openapi: 3.1.0", "x:"];
  for (let i = 1; i <= 150; i += 1) {
    yamlLines.push(`${"  ".repeat(i)}a:`);
  }
  yamlLines.push(`${"  ".repeat(151)}leaf: true`);
  const yaml150Hit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: yamlLines.join("\n") },
    findFirstBanned,
  );
  assert.equal(yaml150Hit.length, 1);
  assert.equal(yaml150Hit[0]?.rule, "openapi-parse");
  assert.match(yaml150Hit[0]?.message ?? "", /maximum nesting depth/);
});

test("OpenAPI parser enforces file-wide YAML alias, expansion, cycle, and scalar-key budgets", () => {
  const manyAnchors = ["openapi: 3.1.0"];
  for (let i = 0; i < 11; i += 1) {
    manyAnchors.push(`a${i}: &a${i} { k: v }`);
    manyAnchors.push(`r${i}: [*a${i}, *a${i}, *a${i}]`);
  }
  const countHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: manyAnchors.join("\n") },
    findFirstBanned,
  );
  assert.match(countHit[0]?.message ?? "", /YAML alias budget exceeded \(32\)/);

  const chainBomb = [
    "openapi: 3.1.0",
    "l0: &l0 [1, 1, 1]",
    "l1: &l1 [*l0, *l0, *l0]",
    "l2: &l2 [*l1, *l1, *l1]",
    "l3: &l3 [*l2, *l2, *l2]",
    "l4: &l4 [*l3, *l3, *l3]",
    "l5: &l5 [*l4, *l4, *l4]",
    "l6: &l6 [*l5, *l5, *l5]",
    "l7: &l7 [*l6, *l6, *l6]",
    "l8: &l8 [*l7, *l7, *l7]",
  ].join("\n");
  const expandHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: chainBomb },
    findFirstBanned,
  );
  assert.match(expandHit[0]?.message ?? "", /YAML alias expansion node budget exceeded \(4096\)/);

  const cyclicHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: "openapi: 3.1.0\nself: &self [*self]\n" },
    findFirstBanned,
  );
  assert.match(cyclicHit[0]?.message ?? "", /Cyclic YAML alias/);
  assert.equal(cyclicHit[0]?.line, 2);

  const missingHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: "openapi: 3.1.0\nx: *missing\n" },
    findFirstBanned,
  );
  assert.match(missingHit[0]?.message ?? "", /Unresolved YAML alias/);
  assert.equal(missingHit[0]?.line, 2);

  const shadowed = [
    "openapi: 3.1.0",
    "info:",
    "  title: &t Ledger",
    "paths:",
    "  /items:",
    "    get:",
    `      operationId: &op get_${BANNED[2]}`,
    "      summary: *t",
    "  /other:",
    "    get:",
    "      operationId: *op",
    "      summary: &t Updated",
    "      description: *t",
  ].join("\n");
  assert.deepEqual(
    checkOpenApiFileNaming({ path: "openapi.yaml", content: shadowed }, findFirstBanned).map(
      (h) => h.line,
    ),
    [7, 11],
  );

  const nonScalarKeyHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: "openapi: 3.1.0\n[a, b]: 1\n" },
    findFirstBanned,
  );
  assert.match(
    nonScalarKeyHit[0]?.message ?? "",
    /YAML map keys in OpenAPI documents must be scalars\./,
  );

  const dupAliasKeyHit = checkOpenApiFileNaming(
    { path: "openapi.yaml", content: "openapi: 3.1.0\nx: &k paths\n*k : {}\npaths: {}\n" },
    findFirstBanned,
  );
  assert.match(dupAliasKeyHit[0]?.message ?? "", /Duplicate YAML key "paths"\./);

  const bigStringMap = [
    "openapi: 3.1.0",
    "base: &b",
    ...Array.from({ length: 2048 }, (_, i) => `  k${i}: "v${i}"`),
    "copy: *b",
  ].join("\n");
  assert.match(
    checkOpenApiFileNaming({ path: "openapi.yaml", content: bigStringMap }, findFirstBanned)[0]
      ?.message ?? "",
    /YAML alias expansion node budget exceeded \(4096\)/,
  );

  const okIntSeq = [
    "openapi: 3.1.0",
    `items: &nums [${Array.from({ length: 4000 }, () => "1").join(", ")}]`,
    "copy: *nums",
  ].join("\n");
  assert.deepEqual(
    checkOpenApiFileNaming({ path: "openapi.yaml", content: okIntSeq }, findFirstBanned),
    [],
  );
});
