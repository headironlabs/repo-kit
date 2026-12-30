import assert from "node:assert/strict";
import test from "node:test";
import type { GuardrailOpenApiConfig } from "../config.ts";
import { checkOpenApiFile } from "./index.ts";
import { MAX_SCHEMA_EVALUATIONS } from "./openapi-schema.ts";

const CONFIG: GuardrailOpenApiConfig = {
  specGlobs: ["api/openapi*.json"],
  requiredPathPrefixes: ["/api/v1"],
};

function makeDiamondDagSpec(depth: number, leaf: Record<string, unknown>): string {
  const schemas: Record<string, unknown> = { [`Node${depth}`]: leaf };
  for (let i = depth - 1; i >= 0; i -= 1) {
    const nextRef = { $ref: `#/components/schemas/Node${i + 1}` };
    schemas[`Node${i}`] = { allOf: [nextRef, nextRef] };
  }
  return JSON.stringify({
    openapi: "3.1.0",
    components: { schemas },
    paths: {
      "/api/v1/items": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/Node0" } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
}

test("checkOpenApiFile memoizes 40-level diamond $ref DAGs deterministically", () => {
  const nonEmpty = makeDiamondDagSpec(40, {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string" } },
  });
  assert.deepEqual(checkOpenApiFile("api/openapi.json", nonEmpty, CONFIG), []);

  const emptyHits = checkOpenApiFile("api/openapi.json", makeDiamondDagSpec(40, {}), CONFIG);
  assert.equal(emptyHits.length, 1);
  assert.equal(emptyHits[0]?.rule, "openapi-empty-request-body");
});

test("checkOpenApiFile prevents cycle-tainted results from poisoning memo cache", () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: {
      schemas: {
        Root: { anyOf: [{ $ref: "#/components/schemas/X" }, { $ref: "#/components/schemas/A" }] },
        A: { oneOf: [{ $ref: "#/components/schemas/X" }, {}] },
        X: { oneOf: [{ $ref: "#/components/schemas/A" }, {}] },
      },
    },
    paths: {
      "/api/v1/items": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/Root" } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  assert.deepEqual(checkOpenApiFile("api/openapi.json", spec, CONFIG), []);
});

test("checkOpenApiFile fails closed when schema evaluation budget is exceeded", () => {
  const schemas: Record<string, unknown> = {};
  const branches: Array<{ $ref: string }> = [];
  for (let i = 0; i < MAX_SCHEMA_EVALUATIONS + 10; i += 1) {
    schemas[`Branch${i}`] = { type: "object", properties: { id: { type: "string" } } };
    branches.push({ $ref: `#/components/schemas/Branch${i}` });
  }
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: { schemas },
    paths: {
      "/api/v1/items": {
        post: {
          requestBody: { content: { "application/json": { schema: { allOf: branches } } } },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  const hits = checkOpenApiFile("api/openapi.json", spec, CONFIG);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.rule, "openapi-parse");
  assert.match(hits[0]?.message ?? "", /Schema evaluation budget exceeded/);
});

test("checkOpenApiFile handles boolean schemas and 3.1+ $ref sibling constraints", () => {
  const spec31 = JSON.stringify({
    openapi: "3.1.0",
    components: {
      schemas: {
        AnyPayload: true,
        EmptyBase: { type: "object" },
        RequiredAlias: { $ref: "#/components/schemas/EmptyBase", required: ["id"] },
      },
    },
    paths: {
      "/api/v1/inline-true": {
        post: {
          requestBody: { content: { "application/json": { schema: true } } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/ref-true": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/AnyPayload" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/inline-false": {
        post: {
          requestBody: { content: { "application/json": { schema: false } } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/ref-with-sibling": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/EmptyBase", required: ["id"] },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/indirect-ref-sibling": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RequiredAlias" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  const hits31 = checkOpenApiFile("api/openapi.json", spec31, CONFIG);
  assert.equal(hits31.length, 2);
  assert.ok(hits31.every((h) => h.rule === "openapi-empty-request-body"));
  assert.ok(hits31.some((h) => h.message.includes('"AnyPayload"')));

  const spec30 = JSON.stringify({
    openapi: "3.0.3",
    components: { schemas: { NeverPayload: false, EmptyBase: { type: "object" } } },
    paths: {
      "/api/v1/inline-false": {
        post: {
          requestBody: { content: { "application/json": { schema: false } } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/ref-false": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/NeverPayload" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/ref-with-sibling": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/EmptyBase", required: ["id"] },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  assert.deepEqual(
    checkOpenApiFile("api/openapi.json", spec30, CONFIG).map((h) => h.rule),
    ["openapi-empty-request-body", "openapi-parse", "openapi-unresolved-ref"],
  );
});

test("checkOpenApiFile evaluates oneOf, metadata keys, and emptyRequestBodySchemas exemptions", () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: {
      schemas: {
        DefaultOnly: { default: {} },
        NullableObject: { type: ["object", "null"], nullable: true },
        LegacyInput: { type: "object" },
        Ambiguous: { oneOf: [{}, {}] },
        SingleEmpty: {
          oneOf: [
            { type: "object", required: ["name"], properties: { name: { type: "string" } } },
            {},
          ],
        },
      },
    },
    paths: {
      "/api/v1/default": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/DefaultOnly" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/nullable": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/NullableObject" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/legacy": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/LegacyInput" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/other-legacy": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/LegacyInput" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/ambiguous": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/Ambiguous" } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/single-empty": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/SingleEmpty" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  const globalExemptHits = checkOpenApiFile("api/openapi.json", spec, {
    ...CONFIG,
    frozenCompatExemptions: { emptyRequestBodySchemas: ["LegacyInput"] },
  });
  assert.deepEqual(
    globalExemptHits.map((h) => h.message),
    [
      'Empty object requestBody schema "DefaultOnly" in POST /api/v1/default.',
      'Empty object requestBody schema "NullableObject" in POST /api/v1/nullable.',
      'Empty object requestBody schema "SingleEmpty" in POST /api/v1/single-empty.',
    ],
  );
  const scopedExemptHits = checkOpenApiFile("api/openapi.json", spec, {
    ...CONFIG,
    frozenCompatExemptions: { emptyRequestBodySchemas: ["POST /api/v1/legacy LegacyInput"] },
  });
  assert.deepEqual(
    scopedExemptHits.map((h) => h.message),
    [
      'Empty object requestBody schema "DefaultOnly" in POST /api/v1/default.',
      'Empty object requestBody schema "LegacyInput" in POST /api/v1/other-legacy.',
      'Empty object requestBody schema "NullableObject" in POST /api/v1/nullable.',
      'Empty object requestBody schema "SingleEmpty" in POST /api/v1/single-empty.',
    ],
  );
});

test("checkOpenApiFile handles enum, const, not, partial-update DTOs, and dictionary maps", () => {
  const postBody = (schema: Record<string, unknown>) => ({
    post: {
      requestBody: { content: { "application/json": { schema } } },
      responses: { "200": { description: "ok" } },
    },
  });
  const spec = JSON.stringify({
    openapi: "3.1.0",
    paths: {
      "/api/v1/enum-non-empty": postBody({ type: "object", enum: [{ id: "x" }] }),
      "/api/v1/const-non-empty": postBody({ type: "object", const: { id: "x" } }),
      "/api/v1/not-empty-object": postBody({ type: "object", not: { maxProperties: 0 } }),
      "/api/v1/patch-optional": {
        patch: {
          requestBody: {
            content: {
              "application/json": {
                schema: { type: "object", properties: { note: { type: "string" } } },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/dictionary-map": postBody({ type: "object", additionalProperties: true }),
      "/api/v1/enum-empty": postBody({ type: "object", enum: [{}] }),
      "/api/v1/const-empty": postBody({ const: {} }),
    },
  });
  assert.deepEqual(
    checkOpenApiFile("api/openapi.json", spec, CONFIG).map((h) => ({
      rule: h.rule,
      message: h.message,
    })),
    [
      {
        rule: "openapi-empty-request-body",
        message: "Empty object requestBody schema in POST /api/v1/const-empty.",
      },
      {
        rule: "openapi-empty-request-body",
        message: "Empty object requestBody schema in POST /api/v1/enum-empty.",
      },
    ],
  );
});
