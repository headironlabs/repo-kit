import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHubHttpError, fetchBranchPolicy } from "./github-client.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rulesResponse(): Response {
  return jsonResponse([
    { type: "pull_request", parameters: { dismiss_stale_reviews_on_push: true } },
    {
      type: "required_status_checks",
      parameters: {
        required_status_checks: [{ context: "Foundation & Docs", integration_id: 15368 }],
      },
    },
  ]);
}

describe("fetchBranchPolicy classic protection fallback", () => {
  it("returns ruleset policy when /protection returns 403 and branch metadata confirms classic protection is disabled", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/rules/branches/dev")) return rulesResponse();
      if (url.endsWith("/branches/dev/protection")) {
        return jsonResponse({ message: "Resource not accessible by integration" }, 403);
      }
      if (url.endsWith("/branches/dev")) {
        return jsonResponse({ name: "dev", protected: true, protection: { enabled: false } });
      }
      return jsonResponse({ message: "Unexpected URL" }, 500);
    };
    const policy = await fetchBranchPolicy("acme/ledger", "dev", { token: "tok", fetchImpl });
    assert.equal(policy.dismissStaleReviewsOnPush, true);
    assert.deepEqual(policy.requiredChecks, [
      { context: "Foundation & Docs", integrationId: 15368 },
    ]);
  });

  it("fails closed with the original 403 when classic protection is enabled or metadata is absent", async () => {
    for (const branchBody of [
      { name: "dev", protected: true, protection: { enabled: true } },
      { name: "dev", protected: true },
    ]) {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/rules/branches/dev")) return rulesResponse();
        if (url.endsWith("/branches/dev/protection")) {
          return jsonResponse({ message: "Resource not accessible by integration" }, 403);
        }
        return jsonResponse(branchBody);
      };
      await assert.rejects(
        () => fetchBranchPolicy("acme/ledger", "dev", { token: "tok", fetchImpl }),
        (error: unknown) => error instanceof GitHubHttpError && error.status === 403,
      );
    }

    const failingSummaryFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/rules/branches/dev")) return rulesResponse();
      if (url.endsWith("/branches/dev/protection")) {
        return jsonResponse({ message: "Resource not accessible by integration" }, 403);
      }
      return jsonResponse({ message: "Server Error" }, 500);
    };
    await assert.rejects(
      () =>
        fetchBranchPolicy("acme/ledger", "dev", { token: "tok", fetchImpl: failingSummaryFetch }),
      (error: unknown) => error instanceof GitHubHttpError && error.status === 403,
    );
  });
});
