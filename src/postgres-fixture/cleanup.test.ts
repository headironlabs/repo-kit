import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { cleanupStaleFixtureDirs, readPostmasterPidState } from "./cleanup.ts";
import { FIXTURE_OWNER_FILE } from "./config.ts";

describe("postgres fixture stale cleanup and pid validation", () => {
  it("classifies absent, valid, corrupt, and symlinked postmaster.pid files", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "acme-pg-pid-")));
    try {
      const pidPath = join(base, "postmaster.pid");
      assert.deepEqual(readPostmasterPidState(base), { kind: "absent" });

      writeFileSync(pidPath, `${process.pid}\n/tmp/data\n`, "utf8");
      assert.deepEqual(readPostmasterPidState(base), { kind: "pid", pid: process.pid });

      writeFileSync(pidPath, "corrupt-pid\n", "utf8");
      assert.deepEqual(readPostmasterPidState(base), { kind: "untrusted" });

      writeFileSync(pidPath, "1\n", "utf8");
      assert.deepEqual(readPostmasterPidState(base), { kind: "untrusted" });

      rmSync(pidPath);
      const target = join(base, "real-pid");
      writeFileSync(target, `${process.pid}\n`, "utf8");
      symlinkSync(target, pidPath);
      assert.deepEqual(readPostmasterPidState(base), { kind: "untrusted" });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("removes only aged dead-owner fixture dirs and skips untrusted postmaster.pid, fresh createdAtMs, and symlinks", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "acme-pg-stale-")));
    const dirPrefix = "acme-pg-";
    const ownerMarker = "acme-pg-fixture";
    // Max signed 32-bit pid_t: above Linux PID_MAX_LIMIT (4,194,304) and macOS PID_MAX (99,999).
    const deadPid = 2_147_483_647;
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    const makeDir = (suffix: string) => join(base, `${dirPrefix}${suffix}`);
    const deadDir = makeDir("dead01");
    const liveDir = makeDir("live01");
    const postmasterDir = makeDir("post01");
    const corruptPidDir = makeDir("cpid01");
    const freshOwnerDir = makeDir("frsh01");
    const badDir = makeDir("bad01");
    const nullDir = makeDir("null01");
    const linkDir = makeDir("link01");
    const makeOwner = (
      dir: string,
      pid: number,
      marker = ownerMarker,
      createdAtMs = oldTime.getTime(),
    ) =>
      JSON.stringify({
        marker,
        pid,
        createdAtMs,
        mode: "socket",
        port: 5432,
        dataDir: join(dir, "data"),
        socketDir: join(dir, "sock"),
      });
    try {
      const dirs = [deadDir, liveDir, postmasterDir, corruptPidDir, freshOwnerDir, badDir, nullDir];
      for (const dir of dirs) {
        mkdirSync(join(dir, "data"), { recursive: true });
        mkdirSync(join(dir, "sock"), { recursive: true });
      }
      writeFileSync(join(deadDir, FIXTURE_OWNER_FILE), makeOwner(deadDir, deadPid));
      writeFileSync(join(liveDir, FIXTURE_OWNER_FILE), makeOwner(liveDir, process.pid));
      writeFileSync(join(postmasterDir, FIXTURE_OWNER_FILE), makeOwner(postmasterDir, deadPid));
      writeFileSync(join(postmasterDir, "data", "postmaster.pid"), `${process.pid}\n`);
      writeFileSync(join(corruptPidDir, FIXTURE_OWNER_FILE), makeOwner(corruptPidDir, deadPid));
      writeFileSync(join(corruptPidDir, "data", "postmaster.pid"), "corrupt-pid\n");
      writeFileSync(
        join(freshOwnerDir, FIXTURE_OWNER_FILE),
        makeOwner(freshOwnerDir, deadPid, ownerMarker, Date.now()),
      );
      writeFileSync(join(badDir, FIXTURE_OWNER_FILE), makeOwner(badDir, deadPid, "other"));
      writeFileSync(join(nullDir, FIXTURE_OWNER_FILE), "null");
      for (const dir of dirs) utimesSync(dir, oldTime, oldTime);
      symlinkSync(deadDir, linkDir);

      const result = cleanupStaleFixtureDirs(base, { maxAgeMs: 1000, dirPrefix, ownerMarker });
      assert.deepEqual(result.removed, [deadDir]);
      assert.equal(existsSync(deadDir), false);
      for (const kept of [liveDir, postmasterDir, corruptPidDir, freshOwnerDir, badDir, nullDir]) {
        assert.equal(existsSync(kept), true);
      }

      const groupWritableBase = join(base, "writable-base");
      mkdirSync(groupWritableBase);
      chmodSync(groupWritableBase, 0o775);
      assert.throws(() => cleanupStaleFixtureDirs(groupWritableBase), /without group\/world write/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
