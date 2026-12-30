import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildInitdbArgs,
  buildPgHbaConf,
  buildPostgresConf,
  buildSanitizedEnvironment,
  escapeConfigString,
  isTrustedPosixOwnershipAndMode,
  parsePostgresVersionOutput,
  redactSecret,
  resolvePostgresBinaries,
  tryResolvePostgresBinaries,
  validateFixtureDirPrefix,
  validateIdentifier,
  validateMajorVersion,
  validateOwnerMarker,
  validateSocketPathLength,
} from "./config.ts";

function writeFakeBinary(filePath: string, versionOutput: string, mode = 0o755): void {
  writeFileSync(filePath, `#!/usr/bin/env sh\nprintf '%s\\n' '${versionOutput}'\n`, "utf8");
  chmodSync(filePath, mode);
}

function createFakeVersionBinDir(root: string, version: string): string {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  for (const program of ["postgres", "initdb", "pg_ctl", "psql"] as const) {
    writeFakeBinary(join(binDir, program), `${program} (PostgreSQL) ${version}`);
  }
  return binDir;
}

describe("postgres fixture version and scalar validation", () => {
  it("parses PostgreSQL versions including distro suffixes and custom majors", () => {
    assert.equal(parsePostgresVersionOutput("postgres", "postgres (PostgreSQL) 18.4\n"), "18.4");
    assert.equal(
      parsePostgresVersionOutput(
        "postgres",
        "postgres (PostgreSQL) 18.4 (Ubuntu 18.4-1.pgdg26.04+1)",
      ),
      "18.4",
    );
    assert.equal(parsePostgresVersionOutput("initdb", "initdb (PostgreSQL) 18.0"), "18.0");
    assert.equal(parsePostgresVersionOutput("psql", "psql (PostgreSQL) 18rc1"), "18rc1");
    assert.equal(parsePostgresVersionOutput("postgres", "postgres (PostgreSQL) 17.9", 17), "17.9");
    assert.throws(() => parsePostgresVersionOutput("postgres", "postgres (PostgreSQL) 17.9"));
    assert.throws(() => parsePostgresVersionOutput("postgres", "postgres (PostgreSQL) 19.0"));
    assert.throws(() => parsePostgresVersionOutput("postgres", "postgres (PostgreSQL) 180.0"));
    assert.throws(() => parsePostgresVersionOutput("initdb", "postgres (PostgreSQL) 18.4"));
  });

  it("validates identifiers, prefixes, markers, major versions, escaping, redaction, and socket length", () => {
    assert.equal(validateIdentifier("acme_test", "database name"), "acme_test");
    assert.throws(() => validateIdentifier("Bad-Name", "database name"));
    assert.equal(validateFixtureDirPrefix("acme-pg-"), "acme-pg-");
    assert.throws(() => validateFixtureDirPrefix("acme-pg"));
    assert.throws(() => validateFixtureDirPrefix("../pg-"));
    assert.equal(validateOwnerMarker("acme.pg-fixture_1"), "acme.pg-fixture_1");
    assert.throws(() => validateOwnerMarker("BAD MARKER"));
    assert.equal(validateMajorVersion(18), 18);
    assert.throws(() => validateMajorVersion(13));
    assert.equal(escapeConfigString("/tmp/a'b", "dir"), "/tmp/a''b");
    assert.equal(escapeConfigString("/tmp/a\\b'c", "dir"), "/tmp/a\\\\b''c");
    assert.throws(() => escapeConfigString("/tmp/a\nb", "dir"));
    assert.equal(
      redactSecret("err pw=abc123 more abc123", "abc123"),
      "err pw=[redacted] more [redacted]",
    );
    validateSocketPathLength("/tmp/acme-pg-short/sock", 5432);
    assert.throws(() => validateSocketPathLength(`/tmp/${"a".repeat(100)}`, 5432));
  });
});

describe("postgres fixture configuration builders", () => {
  it("builds sanitized env, initdb args, postgresql.conf, and strict pg_hba.conf", () => {
    const env = buildSanitizedEnvironment(
      { binDir: "/opt/pg/bin", libDir: "/opt/pg/lib" },
      "/tmp/root",
      "/tmp/root/tmp",
      {},
      "acme-fixture",
    );
    assert.equal(env.HOME, "/tmp/root");
    assert.equal(env.TMPDIR, "/tmp/root/tmp");
    assert.equal(env.PSQLRC, "/dev/null");
    assert.equal(env.PGPASSFILE, "/dev/null");
    assert.equal(env.PGAPPNAME, "acme-fixture");
    assert.equal(env.PGHOST, undefined);
    assert.equal(env.PGOPTIONS, undefined);
    assert.equal(env.LD_PRELOAD, undefined);
    assert.equal(
      env[process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH"],
      "/opt/pg/lib",
    );
    const withPassword = buildSanitizedEnvironment(
      { binDir: "/opt/pg/bin", libDir: null },
      "/tmp/root",
      "/tmp/root/tmp",
      { PGPASSWORD: "secret" },
    );
    assert.equal(withPassword.PGPASSWORD, "secret");
    for (const disallowed of ["PATH", "PGPASSFILE", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]) {
      assert.throws(
        () =>
          buildSanitizedEnvironment(
            { binDir: "/opt/pg/bin", libDir: null },
            "/tmp/root",
            "/tmp/root/tmp",
            { [disallowed]: "/bad" },
          ),
        /Disallowed PostgreSQL fixture environment variable override/,
      );
    }
    assert.throws(
      () =>
        buildSanitizedEnvironment(
          { binDir: "/opt/pg/bin", libDir: null },
          "/tmp/root",
          "/tmp/root/tmp",
          { PGPASSWORD: "bad\nvalue" },
        ),
      /control characters/,
    );

    const args = buildInitdbArgs("/tmp/data", "/tmp/pw", "postgres");
    assert.ok(args.includes("--auth-local=scram-sha-256"));
    assert.ok(args.includes("--auth-host=scram-sha-256"));
    assert.ok(args.includes("--no-instructions"));

    assert.match(
      buildPostgresConf({ mode: "socket", port: 5432, socketDir: "/tmp/s", maxConnections: 16 }),
      /listen_addresses = ''/,
    );
    assert.match(
      buildPostgresConf({
        mode: "socket",
        port: 5432,
        socketDir: '/tmp/a,b "c"\\d\'e/s',
        maxConnections: 16,
      }),
      /unix_socket_directories = '"\/tmp\/a,b ""c""\\\\d''e\/s"'/,
    );
    assert.match(
      buildPostgresConf({ mode: "loopback", port: 54321, socketDir: "/tmp/s", maxConnections: 24 }),
      /listen_addresses = '127\.0\.0\.1'/,
    );
    assert.throws(() =>
      buildPostgresConf({ mode: "socket", port: 0, socketDir: "/tmp/s", maxConnections: 16 }),
    );
    assert.throws(() =>
      buildPostgresConf({ mode: "socket", port: 5432, socketDir: "/tmp/s", maxConnections: 2 }),
    );
    assert.equal(buildPgHbaConf("socket"), "local all all scram-sha-256\n");
    const loopbackHba = buildPgHbaConf("loopback");
    assert.match(loopbackHba, /host all all 127\.0\.0\.1\/32 scram-sha-256/);
    assert.match(loopbackHba, /host all all ::\/0 reject/);
    assert.match(loopbackHba, /host all all 0\.0\.0\.0\/0 reject/);
  });
});

describe("postgres fixture binary and ownership validation", () => {
  it("checks trusted POSIX ownership and write bits including sticky root ancestors", () => {
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o755 }, 501), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 501, mode: 0o700 }, 501), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 501, mode: 0o555 }, 501), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 65534, mode: 0o755 }, 501), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o775 }, 501), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 501, mode: 0o775 }, 501), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 501, mode: 0o777 }, 501), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o1777 }, 501, false), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o1777 }, 501, true), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 501, mode: 0o1777 }, 501, true), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o775 }, 501, true), false);
  });

  it("rejects empty, relative, unsafe, group/world-writable, mismatched, or non-18 bin directories", () => {
    const temp = mkdtempSync(join(tmpdir(), "acme-pg-cfg-"));
    try {
      const validBin = createFakeVersionBinDir(join(temp, "pg18"), "18.4");
      const oldBin = createFakeVersionBinDir(join(temp, "pg17"), "17.9");
      const mixedBin = createFakeVersionBinDir(join(temp, "mixed"), "18.4");
      writeFakeBinary(join(mixedBin, "psql"), "psql (PostgreSQL) 18.2");

      const writableBin = createFakeVersionBinDir(join(temp, "wbin"), "18.4");
      chmodSync(writableBin, 0o777);

      const groupWritableBin = createFakeVersionBinDir(join(temp, "gbin"), "18.4");
      chmodSync(groupWritableBin, 0o775);

      const groupWritableParent = join(temp, "gparent");
      const groupParentBin = createFakeVersionBinDir(join(groupWritableParent, "pg18"), "18.4");
      chmodSync(groupWritableParent, 0o775);

      const writableLibRoot = join(temp, "wlib");
      const writableLibBin = createFakeVersionBinDir(writableLibRoot, "18.4");
      const writableLibDir = join(writableLibRoot, "lib");
      mkdirSync(writableLibDir, { recursive: true });
      chmodSync(writableLibDir, 0o775);

      const writableLibFileRoot = join(temp, "wlibfile");
      const writableLibFileBin = createFakeVersionBinDir(writableLibFileRoot, "18.4");
      const writableLibFileDir = join(writableLibFileRoot, "lib");
      mkdirSync(writableLibFileDir, { recursive: true });
      const libFile = join(writableLibFileDir, "libpq.dylib");
      writeFileSync(libFile, "fake");
      chmodSync(libFile, 0o664);

      const writableExecBin = createFakeVersionBinDir(join(temp, "wexec"), "18.4");
      chmodSync(join(writableExecBin, "psql"), 0o777);

      const groupWritableExecBin = createFakeVersionBinDir(join(temp, "gexec"), "18.4");
      chmodSync(join(groupWritableExecBin, "psql"), 0o775);

      const fifoBin = createFakeVersionBinDir(join(temp, "fifo"), "18.4");
      const fifoExecPath = join(fifoBin, "psql");
      rmSync(fifoExecPath);
      const mkfifoResult = spawnSync("mkfifo", [fifoExecPath], { stdio: "ignore", timeout: 5_000 });
      if (mkfifoResult.status === 0) {
        assert.throws(() => resolvePostgresBinaries(fifoBin), /trusted regular file/);
      }

      assert.throws(() => resolvePostgresBinaries("   "));
      assert.throws(() => resolvePostgresBinaries("relative/bin"));
      assert.throws(() => resolvePostgresBinaries("/tmp/bad:dir"));
      assert.throws(() => resolvePostgresBinaries("/tmp/bad\ndir"));
      assert.throws(() => resolvePostgresBinaries(writableBin), /without group\/world write/);
      assert.throws(() => resolvePostgresBinaries(groupWritableBin), /without group\/world write/);
      assert.throws(() => resolvePostgresBinaries(groupParentBin), /without group\/world write/);
      assert.throws(() => resolvePostgresBinaries(writableLibBin), /lib directory/);
      assert.throws(() => resolvePostgresBinaries(writableLibFileBin), /group\/world-writable/);
      assert.throws(() => resolvePostgresBinaries(writableExecBin), /without group\/world write/);
      assert.throws(
        () => resolvePostgresBinaries(groupWritableExecBin),
        /without group\/world write/,
      );
      assert.throws(() => resolvePostgresBinaries(oldBin), /PostgreSQL 18\.x/);
      assert.throws(() => resolvePostgresBinaries(mixedBin), /Mismatched PostgreSQL versions/);

      const resolved = resolvePostgresBinaries(undefined, {
        binDirEnvVar: "ACME_PG_BIN_DIR",
        env: { ACME_PG_BIN_DIR: validBin, PATH: "" },
      });
      assert.equal(resolved.version, "18.4");
      assert.throws(() =>
        tryResolvePostgresBinaries(undefined, {
          binDirEnvVar: "ACME_PG_BIN_DIR",
          env: { ACME_PG_BIN_DIR: oldBin, PATH: validBin },
        }),
      );
      assert.equal(tryResolvePostgresBinaries(undefined, { env: { PATH: "" } }), null);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
