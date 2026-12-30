import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  assertExistingAncestorDirectories,
  assertRegularDirectory,
  assertRegularNonSymlinkFile,
  isTrustedPosixOwnershipAndMode,
  pathEntryExists,
  readRegularFileBytesNoFollow,
} from "./fs-security.ts";

describe("fs-security", () => {
  it("reads regular files and rejects symlinks, hard links, and oversized files", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-kit-fs-security-"));
    try {
      const target = join(dir, "sample.txt");
      const hardlink = join(dir, "hardlink.txt");
      const symlink = join(dir, "symlink.txt");
      writeFileSync(target, "hello", "utf8");
      linkSync(target, hardlink);
      symlinkSync(target, symlink);

      assert.equal(pathEntryExists(target), true);
      assert.equal(pathEntryExists(join(dir, "missing.txt")), false);
      assert.equal(assertRegularDirectory(dir).isDirectory(), true);
      assert.equal(assertRegularNonSymlinkFile(target).isFile(), true);
      assert.equal(readRegularFileBytesNoFollow(target).toString("utf8"), "hello");
      assert.throws(() => readRegularFileBytesNoFollow(symlink), /regular non-symlink/i);
      assert.throws(
        () => readRegularFileBytesNoFollow(hardlink, { disallowHardLinks: true }),
        /unlinked regular file/i,
      );
      assert.throws(() => readRegularFileBytesNoFollow(target, { maxBytes: 4 }), /maximum size/i);
      assert.throws(() => assertRegularDirectory(symlink), /regular non-symlink/i);
      assert.doesNotThrow(() => assertExistingAncestorDirectories(join(dir, "nested", "a"), dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces POSIX ownership and sticky-root directory mode rules", () => {
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o755 }, 1000), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 1000, mode: 0o700 }, 1000), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 65534, mode: 0o755 }, 1000), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 1000, mode: 0o775 }, 1000), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o1777 }, 1000, false), false);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 0, mode: 0o1777 }, 1000, true), true);
    assert.equal(isTrustedPosixOwnershipAndMode({ uid: 1000, mode: 0o1777 }, 1000, true), false);
  });
});
