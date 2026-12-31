import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as executorFreeze from "./index.ts";

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const ALLOWED_DIRECT_EXPORTS = new Set([
  "./cli.ts",
  "./policy.ts",
  "./workflow-secrets.ts",
  "./workflow.ts",
]);
const EXPECTED_EXPORT_KEYS = [
  "DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS",
  "DEFAULT_FROZEN_PACKAGE_JSON_FIELDS",
  "TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS",
  "evaluateExecutorChanges",
  "evaluatePackageJsonPolicy",
  "evaluateWorkflowSecurityPolicy",
  "isFrozenExecutorPath",
  "runCheckExecutorFreezeCli",
  "validateExecutorFreeze",
  "validateWorkflowPrivilegedSecrets",
];
const FORBIDDEN_TRANSITIVE_SEGMENTS = [
  "review-approval",
  "simulator",
  "workflow-runner",
  "pull-request-evaluator",
  "eligibility",
  "approve-pr",
  "approval-intent",
  "credentials",
  "github-client",
  "github-snapshot",
  "provider-",
  "thread-policy",
  "review-publication",
  "ci-verification",
  "secret-redaction",
];

function collectRelativeSpecifiers(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const info = ts.preProcessFile(source, true, true);
  return info.importedFiles
    .map((entry) => entry.fileName)
    .filter((specifier) => specifier.startsWith("."));
}

function collectTransitiveLocalImports(entryPath: string): string[] {
  const visited = new Set<string>();
  const queue = [resolve(entryPath)];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const specifier of collectRelativeSpecifiers(current)) {
      const target = resolve(dirname(current), specifier);
      if (existsSync(target) && !visited.has(target)) queue.push(target);
    }
  }
  return [...visited].sort();
}

describe("executor-freeze barrel", () => {
  it("re-exports only the intentional high-level public API", () => {
    assert.deepEqual(Object.keys(executorFreeze).sort(), EXPECTED_EXPORT_KEYS);
    for (const exportName of [
      "isFrozenExecutorPath",
      "evaluateExecutorChanges",
      "evaluatePackageJsonPolicy",
      "validateExecutorFreeze",
      "validateWorkflowPrivilegedSecrets",
      "evaluateWorkflowSecurityPolicy",
      "runCheckExecutorFreezeCli",
    ]) {
      assert.equal(
        typeof (executorFreeze as Record<string, unknown>)[exportName],
        "function",
        `Expected executor-freeze export "${exportName}" to be a function`,
      );
    }
    assert.ok(Array.isArray(executorFreeze.DEFAULT_FROZEN_PACKAGE_JSON_FIELDS));
    assert.ok(Array.isArray(executorFreeze.DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS));
    assert.ok(executorFreeze.TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS instanceof Set);
  });

  it("restricts direct exports and keeps the directory independent of review-approval", () => {
    const entryPath = resolve(MODULE_DIRECTORY, "index.ts");
    const directSpecifiers = collectRelativeSpecifiers(entryPath);
    assert.deepEqual(new Set(directSpecifiers), ALLOWED_DIRECT_EXPORTS);

    for (const fileName of readdirSync(MODULE_DIRECTORY)) {
      if (!fileName.endsWith(".ts")) continue;
      const specifiers = collectRelativeSpecifiers(join(MODULE_DIRECTORY, fileName));
      for (const specifier of specifiers) {
        assert.ok(
          !(specifier.startsWith("..") && specifier.includes("review-approval")),
          `executor-freeze file "${fileName}" must not import "${specifier}"`,
        );
      }
    }

    const reachable = collectTransitiveLocalImports(entryPath);
    assert.ok(reachable.length >= 5, "Expected executor-freeze transitive graph to be populated");
    for (const filePath of reachable) {
      const displayPath = relative(resolve(MODULE_DIRECTORY, ".."), filePath).toLowerCase();
      for (const forbidden of FORBIDDEN_TRANSITIVE_SEGMENTS) {
        assert.ok(
          !displayPath.includes(forbidden),
          `executor-freeze must not transitively import "${forbidden}" (found ${displayPath})`,
        );
      }
    }
  });
});
