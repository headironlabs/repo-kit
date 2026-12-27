import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import {
  NODE_BOOLEAN_FLAGS,
  NODE_BUILTIN_BENCH_REPORTERS,
  NODE_BUILTIN_TEST_REPORTERS,
  NODE_INFO_ONLY_FLAGS,
  NODE_INLINE_EVAL_FLAGS,
  NODE_OPTIONAL_EQUALS_FLAGS,
  NODE_PRELOAD_FLAGS,
  NODE_UNSUPPORTED_BOOLEAN_FLAGS,
  NODE_UNSUPPORTED_VALUE_FLAGS,
  NODE_VALUE_FLAGS,
} from "./executor-node-flags.ts";

interface HelpFlagEntry {
  readonly flag: string;
  readonly kind: "boolean" | "optionalEquals" | "value";
}

function parseNodeHelpFlags(): HelpFlagEntry[] {
  const helpOutput = execFileSync(process.execPath, ["--help"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const entries: HelpFlagEntry[] = [];
  for (const line of helpOutput.split("\n")) {
    const match =
      /^\s{2}(-[A-Za-z0-9-]+(?:,\s*-[A-Za-z0-9-]+)*(?:\[?=[^\s]*|\s+\[\.\.\.\])?)(?:\s|$)/.exec(
        line,
      );
    if (!match) continue;
    const specification = match[1]!.trim();
    const kind: HelpFlagEntry["kind"] = specification.includes("[=")
      ? "optionalEquals"
      : specification.includes("=")
        ? "value"
        : "boolean";
    for (const piece of specification.split(/,\s*/)) {
      const flag = piece.replace(/(\[?=.*|\s+\[\.\.\.\])$/, "").trim();
      if (!flag.startsWith("-") || flag === "-" || flag === "--") continue;
      entries.push({ flag, kind });
    }
  }
  return entries;
}

describe("executor-node-flags invariants", () => {
  it("keeps primary flag category sets pairwise disjoint and info-only within boolean", () => {
    const categories: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
      ["NODE_PRELOAD_FLAGS", NODE_PRELOAD_FLAGS],
      ["NODE_INLINE_EVAL_FLAGS", NODE_INLINE_EVAL_FLAGS],
      ["NODE_OPTIONAL_EQUALS_FLAGS", NODE_OPTIONAL_EQUALS_FLAGS],
      ["NODE_UNSUPPORTED_VALUE_FLAGS", NODE_UNSUPPORTED_VALUE_FLAGS],
      ["NODE_UNSUPPORTED_BOOLEAN_FLAGS", NODE_UNSUPPORTED_BOOLEAN_FLAGS],
      ["NODE_BOOLEAN_FLAGS", NODE_BOOLEAN_FLAGS],
      ["NODE_VALUE_FLAGS", NODE_VALUE_FLAGS],
    ];
    for (let leftIndex = 0; leftIndex < categories.length; leftIndex += 1) {
      const [leftName, leftSet] = categories[leftIndex]!;
      assert.equal(leftSet.has("--run"), false, `${leftName} must leave --run explicit`);
      for (let rightIndex = leftIndex + 1; rightIndex < categories.length; rightIndex += 1) {
        const [rightName, rightSet] = categories[rightIndex]!;
        for (const flag of leftSet) {
          assert.equal(
            rightSet.has(flag),
            false,
            `Flag "${flag}" overlaps between ${leftName} and ${rightName}`,
          );
        }
      }
    }
    for (const flag of NODE_INFO_ONLY_FLAGS) {
      assert.equal(NODE_BOOLEAN_FLAGS.has(flag), true, `Info flag "${flag}" must be boolean`);
    }
  });

  it("distinguishes optional-equals inspector flags from value-taking port flags", () => {
    for (const flag of ["--inspect", "--inspect-brk", "--inspect-wait", "--force-fips"]) {
      assert.equal(NODE_OPTIONAL_EQUALS_FLAGS.has(flag), true);
      assert.equal(NODE_BOOLEAN_FLAGS.has(flag), false);
      assert.equal(NODE_VALUE_FLAGS.has(flag), false);
      assert.equal(process.allowedNodeEnvironmentFlags.has(flag), true);
    }
    for (const flag of ["--inspect-port", "--debug-port"]) {
      assert.equal(NODE_VALUE_FLAGS.has(flag), true);
      assert.equal(NODE_OPTIONAL_EQUALS_FLAGS.has(flag), false);
      assert.equal(NODE_BOOLEAN_FLAGS.has(flag), false);
      assert.equal(process.allowedNodeEnvironmentFlags.has(flag), true);
    }
    for (const flag of ["--import", "--require", "-r", "--loader", "--experimental-loader"]) {
      assert.equal(NODE_PRELOAD_FLAGS.has(flag), true);
      assert.equal(NODE_BOOLEAN_FLAGS.has(flag), false);
      assert.equal(NODE_VALUE_FLAGS.has(flag), false);
    }
    assert.equal(NODE_UNSUPPORTED_BOOLEAN_FLAGS.has("--experimental-default-config-file"), true);
    assert.equal(NODE_UNSUPPORTED_VALUE_FLAGS.has("--config-file"), true);
    assert.equal(NODE_UNSUPPORTED_VALUE_FLAGS.has("--experimental-config-file"), true);
  });

  it("classifies every Node 26 help flag consistently", () => {
    const entries = parseNodeHelpFlags();
    assert.ok(entries.length > 100);
    for (const entry of entries) {
      if (entry.flag === "--run") continue;
      if (entry.flag === "--config-file" || entry.flag === "--experimental-config-file") {
        assert.equal(NODE_UNSUPPORTED_VALUE_FLAGS.has(entry.flag), true);
        continue;
      }
      if (entry.flag === "--experimental-default-config-file") {
        assert.equal(NODE_UNSUPPORTED_BOOLEAN_FLAGS.has(entry.flag), true);
        continue;
      }
      if (entry.kind === "optionalEquals") {
        assert.equal(
          NODE_OPTIONAL_EQUALS_FLAGS.has(entry.flag),
          true,
          `Expected optional-equals flag "${entry.flag}"`,
        );
      } else if (entry.kind === "value") {
        const isKnownValue =
          NODE_VALUE_FLAGS.has(entry.flag) ||
          NODE_PRELOAD_FLAGS.has(entry.flag) ||
          NODE_INLINE_EVAL_FLAGS.has(entry.flag) ||
          NODE_UNSUPPORTED_VALUE_FLAGS.has(entry.flag);
        assert.equal(isKnownValue, true, `Expected value flag "${entry.flag}"`);
      } else {
        const isKnownBoolean =
          NODE_BOOLEAN_FLAGS.has(entry.flag) ||
          NODE_INLINE_EVAL_FLAGS.has(entry.flag) ||
          NODE_UNSUPPORTED_BOOLEAN_FLAGS.has(entry.flag);
        assert.equal(isKnownBoolean, true, `Expected boolean flag "${entry.flag}"`);
      }
    }
  });

  it("matches built-in Node 26 test and bench reporter sets", async () => {
    const testReporters = await import("node:test/reporters");
    const expectedTestReporters = Object.keys(testReporters)
      .filter((name) => name !== "default")
      .sort();
    assert.deepEqual([...NODE_BUILTIN_TEST_REPORTERS].sort(), expectedTestReporters);
    assert.equal(NODE_BUILTIN_TEST_REPORTERS.has("json"), false);
    assert.equal(NODE_BUILTIN_TEST_REPORTERS.has("ndjson"), false);
    assert.deepEqual([...NODE_BUILTIN_BENCH_REPORTERS].sort(), ["json", "spec"]);
    assert.equal(NODE_BUILTIN_BENCH_REPORTERS.has("ndjson"), false);
  });
});
