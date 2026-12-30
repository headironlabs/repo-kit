import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { collectSecretEnvValues } from "./release-io.ts";
import {
  parseReleaseUploadUrl,
  parseReleaseVersion,
  runRelease,
  sanitizeNpmPublishEnvironment,
  type ExecCommand,
  type FetchFunction,
  type PublishedArtifactSummary,
} from "./release-runner.ts";

const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";
const LEGACY_TOKEN_UPPER = ["NODE", "AUTH", "TOKEN"].join("_");
const LEGACY_TOKEN_LOWER = LEGACY_TOKEN_UPPER.toLowerCase();
const NPM_CONFIG_SECRET_KEY = ["npm_config_//registry.npmjs.org/:_", "auth", "Token"].join("");
const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.js",
  "dist/index.d.ts",
  "scripts/download-release.sh",
  "scripts/pnpm.sh",
];

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

function createWorkspace(overrides?: Record<string, unknown>): string {
  const workspace = mkdtempSync(path.join(tmpdir(), "repo-kit-release-test-"));
  temporaryDirectories.push(workspace);
  const manifest = {
    name: "@acme/ledger",
    version: "1.2.3",
    repository: { type: "git", url: "git+https://github.com/acme/ledger.git" },
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    bin: { ledger: "./dist/index.js" },
    ...overrides,
  };
  writeFileSync(path.join(workspace, "package.json"), JSON.stringify(manifest, null, 2), "utf8");
  return workspace;
}

function buildMinimalTarball(files: readonly string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const file of files) {
    const content = Buffer.from(`content:${file}`, "utf8");
    const header = Buffer.alloc(512);
    header.write(`package/${file}`, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += header[index]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    const remainder = content.length % 512;
    chunks.push(
      remainder === 0 ? content : Buffer.concat([content, Buffer.alloc(512 - remainder)]),
    );
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: VALID_SHA,
    GITHUB_REPOSITORY: "acme/ledger",
    GITHUB_TOKEN: "ghs_test_token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/request",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc_request_token",
    RELEASE_VERSION: "1.2.3",
    NPM_TOKEN: "should-be-stripped",
    [LEGACY_TOKEN_UPPER]: "should-also-be-stripped",
    [NPM_CONFIG_SECRET_KEY]: "config-secret",
    NPM_CONFIG_REGISTRY: "https://evil.example/",
    ...overrides,
  };
}

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function createFakeExec(
  workspace: string,
  tarballBytes: Buffer,
  options?: {
    readonly headSha?: string;
    readonly dirtyOutput?: string;
    readonly packFilename?: string;
    readonly packIntegrity?: string;
    readonly onPublish?: (args: readonly string[], env: NodeJS.ProcessEnv | undefined) => void;
  },
): ExecCommand {
  const filename = options?.packFilename ?? "acme-ledger-1.2.3.tgz";
  const integrity =
    options?.packIntegrity ??
    `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
  return (command, args, execOptions) => {
    if (command === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return `${workspace}\n`;
    }
    if (command === "git" && args[0] === "rev-parse" && args[1] === "HEAD") {
      return `${options?.headSha ?? VALID_SHA}\n`;
    }
    if (command === "git" && args[0] === "status") {
      return options?.dirtyOutput ?? "";
    }
    if (command === "npm" && args[0] === "pack") {
      const destination = args[args.indexOf("--pack-destination") + 1]!;
      writeFileSync(path.join(destination, filename), tarballBytes);
      return JSON.stringify([
        { filename, integrity, files: REQUIRED_FILES.map((file) => ({ path: file })) },
      ]);
    }
    if (command === "npm" && args[0] === "stage" && args[1] === "publish") {
      options?.onPublish?.(args, execOptions.env);
      return "";
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };
}

function createFakeFetch(
  calls: RecordedCall[],
  overrides?: {
    readonly releaseGetStatus?: number;
    readonly refGetStatus?: number;
    readonly refGetBody?: unknown;
    readonly npmGetStatus?: number;
    readonly uploadUrl?: string;
    readonly createStatus?: number;
  },
): FetchFunction {
  return async (input, init) => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: input, method, headers, body: init?.body });
    if (method === "GET" && input.includes("/releases/tags/")) {
      return new Response("{}", { status: overrides?.releaseGetStatus ?? 404 });
    }
    if (method === "GET" && input.includes("/git/ref/tags/")) {
      return new Response(JSON.stringify(overrides?.refGetBody ?? {}), {
        status: overrides?.refGetStatus ?? 404,
      });
    }
    if (method === "GET" && input.startsWith("https://registry.npmjs.org/")) {
      return new Response("{}", { status: overrides?.npmGetStatus ?? 404 });
    }
    if (method === "POST" && input.endsWith("/releases")) {
      const uploadUrl =
        overrides?.uploadUrl ??
        "https://uploads.github.com/repos/acme/ledger/releases/1/assets{?name,label}";
      return new Response(
        JSON.stringify({
          upload_url: uploadUrl,
          html_url: "https://github.com/acme/ledger/releases/tag/v1.2.3",
        }),
        { status: overrides?.createStatus ?? 201 },
      );
    }
    if (method === "POST" && input.startsWith("https://uploads.github.com/")) {
      return new Response("{}", { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${method} ${input}`);
  };
}

describe("release-runner parsers and environment sanitization", () => {
  it("parses canonical SemVer and derives npm dist-tags without backtracking", () => {
    assert.deepEqual(parseReleaseVersion("1.2.3"), {
      version: "1.2.3",
      tagName: "v1.2.3",
      npmDistTag: "latest",
      isPrerelease: false,
    });
    assert.equal(parseReleaseVersion("1.2.3-alpha.1").npmDistTag, "alpha");
    assert.equal(parseReleaseVersion("1.2.3-beta.0").npmDistTag, "beta");
    assert.equal(parseReleaseVersion("1.2.3-rc.2").npmDistTag, "rc");
    assert.equal(parseReleaseVersion("1.2.3-canary.1").npmDistTag, "next");
    for (const bad of [
      "",
      "v1.2.3",
      "01.2.3",
      "1.02.3",
      "1.2.3+build.1",
      "1.2.3-",
      "1.2.3-01",
      "1.2",
      `${"1.".repeat(65)}0`,
    ]) {
      assert.throws(() => parseReleaseVersion(bad), Error, bad);
    }
  });

  it("sanitizes npm publish env, collects secret values, and validates upload_url", () => {
    const rawEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      GITHUB_TOKEN: "gh",
      NPM_TOKEN: "a",
      [LEGACY_TOKEN_UPPER]: "b",
      npm_token: "c",
      [LEGACY_TOKEN_LOWER]: "d",
      [NPM_CONFIG_SECRET_KEY]: "e",
      NPM_CONFIG_REGISTRY: "https://evil.example/",
    };
    assert.deepEqual(sanitizeNpmPublishEnvironment(rawEnv), { PATH: "/usr/bin" });
    const secrets = collectSecretEnvValues(rawEnv);
    assert.ok(secrets.includes("e"));
    assert.ok(secrets.includes("d"));
    assert.equal(
      parseReleaseUploadUrl(
        "https://uploads.github.com/repos/acme/ledger/releases/1/assets{?name,label}",
        "pkg.tgz",
        "acme",
        "ledger",
      ),
      "https://uploads.github.com/repos/acme/ledger/releases/1/assets?name=pkg.tgz",
    );
    for (const bad of [
      "http://uploads.github.com/repos/acme/ledger/releases/1/assets{?name,label}",
      "https://evil.example/repos/acme/ledger/releases/1/assets{?name,label}",
      "https://user:pass@uploads.github.com/repos/acme/ledger/releases/1/assets{?name,label}",
      "https://uploads.github.com:8443/repos/acme/ledger/releases/1/assets{?name,label}",
      "https://uploads.github.com/repos/other/repo/releases/1/assets{?name,label}",
      "https://uploads.github.com/repos/acme/ledger/releases/1/assets?x=1{?name,label}",
      "https://uploads.github.com/repos/acme/ledger/releases/1/assets#frag",
      "https://uploads.github.com/repos/acme/ledger/releases/1/assets{?other}",
    ]) {
      assert.throws(() => parseReleaseUploadUrl(bad, "pkg.tgz", "acme", "ledger"), Error, bad);
    }
  });
});

describe("release-runner execution paths", () => {
  it("publishes with OIDC provenance, pinned registry, and uploads release assets", async () => {
    const workspace = createWorkspace();
    const tarballBytes = buildMinimalTarball(REQUIRED_FILES);
    const calls: RecordedCall[] = [];
    let publishArgs: readonly string[] = [];
    let publishEnv: NodeJS.ProcessEnv | undefined;
    let publishedEvent: PublishedArtifactSummary | undefined;
    const result = await runRelease({
      workspaceRoot: workspace,
      env: baseEnv(),
      onPublished: (summary) => {
        publishedEvent = summary;
      },
      execFile: createFakeExec(workspace, tarballBytes, {
        onPublish: (args, env) => {
          publishArgs = args;
          publishEnv = env;
        },
      }),
      fetch: createFakeFetch(calls, {
        refGetStatus: 200,
        refGetBody: { object: { type: "commit", sha: VALID_SHA } },
      }),
    });

    const expectedSha256 = createHash("sha256").update(tarballBytes).digest("hex");
    const expectedSha512 = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
    assert.equal(result.sha256, expectedSha256);
    assert.equal(result.sha512Integrity, expectedSha512);
    assert.equal(publishedEvent?.sha256, expectedSha256);
    const expected = [
      "stage publish --provenance --access public --ignore-scripts",
      "--registry https://registry.npmjs.org/ --userconfig /dev/null --tag latest",
    ];
    assert.deepEqual(
      [publishArgs[0], publishArgs[1], ...publishArgs.slice(3)],
      expected.flatMap((part) => part.split(" ")),
    );
    assert.equal(path.basename(publishArgs[2] ?? ""), "acme-ledger-1.2.3.tgz");
    assert.equal(publishEnv?.GITHUB_TOKEN, undefined);
    assert.equal(publishEnv?.NPM_TOKEN, undefined);
    assert.equal(publishEnv?.[LEGACY_TOKEN_UPPER], undefined);
    assert.equal(publishEnv?.[NPM_CONFIG_SECRET_KEY], undefined);
    assert.equal(publishEnv?.NPM_CONFIG_REGISTRY, undefined);

    const npmLookup = calls.find((call) => call.url.startsWith("https://registry.npmjs.org/"));
    assert.equal(npmLookup?.headers.Authorization, undefined);
    assert.equal(npmLookup?.url, "https://registry.npmjs.org/%40acme%2Fledger/1.2.3");
    const uploads = calls.filter((call) => call.url.startsWith("https://uploads.github.com/"));
    assert.equal(uploads.length, 2);
    assert.equal(uploads[1]?.body, `${expectedSha256}  acme-ledger-1.2.3.tgz\n`);
  });
});

describe("release-runner workspace and remote guards", () => {
  it("rejects non-main ref, dirty tree, mismatched SHA, symlink workspace, and bad manifest", async () => {
    const workspace = createWorkspace();
    const tarballBytes = buildMinimalTarball(REQUIRED_FILES);
    const execFile = createFakeExec(workspace, tarballBytes);
    const fetchImpl = createFakeFetch([]);

    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv({ GITHUB_REF: "refs/heads/dev" }),
          execFile,
          fetch: fetchImpl,
        }),
      /refs\/heads\/main/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv({ GITHUB_ACTIONS: "false" }),
          execFile,
          fetch: fetchImpl,
        }),
      /GitHub Actions/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile: createFakeExec(workspace, tarballBytes, { dirtyOutput: "M scripts/pnpm.sh\n" }),
          fetch: fetchImpl,
        }),
      /working tree must be clean/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile: createFakeExec(workspace, tarballBytes, { headSha: "f".repeat(40) }),
          fetch: fetchImpl,
        }),
      /does not match GITHUB_SHA/,
    );
    const symlinkPath = path.join(path.dirname(workspace), `sym-${path.basename(workspace)}`);
    symlinkSync(workspace, symlinkPath);
    try {
      await assert.rejects(
        () =>
          runRelease({ workspaceRoot: symlinkPath, env: baseEnv(), execFile, fetch: fetchImpl }),
        /non-symlink directory/,
      );
    } finally {
      rmSync(symlinkPath, { force: true });
    }
    const privateWorkspace = createWorkspace({ private: true });
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: privateWorkspace,
          env: baseEnv(),
          execFile: createFakeExec(privateWorkspace, tarballBytes),
          fetch: fetchImpl,
        }),
      /private: true/,
    );
    const customRegistryWorkspace = createWorkspace({
      publishConfig: { registry: "https://other.example/" },
    });
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: customRegistryWorkspace,
          env: baseEnv(),
          execFile: createFakeExec(customRegistryWorkspace, tarballBytes),
          fetch: fetchImpl,
        }),
      /publishConfig\.registry/,
    );
    const wrongRepoWorkspace = createWorkspace({
      repository: { type: "git", url: "git+https://github.com/other/repo.git" },
    });
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: wrongRepoWorkspace,
          env: baseEnv(),
          execFile: createFakeExec(wrongRepoWorkspace, tarballBytes),
          fetch: fetchImpl,
        }),
      /repository\.url/,
    );
  });
});

describe("release-runner collision and asset guards", () => {
  it("fails closed on collisions, null ref JSON, integrity mismatch, bad filename, and upload_url", async () => {
    const workspace = createWorkspace();
    const tarballBytes = buildMinimalTarball(REQUIRED_FILES);
    const execFile = createFakeExec(workspace, tarballBytes);
    let publishedBeforeFailure = false;

    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile,
          fetch: createFakeFetch([], { releaseGetStatus: 200 }),
        }),
      /releases?.*200/i,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile,
          fetch: createFakeFetch([], { refGetStatus: 200, refGetBody: null }),
        }),
      /does not point to commit/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile,
          fetch: createFakeFetch([], { npmGetStatus: 200 }),
        }),
      /npm registry check.*200/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile: createFakeExec(workspace, tarballBytes, { packIntegrity: "sha512-wrong" }),
          fetch: createFakeFetch([]),
        }),
      /integrity does not match/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile: createFakeExec(workspace, tarballBytes, { packFilename: "../escape.tgz" }),
          fetch: createFakeFetch([]),
        }),
      /invalid tarball filename/,
    );
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile,
          onPublished: () => {
            publishedBeforeFailure = true;
          },
          fetch: createFakeFetch([], { createStatus: 500 }),
        }),
      /HTTP 500/,
    );
    assert.equal(publishedBeforeFailure, true);
    await assert.rejects(
      () =>
        runRelease({
          workspaceRoot: workspace,
          env: baseEnv(),
          execFile,
          fetch: createFakeFetch([], { uploadUrl: "https://attacker.example/upload{?name,label}" }),
        }),
      /uploads\.github\.com/,
    );
  });
});
