import assert from "node:assert/strict";
import test from "node:test";
import { defineRepoKitConfig } from "./config.ts";

const BASE_IDENTITY = {
  repository: "acme/ledger" as const,
  repositoryId: 10,
  organizationId: 20,
  operatorActorIds: [30],
};

test("defineRepoKitConfig validates guardrails.binaryAssetPaths", () => {
  const valid = defineRepoKitConfig({
    identity: BASE_IDENTITY,
    guardrails: {
      limits: { mode: "zero-debt" },
      binaryAssetPaths: ["assets/logo.png", "fonts/brand.otf"],
    },
  });
  assert.deepEqual(valid.guardrails.binaryAssetPaths, ["assets/logo.png", "fonts/brand.otf"]);

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          binaryAssetPaths: ["../outside.bin"],
        },
      }),
    /binaryAssetPaths/,
  );

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          binaryAssetPaths: ["assets/Logo.png", "assets/logo.png"],
        },
      }),
    /duplicate guardrails\.binaryAssetPaths/,
  );
});

test("defineRepoKitConfig accepts explicit empty runtimeGrantees array and rejects invalid shapes", () => {
  const dynamic = defineRepoKitConfig({
    identity: BASE_IDENTITY,
    guardrails: {
      limits: { mode: "zero-debt" },
      sql: { allowedSchemas: ["ledger"], runtimeGrantees: [] },
    },
  });
  assert.deepEqual(dynamic.guardrails.sql?.runtimeGrantees, []);

  const staticConfig = defineRepoKitConfig({
    identity: BASE_IDENTITY,
    guardrails: {
      limits: { mode: "zero-debt" },
      sql: { allowedSchemas: ["ledger"], runtimeGrantees: ["ledger_app"] },
    },
  });
  assert.deepEqual(staticConfig.guardrails.sql?.runtimeGrantees, ["ledger_app"]);

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          sql: { allowedSchemas: ["ledger"], runtimeGrantees: [""] },
        },
      }),
    /runtimeGrantees/,
  );

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          sql: {
            allowedSchemas: ["ledger"],
            runtimeGrantees: "ledger_app" as unknown as readonly string[],
          },
        },
      }),
    /runtimeGrantees must be an array/,
  );
});

test("defineRepoKitConfig validates and normalizes scanRoots and excludePaths", () => {
  const valid = defineRepoKitConfig({
    identity: BASE_IDENTITY,
    guardrails: {
      limits: { mode: "zero-debt" },
      scanRoots: ["src/", "packages/core"],
      excludePaths: ["fixture/", "docs/archive"],
    },
  });
  assert.deepEqual(valid.guardrails.scanRoots, ["src", "packages/core"]);
  assert.deepEqual(valid.guardrails.excludePaths, ["fixture", "docs/archive"]);

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: { limits: { mode: "zero-debt" }, scanRoots: [] },
      }),
    /scanRoots must be a non-empty array/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: { limits: { mode: "zero-debt" }, scanRoots: ["../outside"] },
      }),
    /scanRoots/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: { limits: { mode: "zero-debt" }, excludePaths: ["/abs/path"] },
      }),
    /excludePaths/,
  );
  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: { limits: { mode: "zero-debt" }, excludePaths: ["dup", "dup/"] },
      }),
    /duplicate guardrails\.excludePaths/,
  );
});
