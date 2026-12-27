import type { RepositoryIdentityConfig } from "../config.ts";
import { createAppJwt } from "./app-jwt.ts";

export interface ScopedInstallationToken {
  readonly token: string;
  readonly revoke: () => Promise<void>;
}

export interface MintInstallationTokenOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => number;
  readonly apiBaseUrl?: string;
}

const DEFAULT_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MILLISECONDS = 30_000;

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assertCondition(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `Unexpected non-object response from ${label}`,
  );
  return value as Record<string, unknown>;
}

function normalizeApiBaseUrl(rawBaseUrl: string | undefined): string {
  const candidate = rawBaseUrl ?? DEFAULT_API_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("GitHub API base URL is invalid");
  }
  assertCondition(parsed.protocol === "https:", "GitHub API base URL must use HTTPS");
  assertCondition(
    parsed.search === "" && parsed.hash === "",
    "GitHub API base URL must not include query or fragment components",
  );
  return parsed.toString().replace(/\/+$/, "");
}

async function requestGitHubAppJson(
  fetchImplementation: typeof fetch,
  apiBaseUrl: string,
  jsonWebToken: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetchImplementation(`${apiBaseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${jsonWebToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
  });
  assertCondition(response.ok, `GitHub App ${method} ${path} returned ${response.status}`);
  return asRecord(await response.json(), path);
}

function verifyMintedScope(minted: Record<string, unknown>, repositoryId: number): void {
  const permissions = asRecord(minted.permissions, "installation access token permissions");
  const permissionKeys = Object.keys(permissions);
  const metadataAllowed =
    !Object.hasOwn(permissions, "metadata") || permissions.metadata === "read";
  const onlyAllowedKeys = permissionKeys.every(
    (key) => key === "metadata" || key === "pull_requests",
  );
  assertCondition(
    permissions.pull_requests === "write" && metadataAllowed && onlyAllowedKeys,
    "Installation token permission scope mismatch",
  );
  assertCondition(
    Array.isArray(minted.repositories) && minted.repositories.length === 1,
    "Installation token repository scope mismatch",
  );
  const repositoryRecord = asRecord(minted.repositories[0], "installation token repository");
  assertCondition(
    repositoryRecord.id === repositoryId,
    "Installation token repository identity mismatch",
  );
}

export async function mintInstallationToken(
  identity: RepositoryIdentityConfig,
  options: MintInstallationTokenOptions = {},
): Promise<ScopedInstallationToken> {
  const appConfig = identity.app;
  assertCondition(
    appConfig !== undefined,
    "Repository identity is missing GitHub App configuration",
  );
  const clientIdVariable = appConfig.clientIdEnv;
  const privateKeyVariable = appConfig.privateKeyEnv;
  assertCondition(
    typeof clientIdVariable === "string" &&
      clientIdVariable.length > 0 &&
      typeof privateKeyVariable === "string" &&
      privateKeyVariable.length > 0,
    "GitHub App credential environment variable names are not configured",
  );

  const environment = options.environment ?? process.env;
  const clientId = environment[clientIdVariable];
  const privateKey = environment[privateKeyVariable];
  assertCondition(
    typeof clientId === "string" &&
      clientId.trim().length > 0 &&
      typeof privateKey === "string" &&
      privateKey.trim().length > 0,
    "GitHub App credential values are unavailable",
  );

  const fetchImplementation = options.fetchImplementation ?? fetch;
  const now = options.now ?? Date.now;
  const apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
  const jsonWebToken = createAppJwt(clientId, privateKey, now());

  const appRecord = await requestGitHubAppJson(
    fetchImplementation,
    apiBaseUrl,
    jsonWebToken,
    "/app",
  );
  const ownerRecord = asRecord(appRecord.owner, "/app owner");
  assertCondition(
    appRecord.id === appConfig.id &&
      appRecord.slug === appConfig.slug &&
      appRecord.client_id === clientId &&
      ownerRecord.id === identity.organizationId &&
      ownerRecord.type === "Organization",
    "GitHub App identity mismatch",
  );

  const installationPath = `/repos/${identity.repository}/installation`;
  const installationRecord = await requestGitHubAppJson(
    fetchImplementation,
    apiBaseUrl,
    jsonWebToken,
    installationPath,
  );
  const accountRecord = asRecord(installationRecord.account, `${installationPath} account`);
  assertCondition(
    typeof installationRecord.id === "number" &&
      Number.isSafeInteger(installationRecord.id) &&
      installationRecord.id > 0 &&
      installationRecord.suspended_at === null &&
      accountRecord.id === identity.organizationId &&
      accountRecord.type === "Organization",
    "GitHub App repository installation is unavailable or mismatched",
  );

  const minted = await requestGitHubAppJson(
    fetchImplementation,
    apiBaseUrl,
    jsonWebToken,
    `/app/installations/${installationRecord.id}/access_tokens`,
    "POST",
    {
      repository_ids: [identity.repositoryId],
      permissions: { pull_requests: "write" },
    },
  );
  const token = minted.token;
  assertCondition(
    typeof token === "string" && token.length > 0,
    "Minted installation token is missing",
  );

  const revoke = async (): Promise<void> => {
    const response = await fetchImplementation(`${apiBaseUrl}/installation/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
      },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
    });
    assertCondition(response.status === 204, "Installation token revocation was not confirmed");
  };

  try {
    verifyMintedScope(minted, identity.repositoryId);
  } catch (validationError) {
    const validationMessage =
      validationError instanceof Error
        ? validationError.message
        : "Installation token validation failed";
    try {
      await revoke();
    } catch (revocationError) {
      const revocationMessage =
        revocationError instanceof Error ? revocationError.message : "revocation request failed";
      throw new Error(`${validationMessage}; ${revocationMessage}`);
    }
    throw validationError;
  }

  return { token, revoke };
}
