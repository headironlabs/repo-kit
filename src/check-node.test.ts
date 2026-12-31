import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  nodeVersionProblems,
  pinnedNodeVersion,
  verifyRepositoryNodeVersion,
} from "./check-node.ts";

test("pinnedNodeVersion extracts a single valid nodejs line", () => {
  assert.equal(pinnedNodeVersion("nodejs 26.15.1\n"), "26.15.1");
  assert.equal(pinnedNodeVersion("bun 1.4.5\nnodejs 26.15.1\n"), "26.15.1");
  assert.equal(pinnedNodeVersion("nodejs 26.15.1\nnodejs 26.14.0\n"), undefined);
  assert.equal(pinnedNodeVersion("nodejs-extra 1.0.0\nnodejs 26.15.1\n"), undefined);
  assert.equal(pinnedNodeVersion("nodejs 26.15.1\r\n"), undefined);
  assert.equal(pinnedNodeVersion("nodejs v26.15.1\n"), undefined);
  assert.equal(pinnedNodeVersion(""), undefined);
});

test("nodeVersionProblems reports mismatch and secondary version drift", () => {
  assert.deepEqual(nodeVersionProblems("nodejs 26.15.1\n", "26.15.1"), []);
  assert.equal(
    nodeVersionProblems("nodejs 26.15.1\n", "24.0.0")[0],
    "Node.js 24.0.0 is running but .tool-versions pins 26.15.1",
  );
  assert.deepEqual(
    nodeVersionProblems("nodejs 26.15.1\n", "26.15.1", {
      secondaryPinnedVersion: "26.15.1\n",
      secondaryLabel: "deps/node.version",
    }),
    [],
  );
  assert.equal(
    nodeVersionProblems("nodejs 26.15.1\n", "26.15.1", {
      secondaryPinnedVersion: "26.14.0\n",
      secondaryLabel: "deps/node.version",
    })[0],
    "deps/node.version pins 26.14.0 but .tool-versions pins 26.15.1",
  );
});

test("verifyRepositoryNodeVersion rejects symlinked .tool-versions and path traversal", () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-kit-check-node-"));
  try {
    const target = join(dir, "real-versions");
    writeFileSync(target, `nodejs ${process.versions.node}\n`, "utf8");
    symlinkSync(target, join(dir, ".tool-versions"));
    assert.throws(() => verifyRepositoryNodeVersion(dir), /regular non-symlink/);

    rmSync(join(dir, ".tool-versions"));
    writeFileSync(join(dir, ".tool-versions"), `nodejs ${process.versions.node}\n`, "utf8");
    verifyRepositoryNodeVersion(dir);
    assert.throws(
      () =>
        verifyRepositoryNodeVersion(dir, {
          secondaryVersionFile: "../escape.version",
        }),
      /safe relative path/,
    );

    const outsideDir = mkdtempSync(join(tmpdir(), "repo-kit-check-node-outside-"));
    try {
      writeFileSync(join(outsideDir, "node.version"), `${process.versions.node}\n`, "utf8");
      symlinkSync(outsideDir, join(dir, "linked"));
      assert.throws(
        () => verifyRepositoryNodeVersion(dir, { secondaryVersionFile: "linked/node.version" }),
        /must not traverse symlinks/,
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
