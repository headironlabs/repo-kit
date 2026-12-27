import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  cleanupStaleFixtureDirs,
  DEFAULT_REQUIRE_ENV_VAR,
  FIXTURE_OWNER_FILE,
  startPostgresFixture,
  tryResolvePostgresBinaries,
} from "./index.ts";

function writeScript(filePath: string, body: string): void {
  writeFileSync(filePath, `#!/usr/bin/env sh\n${body}\n`, "utf8");
  chmodSync(filePath, 0o755);
}

function makeShortBaseDir(label: string): string {
  const parent = tmpdir().length > 40 ? "/tmp" : tmpdir();
  return mkdtempSync(join(parent, `apg-${label}-`));
}

function createFakePostgresBinaries(
  root: string,
  options?: {
    readonly failStart?: boolean;
    readonly failFirstStartPortConflict?: boolean;
    readonly failStopAttempts?: number;
    readonly leakPasswordInLog?: boolean;
    readonly recordPath?: string;
  },
): string {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const record = options?.recordPath;
  const counterPath = join(root, "start-count");
  const stopCounterPath = join(root, "stop-count");
  const logStep = (name: string) =>
    record
      ? `printf '%s|%s|PGHOST=%s|PGOPTIONS=%s|LD_PRELOAD=%s|PGAPPNAME=%s\\n' '${name}' "$*" "\${PGHOST:-}" "\${PGOPTIONS:-}" "\${LD_PRELOAD:-}" "\${PGAPPNAME:-}" >> '${record}'`
      : ":";

  writeScript(
    join(binDir, "postgres"),
    `if [ "$1" = "--version" ]; then printf 'postgres (PostgreSQL) 18.4\\n'; exit 0; fi; exit 1`,
  );
  writeScript(
    join(binDir, "initdb"),
    `if [ "$1" = "--version" ]; then printf 'initdb (PostgreSQL) 18.4\\n'; exit 0; fi
${logStep("initdb")}
data=""
pwfile=""
for arg in "$@"; do
  case "$arg" in
    --pgdata=*) data="\${arg#--pgdata=}" ;;
    --pwfile=*) pwfile="\${arg#--pwfile=}" ;;
  esac
done
[ -n "$data" ] && [ -s "$pwfile" ] || exit 2
mkdir -p "$data"
cat "$pwfile" > "$data/.captured-secret"
printf '# sample config\\n' > "$data/postgresql.conf"`,
  );
  const startBody = options?.failStart
    ? options.leakPasswordInLog
      ? `pw="$(cat "$data/.captured-secret")"\nprintf 'fatal: leak=%s simulated start failure\\n' "$pw" >> "$log"\nexit 1`
      : `printf 'fatal: simulated start failure\\n' >> "$log"\nexit 1`
    : options?.failFirstStartPortConflict
      ? `if [ ! -f '${counterPath}' ]; then
  printf '1\\n' > '${counterPath}'
  printf 'FATAL: Address already in use\\n' >> "$log"
  exit 1
fi
printf '%s\\n' '${process.pid}' > "$data/postmaster.pid"
exit 0`
      : `printf '%s\\n' '${process.pid}' > "$data/postmaster.pid"\nexit 0`;
  writeScript(
    join(binDir, "pg_ctl"),
    `if [ "$1" = "--version" ]; then printf 'pg_ctl (PostgreSQL) 18.4\\n'; exit 0; fi
${logStep("pg_ctl")}
data=""
log=""
cmd=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -D) data="$2"; shift 2 ;;
    -l) log="$2"; shift 2 ;;
    -m|-t) shift 2 ;;
    -w) shift ;;
    start|stop) cmd="$1"; shift ;;
    *) shift ;;
  esac
done
if [ "$cmd" = "start" ]; then
  ${startBody}
fi
if [ "$cmd" = "stop" ]; then
  ${
    options?.failStopAttempts
      ? `count=0
  if [ -f '${stopCounterPath}' ]; then count="$(cat '${stopCounterPath}')"; fi
  count=$((count + 1))
  printf '%s' "$count" > '${stopCounterPath}'
  if [ "$count" -le ${options.failStopAttempts} ]; then exit 1; fi`
      : ":"
  }
  rm -f "$data/postmaster.pid"
  exit 0
fi
exit 1`,
  );
  writeScript(
    join(binDir, "psql"),
    `if [ "$1" = "--version" ]; then printf 'psql (PostgreSQL) 18.4\\n'; exit 0; fi
${logStep("psql")}
[ -n "\${PGPASSWORD:-}" ] || exit 3
case "$*" in
  *"SELECT '  ok  '"*) printf '  ok  \\n' ;;
  *) printf 'ok\\n' ;;
esac`,
  );
  return binDir;
}

describe("postgres fixture lifecycle and stale cleanup", () => {
  it("runs socket lifecycle with custom prefix/marker, strict permissions, and idempotent stop", async () => {
    const temp = makeShortBaseDir("ok");
    const recordPath = join(temp, "calls.log");
    const binDir = createFakePostgresBinaries(join(temp, "pg18"), { recordPath });
    const prevPgHost = process.env.PGHOST;
    process.env.PGHOST = "should-not-leak";
    try {
      const fixture = await startPostgresFixture({
        binDir,
        baseDir: temp,
        mode: "socket",
        dirPrefix: "acme-pg-",
        ownerMarker: "acme-pg-fixture",
        databaseName: "acme_custom",
      });
      const rootDir = fixture.rootDir;
      assert.equal(statSync(rootDir).mode & 0o777, 0o700);
      assert.equal(statSync(fixture.socketDir).mode & 0o777, 0o700);
      assert.equal(statSync(join(rootDir, FIXTURE_OWNER_FILE)).mode & 0o777, 0o600);
      assert.equal(statSync(join(fixture.dataDir, "pg_hba.conf")).mode & 0o777, 0o600);
      assert.equal(existsSync(join(rootDir, ".init-password")), false);
      assert.equal(fixture.query("SELECT 1"), "ok");
      assert.equal(fixture.query("SELECT '  ok  '"), "  ok  ");
      await assert.rejects(
        () => startPostgresFixture({ binDir, baseDir: temp, mode: "tcp" as "socket" }),
        /Invalid PostgreSQL fixture mode/,
      );
      const groupWritableBase = join(temp, "writable-base");
      mkdirSync(groupWritableBase);
      chmodSync(groupWritableBase, 0o775);
      await assert.rejects(
        () => startPostgresFixture({ binDir, baseDir: groupWritableBase, mode: "loopback" }),
        /without group\/world write/,
      );
      fixture.stop();
      fixture.stop();
      assert.equal(existsSync(rootDir), false);
      assert.throws(() => fixture.query("SELECT 1"), /already been stopped/);
      const calls = readFileSync(recordPath, "utf8");
      assert.doesNotMatch(calls, /should-not-leak/);
      assert.match(calls, /PGAPPNAME=acme-pg-fixture/);
      assert.match(calls, /^initdb\|/m);
      assert.match(calls, /^pg_ctl\|/m);
      assert.match(calls, /^psql\|.*-d postgres.*CREATE DATABASE "acme_custom";/m);
    } finally {
      if (prevPgHost === undefined) delete process.env.PGHOST;
      else process.env.PGHOST = prevPgHost;
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("retries loopback startup on port conflict", async () => {
    const temp = makeShortBaseDir("rt");
    const binDir = createFakePostgresBinaries(join(temp, "pg18"), {
      failFirstStartPortConflict: true,
    });
    try {
      const fixture = await startPostgresFixture({ binDir, baseDir: temp, mode: "loopback" });
      assert.equal(fixture.connection.host, "127.0.0.1");
      fixture.stop();
      assert.equal(existsSync(fixture.rootDir), false);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rolls back temporary directory, attaches startup log, and redacts password on failure", async () => {
    const temp = makeShortBaseDir("fl");
    const binDir = createFakePostgresBinaries(join(temp, "pg18"), {
      failStart: true,
      leakPasswordInLog: true,
    });
    try {
      await assert.rejects(
        () => startPostgresFixture({ binDir, baseDir: temp }),
        (error: Error) => {
          assert.match(error.message, /simulated start failure/);
          assert.match(error.message, /leak=\[redacted\]/);
          return true;
        },
      );
      const remaining = cleanupStaleFixtureDirs(temp, { maxAgeMs: 0 });
      assert.deepEqual(remaining.removed, []);
      assert.deepEqual(remaining.skipped, []);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("retains exit cleanup handler when signal teardown fails with an external SIGINT listener", async () => {
    const temp = makeShortBaseDir("sg");
    // Fail both fast and immediate stop calls during SIGINT, then succeed on manual retry.
    const binDir = createFakePostgresBinaries(join(temp, "pg18"), { failStopAttempts: 2 });
    const previousExitCode = process.exitCode;
    const exitCountBefore = process.listenerCount("exit");
    const externalListener = () => {};
    process.on("SIGINT", externalListener);
    try {
      const fixture = await startPostgresFixture({ binDir, baseDir: temp, mode: "socket" });
      assert.equal(process.listenerCount("exit"), exitCountBefore + 1);
      process.emit("SIGINT");
      assert.equal(process.listenerCount("exit"), exitCountBefore + 1);
      assert.equal(existsSync(fixture.rootDir), true);
      fixture.stop();
      assert.equal(existsSync(fixture.rootDir), false);
      assert.equal(process.listenerCount("exit"), exitCountBefore);
    } finally {
      process.off("SIGINT", externalListener);
      process.exitCode = previousExitCode;
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe("live PostgreSQL 18 smoke test", () => {
  it("starts isolated socket and loopback clusters when PostgreSQL 18 is installed", async (t) => {
    const binaries = tryResolvePostgresBinaries();
    if (!binaries) {
      if (process.env[DEFAULT_REQUIRE_ENV_VAR] === "1") {
        assert.fail(`PostgreSQL 18 binaries are required when ${DEFAULT_REQUIRE_ENV_VAR}=1`);
      }
      t.skip("PostgreSQL 18 server binaries are not installed in this environment");
      return;
    }

    const socketFixture = await startPostgresFixture({
      binDir: binaries.binDir,
      mode: "socket",
      databaseName: "acme_smoke",
    });
    const socketRoot = socketFixture.rootDir;
    try {
      assert.equal(socketFixture.query("SELECT current_database();"), "acme_smoke");
      assert.equal(socketFixture.query("SELECT current_setting('listen_addresses');"), "");
      assert.match(socketFixture.query("SHOW server_version_num;"), /^18\d{4}$/);
      socketFixture.query("CREATE TABLE smoke (id integer PRIMARY KEY);");
      socketFixture.query("INSERT INTO smoke VALUES (42);");
      assert.equal(socketFixture.query("SELECT id FROM smoke;"), "42");
    } finally {
      socketFixture.stop();
    }
    assert.equal(existsSync(socketRoot), false);

    const loopbackFixture = await startPostgresFixture({
      binDir: binaries.binDir,
      mode: "loopback",
    });
    const loopbackRoot = loopbackFixture.rootDir;
    try {
      assert.equal(
        loopbackFixture.query("SELECT current_setting('listen_addresses');"),
        "127.0.0.1",
      );
      assert.equal(loopbackFixture.query("SELECT 1;"), "1");
    } finally {
      loopbackFixture.stop();
    }
    assert.equal(existsSync(loopbackRoot), false);
  });
});
