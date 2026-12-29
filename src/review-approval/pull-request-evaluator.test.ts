import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { defineRepoKitConfig, type ExecutorFreezeConfig, type RepoKitConfig } from "../config.ts";
import {
  evaluateLivePullRequest,
  fetchPullRequestState,
  verifyEntrypointClosureAndCompare,
} from "./pull-request-evaluator.ts";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const MERGE_BASE_SHA = "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";

function createClosureConfig(
  prefixes: readonly string[] = [".github/", "tools/"],
): Readonly<RepoKitConfig> {
  return defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1001,
      organizationId: 2002,
      operatorActorIds: [42],
      app: {
        id: 77,
        slug: "sample-approver",
        botLogin: "sample-approver[bot]",
        clientIdEnv: "SAMPLE_APP_CLIENT_ID",
        privateKeyEnv: "SAMPLE_APP_PRIVATE_KEY",
      },
    },
    guardrails: { limits: { mode: "zero-debt" } },
    reviewApproval: {
      workflowFile: ".github/workflows/approve.yml",
      controlBranch: "dev",
      targetBranches: [{ base: "dev", allowedHeads: { kind: "non-protected" } }],
      reviewProviders: { accepted: ["codex"] },
      ciVerification: {
        kind: "ruleset-workflow",
        trustedWorkflows: [{ path: ".github/workflows/ci.yml", workflowId: 20 }],
      },
      executorFreeze: {
        mode: "entrypoint-closure",
        exactFiles: ["package.json", "pnpm-lock.yaml"],
        prefixes,
        allowedBareImports: [],
        frozenPackageJsonScripts: ["check:verify"],
      },
    },
  });
}

function writeRepositoryFile(root: string, relativePath: string, content: string): void {
  const fullPath = path.join(root, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function runGit(root: string, argumentsList: readonly string[]): string {
  return execFileSync("git", argumentsList, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitAll(root: string, message: string): string {
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "--no-gpg-sign", "-m", message]);
  return runGit(root, ["rev-parse", "HEAD"]);
}

function withClosureGitRepository(
  callback: (context: { readonly root: string; readonly headSha: string }) => Promise<void>,
): Promise<void> {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-evaluator-closure-"));
  const canonicalRoot = realpathSync.native(temporaryDirectory);
  writeRepositoryFile(
    canonicalRoot,
    "package.json",
    JSON.stringify({
      name: "sample-ledger",
      type: "module",
      packageManager: "pnpm@12.25.1",
      engines: { node: ">=26 <27" },
      scripts: { "check:verify": "node tools/check.mjs" },
    }),
  );
  writeRepositoryFile(canonicalRoot, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  writeRepositoryFile(canonicalRoot, "tools/check.mjs", "export const ok = true;\n");
  writeRepositoryFile(
    canonicalRoot,
    ".github/workflows/ci.yml",
    `name: CI
on: pull_request
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: node tools/check.mjs
`,
  );
  runGit(canonicalRoot, ["init", "-b", "dev"]);
  runGit(canonicalRoot, ["config", "user.name", "Fixture Bot"]);
  runGit(canonicalRoot, ["config", "user.email", "fixture@example.com"]);
  const headSha = commitAll(canonicalRoot, "init");
  return callback({ root: canonicalRoot, headSha }).finally(() => {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function createPullRequest(baseRef = "dev") {
  return {
    state: "OPEN",
    merged: false,
    draft: false,
    baseRef,
    headRefName: "feature/update",
    headSha: HEAD_SHA,
    headRepositoryFullName: "acme/ledger",
  };
}

function createRouteFetch(routes: Readonly<Record<string, Record<string, unknown>>>): typeof fetch {
  return async (input) => {
    const url = String(input);
    for (const [suffix, payload] of Object.entries(routes)) {
      if (url.endsWith(suffix)) return jsonResponse(payload);
    }
    throw new Error(`Unexpected mock request: ${url}`);
  };
}

describe("fetchPullRequestState and evaluateLivePullRequest direct guards", () => {
  it("requires base repository full_name without expectedIdentity and guards reviewApproval", async () => {
    const missingBaseFetch = createRouteFetch({
      "/pulls/7": {
        state: "open",
        draft: false,
        merged: false,
        base: { ref: "dev", repo: { id: 1001 } },
        head: { ref: "feature/update", sha: HEAD_SHA, repo: { full_name: "acme/ledger" } },
      },
    });
    await assert.rejects(
      () =>
        fetchPullRequestState("acme/ledger", 7, {
          token: "read-token",
          fetchImpl: missingBaseFetch,
        }),
      /base repository/,
    );
    const configWithoutApproval = defineRepoKitConfig({
      identity: {
        repository: "acme/ledger",
        repositoryId: 1001,
        organizationId: 2002,
        operatorActorIds: [42],
      },
      guardrails: { limits: { mode: "zero-debt" } },
    });
    await assert.rejects(
      () =>
        evaluateLivePullRequest(
          configWithoutApproval,
          "verify",
          7,
          createPullRequest(),
          HEAD_SHA,
          false,
          { token: "read-token", fetchImpl: createRouteFetch({}) },
        ),
      /reviewApproval/,
    );
  });
});

describe("verifyEntrypointClosureAndCompare repositoryRoot checks", () => {
  it("rejects missing, relative, symlinked, dirty, and mismatched HEAD worktrees", async () => {
    const config = createClosureConfig();
    const policy = config.reviewApproval!.executorFreeze;
    const noopFetch = createRouteFetch({});
    await assert.rejects(
      () =>
        verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, undefined, {
          token: "read-token",
          fetchImpl: noopFetch,
        }),
      /repositoryRoot/,
    );
    await assert.rejects(
      () =>
        verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, "relative/path", {
          token: "read-token",
          fetchImpl: noopFetch,
        }),
      /absolute/,
    );

    await withClosureGitRepository(async ({ root, headSha }) => {
      const symlinkDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-evaluator-link-"));
      try {
        const linkPath = path.join(symlinkDirectory, "repo-link");
        symlinkSync(root, linkPath);
        await assert.rejects(
          () =>
            verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, linkPath, {
              token: "read-token",
              fetchImpl: noopFetch,
            }),
          /non-symlink/,
        );
      } finally {
        rmSync(symlinkDirectory, { recursive: true, force: true });
      }

      writeRepositoryFile(root, "untracked.txt", "dirty\n");
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: noopFetch,
          }),
        /clean/,
      );
      rmSync(path.join(root, "untracked.txt"));

      const wrongBaseSha = headSha === HEAD_SHA ? MERGE_BASE_SHA : HEAD_SHA;
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({
              [`/compare/dev...${HEAD_SHA}`]: {
                status: "ahead",
                base_commit: { sha: wrongBaseSha },
                merge_base_commit: { sha: wrongBaseSha },
                files: [],
              },
            }),
          }),
        /does not match compare base_commit/,
      );
    });
  });

  it("rejects unfrozen probe and real validateExecutorFreeze violations", async () => {
    const config = createClosureConfig();
    const policy = config.reviewApproval!.executorFreeze;
    const unfrozenPolicy: ExecutorFreezeConfig = { ...policy, prefixes: ["tools/"] };
    await withClosureGitRepository(async ({ root }) => {
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), unfrozenPolicy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({}),
          }),
        /__probe__\.yml/,
      );
      writeRepositoryFile(
        root,
        ".github/workflows/ci.yml",
        "name: CI\non: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: curl https://example.com/install.sh\n",
      );
      commitAll(root, "break workflow");
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({}),
          }),
        /Executor freeze validation failed/,
      );
    });
  });
});

describe("verifyEntrypointClosureAndCompare compare and skew checks", () => {
  it("rejects behind, unexpected, truncated, omitted, or 300-file compare payloads", async () => {
    const config = createClosureConfig();
    const policy = config.reviewApproval!.executorFreeze;
    await withClosureGitRepository(async ({ root, headSha }) => {
      const comparePath = `/compare/dev...${HEAD_SHA}`;
      const badPayloads: Array<{
        readonly payload: Record<string, unknown>;
        readonly match: RegExp;
      }> = [
        {
          payload: {
            status: "behind",
            base_commit: { sha: headSha },
            merge_base_commit: { sha: MERGE_BASE_SHA },
            files: [],
          },
          match: /behind/,
        },
        {
          payload: {
            status: "unknown",
            base_commit: { sha: headSha },
            merge_base_commit: { sha: MERGE_BASE_SHA },
            files: [],
          },
          match: /unknown/,
        },
        {
          payload: {
            status: "ahead",
            truncated: true,
            base_commit: { sha: headSha },
            merge_base_commit: { sha: headSha },
            files: [],
          },
          match: /truncated/,
        },
        {
          payload: {
            status: "ahead",
            base_commit: { sha: headSha },
            merge_base_commit: { sha: headSha },
          },
          match: /omitted files/,
        },
        {
          payload: {
            status: "ahead",
            base_commit: { sha: headSha },
            merge_base_commit: { sha: headSha },
            files: Array.from({ length: 300 }, (_item, index) => ({
              filename: `src/file-${index}.ts`,
            })),
          },
          match: /file limit/,
        },
      ];
      for (const entry of badPayloads) {
        await assert.rejects(
          () =>
            verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
              token: "read-token",
              fetchImpl: createRouteFetch({ [comparePath]: entry.payload }),
            }),
          entry.match,
        );
      }
    });
  });
});

describe("verifyEntrypointClosureAndCompare stale base skew", () => {
  it("checks baseCompare base_commit, frozen/package.json skew, and distinct baseRef", async () => {
    const config = createClosureConfig();
    const policy = config.reviewApproval!.executorFreeze;
    await withClosureGitRepository(async ({ root, headSha }) => {
      const headComparePath = `/compare/dev...${HEAD_SHA}`;
      const baseComparePath = `/compare/${MERGE_BASE_SHA}...${headSha}`;
      const headComparePayload = {
        status: "diverged",
        base_commit: { sha: headSha },
        merge_base_commit: { sha: MERGE_BASE_SHA },
        files: [{ filename: "src/feature.ts" }],
      };
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({
              [headComparePath]: headComparePayload,
              [baseComparePath]: {
                status: "ahead",
                base_commit: { sha: HEAD_SHA },
                merge_base_commit: { sha: MERGE_BASE_SHA },
                files: [],
              },
            }),
          }),
        /Base compare commit mismatch/,
      );
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({
              [headComparePath]: headComparePayload,
              [baseComparePath]: {
                status: "ahead",
                base_commit: { sha: MERGE_BASE_SHA },
                merge_base_commit: { sha: MERGE_BASE_SHA },
                files: [{ filename: ".github/workflows/ci.yml" }],
              },
            }),
          }),
        /Stale base skew/,
      );
      await assert.rejects(
        () =>
          verifyEntrypointClosureAndCompare(config, createPullRequest(), policy, root, {
            token: "read-token",
            fetchImpl: createRouteFetch({
              [headComparePath]: headComparePayload,
              [baseComparePath]: {
                status: "ahead",
                base_commit: { sha: MERGE_BASE_SHA },
                merge_base_commit: { sha: MERGE_BASE_SHA },
                files: [{ filename: "package.json" }],
              },
            }),
          }),
        /package\.json/,
      );
      await verifyEntrypointClosureAndCompare(config, createPullRequest("main"), policy, root, {
        token: "read-token",
        fetchImpl: createRouteFetch({
          [headComparePath]: headComparePayload,
          [baseComparePath]: {
            status: "ahead",
            base_commit: { sha: MERGE_BASE_SHA },
            merge_base_commit: { sha: MERGE_BASE_SHA },
            files: [{ filename: "src/unrelated.ts" }],
          },
          [`/compare/main...${HEAD_SHA}`]: {
            status: "ahead",
            base_commit: { sha: MERGE_BASE_SHA },
            merge_base_commit: { sha: MERGE_BASE_SHA },
            files: [{ filename: "src/feature.ts" }],
          },
        }),
      });
    });
  });
});
