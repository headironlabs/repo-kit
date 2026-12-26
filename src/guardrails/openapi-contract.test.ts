import assert from "node:assert/strict";
import test from "node:test";
import type { GuardrailOpenApiConfig } from "../config.ts";
import { MAX_SCHEMA_EVALUATIONS, checkOpenApiFile } from "./index.ts";

const CONFIG: GuardrailOpenApiConfig = {
  specGlobs: ["api/openapi*.json"],
  requiredPathPrefixes: ["/api/v1"],
};

function makeDiamondDagSpec(depth: number, leaf: Record<string, unknown>): string {
  const schemas: Record<string, unknown> = {
    [`Node${depth}`]: leaf,
  };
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

test("checkOpenApiFile memoizes 40-level diamond $ref DAGs in linear time", () => {
  const nonEmptyDag = makeDiamondDagSpec(40, {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string" } },
  });
  const startNonEmpty = performance.now();
  const nonEmptyHits = checkOpenApiFile("api/openapi.json", nonEmptyDag, CONFIG);
  const nonEmptyMs = performance.now() - startNonEmpty;
  assert.deepEqual(nonEmptyHits, []);
  assert.ok(nonEmptyMs < 200, `expected <200ms, got ${nonEmptyMs.toFixed(1)}ms`);

  const emptyDag = makeDiamondDagSpec(40, {});
  const startEmpty = performance.now();
  const emptyHits = checkOpenApiFile("api/openapi.json", emptyDag, CONFIG);
  const emptyMs = performance.now() - startEmpty;
  assert.equal(emptyHits.length, 1);
  assert.equal(emptyHits[0]?.rule, "openapi-empty-request-body");
  assert.ok(emptyMs < 200, `expected <200ms, got ${emptyMs.toFixed(1)}ms`);
});

test("checkOpenApiFile prevents cycle-tainted results from poisoning memo cache", () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: {
      schemas: {
        Root: {
          anyOf: [{ $ref: "#/components/schemas/X" }, { $ref: "#/components/schemas/A" }],
        },
        A: {
          oneOf: [{ $ref: "#/components/schemas/X" }, {}],
        },
        X: {
          oneOf: [{ $ref: "#/components/schemas/A" }, {}],
        },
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
  const branchCount = MAX_SCHEMA_EVALUATIONS + 10;
  const schemas: Record<string, unknown> = {};
  const branches: Array<{ $ref: string }> = [];
  for (let i = 0; i < branchCount; i += 1) {
    const name = `Branch${i}`;
    schemas[name] = { type: "object", properties: { id: { type: "string" } } };
    branches.push({ $ref: `#/components/schemas/${name}` });
  }
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: { schemas },
    paths: {
      "/api/v1/items": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { allOf: branches } } },
          },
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

test("checkOpenApiFile flags OpenAPI 3.1 boolean true requestBody schemas and allows false", () => {
  const spec = JSON.stringify({
    openapi: "3.1.0",
    components: { schemas: { AnyPayload: true } },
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
    },
  });
  const hits = checkOpenApiFile("api/openapi.json", spec, CONFIG);
  assert.equal(hits.length, 2);
  assert.ok(hits.every((hit) => hit.rule === "openapi-empty-request-body"));
  assert.ok(hits.some((hit) => hit.message.includes('"AnyPayload"')));
});
