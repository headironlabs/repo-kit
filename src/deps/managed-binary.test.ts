import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MANAGED_TOOLS, type ManagedToolSpec } from "./catalog.ts";
import {
  assertOutsideForbiddenDirs,
  defaultInstallDir,
  findExtractedBinary,
  installFromArchive,
  installFromRawBinary,
  parseCliArgs,
  selectUniqueTarBinaryEntry,
  tryCopyVerifiedPrebakedBinary,
  withInstallLock,
} from "./managed-binary.ts";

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

function createFakeTarball(
  root: string,
  binaryName: string,
  content: string,
): {
  archivePath: string;
  archiveSha256: string;
  binarySha256: string;
} {
  const payloadDir = join(root, "payload", "pkg-1.0");
  mkdirSync(payloadDir, { recursive: true });
  const binPath = join(payloadDir, binaryName);
  writeFileSync(binPath, content, "utf8");
  chmodSync(binPath, 0o755);
  const binarySha256 = sha256Of(binPath);
  const archivePath = join(root, `${binaryName}.tar.gz`);
  const tar = spawnSync("tar", ["-czf", archivePath, "-C", join(root, "payload"), "pkg-1.0"], {
    encoding: "utf8",
  });
  assert.equal(tar.status, 0, tar.stderr);
  return { archivePath, archiveSha256: sha256Of(archivePath), binarySha256 };
}

test("defaultInstallDir resolves under consumer workspaceRoot, not packageRoot", () => {
  const dir = defaultInstallDir(MANAGED_TOOLS.gitleaks, "/tmp/acme-workspace");
  assert.equal(dir, "/tmp/acme-workspace/.cache/repo-kit-tools/gitleaks/8.30.1");
});

test("assertOutsideForbiddenDirs rejects target/ and node_modules/ including via symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-forbid-"));
  try {
    mkdirSync(join(root, "target"), { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(join(root, "target"), join(root, "target-link"));

    assert.throws(
      () => assertOutsideForbiddenDirs(join(root, "target", "tools"), root, "gitleaks"),
      /target\//,
    );
    assert.throws(
      () => assertOutsideForbiddenDirs(join(root, "node_modules", "tools"), root, "gitleaks"),
      /node_modules\//,
    );
    assert.throws(
      () =>
        assertOutsideForbiddenDirs(join(root, "node_modules", "..sneaky", "bin"), root, "gitleaks"),
      /node_modules\//,
    );
    assert.throws(
      () => assertOutsideForbiddenDirs(join(root, "target-link", "tools"), root, "gitleaks"),
      /target\//,
    );
    assertOutsideForbiddenDirs(join(root, ".cache", "tools"), root, "gitleaks");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installFromArchive verifies archive and binary SHA-256 and rejects tampering", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-install-"));
  try {
    const spec = makeFakeSpec();
    const fake = createFakeTarball(root, "gitleaks", "#!/bin/sh\necho 9.9.9\n");
    const installDir = join(root, ".cache", "gitleaks", "9.9.9");

    assert.equal(selectUniqueTarBinaryEntry(fake.archivePath, "gitleaks"), "pkg-1.0/gitleaks");
    const installed = installFromArchive(
      spec,
      fake.archivePath,
      fake.archiveSha256,
      fake.binarySha256,
      installDir,
      root,
    );
    assert.equal(installed, join(installDir, "gitleaks"));

    assert.throws(
      () =>
        installFromArchive(
          spec,
          fake.archivePath,
          "0".repeat(64),
          fake.binarySha256,
          join(root, ".cache", "bad-archive"),
          root,
        ),
      /SHA-256 mismatch/,
    );
    assert.throws(
      () =>
        installFromArchive(
          spec,
          fake.archivePath,
          fake.archiveSha256,
          "0".repeat(64),
          join(root, ".cache", "bad-binary"),
          root,
        ),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installFromRawBinary copies, chmods, verifies SHA-256, and rejects tampering or symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-raw-"));
  try {
    const spec: ManagedToolSpec = {
      name: "gitleaks",
      binaryName: "gitleaks",
      version: "9.9.9",
      archiveFormat: "raw",
      versionArgs: ["--version"],
      matchVersion: (output, expectedVersion) => output.trim() === `v${expectedVersion}`,
      releases: MANAGED_TOOLS.gitleaks.releases,
    };
    const sourcePath = join(root, "downloaded-raw-tool");
    writeFileSync(sourcePath, "#!/bin/sh\necho v9.9.9\n", "utf8");
    chmodSync(sourcePath, 0o600);
    const validDigest = sha256Of(sourcePath);

    const installDir = join(root, ".cache", "gitleaks", "9.9.9");
    const installed = installFromRawBinary(
      spec,
      sourcePath,
      validDigest,
      validDigest,
      installDir,
      root,
    );
    assert.equal(installed, join(installDir, "gitleaks"));
    assert.equal(statSync(installed).mode & 0o777, 0o755);
    assert.deepEqual(readdirSync(installDir), ["gitleaks"]);

    const badDigestDir = join(root, ".cache", "raw-bad-digest");
    assert.throws(
      () =>
        installFromRawBinary(spec, sourcePath, "0".repeat(64), "0".repeat(64), badDigestDir, root),
      /SHA-256 mismatch/,
    );
    assert.deepEqual(readdirSync(badDigestDir), []);

    assert.throws(
      () =>
        installFromRawBinary(
          spec,
          sourcePath,
          validDigest,
          "0".repeat(64),
          join(root, ".cache", "raw-mismatched-spec"),
          root,
        ),
      /matching archive and binary SHA-256/,
    );

    const symlinkPath = join(root, "raw-tool-link");
    symlinkSync(sourcePath, symlinkPath);
    assert.throws(
      () =>
        installFromRawBinary(
          spec,
          symlinkPath,
          validDigest,
          validDigest,
          join(root, ".cache", "raw-symlink"),
          root,
        ),
      /regular non-symlink file/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findExtractedBinary rejects symlinks inside extracted directories", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-symlink-"));
  try {
    const real = join(root, "real");
    writeFileSync(real, "bin", "utf8");
    const unpack = join(root, "unpack");
    mkdirSync(unpack);
    symlinkSync(real, join(unpack, "gitleaks"));
    assert.throws(() => findExtractedBinary(unpack, "gitleaks"), /unexpected symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tryCopyVerifiedPrebakedBinary copies valid binary and falls back on tampered binary", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-prebaked-"));
  try {
    const spec = makeFakeSpec();
    const prebakedRoot = join(root, "prebaked");
    const binDir = join(prebakedRoot, spec.name, spec.version);
    mkdirSync(binDir, { recursive: true });
    const srcBin = join(binDir, spec.binaryName);
    writeFileSync(srcBin, "#!/bin/sh\necho 9.9.9\n", "utf8");
    chmodSync(srcBin, 0o755);
    const validSha = sha256Of(srcBin);

    const okInstall = join(root, ".cache", "ok");
    const copied = tryCopyVerifiedPrebakedBinary(
      spec,
      {
        url: "https://example.invalid/a.tar.gz",
        sha256: "0".repeat(64),
        binarySha256: validSha,
      },
      okInstall,
      root,
      prebakedRoot,
    );
    assert.equal(copied, join(okInstall, "gitleaks"));

    const tampered = tryCopyVerifiedPrebakedBinary(
      spec,
      {
        url: "https://example.invalid/a.tar.gz",
        sha256: "0".repeat(64),
        binarySha256: "f".repeat(64),
      },
      join(root, ".cache", "tampered"),
      root,
      prebakedRoot,
    );
    assert.equal(tampered, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("withInstallLock reclaims stale owner entries from exited processes", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-kit-deps-lock-"));
  try {
    const lockDir = join(root, "tool.lock");
    mkdirSync(lockDir, { mode: 0o700 });
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    assert.equal(exited.status, 0);
    assert.ok(typeof exited.pid === "number" && exited.pid > 0);
    const deadOwner = join(lockDir, `owner-${exited.pid}-stale.json`);
    writeFileSync(deadOwner, JSON.stringify({ pid: exited.pid, token: "stale" }), "utf8");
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

test("parseCliArgs parses setup, verify, and exec flags including pnpm", () => {
  const parsed = parseCliArgs([
    "pnpm",
    "exec",
    "--workspace-root",
    "/tmp/ws",
    "--prebaked-root",
    "/opt/tools",
    "--",
    "install",
    "--frozen-lockfile",
  ]);
  assert.equal(parsed.tool, "pnpm");
  assert.equal(parsed.command, "exec");
  assert.equal(parsed.workspaceRoot, "/tmp/ws");
  assert.equal(parsed.prebakedRoot, "/opt/tools");
  assert.deepEqual(parsed.execArgs, ["install", "--frozen-lockfile"]);
  assert.throws(() => parseCliArgs(["unknown", "setup"]), /Unknown managed tool/);
});
