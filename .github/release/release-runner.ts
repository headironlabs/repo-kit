import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  GITHUB_API_ORIGIN,
  NPM_REGISTRY_ORIGIN,
  REQUEST_TIMEOUT_MS,
  assertCanonicalWorkspaceAndGit,
  drainResponse,
  githubHeaders,
  parsePackOutput,
  parseReleaseUploadUrl,
  parseRepository,
  readPackageManifest,
  readRegularFileNoFollow,
  requireNonEmptyEnv,
  sanitizeNpmPublishEnvironment,
  type ExecCommand,
} from "./release-io.ts";
import { MAX_TAR_DECOMPRESSED_BYTES, auditPackageContents } from "./tar-audit.ts";

export { parseReleaseUploadUrl, sanitizeNpmPublishEnvironment, type ExecCommand };

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_RELEASE_VERSION_LENGTH = 128;

export type FetchFunction = (input: string, init?: RequestInit) => Promise<Response>;

export interface ReleaseDependencies {
  readonly execFile?: ExecCommand;
  readonly fetch?: FetchFunction;
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  readonly onPublished?: (artifact: PublishedArtifactSummary) => void;
}

export interface PublishedArtifactSummary {
  readonly packageName: string;
  readonly version: string;
  readonly tagName: string;
  readonly tarballFileName: string;
  readonly sha256: string;
  readonly sha512Integrity: string;
}

export interface ParsedReleaseVersion {
  readonly version: string;
  readonly tagName: string;
  readonly npmDistTag: "latest" | "alpha" | "beta" | "rc" | "next";
  readonly isPrerelease: boolean;
}

export interface ReleaseResult extends PublishedArtifactSummary {
  readonly npmDistTag: string;
  readonly releaseUrl: string | null;
}

function isAsciiDigits(value: string): boolean {
  if (!value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function isPrereleaseIdentifier(value: string): boolean {
  if (!value) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isUpper = code >= 0x41 && code <= 0x5a;
    const isLower = code >= 0x61 && code <= 0x7a;
    if (!isDigit && !isUpper && !isLower && code !== 0x2d) return false;
  }
  return !(isAsciiDigits(value) && value.length > 1 && value.startsWith("0"));
}

export function parseReleaseVersion(rawVersion: string | undefined): ParsedReleaseVersion {
  if (rawVersion === undefined || rawVersion.length === 0) {
    throw new Error("Missing RELEASE_VERSION");
  }
  if (rawVersion.length > MAX_RELEASE_VERSION_LENGTH) {
    throw new Error("RELEASE_VERSION exceeds maximum length of 128 characters");
  }
  if (rawVersion.includes("+")) {
    throw new Error("RELEASE_VERSION must not contain build metadata");
  }
  const hyphenIndex = rawVersion.indexOf("-");
  const core = hyphenIndex === -1 ? rawVersion : rawVersion.slice(0, hyphenIndex);
  const prerelease = hyphenIndex === -1 ? null : rawVersion.slice(hyphenIndex + 1);
  const coreParts = core.split(".");
  if (
    coreParts.length !== 3 ||
    coreParts.some((part) => !isAsciiDigits(part) || (part.length > 1 && part.startsWith("0")))
  ) {
    throw new Error(`Invalid canonical SemVer RELEASE_VERSION "${rawVersion}"`);
  }
  if (prerelease === null) {
    return {
      version: rawVersion,
      tagName: `v${rawVersion}`,
      npmDistTag: "latest",
      isPrerelease: false,
    };
  }
  const identifiers = prerelease.split(".");
  if (identifiers.some((identifier) => !isPrereleaseIdentifier(identifier))) {
    throw new Error(`Invalid prerelease identifier in RELEASE_VERSION "${rawVersion}"`);
  }
  const first = identifiers[0]!;
  const npmDistTag = first === "alpha" || first === "beta" || first === "rc" ? first : "next";
  return { version: rawVersion, tagName: `v${rawVersion}`, npmDistTag, isPrerelease: true };
}

function fetchOptions(
  method: string,
  headers: Record<string, string>,
  body?: RequestInit["body"],
): RequestInit {
  return {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(body !== undefined ? { body } : {}),
  };
}

async function assertNoRemoteCollisions(
  fetchImpl: FetchFunction,
  owner: string,
  repo: string,
  packageName: string,
  parsedVersion: ParsedReleaseVersion,
  githubSha: string,
  githubToken: string,
): Promise<void> {
  const encodedTag = encodeURIComponent(parsedVersion.tagName);
  const releaseResponse = await fetchImpl(
    `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/releases/tags/${encodedTag}`,
    fetchOptions("GET", githubHeaders(githubToken)),
  );
  await drainResponse(releaseResponse);
  if (releaseResponse.status !== 404) {
    throw new Error(
      `GitHub release for tag ${parsedVersion.tagName} check returned ${releaseResponse.status}`,
    );
  }
  const refResponse = await fetchImpl(
    `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/git/ref/tags/${encodedTag}`,
    fetchOptions("GET", githubHeaders(githubToken)),
  );
  if (refResponse.status === 200) {
    const body: unknown = await refResponse.json();
    const refObject =
      body !== null && typeof body === "object"
        ? (body as { object?: { type?: unknown; sha?: unknown } }).object
        : undefined;
    if (refObject?.type !== "commit" || refObject?.sha !== githubSha) {
      throw new Error(
        `Existing tag ${parsedVersion.tagName} does not point to commit ${githubSha}`,
      );
    }
  } else {
    await drainResponse(refResponse);
    if (refResponse.status !== 404) {
      throw new Error(
        `GitHub tag ref check for ${parsedVersion.tagName} returned ${refResponse.status}`,
      );
    }
  }
  const npmUrl = `${NPM_REGISTRY_ORIGIN}/${encodeURIComponent(packageName)}/${encodeURIComponent(parsedVersion.version)}`;
  const npmResponse = await fetchImpl(
    npmUrl,
    fetchOptions("GET", { Accept: "application/json", "User-Agent": "repo-kit-release-runner" }),
  );
  await drainResponse(npmResponse);
  if (npmResponse.status !== 404) {
    throw new Error(
      `npm registry check for ${packageName}@${parsedVersion.version} returned ${npmResponse.status}`,
    );
  }
}

async function createAndUploadRelease(
  fetchImpl: FetchFunction,
  owner: string,
  repo: string,
  artifact: PublishedArtifactSummary,
  parsedVersion: ParsedReleaseVersion,
  githubSha: string,
  githubToken: string,
  tarballBytes: Buffer,
): Promise<string | null> {
  const checksumContent = `${artifact.sha256}  ${artifact.tarballFileName}\n`;
  const body = [
    `Package: \`${artifact.packageName}@${artifact.version}\``,
    `npm dist-tag: \`${parsedVersion.npmDistTag}\``,
    `Tarball: \`${artifact.tarballFileName}\``,
    `SHA-256: \`${artifact.sha256}\``,
    `SHA-512 integrity: \`${artifact.sha512Integrity}\``,
  ].join("\n");
  const createResponse = await fetchImpl(
    `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/releases`,
    fetchOptions(
      "POST",
      githubHeaders(githubToken, "application/json"),
      JSON.stringify({
        tag_name: parsedVersion.tagName,
        target_commitish: githubSha,
        name: `${artifact.packageName} ${parsedVersion.tagName}`,
        prerelease: parsedVersion.isPrerelease,
        generate_release_notes: true,
        body,
      }),
    ),
  );
  if (!createResponse.ok) {
    await drainResponse(createResponse);
    throw new Error(`Failed to create GitHub release (HTTP ${createResponse.status})`);
  }
  const created: unknown = await createResponse.json();
  const createdRecord =
    created !== null && typeof created === "object" ? (created as Record<string, unknown>) : null;
  if (!createdRecord || typeof createdRecord.upload_url !== "string" || !createdRecord.upload_url) {
    throw new Error("GitHub release response is missing upload_url");
  }
  const tarballUploadUrl = parseReleaseUploadUrl(
    createdRecord.upload_url,
    artifact.tarballFileName,
    owner,
    repo,
  );
  const tarballResponse = await fetchImpl(
    tarballUploadUrl,
    fetchOptions(
      "POST",
      githubHeaders(githubToken, "application/gzip"),
      new Uint8Array(tarballBytes),
    ),
  );
  await drainResponse(tarballResponse);
  if (!tarballResponse.ok) {
    throw new Error(`Failed to upload tarball asset (HTTP ${tarballResponse.status})`);
  }
  const checksumFileName = `${artifact.tarballFileName}.sha256`;
  const checksumUploadUrl = parseReleaseUploadUrl(
    createdRecord.upload_url,
    checksumFileName,
    owner,
    repo,
  );
  const checksumResponse = await fetchImpl(
    checksumUploadUrl,
    fetchOptions("POST", githubHeaders(githubToken, "text/plain; charset=utf-8"), checksumContent),
  );
  await drainResponse(checksumResponse);
  if (!checksumResponse.ok) {
    throw new Error(`Failed to upload checksum asset (HTTP ${checksumResponse.status})`);
  }
  return typeof createdRecord.html_url === "string" ? createdRecord.html_url : null;
}

export async function runRelease(dependencies: ReleaseDependencies): Promise<ReleaseResult> {
  const execFile = dependencies.execFile ?? execFileSync;
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  const { env } = dependencies;
  if (env.GITHUB_ACTIONS !== "true") throw new Error("Release must run inside GitHub Actions");
  if (env.GITHUB_REF !== "refs/heads/main")
    throw new Error("Release must run from refs/heads/main");
  const githubSha = requireNonEmptyEnv(env, "GITHUB_SHA");
  if (!COMMIT_SHA_PATTERN.test(githubSha)) throw new Error(`Invalid GITHUB_SHA "${githubSha}"`);
  const githubToken = requireNonEmptyEnv(env, "GITHUB_TOKEN");
  requireNonEmptyEnv(env, "ACTIONS_ID_TOKEN_REQUEST_URL");
  requireNonEmptyEnv(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const { owner, repo } = parseRepository(requireNonEmptyEnv(env, "GITHUB_REPOSITORY"));
  const parsedVersion = parseReleaseVersion(env.RELEASE_VERSION);
  const canonicalRoot = assertCanonicalWorkspaceAndGit(
    dependencies.workspaceRoot,
    githubSha,
    execFile,
  );
  const manifest = readPackageManifest(canonicalRoot, parsedVersion.version, owner, repo);

  await assertNoRemoteCollisions(
    fetchImpl,
    owner,
    repo,
    manifest.name,
    parsedVersion,
    githubSha,
    githubToken,
  );

  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-release-"));
  try {
    const rawPack = String(
      execFile(
        "npm",
        ["pack", "--json", "--ignore-scripts", "--pack-destination", temporaryDirectory],
        {
          cwd: canonicalRoot,
          encoding: "utf8",
          shell: false,
        },
      ),
    );
    const packEntry = parsePackOutput(rawPack);
    const tarballPath = path.join(temporaryDirectory, packEntry.filename);
    const tarballBytes = readRegularFileNoFollow(tarballPath, MAX_TAR_DECOMPRESSED_BYTES);
    if (tarballBytes.length === 0) throw new Error("Packed tarball must not be empty");
    auditPackageContents(packEntry.files, tarballBytes, manifest);
    const sha256 = createHash("sha256").update(tarballBytes).digest("hex");
    const sha512Integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
    if (packEntry.integrity !== null && packEntry.integrity !== sha512Integrity) {
      throw new Error("Tarball SHA-512 integrity does not match npm pack JSON metadata");
    }

    execFile(
      "npm",
      [
        "stage",
        "publish",
        tarballPath,
        "--provenance",
        "--access",
        "public",
        "--ignore-scripts",
        "--registry",
        `${NPM_REGISTRY_ORIGIN}/`,
        "--userconfig",
        "/dev/null",
        "--tag",
        parsedVersion.npmDistTag,
      ],
      {
        cwd: canonicalRoot,
        env: sanitizeNpmPublishEnvironment(env),
        stdio: "inherit",
        shell: false,
      },
    );

    const artifact: PublishedArtifactSummary = {
      packageName: manifest.name,
      version: parsedVersion.version,
      tagName: parsedVersion.tagName,
      tarballFileName: packEntry.filename,
      sha256,
      sha512Integrity,
    };
    dependencies.onPublished?.(artifact);
    const releaseUrl = await createAndUploadRelease(
      fetchImpl,
      owner,
      repo,
      artifact,
      parsedVersion,
      githubSha,
      githubToken,
      tarballBytes,
    );
    return { ...artifact, npmDistTag: parsedVersion.npmDistTag, releaseUrl };
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
