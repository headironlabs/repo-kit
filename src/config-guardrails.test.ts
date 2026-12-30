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

test("defineRepoKitConfig allows empty runtimeGrantees only with allowDynamicRuntimeGrants", () => {
  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          sql: { allowedSchemas: ["ledger"] },
        },
      }),
    /runtimeGrantees must be a non-empty array/,
  );

  const dynamicOnly = defineRepoKitConfig({
    identity: BASE_IDENTITY,
    guardrails: {
      limits: { mode: "zero-debt" },
      sql: { allowedSchemas: ["ledger"], allowDynamicRuntimeGrants: true },
    },
  });
  assert.equal(dynamicOnly.guardrails.sql?.allowDynamicRuntimeGrants, true);
  assert.equal(dynamicOnly.guardrails.sql?.runtimeGrantees, undefined);

  assert.throws(
    () =>
      defineRepoKitConfig({
        identity: BASE_IDENTITY,
        guardrails: {
          limits: { mode: "zero-debt" },
          sql: {
            allowedSchemas: ["ledger"],
            allowDynamicRuntimeGrants: "yes" as unknown as boolean,
          },
        },
      }),
    /allowDynamicRuntimeGrants must be a boolean/,
  );
});
