import type { PackageJsonDiffInput } from "./executor-policy.ts";
import * as gh from "./github-client.ts";
import {
  isUneditedComment,
  parseCodexReceipt,
  parseCodexReviewState,
  type CodexReceiptEvidence,
} from "./provider-codex.ts";
import type { CubicCheckRunEvidence, CubicReviewReportEvidence } from "./provider-cubic.ts";
import {
  CODEX_BOT_USER_ID,
  CUBIC_APP_ID,
  CUBIC_BOT_USER_ID,
  type ReviewCommentAuthor,
  type ReviewThreadSummary,
} from "./thread-policy.ts";

type JsonObject = Record<string, unknown>;
type Options = gh.GitHubRequestOptions;
export interface SnapshotReviewCommentAuthor extends ReviewCommentAuthor {
  readonly databaseId?: number | null;
}
export interface SnapshotReviewThread extends ReviewThreadSummary {
  readonly resolvedBy: SnapshotReviewCommentAuthor | null;
}
export interface CheckRunSummary {
  readonly id?: number;
  readonly name: string;
  readonly appId: number | null;
  readonly checkSuiteId: number | null;
  readonly status: string;
  readonly conclusion: string | null;
}
export interface DetailedCheckRun extends CheckRunSummary, CubicCheckRunEvidence {}
export interface WorkflowRunSummary {
  readonly id: number;
  readonly workflowId: number | null;
  readonly path: string | null;
  readonly checkSuiteId: number | null;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly headSha: string;
  readonly pullRequestNumbers: readonly number[];
}
export interface ProviderEvidenceSnapshot {
  readonly codex: {
    readonly commentBody: string | null;
    readonly codeReceipt: CodexReceiptEvidence | null;
    readonly securityReceipt: CodexReceiptEvidence | null;
  };
  readonly cubic: {
    readonly checkRun: CubicCheckRunEvidence | null;
    readonly reviewReport: CubicReviewReportEvidence | null;
  };
}
export interface RepositoryBlobResult {
  readonly exists: boolean;
  readonly isRegularBlob: boolean;
  readonly mode: string | null;
  readonly content: string | null;
}
export interface ChangedFilesSnapshot {
  readonly changedPaths: readonly string[];
  readonly nonRegularChangedPaths: readonly string[];
  readonly changedPathsTruncated: boolean;
  readonly packageJson: PackageJsonDiffInput;
}

const BASE_EVENTS = new Set(["base_ref_changed", "base_ref_force_pushed"]);
const CODEX_LOGINS = new Set(["chatgpt-codex-connector", "chatgpt-codex-connector[bot]"]);
const CUBIC_LOGINS = new Set(["cubic-dev-ai", "cubic-dev-ai[bot]"]);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" ? value : null);
const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved resolvedBy{__typename login ... on User{databaseId}} comments(first:100){nodes{createdAt body author{__typename login}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}`;
const COMMENTS_QUERY = `query($threadId:ID!,$after:String){node(id:$threadId){... on PullRequestReviewThread{comments(first:100,after:$after){nodes{createdAt body author{__typename login}} pageInfo{hasNextPage endCursor}}}}}`;

function mapAuthor(raw: unknown): SnapshotReviewCommentAuthor | null {
  if (raw === null || raw === undefined) return null;
  const entry = gh.asObject(raw);
  if (!entry || typeof entry.__typename !== "string" || typeof entry.login !== "string")
    throw new Error("Malformed GraphQL author");
  return {
    __typename: entry.__typename,
    login: entry.login,
    ...(entry.databaseId !== undefined ? { databaseId: num(entry.databaseId) } : {}),
  };
}

function isBot(user: unknown, knownId: number, logins: ReadonlySet<string>): boolean {
  const record = gh.asObject(user);
  return (
    record !== null &&
    (record.id === knownId ||
      (record.type === "Bot" &&
        typeof record.login === "string" &&
        logins.has(record.login.trim().toLowerCase())))
  );
}

export async function fetchReviewThreads(
  repository: string,
  pullRequestNumber: number,
  options: Options,
): Promise<{ readonly threads: SnapshotReviewThread[]; readonly unresolvedCount: number }> {
  const parts = repository.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1])
    throw new Error(`Invalid repository: "${repository}"`);
  const rawThreads = await gh.paginatePullRequestConnection<JsonObject>(async (cursor) => {
    const data = await gh.githubGraphql<{
      repository?: { pullRequest?: { reviewThreads?: gh.GraphqlConnection<JsonObject> } };
    }>(
      THREADS_QUERY,
      { owner: parts[0], name: parts[1], number: pullRequestNumber, after: cursor },
      options,
    );
    const connection = data.repository?.pullRequest?.reviewThreads;
    if (!connection) throw new Error("Missing reviewThreads connection");
    return connection;
  });
  const threads: SnapshotReviewThread[] = [];
  for (const row of rawThreads) {
    if (typeof row.id !== "string" || typeof row.isResolved !== "boolean")
      throw new Error("Malformed reviewThread");
    const initial = row.comments as gh.GraphqlConnection<JsonObject> | undefined;
    if (!Array.isArray(initial?.nodes) || !initial.pageInfo)
      throw new Error(`Malformed comments on ${row.id}`);
    const comments = [...initial.nodes];
    if (initial.pageInfo.hasNextPage) {
      if (!initial.pageInfo.endCursor) throw new Error(`Missing endCursor for ${row.id} comments`);
      comments.push(
        ...(await gh.paginatePullRequestConnection<JsonObject>(
          async (cursor) => {
            const data = await gh.githubGraphql<{
              node?: { comments?: gh.GraphqlConnection<JsonObject> };
            }>(COMMENTS_QUERY, { threadId: row.id, after: cursor }, options);
            if (!data.node?.comments) throw new Error(`Missing comments page for ${row.id}`);
            return data.node.comments;
          },
          { initialCursor: initial.pageInfo.endCursor },
        )),
      );
    }
    threads.push({
      id: row.id,
      isResolved: row.isResolved,
      resolvedBy: mapAuthor(row.resolvedBy),
      comments: comments.map((item) => {
        if (typeof item.createdAt !== "string" || typeof item.body !== "string")
          throw new Error(`Malformed comment in ${row.id}`);
        return { createdAt: item.createdAt, body: item.body, author: mapAuthor(item.author) };
      }),
    });
  }
  return { threads, unresolvedCount: threads.filter((thread) => !thread.isResolved).length };
}

export async function fetchLatestBaseChangeAt(
  repository: string,
  pullRequestNumber: number,
  options: Options,
): Promise<string | null> {
  const result = await gh.paginateRestArray<JsonObject>(
    `/repos/${repository}/issues/${pullRequestNumber}/timeline?per_page=100`,
    options,
  );
  if (result.truncated) throw new Error("Pull request timeline truncated");
  let latest: string | null = null;
  let latestMilliseconds = Number.NEGATIVE_INFINITY;
  for (const event of result.items) {
    if (typeof event.event !== "string" || !BASE_EVENTS.has(event.event)) continue;
    const timestamp = str(event.created_at);
    const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
    if (!Number.isFinite(parsed)) throw new Error(`Invalid timestamp on "${event.event}"`);
    if (parsed >= latestMilliseconds) [latestMilliseconds, latest] = [parsed, timestamp];
  }
  return latest;
}

async function fetchRuns(path: string, arrayKey: string, options: Options): Promise<JsonObject[]> {
  const result = await gh.paginateRestArray<JsonObject>(path, {
    ...options,
    maxPages: 20,
    arrayKey,
  });
  if (result.truncated) throw new Error(`Pagination exceeded 20 pages for ${arrayKey}`);
  return result.items;
}

export async function fetchAllCheckRuns(
  repository: string,
  headSha: string,
  options: Options,
): Promise<DetailedCheckRun[]> {
  const rows = await fetchRuns(
    `/repos/${repository}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`,
    "check_runs",
    options,
  );
  return rows.map((row) => {
    const output = gh.asObject(row.output);
    return {
      id: num(row.id) ?? undefined,
      name: String(row.name ?? ""),
      appId: num(gh.asObject(row.app)?.id),
      checkSuiteId: num(gh.asObject(row.check_suite)?.id),
      headSha: str(row.head_sha) ?? "",
      status: String(row.status ?? "").toUpperCase(),
      conclusion: str(row.conclusion)?.toUpperCase() ?? null,
      startedAt: str(row.started_at),
      completedAt: str(row.completed_at),
      output: output
        ? {
            title: str(output.title),
            summary: str(output.summary),
            text: str(output.text),
            annotationsCount: num(output.annotations_count),
          }
        : null,
    };
  });
}

export async function fetchAllWorkflowRuns(
  repository: string,
  headSha: string,
  options: Options,
): Promise<WorkflowRunSummary[]> {
  const rows = await fetchRuns(
    `/repos/${repository}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`,
    "workflow_runs",
    options,
  );
  return rows.map((row) => ({
    id: num(row.id) ?? 0,
    workflowId: num(row.workflow_id),
    path: str(row.path),
    checkSuiteId: num(row.check_suite_id),
    event: String(row.event ?? ""),
    status: String(row.status ?? "").toUpperCase(),
    conclusion: str(row.conclusion)?.toUpperCase() ?? null,
    headSha: str(row.head_sha) ?? "",
    pullRequestNumbers: Array.isArray(row.pull_requests)
      ? row.pull_requests
          .map((entry) => num(gh.asObject(entry)?.number))
          .filter((value): value is number => value !== null)
      : [],
  }));
}

function selectReceipt(
  list: readonly CodexReceiptEvidence[],
  headSha: string,
): CodexReceiptEvidence | null {
  const matches = list.filter((receipt) =>
    receipt.commitPrefix.length === 40
      ? receipt.commitPrefix === headSha
      : headSha.startsWith(receipt.commitPrefix),
  );
  return matches.length > 0
    ? (matches.find((receipt) => receipt.edited === true) ?? matches[matches.length - 1]!)
    : (list[list.length - 1] ?? null);
}

export async function fetchProviderEvidence(
  repository: string,
  pullRequestNumber: number,
  headSha: string,
  options: Options,
  preloadedCheckRuns?: readonly DetailedCheckRun[],
): Promise<ProviderEvidenceSnapshot> {
  const [comments, reviews, checkRuns] = await Promise.all([
    gh.paginateRestArray<JsonObject>(
      `/repos/${repository}/issues/${pullRequestNumber}/comments?per_page=100`,
      options,
    ),
    gh.paginateRestArray<JsonObject>(
      `/repos/${repository}/pulls/${pullRequestNumber}/reviews?per_page=100`,
      options,
    ),
    preloadedCheckRuns
      ? Promise.resolve(preloadedCheckRuns)
      : fetchAllCheckRuns(repository, headSha, options),
  ]);
  if (comments.truncated || reviews.truncated) throw new Error("Provider evidence truncated");
  let commentBody: string | null = null;
  const codeReceipts: CodexReceiptEvidence[] = [];
  const securityReceipts: CodexReceiptEvidence[] = [];
  for (const comment of comments.items) {
    if (!isBot(comment.user, CODEX_BOT_USER_ID, CODEX_LOGINS) || typeof comment.body !== "string")
      continue;
    if (parseCodexReviewState(comment.body) !== null) commentBody = comment.body;
    const receipt = parseCodexReceipt(comment.body);
    if (!receipt?.cleanPrefix) continue;
    const createdAt = str(comment.created_at) ?? "";
    const edited = !isUneditedComment({
      createdAt,
      updatedAt: str(comment.updated_at),
      lastEditedAt: str(comment.last_edited_at),
    });
    (receipt.kind === "security" ? securityReceipts : codeReceipts).push({
      commitPrefix: receipt.cleanPrefix,
      createdAt,
      edited,
    });
  }
  const cubicRuns = checkRuns.filter(
    (run) =>
      run.appId === CUBIC_APP_ID &&
      run.name === "cubic · AI code reviewer" &&
      run.headSha === headSha,
  );
  const cubicReviews = reviews.items.filter(
    (review) =>
      isBot(review.user, CUBIC_BOT_USER_ID, CUBIC_LOGINS) &&
      review.commit_id === headSha &&
      typeof review.body === "string",
  );
  const latestCubic = cubicReviews[cubicReviews.length - 1];
  return {
    codex: {
      commentBody,
      codeReceipt: selectReceipt(codeReceipts, headSha),
      securityReceipt: selectReceipt(securityReceipts, headSha),
    },
    cubic: {
      checkRun: cubicRuns[cubicRuns.length - 1] ?? null,
      reviewReport: latestCubic
        ? {
            commitSha: String(latestCubic.commit_id),
            state: String(latestCubic.state ?? ""),
            body: String(latestCubic.body),
            submittedAt: str(latestCubic.submitted_at),
          }
        : null,
    },
  };
}

interface TreeEntry {
  readonly mode: string | null;
  readonly type: string | null;
  readonly sha: string | null;
}
type TreeCache = Map<string, Promise<Map<string, TreeEntry> | null>>;

function loadTree(
  repository: string,
  treeRef: string,
  options: Options,
  cache: TreeCache,
): Promise<Map<string, TreeEntry> | null> {
  const existing = cache.get(treeRef);
  if (existing) return existing;
  const pending = (async (): Promise<Map<string, TreeEntry> | null> => {
    let payload: JsonObject | null;
    try {
      payload = gh.asObject(
        await gh.githubJson(
          `/repos/${repository}/git/trees/${encodeURIComponent(treeRef)}`,
          options,
        ),
      );
    } catch (error) {
      if (error instanceof gh.GitHubHttpError && error.status === 404) return null;
      throw error;
    }
    if (!payload || !Array.isArray(payload.tree))
      throw new Error(`Malformed Git tree response for ${treeRef}`);
    if (payload.truncated === true) throw new Error(`Git tree response truncated for ${treeRef}`);
    const entries = new Map<string, TreeEntry>();
    for (const raw of payload.tree) {
      const record = gh.asObject(raw);
      if (record && typeof record.path === "string") {
        entries.set(record.path, {
          mode: str(record.mode),
          type: str(record.type),
          sha: str(record.sha),
        });
      }
    }
    return entries;
  })();
  cache.set(treeRef, pending);
  return pending;
}

async function lookupTreeEntry(
  repository: string,
  filePath: string,
  ref: string,
  options: Options,
  cache: TreeCache,
): Promise<TreeEntry | null> {
  const segments = filePath.split("/");
  if (
    !filePath ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    segments.some((s) => !s || s === "." || s === "..")
  ) {
    return null;
  }
  let currentTreeRef = ref;
  for (let index = 0; index < segments.length; index += 1) {
    const entries = await loadTree(repository, currentTreeRef, options, cache);
    const entry = entries?.get(segments[index]!) ?? null;
    if (!entry) return null;
    if (index === segments.length - 1) return entry;
    if (entry.mode !== "040000" || entry.type !== "tree" || !entry.sha) return null;
    currentTreeRef = entry.sha;
  }
  return null;
}

export async function fetchRepositoryBlob(
  repository: string,
  filePath: string,
  ref: string,
  options: Options,
  cache: TreeCache = new Map(),
): Promise<RepositoryBlobResult> {
  const entry = await lookupTreeEntry(repository, filePath, ref, options, cache);
  if (!entry) return { exists: false, isRegularBlob: false, mode: null, content: null };
  if (entry.mode !== "100644" || entry.type !== "blob" || !entry.sha) {
    return { exists: true, isRegularBlob: false, mode: entry.mode, content: null };
  }
  const blob = gh.asObject(
    await gh.githubJson(`/repos/${repository}/git/blobs/${encodeURIComponent(entry.sha)}`, options),
  );
  const content =
    blob?.encoding === "base64" && typeof blob.content === "string"
      ? Buffer.from(blob.content.replace(/\s+/g, ""), "base64").toString("utf8")
      : null;
  return { exists: true, isRegularBlob: true, mode: entry.mode, content };
}

export async function fetchChangedFilesAndPackageJsonDiff(
  repository: string,
  pullRequestNumber: number,
  baseRef: string,
  headSha: string,
  options: Options,
): Promise<ChangedFilesSnapshot> {
  const files = await gh.paginateRestArray<JsonObject>(
    `/repos/${repository}/pulls/${pullRequestNumber}/files?per_page=100`,
    { ...options, maxPages: 30 },
  );
  const changed = new Set<string>();
  const nonRegular = new Set<string>();
  const treeCache: TreeCache = new Map();
  let touchesPackage = false;
  for (const file of files.items) {
    if (typeof file.filename !== "string" || !file.filename)
      throw new Error("Malformed pull request file entry");
    changed.add(file.filename);
    if (typeof file.previous_filename === "string" && file.previous_filename) {
      changed.add(file.previous_filename);
      if (file.previous_filename.toLowerCase() === "package.json") touchesPackage = true;
    }
    if (file.filename.toLowerCase() === "package.json") touchesPackage = true;
    if (file.status !== "removed") {
      const entry = await lookupTreeEntry(repository, file.filename, headSha, options, treeCache);
      if (!entry || entry.mode !== "100644" || entry.type !== "blob") nonRegular.add(file.filename);
    }
  }
  const packageJson: PackageJsonDiffInput = touchesPackage
    ? await Promise.all([
        fetchRepositoryBlob(repository, "package.json", baseRef, options, treeCache),
        fetchRepositoryBlob(repository, "package.json", headSha, options, treeCache),
      ]).then(([base, head]) => ({
        changed: true,
        baseContent: base.content,
        headContent: head.content,
        baseIsRegularBlob: base.exists && base.isRegularBlob,
        headIsRegularBlob: head.exists && head.isRegularBlob,
      }))
    : {
        changed: false,
        baseContent: null,
        headContent: null,
        baseIsRegularBlob: true,
        headIsRegularBlob: true,
      };
  return {
    changedPaths: [...changed],
    nonRegularChangedPaths: [...nonRegular],
    changedPathsTruncated: files.truncated || files.items.length >= 3000,
    packageJson,
  };
}
