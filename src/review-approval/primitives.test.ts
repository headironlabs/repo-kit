import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import * as primitives from "./primitives.ts";

const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const RELATIVE_SPECIFIER_PATTERN = /(?:import|export)\s+[\s\S]*?\s+from\s+["'](\.[^"']+)["']/g;
const FORBIDDEN_MODULES = [
  "executor-",
  "workflow-runner",
  "pull-request-evaluator",
  "eligibility",
  "approve-pr",
];

function collectTransitiveLocalImports(entryPath: string): string[] {
  const visited = new Set<string>();
  const queue = [resolve(entryPath)];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const source = readFileSync(current, "utf8");
    for (const match of source.matchAll(RELATIVE_SPECIFIER_PATTERN)) {
      const target = resolve(dirname(current), match[1]!);
      if (!visited.has(target)) queue.push(target);
    }
  }
  return [...visited].sort();
}

describe("review-approval primitives barrel", () => {
  it("re-exports pure protocol helpers without executor or runner modules", () => {
    for (const exportName of [
      "createAppJwt",
      "mintInstallationToken",
      "readAppInstallation",
      "githubJson",
      "githubGraphql",
      "fetchBranchPolicy",
      "redactSecrets",
      "toSafeErrorMessage",
      "evaluateReviewThreadDispositions",
      "parseCodexReviewState",
      "evaluateCodexReviewEvidence",
      "isCleanCubicReviewBody",
      "evaluateCubicReviewEvidence",
      "evaluateAcceptedProviders",
      "evaluateRequiredChecks",
      "verifyCubicReviewPublication",
      "fetchProviderEvidence",
    ]) {
      assert.equal(
        typeof (primitives as Record<string, unknown>)[exportName],
        "function",
        `Expected primitives export "${exportName}" to be a function`,
      );
    }

    const reachable = collectTransitiveLocalImports(resolve(MODULE_DIRECTORY, "primitives.ts"));
    assert.ok(
      reachable.length >= 10,
      "Expected primitives transitive graph to cover protocol files",
    );
    for (const filePath of reachable) {
      for (const forbidden of FORBIDDEN_MODULES) {
        assert.ok(
          !filePath.includes(forbidden),
          `primitives barrel must not transitively import "${forbidden}" (found ${filePath})`,
        );
      }
    }
  });
});
