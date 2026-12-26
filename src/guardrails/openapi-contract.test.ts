import assert from "node:assert/strict";
import test from "node:test";
import type { GuardrailOpenApiConfig } from "../config.ts";
import { checkOpenApiFile, checkOpenApiGuardrails } from "./index.ts";
import { MAX_FILE_OPERATIONS, MAX_SCHEMA_EVALUATIONS } from "./openapi-contract.ts";
import { MAX_OPENAPI_SPEC_FILES, MAX_TOTAL_OPENAPI_VIOLATIONS } from "./openapi.ts";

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
  assert.deepEqual(checkOpenApiFile("api/openapi.json", nonEmptyDag, CONFIG), []);

  const emptyDag = makeDiamondDagSpec(40, {});
  const emptyHits = checkOpenApiFile("api/openapi.json", emptyDag, CONFIG);
  assert.equal(emptyHits.length, 1);
  assert.equal(emptyHits[0]?.rule, "openapi-empty-request-body");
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

test("checkOpenApiFile rejects boolean requestBody schemas in OpenAPI 3.0.x", () => {
  const spec = JSON.stringify({
    openapi: "3.0.3",
    components: { schemas: { NeverPayload: false } },
    paths: {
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
      "/api/v1/inline-false": {
        post: {
          requestBody: { content: { "application/json": { schema: false } } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/inline-true": {
        post: {
          requestBody: { content: { "application/json": { schema: true } } },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });
  const hits = checkOpenApiFile("api/openapi.json", spec, CONFIG);
  assert.equal(hits.length, 3);
  assert.deepEqual(
    hits.map((hit) => `${hit.rule}: ${hit.message}`),
    [
      "openapi-parse: Malformed requestBody schema in POST /api/v1/inline-false.",
      "openapi-parse: Malformed requestBody schema in POST /api/v1/inline-true.",
      'openapi-unresolved-ref: Unresolved schema $ref "#/components/schemas/NeverPayload" in POST /api/v1/ref-false.',
    ],
  );
});

test("checkOpenApiFile bounds route segments, diagnostics, and total operations", () => {
  const build32Spec = (route: string, count: number): string => {
    const additionalOperations: Record<string, unknown> = {};
    for (let i = 0; i < count; i += 1) {
      additionalOperations[`OP${i}`] = { responses: { "200": { description: "ok" } } };
    }
    return JSON.stringify({ openapi: "3.2.0", paths: { [route]: { additionalOperations } } });
  };

  const hugeRoute = `/api/v1/${Array.from({ length: 400 }, () => "create").join("/")}`;
  const hugeHits = checkOpenApiFile("api/openapi.json", build32Spec(hugeRoute, 400), CONFIG);
  assert.equal(hugeHits.length, 1);
  assert.equal(hugeHits[0]?.rule, "openapi-parse");
  assert.match(hugeHits[0]?.message ?? "", /route length budget exceeded/);

  const segRoute = `/api/v1/${Array.from({ length: 70 }, () => "a").join("/")}`;
  const segHits = checkOpenApiFile("api/openapi.json", build32Spec(segRoute, 1), CONFIG);
  assert.equal(segHits.length, 1);
  assert.equal(segHits[0]?.rule, "openapi-parse");
  assert.match(segHits[0]?.message ?? "", /route segment budget exceeded/);

  const ampRoute = `/api/v1/${Array.from({ length: 50 }, () => "create").join("/")}`;
  const ampHits = checkOpenApiFile("api/openapi.json", build32Spec(ampRoute, 20), CONFIG);
  assert.equal(ampHits.length, 1);
  assert.equal(ampHits[0]?.rule, "openapi-parse");
  assert.match(ampHits[0]?.message ?? "", /diagnostic budget exceeded/);

  const opHits = checkOpenApiFile(
    "api/openapi.json",
    build32Spec("/api/v1/items", MAX_FILE_OPERATIONS + 5),
    CONFIG,
  );
  assert.equal(opHits.length, 1);
  assert.equal(opHits[0]?.rule, "openapi-parse");
  assert.match(opHits[0]?.message ?? "", /operation budget exceeded/);

  const makeParams = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `${prefix}-${i}`, in: "query" }));
  const paramSpec = JSON.stringify({
    openapi: "3.1.0",
    paths: {
      "/api/v1/items": {
        parameters: makeParams("p", 80),
        get: { parameters: makeParams("o", 80), responses: { "200": { description: "ok" } } },
      },
    },
  });
  const paramHits = checkOpenApiFile("api/openapi.json", paramSpec, CONFIG);
  assert.equal(paramHits.length, 1);
  assert.equal(paramHits[0]?.rule, "openapi-parse");
  assert.match(paramHits[0]?.message ?? "", /parameter budget exceeded/);

  const makeInvalidRoutes = (tag: string, count: number): string => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < count; i += 1) {
      paths[`/outside/${tag}-${i}`] = { get: { responses: { "200": { description: "ok" } } } };
    }
    return JSON.stringify({ openapi: "3.1.0", paths });
  };
  const multiHits = checkOpenApiGuardrails(
    [
      { path: "api/openapi-a.json", content: makeInvalidRoutes("a", 130) },
      { path: "api/openapi-b.json", content: makeInvalidRoutes("b", 130) },
    ],
    CONFIG,
  );
  assert.equal(multiHits.length, 260);

  const tooManyFiles = Array.from({ length: MAX_OPENAPI_SPEC_FILES + 1 }, (_, i) => ({
    path: `api/openapi-${i}.json`,
    content: makeInvalidRoutes(`f${i}`, 1),
  }));
  const fileCapHits = checkOpenApiGuardrails(tooManyFiles, CONFIG);
  assert.equal(fileCapHits.length, 1);
  assert.equal(fileCapHits[0]?.rule, "openapi-parse");
  assert.match(fileCapHits[0]?.message ?? "", /spec file budget exceeded/);

  const manyViolationsFiles = Array.from({ length: 6 }, (_, i) => ({
    path: `api/openapi-big-${i}.json`,
    content: makeInvalidRoutes(`b${i}`, 200),
  }));
  const totalCapHits = checkOpenApiGuardrails(manyViolationsFiles, CONFIG);
  assert.equal(totalCapHits.length, MAX_TOTAL_OPENAPI_VIOLATIONS + 1);
  const truncHits = totalCapHits.filter((hit) => hit.rule === "openapi-parse");
  assert.equal(truncHits.length, 1);
  assert.match(truncHits[0]?.message ?? "", /aggregate diagnostic budget exceeded/);
});
