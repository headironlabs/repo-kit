import assert from "node:assert/strict";
import test from "node:test";
import { defineRepoKitConfig, type GuardrailOpenApiConfig } from "../config.ts";
import { checkOpenApiFile, checkOpenApiGuardrails, evaluateCoreGuardrails } from "./index.ts";

const BANNED = ["ad" + "min", "au" + "th", "d" + "b"] as const;

const DEFAULT_OPENAPI_CONFIG: GuardrailOpenApiConfig = {
  specGlobs: ["api/openapi*.{json,yaml,yml}"],
  requiredPathPrefixes: ["/api/v1"],
  sameOriginDownloadPathPatterns: ["**/payroll-csv"],
};

test("checkOpenApiGuardrails accepts valid RESTful OpenAPI 3.1 spec with $ref unescaping, nested pointers, and overrides", () => {
  const validSpec = {
    openapi: "3.1.0",
    components: {
      parameters: {
        "Workspace/Id~Key": {
          name: "workspace-id",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
      },
      schemas: {
        Envelope: {
          type: "object",
          properties: {
            payload: { type: "object", properties: { label: { type: "string" } } },
          },
        },
      },
      responses: {
        Forbidden: { description: "permission_denied, invalid_origin" },
      },
      pathItems: {
        PeriodCollection: {
          parameters: [
            { $ref: "#/components/parameters/Workspace~1Id~0Key" },
            { name: "member-id", in: "query", deprecated: true, schema: { type: "string" } },
          ],
          get: {
            parameters: [
              { name: "member-id", in: "query", deprecated: false, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok" } },
          },
          post: {
            parameters: [
              { name: "member-id", in: "query", deprecated: false, schema: { type: "string" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    allOf: [{}, { $ref: "#/components/schemas/Envelope/properties/payload" }],
                  },
                },
              },
            },
            responses: { "201": { description: "created" } },
          },
        },
      },
    },
    paths: {
      "/api/v1": {
        get: { responses: { "200": { description: "ok" } } },
      },
      "/api/v1/workspaces/{workspace-id}/periods": {
        $ref: "#/components/pathItems/PeriodCollection",
      },
      "/api/v1/calendar-feeds/{feed-token}.ics": {
        get: {
          parameters: [
            { name: "feed-token", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "ok", content: { "text/calendar; charset=utf-8": {} } },
          },
        },
      },
      "/api/v1/avatars/{avatar-id}.webp": {
        get: {
          parameters: [
            { name: "avatar-id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { description: "ok", content: { "image/webp": {} } } },
        },
      },
      "/api/v1/workspaces/{workspace-id}/payroll-csv": {
        get: {
          parameters: [
            { $ref: "#/components/parameters/Workspace~1Id~0Key" },
            { name: "Expected-User-Id", in: "header", schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "csv" },
            "403": { $ref: "#/components/responses/Forbidden" },
          },
        },
      },
    },
  };
  assert.deepEqual(
    checkOpenApiGuardrails(
      [{ path: "api/openapi.json", content: JSON.stringify(validSpec) }],
      DEFAULT_OPENAPI_CONFIG,
    ),
    [],
  );
});

test("checkOpenApiGuardrails enforces all failure rules, version gates, and schema emptiness", () => {
  assert.equal(checkOpenApiGuardrails([], DEFAULT_OPENAPI_CONFIG)[0]?.rule, "openapi-missing-spec");
  assert.equal(
    checkOpenApiFile("api/openapi.yaml", "openapi: 2.0.0\npaths: {}\n", DEFAULT_OPENAPI_CONFIG)[0]
      ?.rule,
    "openapi-parse",
  );
  assert.equal(
    checkOpenApiFile(
      "api/openapi.yaml",
      "openapi: 3.1.0\npaths:\n  x-meta: true\n",
      DEFAULT_OPENAPI_CONFIG,
    )[0]?.rule,
    "openapi-parse",
  );
  const badSpec = {
    openapi: "3.1.0",
    components: {
      schemas: {
        EmptyInput: { type: "object", properties: {} },
        DescOnly: { description: "only metadata" },
        DefaultOnly: { default: {} },
        NullableObject: { type: ["object", "null"], properties: {} },
        AllEmpty: { allOf: [{ description: "a" }, { type: "object" }] },
        UnionWithEmpty: {
          oneOf: [
            { type: "object", required: ["name"], properties: { name: { type: "string" } } },
            {},
          ],
        },
        CycleA: { $ref: "#/components/schemas/CycleB" },
        CycleB: { $ref: "#/components/schemas/CycleA" },
      },
    },
    paths: {
      "/other/items": { get: { responses: { "200": { description: "ok" } } } },
      "/api/v1/bad-ref": { $ref: 123 },
      "/api/v1/badCase/{bad_id}/publish": {
        additionalOperations: { CUSTOM: { responses: { "200": { description: "ok" } } } },
        get: {
          parameters: [
            { name: "badQuery", in: "query", deprecated: true },
            { name: "Expected-User-Id", in: "header" },
            { name: "expected-user-id", in: "header" },
          ],
          requestBody: { content: { "application/json": { schema: {} } } },
          responses: { "200": { description: "ok" }, "403": { description: "denied" } },
        },
      },
      "/api/v1/files/{id}.exe": {
        post: {
          parameters: [{ name: "id", in: "path", required: false }],
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/EmptyInput" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/custom-verb": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/DescOnly" } } },
          },
          responses: { "200": { description: "ok" } },
        },
        put: {
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/AllEmpty" } } },
          },
          responses: { "200": { description: "ok" } },
        },
        patch: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/UnionWithEmpty" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/nullable-and-default": {
        post: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/DefaultOnly" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
        put: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/NullableObject" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/legacy-items": {
        delete: {
          deprecated: true,
          operationId: "deleteLegacy",
          parameters: [{ name: "force", in: "query" }],
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/CycleA" } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/icons/{id}.webp": {
        get: {
          parameters: [{ name: "id", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "application/json": {} } } },
        },
      },
      "/api/v1/broken": {
        get: {
          parameters: [
            { $ref: "#/components/parameters/MissingParam" },
            { $ref: "#/components/parameters/Bad~2Escape" },
          ],
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/override-fail": {
        parameters: [{ name: "limit", in: "query", deprecated: false }],
        get: {
          parameters: [{ name: "limit", in: "query", deprecated: true }],
          responses: { "200": { description: "ok" } },
        },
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
  assert.ok(violations.some((item) => item.message.includes('"DefaultOnly"')));
  assert.ok(violations.some((item) => item.message.includes('"NullableObject"')));
  assert.ok(violations.some((item) => item.message.includes("must be a string")));
  assert.ok(
    violations.some((item) =>
      item.message.includes('Unknown path item key "additionalOperations"'),
    ),
  );
  assert.ok(violations.some((item) => item.message.includes('Deprecated parameter "query:limit"')));

  const spec32 = {
    openapi: "3.2.0",
    paths: {
      "/api/v1/items": {
        additionalOperations: {
          SEARCH: { responses: { "200": { description: "ok" } } },
        },
      },
    },
  };
  assert.deepEqual(
    checkOpenApiFile("api/openapi.json", JSON.stringify(spec32), DEFAULT_OPENAPI_CONFIG),
    [],
  );
});

test("checkOpenApiFile reports exact 1-based lines across multi-line YAML violations", () => {
  const yaml = [
    "openapi: 3.1.0",
    "paths:",
    "  /outside:",
    "    get:",
    "      responses: { '200': { description: ok } }",
    "  /api/v1/items/publish:",
    "    post:",
    "      requestBody:",
    "        content:",
    "          application/json:",
    "            schema: {}",
    "      responses: { '200': { description: ok } }",
    "  /api/v1/typo:",
    "    gett:",
    "      responses: { '200': { description: ok } }",
  ].join("\n");
  const hits = checkOpenApiFile("api/openapi.yaml", yaml, DEFAULT_OPENAPI_CONFIG);
  assert.deepEqual(
    hits.map((hit) => ({ rule: hit.rule, line: hit.line })),
    [
      { rule: "openapi-path-prefix", line: 3 },
      { rule: "openapi-action-segment", line: 7 },
      { rule: "openapi-empty-request-body", line: 7 },
      { rule: "openapi-parse", line: 14 },
    ],
  );
});

test("frozenCompatExemptions obey longest-prefix precedence through evaluateCoreGuardrails", () => {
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
        frozenCompatExemptions: {
          pathPrefixes: ["/api", "/api/v0"],
          deprecatedOperationIds: ["deleteLegacy"],
          emptyRequestBodySchemas: ["EmptyInput"],
        },
      },
    },
  });
  const frozenSpec = {
    openapi: "3.1.0",
    components: { schemas: { EmptyInput: { type: "object" } } },
    paths: {
      "/api/v0/items/publish": {
        get: { deprecated: true, responses: { "200": { description: "ok" } } },
      },
      "/api/v1/items/publish": {
        post: {
          deprecated: true,
          operationId: "deleteLegacy",
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/EmptyInput" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  assert.deepEqual(
    evaluateCoreGuardrails(
      {
        repoRoot: "/virtual",
        rawFiles: [],
        textFiles: [{ path: "api/openapi.json", content: JSON.stringify(frozenSpec, null, 2) }],
      },
      config,
    ),
    [],
  );
  const activeSpec = {
    openapi: "3.1.0",
    paths: {
      "/api/v1/items/publish": {
        post: { responses: { "200": { description: "ok" } } },
      },
    },
  };
  const v1Hits = evaluateCoreGuardrails(
    {
      repoRoot: "/virtual",
      rawFiles: [],
      textFiles: [{ path: "api/openapi.json", content: JSON.stringify(activeSpec, null, 2) }],
    },
    config,
  );
  assert.deepEqual(
    v1Hits.map((hit) => ({ rule: hit.rule, line: hit.line })),
    [{ rule: "openapi-action-segment", line: 5 }],
  );
});

test("checkOpenApiFile enforces exact oneOf matching, trailing-slash rejection, and string-array config guard", () => {
  const oneOfSpec = {
    openapi: "3.1.0",
    paths: {
      "/api/v1/ambiguous": {
        post: {
          requestBody: {
            content: { "application/json": { schema: { oneOf: [{}, {}] } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/single-empty": {
        post: {
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      required: ["name"],
                      properties: { name: { type: "string" } },
                    },
                    {},
                  ],
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      "/api/v1/": {
        get: { responses: { "200": { description: "ok" } } },
      },
    },
  };
  const hits = checkOpenApiFile(
    "api/openapi.json",
    JSON.stringify(oneOfSpec, null, 2),
    DEFAULT_OPENAPI_CONFIG,
  );
  assert.deepEqual(
    hits.map((hit) => ({ rule: hit.rule, line: hit.line })),
    [
      { rule: "openapi-empty-request-body", line: 26 },
      { rule: "openapi-path-prefix", line: 56 },
      { rule: "openapi-path-segment", line: 56 },
    ],
  );
  const extSpec = JSON.stringify({
    openapi: "3.1.0",
    paths: {
      "/api/v1/feeds/{feed-token}.ics": {
        get: {
          parameters: [{ name: "feed-token", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "text/calendar": {} } } },
        },
      },
      "/api/v1/avatars/{avatar-id}.webp": {
        get: {
          parameters: [{ name: "avatar-id", in: "path", required: true }],
          responses: { "200": { description: "ok", content: { "image/webp": {} } } },
        },
      },
    },
  });
  assert.deepEqual(checkOpenApiFile("api/openapi.json", extSpec, DEFAULT_OPENAPI_CONFIG), []);
  const extHits = checkOpenApiFile("api/openapi.json", extSpec, {
    ...DEFAULT_OPENAPI_CONFIG,
    allowedLeafExtensions: [],
  });
  assert.equal(extHits.filter((hit) => hit.rule === "openapi-leaf-extension").length, 2);
  assert.throws(
    () =>
      checkOpenApiFile("api/openapi.json", JSON.stringify(oneOfSpec), {
        ...DEFAULT_OPENAPI_CONFIG,
        frozenCompatExemptions: { pathPrefixes: "/" as unknown as readonly string[] },
      }),
    TypeError,
  );
});
