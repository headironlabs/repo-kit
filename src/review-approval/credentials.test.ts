import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import type { RepositoryIdentityConfig } from "../config.ts";
import { appJwt, createAppJwt } from "./app-jwt.ts";
import {
  mintInstallationToken,
  readAppInstallation,
  type InstallationTokenPermissions,
} from "./credentials.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const SAMPLE_IDENTITY: RepositoryIdentityConfig = {
  repository: "acme/ledger",
  repositoryId: 4201,
  organizationId: 9901,
  operatorActorIds: [1001],
  app: {
    id: 777,
    slug: "gatekeeper",
    botLogin: "gatekeeper[bot]",
    clientIdEnv: "GATEKEEPER_CLIENT_ID",
    privateKeyEnv: "GATEKEEPER_PRIVATE_KEY",
  },
};

function createJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockFetch(overrides?: {
  appBody?: Record<string, unknown>;
  installationBody?: Record<string, unknown>;
  tokenBody?: Record<string, unknown>;
  revokeStatus?: number;
}) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    if (method === "GET" && url.endsWith("/app")) {
      return createJsonResponse(
        overrides?.appBody ?? {
          id: 777,
          slug: "gatekeeper",
          client_id: "Iv23TestClientId",
          owner: { id: 9901, type: "Organization" },
        },
      );
    }
    if (method === "GET" && url.endsWith("/repos/acme/ledger/installation")) {
      return createJsonResponse(
        overrides?.installationBody ?? {
          id: 555,
          suspended_at: null,
          account: { id: 9901, type: "Organization" },
        },
      );
    }
    if (method === "POST" && url.endsWith("/app/installations/555/access_tokens")) {
      return createJsonResponse(
        overrides?.tokenBody ?? {
          token: "ghs_secret_token_value",
          permissions: { metadata: "read", pull_requests: "write" },
          repositories: [{ id: 4201 }],
        },
        201,
      );
    }
    if (method === "DELETE" && url.endsWith("/installation/token")) {
      return new Response(null, { status: overrides?.revokeStatus ?? 204 });
    }
    return createJsonResponse({ message: "not found" }, 404);
  };
  return { calls, fetchImplementation };
}

describe("createAppJwt", () => {
  it("signs a verifiable RS256 JWT with bounded iat and exp claims", () => {
    const nowMilliseconds = 1_750_000_000_500;
    const token = createAppJwt("Iv23TestClientId", privateKey, nowMilliseconds);
    assert.equal(appJwt("Iv23TestClientId", privateKey, nowMilliseconds), token);
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
    assert.deepEqual(payload, {
      iat: 1_749_999_940,
      exp: 1_750_000_540,
      iss: "Iv23TestClientId",
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    assert.equal(verifier.verify(publicKey, Buffer.from(parts[2]!, "base64url")), true);
  });

  it("rejects empty client IDs and non-finite timestamps", () => {
    assert.throws(() => createAppJwt("   ", privateKey, Date.now()), /client ID/);
    assert.throws(() => createAppJwt("Iv23", privateKey, Number.NaN), /timestamp/);
  });
});

describe("mintInstallationToken", () => {
  it("mints and revokes a repository-scoped pull_requests write token", async () => {
    const mock = createMockFetch();
    const scoped = await mintInstallationToken(SAMPLE_IDENTITY, {
      environment: {
        GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
        GATEKEEPER_PRIVATE_KEY: privateKey,
      },
      fetchImplementation: mock.fetchImplementation,
      now: () => 1_750_000_000_000,
    });
    assert.equal(scoped.token, "ghs_secret_token_value");
    await scoped.revoke();
    assert.deepEqual(
      mock.calls.map((call) => call.method),
      ["GET", "GET", "POST", "DELETE"],
    );
  });

  it("rejects missing credentials without leaking environment values", async () => {
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: { GATEKEEPER_CLIENT_ID: "Iv23TestClientId" },
      }),
      /unavailable/,
    );
  });

  it("rejects mismatched app identity and suspended installations", async () => {
    const wrongSlug = createMockFetch({
      appBody: {
        id: 777,
        slug: "other-app",
        client_id: "Iv23TestClientId",
        owner: { id: 9901, type: "Organization" },
      },
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: wrongSlug.fetchImplementation,
      }),
      /identity mismatch/,
    );

    const suspended = createMockFetch({
      installationBody: {
        id: 555,
        suspended_at: "2026-01-01T00:00:00Z",
        account: { id: 9901, type: "Organization" },
      },
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: suspended.fetchImplementation,
      }),
      /unavailable or mismatched/,
    );
  });

  it("revokes minted token when GitHub grants broader permissions or repositories", async () => {
    const widePermissions = createMockFetch({
      tokenBody: {
        token: "ghs_must_not_leak",
        permissions: { metadata: "read", pull_requests: "write", contents: "write" },
        repositories: [{ id: 4201 }],
      },
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: widePermissions.fetchImplementation,
      }),
      (error: Error) => {
        assert.match(error.message, /permission scope mismatch/);
        assert.equal(error.message.includes("ghs_must_not_leak"), false);
        return true;
      },
    );
    assert.equal(widePermissions.calls.at(-1)?.method, "DELETE");

    const multipleRepos = createMockFetch({
      tokenBody: {
        token: "ghs_must_not_leak",
        permissions: { metadata: "read", pull_requests: "write" },
        repositories: [{ id: 4201 }, { id: 4202 }],
      },
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: multipleRepos.fetchImplementation,
      }),
      /repository scope mismatch/,
    );
    assert.equal(multipleRepos.calls.at(-1)?.method, "DELETE");
  });

  it("combines validation and revocation failures cleanly", async () => {
    const failingRevoke = createMockFetch({
      tokenBody: {
        token: "ghs_must_not_leak",
        permissions: { metadata: "read", pull_requests: "write", issues: "write" },
        repositories: [{ id: 4201 }],
      },
      revokeStatus: 500,
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: failingRevoke.fetchImplementation,
      }),
      (error: Error) => {
        assert.match(error.message, /permission scope mismatch/);
        assert.match(error.message, /revocation was not confirmed/);
        assert.equal(error.message.includes("ghs_must_not_leak"), false);
        return true;
      },
    );
  });
});

describe("mintInstallationToken permissions and installation metadata", () => {
  it("supports composable pullRequests and contents scopes and rejects invalid requests", async () => {
    const dualMock = createMockFetch({
      tokenBody: {
        token: "ghs_dual_scope",
        permissions: { metadata: "read", pull_requests: "write", contents: "write" },
        repositories: [{ id: 4201 }],
      },
    });
    const dual = await mintInstallationToken(SAMPLE_IDENTITY, {
      environment: {
        GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
        GATEKEEPER_PRIVATE_KEY: privateKey,
      },
      fetchImplementation: dualMock.fetchImplementation,
      permissions: { pullRequests: "write", contents: "write" },
    });
    assert.equal(dual.token, "ghs_dual_scope");
    assert.deepEqual(dualMock.calls[2]?.body, {
      repository_ids: [4201],
      permissions: { pull_requests: "write", contents: "write" },
    });

    const contentsOnlyMock = createMockFetch({
      tokenBody: {
        token: "ghs_contents_read",
        permissions: { metadata: "read", contents: "read" },
        repositories: [{ id: 4201 }],
      },
    });
    const contentsOnly = await mintInstallationToken(SAMPLE_IDENTITY, {
      environment: {
        GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
        GATEKEEPER_PRIVATE_KEY: privateKey,
      },
      fetchImplementation: contentsOnlyMock.fetchImplementation,
      permissions: { contents: "read" },
    });
    assert.equal(contentsOnly.token, "ghs_contents_read");
    assert.deepEqual(contentsOnlyMock.calls[2]?.body, {
      repository_ids: [4201],
      permissions: { contents: "read" },
    });

    const escalatedMock = createMockFetch({
      tokenBody: {
        token: "ghs_escalated",
        permissions: { metadata: "read", contents: "write" },
        repositories: [{ id: 4201 }],
      },
    });
    await assert.rejects(
      mintInstallationToken(SAMPLE_IDENTITY, {
        environment: {
          GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
          GATEKEEPER_PRIVATE_KEY: privateKey,
        },
        fetchImplementation: escalatedMock.fetchImplementation,
        permissions: { contents: "read" },
      }),
      /permission scope mismatch/,
    );
    assert.equal(escalatedMock.calls.at(-1)?.method, "DELETE");

    const invalidCases: unknown[] = [
      {},
      { contents: undefined },
      { issues: "write" },
      { contents: "delete" },
      ["contents"],
      null,
    ];
    for (const invalidPermissions of invalidCases) {
      let called = false;
      await assert.rejects(
        mintInstallationToken(SAMPLE_IDENTITY, {
          environment: {
            GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
            GATEKEEPER_PRIVATE_KEY: privateKey,
          },
          fetchImplementation: async () => {
            called = true;
            throw new Error("should not call fetch");
          },
          permissions: invalidPermissions as InstallationTokenPermissions,
        }),
        /permission/,
      );
      assert.equal(called, false);
    }
  });

  it("readAppInstallation verifies app and installation metadata without minting a token", async () => {
    const mock = createMockFetch();
    const verified = await readAppInstallation(SAMPLE_IDENTITY, {
      environment: {
        GATEKEEPER_CLIENT_ID: "Iv23TestClientId",
        GATEKEEPER_PRIVATE_KEY: privateKey,
      },
      fetchImplementation: mock.fetchImplementation,
      now: () => 1_750_000_000_000,
    });
    assert.deepEqual(verified, {
      appId: 777,
      appSlug: "gatekeeper",
      installationId: 555,
      repositoryId: 4201,
      organizationId: 9901,
    });
    assert.deepEqual(
      mock.calls.map((call) => call.method),
      ["GET", "GET"],
    );
  });
});
