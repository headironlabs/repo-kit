export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

export class GitHubHttpError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(status: number, path: string, message: string) {
    super(message);
    this.name = "GitHubHttpError";
    this.status = status;
    this.path = path;
  }
}

export interface GitHubRequestOptions {
  readonly token: string;
  readonly method?: string;
  readonly body?: unknown;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMilliseconds?: number;
  readonly accept?: string;
}
export interface GraphqlConnection<TNode> {
  readonly nodes: readonly TNode[];
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}
export interface PaginateOptions {
  readonly maxPages?: number;
  readonly initialCursor?: string | null;
}
export interface RequiredCheck {
  readonly context: string;
  readonly integrationId: number | null;
}
export interface BranchPolicy {
  readonly requiredChecks: readonly RequiredCheck[];
  readonly dismissStaleReviewsOnPush: boolean;
}

export const asObject = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function requireObject(value: unknown, label: string): Record<string, unknown> {
  const object = asObject(value);
  if (!object) throw new Error(`Unexpected non-object response from ${label}`);
  return object;
}

function normalizeOrigin(rawUrl?: string): { readonly url: URL; readonly basePath: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl ?? DEFAULT_GITHUB_API_BASE_URL);
  } catch {
    throw new Error("GitHub API base URL is invalid");
  }
  if (parsed.protocol !== "https:") throw new Error("GitHub API base URL must use HTTPS");
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error("GitHub API base URL must not include credentials, query, or fragment");
  }
  return { url: parsed, basePath: parsed.pathname.replace(/\/+$/, "") };
}

function resolveRequestUrl(path: string, rawBaseUrl?: string): URL {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("GitHub API request path must be a single-slash relative path");
  }
  const { url: base, basePath } = normalizeOrigin(rawBaseUrl);
  const hasBasePrefix =
    !basePath ||
    path === basePath ||
    path.startsWith(`${basePath}/`) ||
    path.startsWith(`${basePath}?`);
  const requestUrl = new URL(hasBasePrefix ? path : `${basePath}${path}`, base.origin);
  const withinBasePath =
    !basePath || requestUrl.pathname === basePath || requestUrl.pathname.startsWith(`${basePath}/`);
  if (requestUrl.origin !== base.origin || !withinBasePath) {
    throw new Error("Request escaped configured API base URL");
  }
  return requestUrl;
}

function redactToken(text: string, token: string): string {
  const safe = text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  return token ? safe.replaceAll(token, "[redacted]") : safe;
}

export function parseNextLinkPath(
  linkHeader: string | null,
  expectedOrigin = DEFAULT_GITHUB_API_BASE_URL,
): string | null {
  if (!linkHeader?.trim()) return null;
  const { url: expected, basePath } = normalizeOrigin(expectedOrigin);
  let nextPath: string | null = null;
  for (const part of linkHeader.split(",")) {
    const match = part.match(/^\s*<([^>]+)>\s*;\s*([^]*)$/);
    if (!match?.[1] || !match[2]) throw new Error("Malformed GitHub Link header");
    if (!/(?:^|;)\s*rel=(?:"next"|next)\s*(?:;|$)/i.test(match[2])) continue;
    let parsed: URL;
    try {
      parsed = new URL(match[1]);
    } catch {
      throw new Error("Invalid GitHub Link pagination URL");
    }
    const withinBasePath =
      !basePath || parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`);
    if (
      parsed.protocol !== "https:" ||
      parsed.origin !== expected.origin ||
      !withinBasePath ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(`Unexpected GitHub Link pagination origin: "${parsed.origin}"`);
    }
    if (nextPath !== null) throw new Error('Duplicate rel="next" in GitHub Link header');
    nextPath = `${parsed.pathname}${parsed.search}`;
  }
  return nextPath;
}

export async function githubRequest(
  path: string,
  options: GitHubRequestOptions,
): Promise<Response> {
  const requestUrl = resolveRequestUrl(path, options.apiBaseUrl);
  const method = options.method ?? "GET";
  const timeout = options.timeoutMilliseconds ?? 30_000;
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("Invalid request timeout");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
    Accept: options.accept ?? "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await (options.fetchImpl ?? fetch)(requestUrl.toString(), {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    const safePath = redactToken(path, options.token);
    throw new GitHubHttpError(
      response.status,
      safePath,
      `GitHub API ${method} ${safePath} failed (${response.status})`,
    );
  }
  return response;
}

export async function githubJson<T = unknown>(
  path: string,
  options: GitHubRequestOptions,
): Promise<T> {
  const response = await githubRequest(path, options);
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(`GitHub API ${options.method ?? "GET"} ${path} returned invalid JSON`);
  }
}

function resolveGraphqlTarget(rawBaseUrl?: string): {
  readonly origin: string;
  readonly path: string;
} {
  const { url, basePath } = normalizeOrigin(rawBaseUrl);
  const path = basePath.endsWith("/api/v3")
    ? `${basePath.slice(0, -"/api/v3".length)}/api/graphql`
    : `${basePath}/graphql`;
  return { origin: url.origin, path };
}

export async function githubGraphql<TData = Record<string, unknown>>(
  query: string,
  variables: Record<string, unknown>,
  options: GitHubRequestOptions,
): Promise<TData> {
  const target = resolveGraphqlTarget(options.apiBaseUrl);
  const payload = requireObject(
    await githubJson(target.path, {
      ...options,
      apiBaseUrl: target.origin,
      method: "POST",
      body: { query, variables },
    }),
    target.path,
  );
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors.map((entry) => {
      const raw = asObject(entry)?.message;
      return typeof raw === "string" ? redactToken(raw, options.token) : "error";
    });
    throw new Error(`GitHub GraphQL query failed: ${messages.join("; ")}`);
  }
  return requireObject(payload.data, `${target.path} data`) as TData;
}

export async function paginatePullRequestConnection<TNode>(
  fetchPage: (cursor: string | null) => Promise<GraphqlConnection<TNode>>,
  options: PaginateOptions = {},
): Promise<TNode[]> {
  const maxPages = options.maxPages ?? 50;
  const items: TNode[] = [];
  let cursor: string | null = options.initialCursor ?? null;
  const seen = new Set<string>(cursor ? [cursor] : []);
  for (let page = 0; page < maxPages; page += 1) {
    const connection = await fetchPage(cursor);
    if (
      !Array.isArray(connection?.nodes) ||
      typeof connection.pageInfo?.hasNextPage !== "boolean"
    ) {
      throw new Error("Malformed GraphQL connection payload");
    }
    items.push(...connection.nodes);
    if (!connection.pageInfo.hasNextPage) return items;
    const next = connection.pageInfo.endCursor;
    if (typeof next !== "string" || next.length === 0) throw new Error("GraphQL missing endCursor");
    if (next === cursor || seen.has(next)) throw new Error("GraphQL cursor did not advance");
    seen.add(next);
    cursor = next;
  }
  throw new Error(`GraphQL pagination exceeded ${maxPages} pages`);
}

export async function paginateRestArray<TItem>(
  initialPath: string,
  options: GitHubRequestOptions & PaginateOptions & { readonly arrayKey?: string },
): Promise<{ readonly items: TItem[]; readonly truncated: boolean }> {
  const maxPages = options.maxPages ?? 50;
  const expectedBase = options.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL;
  const items: TItem[] = [];
  let path: string | null = initialPath;
  let total: number | null = null;
  for (let page = 0; page < maxPages && path !== null; page += 1) {
    const response = await githubRequest(path, options);
    const payload = await response.json();
    const list = options.arrayKey ? asObject(payload)?.[options.arrayKey] : payload;
    if (!Array.isArray(list)) {
      throw new Error(`Expected ${options.arrayKey ?? "array"} response from ${path}`);
    }
    if (options.arrayKey && typeof asObject(payload)?.total_count === "number") {
      total = asObject(payload)!.total_count as number;
    }
    items.push(...(list as TItem[]));
    path = parseNextLinkPath(response.headers.get("link"), expectedBase);
  }
  if (path === null && total !== null && items.length < total) {
    throw new Error(`Truncated "${options.arrayKey}" (${items.length}/${total})`);
  }
  return { items, truncated: path !== null };
}

function addChecks(
  target: RequiredCheck[],
  seen: Set<string>,
  entries: unknown,
  idKey: string,
): void {
  if (!Array.isArray(entries)) return;
  for (const raw of entries) {
    const entry = requireObject(raw, `required check (${idKey})`);
    if (typeof entry.context !== "string" || !entry.context) continue;
    const integrationId = typeof entry[idKey] === "number" ? (entry[idKey] as number) : null;
    const key = `${entry.context}\u0000${integrationId ?? "any"}`;
    if (!seen.has(key)) {
      seen.add(key);
      target.push({ context: entry.context, integrationId });
    }
  }
}

export async function fetchBranchPolicy(
  repository: string,
  baseRefName: string,
  options: GitHubRequestOptions & PaginateOptions,
): Promise<BranchPolicy> {
  const maxPages = options.maxPages ?? 20;
  const branch = encodeURIComponent(baseRefName);
  const rules = await paginateRestArray<Record<string, unknown>>(
    `/repos/${repository}/rules/branches/${branch}?per_page=100`,
    { ...options, maxPages },
  );
  if (rules.truncated) throw new Error(`Branch rules exceeded ${maxPages} pages`);
  const requiredChecks: RequiredCheck[] = [];
  const seen = new Set<string>();
  let dismissStaleReviewsOnPush = false;
  for (const rule of rules.items) {
    const parameters = asObject(rule.parameters) ?? {};
    if (rule.type === "pull_request" && parameters.dismiss_stale_reviews_on_push === true) {
      dismissStaleReviewsOnPush = true;
    }
    if (rule.type === "required_status_checks") {
      addChecks(requiredChecks, seen, parameters.required_status_checks, "integration_id");
    }
  }
  try {
    const classic = requireObject(
      await githubJson(`/repos/${repository}/branches/${branch}/protection`, options),
      "branch protection",
    );
    if (asObject(classic.required_pull_request_reviews)?.dismiss_stale_reviews === true) {
      dismissStaleReviewsOnPush = true;
    }
    const statusChecks = asObject(classic.required_status_checks);
    addChecks(requiredChecks, seen, statusChecks?.checks, "app_id");
    const contexts = Array.isArray(statusChecks?.contexts) ? statusChecks.contexts : [];
    for (const context of contexts) {
      if (typeof context === "string" && !requiredChecks.some((item) => item.context === context)) {
        addChecks(requiredChecks, seen, [{ context }], "app_id");
      }
    }
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status === 404) {
      return { requiredChecks, dismissStaleReviewsOnPush };
    }
    if (error instanceof GitHubHttpError && error.status === 403) {
      const branchSummary = asObject(
        await githubJson(`/repos/${repository}/branches/${branch}`, options).catch(() => null),
      );
      if (asObject(branchSummary?.protection)?.enabled === false) {
        return { requiredChecks, dismissStaleReviewsOnPush };
      }
    }
    throw error;
  }
  return { requiredChecks, dismissStaleReviewsOnPush };
}
