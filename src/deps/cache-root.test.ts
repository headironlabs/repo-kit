import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  TOOLS_CACHE_ROOT_ENV,
  WORKSPACE_ROOT_ENV,
  resolveMainWorktreeToolsRoot,
  resolveToolsCacheRoot,
  resolveWorkspaceRoot,
  tryCopyVerifiedMainWorktreeBinary,
} from "./cache-root.ts";
import { MANAGED_TOOLS, type ManagedToolSpec } from "./catalog.ts";
import { assertExistingAncestorDirectories } from "./fs-guards.ts";
import { defaultInstallDir, parseCliArgs, verifyToolBinary } from "./managed-binary.ts";

function sha256Of(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function makeFakeSpec(): ManagedToolSpec {
  return {
    name: "gitleaks",
    binaryName: "gitleaks",
    version: "9.9.9",
    versionArgs: ["--version"],
    matchVersion: (output, expected) => output.trim() === expected,
    releases: MANAGED_TOOLS.gitleaks.releases,
  };
}

test("resolveToolsCacheRoot respects explicit option, environment variable, and forbidden dirs", () => {
  const workspace = mkdtempSync(join(tmpdir(), "repo-kit-cache-ws-"));
  const shared = mkdtempSync(join(tmpdir(), "repo-kit-cache-ext-"));
  try {
    assert.equal(
      resolveToolsCacheRoot({ workspaceRoot: workspace, environment: {} }),
      join(resolve(workspace), ".cache", "repo-kit-tools"),
    );
    assert.equal(
      resolveToolsCacheRoot({
        workspaceRoot: workspace,
        environment: { [TOOLS_CACHE_ROOT_ENV]: shared },
      }),
      resolve(shared),
    );
    assert.equal(
      resolveWorkspaceRoot(undefined, { [WORKSPACE_ROOT_ENV]: workspace }),
      resolve(workspace),
    );
    assert.equal(
      resolveToolsCacheRoot({
        environment: { [WORKSPACE_ROOT_ENV]: workspace },
      }),
      join(resolve(workspace), ".cache", "repo-kit-tools"),
    );
    assert.equal(
      resolveToolsCacheRoot({
        environment: {
          [WORKSPACE_ROOT_ENV]: workspace,
          [TOOLS_CACHE_ROOT_ENV]: ".shared-tools",
        },
      }),
      join(resolve(workspace), ".shared-tools"),
    );
    assert.throws(
      () =>
        resolveToolsCacheRoot({
          environment: {
            [WORKSPACE_ROOT_ENV]: workspace,
            [TOOLS_CACHE_ROOT_ENV]: join("node_modules", "tools"),
          },
        }),
      /node_modules\//,
    );
    assert.throws(
      () => resolveWorkspaceRoot(`${workspace}\0bad`, {}),
      /workspaceRoot must not contain NUL bytes/,
    );
    assert.throws(
      () => resolveWorkspaceRoot(undefined, { [WORKSPACE_ROOT_ENV]: `${workspace}\0bad` }),
      /REPO_KIT_WORKSPACE_ROOT must not contain NUL bytes/,
    );
    assert.equal(
      resolveToolsCacheRoot({
        workspaceRoot: workspace,
        cacheRoot: join(shared, "override"),
        environment: { [TOOLS_CACHE_ROOT_ENV]: shared },
      }),
      join(resolve(shared), "override"),
    );
    assert.equal(
      defaultInstallDir(MANAGED_TOOLS.gitleaks, workspace, shared),
      join(resolve(shared), "gitleaks", "8.30.1"),
    );
    assert.throws(
      () => resolveToolsCacheRoot({ workspaceRoot: workspace, cacheRoot: "   " }),
      /non-empty/,
    );
    assert.throws(
      () => resolveToolsCacheRoot({ workspaceRoot: workspace, cacheRoot: `${shared}\0bad` }),
      /NUL/,
    );
    assert.throws(
      () =>
        resolveToolsCacheRoot({
          workspaceRoot: workspace,
          cacheRoot: join(workspace, "node_modules", "tools"),
        }),
      /node_modules\//,
    );
    assert.throws(
      () =>
        resolveToolsCacheRoot({
          workspaceRoot: workspace,
          cacheRoot: join(workspace, "target", "tools"),
        }),
      /target\//,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(shared, { recursive: true, force: true });
  }
});

test("assertExistingAncestorDirectories enforces symlink and mode safety outside workspaceRoot", () => {
  const workspace = mkdtempSync(join(tmpdir(), "repo-kit-ext-ws-"));
  const external = mkdtempSync(join(tmpdir(), "repo-kit-ext-dir-"));
  try {
    const safeDir = join(external, "cache", "tools");
    mkdirSync(safeDir, { recursive: true, mode: 0o755 });
    assertExistingAncestorDirectories(join(safeDir, "gitleaks"), workspace);

    const linkedParent = join(external, "linked");
    symlinkSync(safeDir, linkedParent);
    assert.throws(
      () => assertExistingAncestorDirectories(join(linkedParent, "gitleaks"), workspace),
      /non-symlink directory/,
    );

    if (process.platform !== "win32" && typeof process.getuid === "function") {
      const stickyParent = join(external, "sticky-parent");
      mkdirSync(stickyParent, { mode: 0o755 });
      if (process.getuid() === 0) {
        chmodSync(stickyParent, 0o1777);
        assertExistingAncestorDirectories(join(stickyParent, "not-yet-created"), workspace);
        assert.throws(
          () => assertExistingAncestorDirectories(stickyParent, workspace),
          /group\/world write/,
        );
      } else {
        assertExistingAncestorDirectories(join(tmpdir(), "repo-kit-nonexistent-cache"), workspace);
        assert.throws(() => assertExistingAncestorDirectories(tmpdir(), workspace), /write/);
      }
      const writableDir = join(external, "writable");
      mkdirSync(writableDir, { mode: 0o755 });
      chmodSync(writableDir, 0o777);
      assert.throws(
        () => assertExistingAncestorDirectories(join(writableDir, "gitleaks"), workspace),
        /group\/world write/,
      );
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  }
});

test("tryCopyVerifiedMainWorktreeBinary copies verified binary from linked git worktree main cache", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-wt-test-"));
  const mainRepo = join(root, "main");
  const linkedWorktree = join(root, "linked");
  try {
    mkdirSync(mainRepo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "dev"], { cwd: mainRepo });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { cwd: mainRepo },
    );
    execFileSync("git", ["worktree", "add", "-q", "-b", "feature", linkedWorktree], {
      cwd: mainRepo,
    });
    assert.equal(resolveMainWorktreeToolsRoot(mainRepo), undefined);
    assert.equal(
      resolveMainWorktreeToolsRoot(linkedWorktree),
      join(mainRepo, ".cache", "repo-kit-tools"),
    );

    const spec = makeFakeSpec();
    const mainCacheBinDir = join(mainRepo, ".cache", "repo-kit-tools", spec.name, spec.version);
    mkdirSync(mainCacheBinDir, { recursive: true, mode: 0o755 });
    const srcBin = join(mainCacheBinDir, spec.binaryName);
    writeFileSync(srcBin, "#!/bin/sh\necho 9.9.9\n", "utf8");
    chmodSync(srcBin, 0o755);
    const validSha = sha256Of(srcBin);

    const destInstallDir = join(
      linkedWorktree,
      ".cache",
      "repo-kit-tools",
      spec.name,
      spec.version,
    );
    const copied = tryCopyVerifiedMainWorktreeBinary(
      spec,
      { url: "https://example.invalid/a.tar.gz", sha256: "0".repeat(64), binarySha256: validSha },
      destInstallDir,
      linkedWorktree,
      verifyToolBinary,
    );
    assert.equal(copied, join(destInstallDir, spec.binaryName));

    const tampered = tryCopyVerifiedMainWorktreeBinary(
      spec,
      {
        url: "https://example.invalid/a.tar.gz",
        sha256: "0".repeat(64),
        binarySha256: "f".repeat(64),
      },
      join(linkedWorktree, ".cache", "repo-kit-tools", "tampered"),
      linkedWorktree,
      verifyToolBinary,
    );
    assert.equal(tampered, undefined);

    const selfCopy = tryCopyVerifiedMainWorktreeBinary(
      spec,
      { url: "https://example.invalid/a.tar.gz", sha256: "0".repeat(64), binarySha256: validSha },
      mainCacheBinDir,
      linkedWorktree,
      verifyToolBinary,
    );
    assert.equal(selfCopy, undefined);

    const fileObstacleRoot = join(mainRepo, ".cache", "repo-kit-tools", "obstacle");
    rmSync(join(mainRepo, ".cache", "repo-kit-tools", spec.name), { recursive: true, force: true });
    writeFileSync(join(mainRepo, ".cache", "repo-kit-tools", spec.name), "not-a-directory", "utf8");
    const enotdirMiss = tryCopyVerifiedMainWorktreeBinary(
      spec,
      { url: "https://example.invalid/a.tar.gz", sha256: "0".repeat(64), binarySha256: validSha },
      fileObstacleRoot,
      linkedWorktree,
      verifyToolBinary,
    );
    assert.equal(enotdirMiss, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseCliArgs accepts --cache-root", () => {
  const parsed = parseCliArgs([
    "gitleaks",
    "setup",
    "--workspace-root",
    "/tmp/ws",
    "--cache-root",
    "/tmp/shared-cache",
  ]);
  assert.equal(parsed.cacheRoot, "/tmp/shared-cache");
  assert.equal(parsed.workspaceRoot, "/tmp/ws");
  assert.throws(() => parseCliArgs(["gitleaks", "setup", "--cache-root", "   "]), /path argument/);
});
