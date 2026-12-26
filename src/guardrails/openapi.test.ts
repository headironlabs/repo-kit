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

test("checkOpenApiGuardrails accepts valid RESTful OpenAPI 3.1 spec with $ref unescaping and overrides", () => {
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
        CreatePeriodInput: { type: "object", properties: { label: { type: "string" } } },
      },
      responses: {
        Forbidden: { description: "permission_denied, invalid_origin" },
      },
      pathItems: {
        PeriodCollection: {
          parameters: [{ $ref: "#/components/parameters/Workspace~1Id~0Key" }],
          get: {
            parameters: [{ name: "member-id", in: "query", schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
          post: {
            parameters: [{ $ref: "#/components/parameters/Workspace~1Id~0Key" }],
            requestBody: {
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/CreatePeriodInput" } },
              },
            },
            responses: { "201": { description: "created" } },
          },
        },
      },
    },
    paths: {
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

test("checkOpenApiGuardrails enforces all failure rules and reports multi-line positions", () => {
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
        AllEmpty: { allOf: [{ description: "a" }, { type: "object" }] },
        UnionWithEmpty: {
          oneOf: [{ type: "object", properties: { name: { type: "string" } } }, {}],
        },
        CycleA: { $ref: "#/components/schemas/CycleB" },
        CycleB: { $ref: "#/components/schemas/CycleA" },
      },
    },
    paths: {
      "/other/items": { get: { responses: { "200": { description: "ok" } } } },
      "/api/v1/badCase/{bad_id}/publish": {
        gett: { responses: { "200": { description: "ok" } } },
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
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/DescOnly" } },
            },
          },
          responses: { "200": { description: "ok" } },
        },
        put: {
          requestBody: {
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/AllEmpty" } },
            },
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
  assert.ok(violations.some((item) => item.rule === "openapi-action-segment" && item.line > 1));
  assert.ok(violations.some((item) => item.rule === "openapi-empty-request-body" && item.line > 1));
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
  const spec = {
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
  const violations = evaluateCoreGuardrails(
    {
      repoRoot: "/virtual",
      rawFiles: [],
      textFiles: [{ path: "api/openapi.json", content: JSON.stringify(spec, null, 2) }],
    },
    config,
  );
  // /api/v1 beats shorter /api exemption, while /api/v0 stays frozen; operationId/schema exemptions apply.
  const active = {
    openapi: "3.1.0",
    paths: {
      "/api/v1/items/publish": {
        post: {
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  assert.equal(violations.length, 0);
  const v1Hits = evaluateCoreGuardrails(
    {
      repoRoot: "/virtual",
      rawFiles: [],
      textFiles: [{ path: "api/openapi.json", content: JSON.stringify(active, null, 2) }],
    },
    config,
  );
  assert.equal(v1Hits.length, 1);
  assert.equal(v1Hits[0]?.rule, "openapi-action-segment");
  assert.ok((v1Hits[0]?.line ?? 0) > 1);
});
