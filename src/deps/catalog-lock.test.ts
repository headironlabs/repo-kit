import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANAGED_TOOLS, resolveHostRelease, resolveToolSpec } from "./catalog.ts";
import { assertRegularDirectory, withInstallLock } from "./install-lock.ts";

test("MANAGED_TOOLS pins 7 tools with 56 valid SHA-256 digests", () => {
  const names = Object.keys(MANAGED_TOOLS).sort();
  assert.deepEqual(names, [
    "actionlint",
    "gitleaks",
    "lychee",
    "pnpm",
    "shellcheck",
    "shfmt",
    "zizmor",
  ]);
  let digestCount = 0;
  for (const spec of Object.values(MANAGED_TOOLS)) {
    const archiveFormat = spec.archiveFormat ?? "tar.gz";
    assert.ok(archiveFormat === "tar.gz" || archiveFormat === "raw");
    assert.deepEqual(Object.keys(spec.releases).sort(), [
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
    ]);
    for (const release of Object.values(spec.releases)) {
      assert.match(release.url, /^https:\/\/github\.com\//);
      assert.match(release.sha256, /^[0-9a-f]{64}$/);
      assert.match(release.binarySha256, /^[0-9a-f]{64}$/);
      if (archiveFormat === "raw") {
        assert.equal(release.sha256, release.binarySha256);
      }
      digestCount += 2;
    }
  }
  assert.equal(digestCount, 56);
});

test("resolveToolSpec, resolveHostRelease, and matchVersion validate inputs strictly", () => {
  assert.equal(resolveToolSpec("pnpm").version, "12.25.1");
  assert.throws(() => resolveToolSpec("unknown-tool"), /Unknown managed tool/);
  assert.equal(
    resolveHostRelease(MANAGED_TOOLS.gitleaks, "linux", "x64", { isGlibc: true }).sha256.length,
    64,
  );
  assert.throws(
    () => resolveHostRelease(MANAGED_TOOLS.gitleaks, "linux", "x64", { isGlibc: false }),
    /Unsupported Linux libc/,
  );
  assert.throws(
    () => resolveHostRelease(MANAGED_TOOLS.gitleaks, "freebsd", "x64"),
    /Unsupported host target/,
  );
  assert.equal(MANAGED_TOOLS.pnpm.matchVersion("12.25.1\n", "12.25.1"), true);
  assert.equal(MANAGED_TOOLS.pnpm.matchVersion("12.24.0\n", "12.25.1"), false);
  assert.equal(MANAGED_TOOLS.actionlint.matchVersion("1.7.12\nbuilt with go\n", "1.7.12"), true);
  assert.equal(MANAGED_TOOLS.lychee.matchVersion("lychee 0.24.2\n", "0.24.2"), true);
  assert.equal(MANAGED_TOOLS.shfmt.matchVersion("v3.15.0\n", "3.15.0"), true);
  assert.equal(MANAGED_TOOLS.shfmt.matchVersion("v3.15.0-rc1\n", "3.15.0"), false);
  assert.equal(MANAGED_TOOLS.shfmt.matchVersion("v3.14.0\n", "3.15.0"), false);
});

test("assertRegularDirectory rejects symlinks and regular files", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-lock-"));
  try {
    const dir = join(root, "real-dir");
    const file = join(root, "plain-file");
    const link = join(root, "dir-link");
    mkdirSync(dir);
    writeFileSync(file, "x", "utf8");
    symlinkSync(dir, link);
    assert.equal(assertRegularDirectory(dir).isDirectory(), true);
    assert.throws(() => assertRegularDirectory(link), /regular non-symlink directory/);
    assert.throws(() => assertRegularDirectory(file), /regular non-symlink directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withInstallLock reclaims stale owner entries from exited processes", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-lock-stale-"));
  try {
    const child = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    assert.equal(child.status, 0);
    assert.ok(typeof child.pid === "number" && child.pid > 0);
    const lockDir = join(root, "tool.lock");
    mkdirSync(lockDir, { mode: 0o700 });
    const deadOwner = join(lockDir, `owner-${child.pid}-stale.json`);
    writeFileSync(deadOwner, JSON.stringify({ pid: child.pid, token: "stale" }), "utf8");
    const past = new Date(Date.now() - 60_000);
    utimesSync(deadOwner, past, past);
    const result = withInstallLock(lockDir, () => "acquired", {
      timeoutMs: 2_000,
      pollMs: 20,
      staleUnownedMs: 1_000,
    });
    assert.equal(result, "acquired");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withInstallLock times out on unremovable stale subdir and rejects async callbacks", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-lock-stuck-"));
  try {
    const lockDir = join(root, "stuck.lock");
    const nested = join(lockDir, "nested");
    mkdirSync(nested, { recursive: true, mode: 0o700 });
    writeFileSync(join(nested, "marker"), "x", "utf8");
    const past = new Date(Date.now() - 60_000);
    utimesSync(nested, past, past);
    utimesSync(lockDir, past, past);
    assert.throws(
      () =>
        withInstallLock(lockDir, () => "never", {
          timeoutMs: 150,
          pollMs: 20,
          staleUnownedMs: 1_000,
        }),
      /Timed out waiting for install lock/,
    );

    const asyncLock = join(root, "async.lock");
    assert.throws(
      () => withInstallLock(asyncLock, (() => Promise.resolve("bad")) as unknown as () => never),
      /synchronous callback/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
