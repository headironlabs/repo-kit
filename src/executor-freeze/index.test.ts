import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as executorFreeze from "./index.ts";

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const ALLOWED_DIRECT_EXPORTS = new Set([
  "../review-approval/check-executor-freeze-cli.ts",
  "../review-approval/executor-policy.ts",
  "../review-approval/executor-validator.ts",
  "../review-approval/executor-workflow-secrets.ts",
  "../review-approval/executor-workflow.ts",
]);
const FORBIDDEN_TRANSITIVE_SEGMENTS = [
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
  it("re-exports policy, validator, workflow, secret, and CLI modules", () => {
    for (const exportName of [
      "isFrozenExecutorPath",
      "evaluateExecutorChanges",
      "evaluatePackageJsonPolicy",
      "parseStrictJsonObject",
      "checkTransitiveClosure",
      "collectFrozenClosureRoots",
      "deriveExecutorFreezePaths",
      "extractModuleSpecifiers",
      "checkWorkflowFiles",
      "parseStrictYamlObject",
      "validateExecutorFreeze",
      "extractWorkflowTriggers",
      "findUntrustedWorkflowTriggers",
      "validateWorkflowPrivilegedSecrets",
      "isConfiguredNonPullRequestWorkflow",
      "evaluateWorkflowSecurityPolicy",
      "validateConfiguredWorkflowInventory",
      "runCheckExecutorFreezeCli",
    ]) {
      assert.equal(
        typeof (executorFreeze as Record<string, unknown>)[exportName],
        "function",
        `Expected executor-freeze export "${exportName}" to be a function`,
      );
    }
    assert.ok(executorFreeze.TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS instanceof Set);
    assert.ok(executorFreeze.DANGEROUS_WORKFLOW_ENV_KEYS instanceof Set);
  });

  it("restricts direct exports and excludes simulator and review-approval protocol modules", () => {
    const entryPath = resolve(MODULE_DIRECTORY, "index.ts");
    const directSpecifiers = collectRelativeSpecifiers(entryPath);
    assert.deepEqual(new Set(directSpecifiers), ALLOWED_DIRECT_EXPORTS);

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
