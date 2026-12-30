import type { ExecFileSyncOptions } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import type { TarPackageManifest } from "./tar-audit.ts";

export const GITHUB_API_ORIGIN = "https://api.github.com";
export const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const OPEN_NO_FOLLOW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const REPOSITORY_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_TARBALL_FILENAME_PATTERN = /^[A-Za-z0-9._@+-]+\.tgz$/;
const SECRET_CONFIG_KEY_PATTERN = /(?:token|auth|password|key)/i;
const UPLOAD_PATH_TAIL_PATTERN = /^\/[1-9][0-9]*\/assets$/;

export type ExecCommand = (
  command: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
) => string | Buffer;

export interface PackEntry {
  readonly filename: string;
  readonly files: readonly string[];
  readonly integrity: string | null;
}

export function requireNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value.trim();
}

export function parseRepository(rawRepository: string): { owner: string; repo: string } {
  const parts = rawRepository.split("/");
  if (parts.length !== 2) {
    throw new Error(`Invalid GITHUB_REPOSITORY "${rawRepository}"`);
  }
  const [owner, repo] = parts as [string, string];
  const valid = (segment: string): boolean =>
    REPOSITORY_SEGMENT_PATTERN.test(segment) && segment !== "." && segment !== "..";
  if (!valid(owner) || !valid(repo)) {
    throw new Error(`Invalid owner or repository name in GITHUB_REPOSITORY "${rawRepository}"`);
  }
  return { owner, repo };
}

export function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer {
  const expected = lstatSync(filePath);
  if (expected.isSymbolicLink() || !expected.isFile() || expected.nlink !== 1) {
    throw new Error(`Path must be a regular non-symlink single-link file: "${filePath}"`);
  }
  if (expected.size > maxBytes) {
    throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): "${filePath}"`);
  }
  const descriptor = openSync(filePath, OPEN_NO_FOLLOW_FLAGS);
  try {
    const opened = fstatSync(descriptor);
    const unchanged =
      opened.isFile() &&
      opened.nlink === 1 &&
      opened.dev === expected.dev &&
      opened.ino === expected.ino;
    if (!unchanged) {
      throw new Error(`File changed while opening: "${filePath}"`);
    }
    if (opened.size > maxBytes) {
      throw new Error(`File exceeds maximum allowed size (${maxBytes} bytes): "${filePath}"`);
    }
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export function assertCanonicalWorkspaceAndGit(
  workspaceRoot: string,
  expectedSha: string,
  execFile: ExecCommand,
): string {
  const workspaceStat = lstatSync(workspaceRoot);
  if (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory()) {
    throw new Error("Workspace root must be a real non-symlink directory");
  }
  const canonicalRoot = realpathSync(workspaceRoot);
  const topLevel = String(
    execFile("git", ["rev-parse", "--show-toplevel"], {
      cwd: canonicalRoot,
      encoding: "utf8",
      shell: false,
    }),
  ).trim();
  if (realpathSync(topLevel) !== canonicalRoot) {
    throw new Error("Git top-level directory does not match workspace root");
  }
  const headSha = String(
    execFile("git", ["rev-parse", "HEAD"], {
      cwd: canonicalRoot,
      encoding: "utf8",
      shell: false,
    }),
  ).trim();
  if (headSha !== expectedSha) {
    throw new Error(`HEAD commit ${headSha} does not match GITHUB_SHA ${expectedSha}`);
  }
  const dirtyOutput = String(
    execFile("git", ["status", "--porcelain", "--untracked-files=normal"], {
      cwd: canonicalRoot,
      encoding: "utf8",
      shell: false,
    }),
  ).trim();
  if (dirtyOutput.length > 0) {
    throw new Error("Git working tree must be clean before packing a release");
  }
  return canonicalRoot;
}

export function readPackageManifest(
  canonicalRoot: string,
  expectedVersion: string,
  owner: string,
  repo: string,
): TarPackageManifest {
  const manifestPath = path.join(canonicalRoot, "package.json");
  const parsed: unknown = JSON.parse(
    readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES).toString("utf8"),
  );
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("package.json must be a JSON object");
  }
  const manifest = parsed as Record<string, unknown>;
  if (typeof manifest.name !== "string" || manifest.name.trim().length === 0) {
    throw new Error("package.json is missing a valid name");
  }
  if (manifest.private === true) {
    throw new Error("package.json must not set private: true");
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(`RELEASE_VERSION "${expectedVersion}" does not match package.json version`);
  }
  if (manifest.publishConfig !== undefined) {
    if (
      manifest.publishConfig === null ||
      typeof manifest.publishConfig !== "object" ||
      Array.isArray(manifest.publishConfig)
    ) {
      throw new Error("package.json publishConfig must be an object");
    }
    const registry = (manifest.publishConfig as Record<string, unknown>).registry;
    if (
      registry !== undefined &&
      registry !== NPM_REGISTRY_ORIGIN &&
      registry !== `${NPM_REGISTRY_ORIGIN}/`
    ) {
      throw new Error(`package.json publishConfig.registry must target ${NPM_REGISTRY_ORIGIN}`);
    }
  }
  const expectedRepositoryUrl = `git+https://github.com/${owner}/${repo}.git`;
  const repository = manifest.repository;
  if (
    repository === null ||
    typeof repository !== "object" ||
    Array.isArray(repository) ||
    (repository as Record<string, unknown>).type !== "git" ||
    (repository as Record<string, unknown>).url !== expectedRepositoryUrl
  ) {
    throw new Error(`package.json repository.url must equal "${expectedRepositoryUrl}"`);
  }
  return {
    name: manifest.name,
    version: manifest.version,
    exports: manifest.exports,
    bin: manifest.bin,
    repository: manifest.repository,
  };
}

export function parsePackOutput(rawOutput: string): PackEntry {
  const parsed: unknown = JSON.parse(rawOutput);
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error("npm pack --json must return an array with exactly one entry");
  }
  const entry = parsed[0] as Record<string, unknown>;
  const filename = entry.filename;
  if (
    typeof filename !== "string" ||
    !SAFE_TARBALL_FILENAME_PATTERN.test(filename) ||
    filename === "." ||
    filename === ".." ||
    path.basename(filename) !== filename
  ) {
    throw new Error(`npm pack returned invalid tarball filename "${String(filename)}"`);
  }
  const files = entry.files;
  if (!Array.isArray(files)) {
    throw new Error("npm pack --json entry is missing files array");
  }
  const filePaths = files.map((item) => {
    if (
      item === null ||
      typeof item !== "object" ||
      typeof (item as Record<string, unknown>).path !== "string"
    ) {
      throw new Error("npm pack --json contains an invalid file descriptor");
    }
    return (item as { path: string }).path;
  });
  const integrity =
    typeof entry.integrity === "string" && entry.integrity.length > 0 ? entry.integrity : null;
  return { filename, files: filePaths, integrity };
}

export function sanitizeNpmPublishEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const lowerKey = key.toLowerCase();
    if (
      lowerKey === "github_token" ||
      lowerKey === "npm_token" ||
      lowerKey === "node_auth_token" ||
      lowerKey.startsWith("npm_config_")
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

export function collectSecretEnvValues(env: NodeJS.ProcessEnv): (string | undefined)[] {
  const values: (string | undefined)[] = [];
  for (const [key, value] of Object.entries(env)) {
    const lowerKey = key.toLowerCase();
    const isDirectSecret =
      lowerKey === "github_token" ||
      lowerKey === "npm_token" ||
      lowerKey === "node_auth_token" ||
      lowerKey === "actions_id_token_request_token" ||
      lowerKey === "actions_id_token_request_url";
    const isNpmConfigSecret =
      lowerKey.startsWith("npm_config_") && SECRET_CONFIG_KEY_PATTERN.test(lowerKey);
    if (isDirectSecret || isNpmConfigSecret) values.push(value);
  }
  return values;
}

export function parseReleaseUploadUrl(
  rawUploadUrl: string,
  assetName: string,
  owner?: string,
  repo?: string,
): string {
  const templateSuffix = "{?name,label}";
  const baseUrl = rawUploadUrl.endsWith(templateSuffix)
    ? rawUploadUrl.slice(0, -templateSuffix.length)
    : rawUploadUrl;
  if (baseUrl.includes("{") || baseUrl.includes("}")) {
    throw new Error("GitHub release upload_url contains unexpected template expression");
  }
  const parsed = new URL(baseUrl);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "uploads.github.com" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("GitHub release upload_url must use https://uploads.github.com");
  }
  if (owner !== undefined && repo !== undefined) {
    const expectedPrefix = `/repos/${owner}/${repo}/releases`;
    if (
      !parsed.pathname.startsWith(expectedPrefix) ||
      !UPLOAD_PATH_TAIL_PATTERN.test(parsed.pathname.slice(expectedPrefix.length))
    ) {
      throw new Error("GitHub release upload_url pathname does not match repository");
    }
  }
  parsed.searchParams.set("name", assetName);
  return parsed.toString();
}

export function githubHeaders(token: string, contentType?: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "repo-kit-release-runner",
    ...(contentType ? { "Content-Type": contentType } : {}),
  };
}

export async function drainResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancellation failures while cleaning up unused response bodies.
  }
}
