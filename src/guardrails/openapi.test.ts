import assert from "node:assert/strict";
import test from "node:test";
import { defineRepoKitConfig, type GuardrailOpenApiConfig } from "../config.ts";
import { checkOpenApiFile, checkOpenApiGuardrails, evaluateCoreGuardrails } from "./index.ts";
import {
  MAX_FILE_OPERATIONS,
  MAX_OPENAPI_SPEC_BYTES,
  MAX_OPENAPI_SPEC_FILES,
  MAX_TOTAL_OPENAPI_VIOLATIONS,
} from "./openapi.ts";

const BANNED = ["ad" + "min", "au" + "th", "d" + "b"] as const;
const DEFAULT_OPENAPI_CONFIG: GuardrailOpenApiConfig = {
  specGlobs: ["api/openapi*.{json,yaml,yml}"],
  requiredPathPrefixes: ["/api/v1"],
  sameOriginDownloadPathPatterns: ["**/payroll-csv", "/api/v1/workspaces/{id}/csv"],
};

test("checkOpenApiGuardrails accepts valid RESTful OpenAPI 3.1 spec with $ref unescaping and overrides", () => {
  const validSpec = {
    openapi: "3.1.0",
    components: {
      parameters: {
        ItemId: { name: "item-id", in: "path", required: true },
        Nested: {
          list: [{ name: "sort-order", in: "query", deprecated: false }],
        },
        DeprecatedAtPath: { name: "limit", in: "query", deprecated: true },
      },
      responses: {
        IconOk: {
          description: "ok",
          content: { "image/webp; charset=utf-8": { schema: { type: "string" } } },
        },
        InvalidOrigin: { description: "Forbidden: invalid_origin" },
      },
      requestBodies: {
        CreateItem: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: { name: { type: "string" } },
              },
            },
          },
        },
      },
      schemas: {
        "tilde~slash/Name": {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
      },
      pathItems: {
        SharedItem: {
          parameters: [
            { $ref: "#/components/parameters/ItemId" },
            { $ref: "#/components/parameters/DeprecatedAtPath" },
          ],
          get: {
            parameters: [{ name: "limit", in: "query", deprecated: false }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    },
    paths: {
      "/api/v1/items/{item-id}": { $ref: "#/components/pathItems/SharedItem" },
      "/api/v1/records": {
        post: {
          parameters: [{ $ref: "#/components/parameters/Nested/list/0" }],
          requestBody: { $ref: "#/components/requestBodies/CreateItem" },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/icons/{item-id}.webp": {
        get: {
          parameters: [{ $ref: "#/components/parameters/ItemId" }],
          responses: { "200": { $ref: "#/components/responses/IconOk" } },
        },
      },
      "/api/v1/workspaces/{id}/csv": {
        get: {
          parameters: [{ name: "id", in: "path", required: true }],
          responses: {
            "200": { description: "ok" },
            "403": { $ref: "#/components/responses/InvalidOrigin" },
          },
        },
      },
      "/api/v1/reports/payroll-csv": {
        get: {
          responses: {
            "200": { description: "ok" },
            "403": { $ref: "#/components/responses/InvalidOrigin" },
          },
        },
      },
      "/api/v1/feeds/{feed-token}.ics": {
        get: {
          parameters: [{ name: "feed-token", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "text/calendar": {} } } },
        },
      },
      "/api/v1/escaped": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/tilde~0slash~1Name" },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  assert.deepEqual(
    checkOpenApiGuardrails(
      [{ path: "api/openapi-a.json", content: JSON.stringify(validSpec, null, 2) }],
      { ...DEFAULT_OPENAPI_CONFIG, specGlobs: ["api/openapi-[ab].json"] },
    ),
    [],
  );
  assert.deepEqual(
    checkOpenApiGuardrails(
      [{ path: ".github/openapi-a.json", content: JSON.stringify(validSpec) }],
      { ...DEFAULT_OPENAPI_CONFIG, specGlobs: ["**/*.json"] },
    ).map((h) => h.rule),
    ["openapi-missing-spec"],
  );
});

test("checkOpenApiGuardrails enforces route, parameter, method, extension, and version rules", () => {
  const badSpec = {
    openapi: "3.00.0",
    paths: {
      "/outside": { get: { responses: { "200": { description: "ok" } } } },
      "/api/v1/": { get: { responses: { "200": { description: "ok" } } } },
      "/api/v1/BadCase/{bad_id}/custom-verb": {
        post: {
          parameters: [{ name: "badParam", in: "query" }],
          requestBody: { content: {} },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/icons/{id}.webp": {
        get: {
          parameters: [{ name: "id", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "application/json": {} } } },
        },
      },
      "/api/v1/bad-download": {
        get: {
          parameters: [{ name: "Expected-User-Id", in: "header" }],
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/bad-body": {
        get: {
          requestBody: { content: { "application/json": {} } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/bad-delete": {
        delete: {
          parameters: [{ name: "force", in: "query" }],
          requestBody: { content: { "application/json": { schema: { type: "object" } } } },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/broken-ref": {
        $ref: 123,
      },
      "/api/v1/extra-key": {
        additionalOperations: { SEARCH: { responses: { "200": { description: "ok" } } } },
      },
      "/api/v1/deprecated": {
        post: { deprecated: true, responses: { "200": { description: "ok" } } },
      },
      "/api/v1/bad-param-ref": {
        get: {
          parameters: [
            { $ref: "#/components/parameters/Missing" },
            { $ref: "#/components/parameters/Bad~2Escape" },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/missing-path-param/{item-id}": {
        get: { responses: { "200": { description: "ok" } } },
      },
    },
  };
  const violations = checkOpenApiFile("api/openapi.json", JSON.stringify(badSpec, null, 2), {
    ...DEFAULT_OPENAPI_CONFIG,
    extraBannedActionSegments: ["custom-verb"],
  });
  const rules = new Set(violations.map((item) => item.rule));
  for (const expected of [
    "openapi-parse",
    "openapi-path-prefix",
    "openapi-path-segment",
    "openapi-leaf-extension",
    "openapi-path-parameter",
    "openapi-query-case",
    "openapi-method-hygiene",
    "openapi-empty-request-body",
    "openapi-unresolved-ref",
    "openapi-deprecated",
    "openapi-action-segment",
    "openapi-same-origin-download",
  ]) {
    assert.ok(rules.has(expected), `expected rule ${expected} in ${[...rules].join(", ")}`);
  }
  assert.ok(
    violations.some((item) =>
      item.message.includes('Unknown path item key "additionalOperations"'),
    ),
  );
  const spec300Bad = JSON.stringify({
    openapi: "3.00.0",
    paths: {
      "/api/v1/items": {
        additionalOperations: { SEARCH: { responses: { "200": { description: "ok" } } } },
      },
    },
  });
  assert.deepEqual(
    checkOpenApiFile("api/openapi.json", spec300Bad, DEFAULT_OPENAPI_CONFIG).map((h) => ({
      rule: h.rule,
      msg: h.message.includes('Unknown path item key "additionalOperations"'),
    })),
    [{ rule: "openapi-parse", msg: true }],
  );
  const spec31Sibling403 = JSON.stringify({
    openapi: "3.1.0",
    components: { responses: { InvalidOrigin: { description: "invalid_origin" } } },
    paths: {
      "/api/v1/reports/payroll-csv": {
        get: {
          responses: {
            "200": { description: "ok" },
            "403": {
              $ref: "#/components/responses/InvalidOrigin",
              description: "Forbidden without origin marker",
            },
          },
        },
      },
    },
  });
  assert.deepEqual(
    checkOpenApiFile("api/openapi.json", spec31Sibling403, DEFAULT_OPENAPI_CONFIG).map(
      (h) => h.rule,
    ),
    ["openapi-same-origin-download"],
  );
  const spec32 = JSON.stringify({
    openapi: "3.2.0",
    paths: {
      "/api/v1/items": {
        additionalOperations: { SEARCH: { responses: { "200": { description: "ok" } } } },
      },
    },
  });
  assert.deepEqual(checkOpenApiFile("api/openapi.json", spec32, DEFAULT_OPENAPI_CONFIG), []);
});

test("checkOpenApiFile reports exact YAML lines and applies longest-prefix frozenCompatExemptions", () => {
  const yaml = [
    "openapi: 3.1.0",
    "paths:",
    "  /outside:",
    "    get:",
    "      responses: { '200': { description: ok } }",
    "  /api/v1/items/publish:",
    "    post:",
    "      responses: { '200': { description: ok } }",
    "  /api/v1/typo:",
    "    gett:",
    "      responses: { '200': { description: ok } }",
  ].join("\n");
  assert.deepEqual(
    checkOpenApiFile("api/openapi.yaml", yaml, DEFAULT_OPENAPI_CONFIG).map((h) => ({
      rule: h.rule,
      line: h.line,
    })),
    [
      { rule: "openapi-path-prefix", line: 3 },
      { rule: "openapi-action-segment", line: 7 },
      { rule: "openapi-parse", line: 10 },
    ],
  );
  const config = defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1,
      organizationId: 2,
      operatorActorIds: [3],
    },
    guardrails: {
      limits: { mode: "zero-debt" },
      naming: { bannedTokens: BANNED },
      openapi: {
        ...DEFAULT_OPENAPI_CONFIG,
        allowedLeafExtensions: [],
        frozenCompatExemptions: { pathPrefixes: ["/api/v0"], deprecatedOperationIds: ["oldOp"] },
      },
    },
  });
  const spec = JSON.stringify({
    openapi: "3.1.0",
    paths: {
      "/api/v0/items/publish": {
        get: { deprecated: true, responses: { "200": { description: "ok" } } },
      },
      "/api/v1/items/{id}.webp": {
        get: {
          deprecated: true,
          operationId: "oldOp",
          parameters: [{ name: "id", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "image/webp": {} } } },
        },
      },
    },
  });
  const hits = evaluateCoreGuardrails(
    {
      repoRoot: "/virtual",
      rawFiles: [],
      textFiles: [{ path: "api/openapi.json", content: spec }],
    },
    config,
  );
  assert.deepEqual(
    hits.map((h) => h.rule),
    ["openapi-leaf-extension", "openapi-path-parameter", "openapi-path-segment"],
  );
});

test("checkOpenApiFile enforces spec byte, route, operation, parameter, and aggregate budgets", () => {
  const build32 = (route: string, count: number): string => {
    const additionalOperations: Record<string, unknown> = {};
    for (let i = 0; i < count; i += 1) {
      additionalOperations[`OP${i}`] = { responses: { "200": { description: "ok" } } };
    }
    return JSON.stringify({ openapi: "3.2.0", paths: { [route]: { additionalOperations } } });
  };

  assert.match(
    checkOpenApiFile(
      "api/big.json",
      " ".repeat(MAX_OPENAPI_SPEC_BYTES + 1),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /spec size exceeds maximum/,
  );
  assert.match(
    checkOpenApiFile(
      "api/openapi.json",
      build32(`/api/v1/${Array.from({ length: 400 }, () => "create").join("/")}`, 400),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /route length budget exceeded/,
  );
  assert.match(
    checkOpenApiFile(
      "api/openapi.json",
      build32(`/api/v1/${Array.from({ length: 70 }, () => "a").join("/")}`, 1),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /route segment budget exceeded/,
  );
  assert.match(
    checkOpenApiFile(
      "api/openapi.json",
      build32("/api/v1/items", MAX_FILE_OPERATIONS + 5),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /operation budget exceeded/,
  );
  const makeParams = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `${prefix}-${i}`, in: "query" }));
  assert.match(
    checkOpenApiFile(
      "api/openapi.json",
      JSON.stringify({
        openapi: "3.1.0",
        paths: {
          "/api/v1/items": {
            parameters: makeParams("p", 80),
            get: { parameters: makeParams("o", 80), responses: { "200": { description: "ok" } } },
          },
        },
      }),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /parameter budget exceeded/,
  );
  const makeInvalidRoutes = (tag: string, count: number): string => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < count; i += 1) {
      paths[`/outside/${tag}-${i}`] = { get: { responses: { "200": { description: "ok" } } } };
    }
    return JSON.stringify({ openapi: "3.1.0", paths });
  };
  assert.equal(
    checkOpenApiGuardrails(
      [
        { path: "api/openapi-a.json", content: makeInvalidRoutes("a", 130) },
        { path: "api/openapi-b.json", content: makeInvalidRoutes("b", 130) },
      ],
      DEFAULT_OPENAPI_CONFIG,
    ).length,
    260,
  );
  assert.match(
    checkOpenApiGuardrails(
      Array.from({ length: MAX_OPENAPI_SPEC_FILES + 1 }, (_, i) => ({
        path: `api/openapi-${i}.json`,
        content: makeInvalidRoutes(`f${i}`, 1),
      })),
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.message ?? "",
    /spec file budget exceeded/,
  );
  const totalCapHits = checkOpenApiGuardrails(
    Array.from({ length: 6 }, (_, i) => ({
      path: `api/openapi-big-${i}.json`,
      content: makeInvalidRoutes(`b${i}`, 200),
    })),
    DEFAULT_OPENAPI_CONFIG,
  );
  assert.equal(totalCapHits.length, MAX_TOTAL_OPENAPI_VIOLATIONS + 1);
  assert.equal(totalCapHits.filter((h) => h.rule === "openapi-parse").length, 1);
  assert.throws(
    () =>
      checkOpenApiGuardrails([], {
        ...DEFAULT_OPENAPI_CONFIG,
        specGlobs: Array.from({ length: 65 }, (_, i) => `api/spec-${i}.json`),
      }),
    /exceeds max count 64/,
  );
});
