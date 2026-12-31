import assert from "node:assert/strict";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  assertApprovalIntentMatches,
  dismissStaleBotReviews,
  parseApprovalIntent,
  parseStrictIsoTimestamp,
  readApprovalIntentFile,
  serializeApprovalIntent,
  validateApprovalIntentReceipt,
  withInstallationToken,
  writeApprovalIntentFile,
  type ApprovalIntentReceipt,
} from "./approval-intent.ts";
import {
  approvalReview,
  createInitialState,
  createMockFetch,
  createRunnerConfig,
  HEAD_SHA,
  OTHER_SHA,
  PRIVATE_KEY_PEM,
  READ_TOKEN,
} from "./workflow-runner-fixture.test.ts";
import { runReviewApprovalWorkflow } from "./workflow-runner.ts";

const SAMPLE_SHA = HEAD_SHA;

function createReceipt(overrides: Partial<ApprovalIntentReceipt> = {}): ApprovalIntentReceipt {
  return {
    prNumber: 12,
    headSha: SAMPLE_SHA,
    evaluatedAt: "2026-06-01T12:00:00.000Z",
    admitExecutor: false,
    ...overrides,
  };
}

describe("approval-intent serialization and validation", () => {
  it("round-trips valid receipts and checks exact match", () => {
    const receipt = createReceipt({ admitExecutor: true });
    const parsed = parseApprovalIntent(serializeApprovalIntent(receipt));
    assert.deepEqual(parsed, receipt);
    assertApprovalIntentMatches(parsed, {
      pullRequestNumber: 12,
      headSha: SAMPLE_SHA,
      admitExecutor: true,
      now: () => Date.parse("2026-06-01T12:10:00Z"),
    });
    assert.throws(
      () =>
        assertApprovalIntentMatches(parsed, {
          pullRequestNumber: 13,
          headSha: OTHER_SHA,
          admitExecutor: false,
          now: () => Date.parse("2026-06-01T12:10:00Z"),
        }),
      /prNumber 12 != 13; headSha .* admitExecutor true != false/,
    );
    assert.throws(
      () =>
        assertApprovalIntentMatches(parsed, {
          pullRequestNumber: 12,
          headSha: SAMPLE_SHA,
          admitExecutor: true,
          now: () => Date.parse("2026-06-03T12:00:00Z"),
        }),
      /expired/,
    );
    assert.throws(
      () =>
        assertApprovalIntentMatches(parsed, {
          pullRequestNumber: 12,
          headSha: SAMPLE_SHA,
          admitExecutor: true,
          now: () => Date.parse("2026-06-01T11:50:00Z"),
        }),
      /in the future/,
    );
  });

  it("rejects unknown keys, missing keys, malformed JSON, and invalid field values", () => {
    assert.throws(() => parseApprovalIntent(""), /non-empty/);
    assert.throws(() => parseApprovalIntent("{}".padEnd(128, " "), 32), /maximum size/);
    assert.throws(
      () =>
        parseApprovalIntent(
          `{"prNumber":12,"prNumber":12,"headSha":"${SAMPLE_SHA}","evaluatedAt":"2026-06-01T12:00:00Z","admitExecutor":false}`,
        ),
      /duplicate key "prNumber"/,
    );
    assert.throws(() => parseApprovalIntent("{bad"), /Malformed approval intent JSON/);
    assert.throws(() => parseApprovalIntent("[]"), /JSON object/);
    assert.throws(() => parseApprovalIntent("null"), /JSON object/);
    assert.throws(() => validateApprovalIntentReceipt(new Date()), /plain JSON object/);
    assert.throws(
      () => parseApprovalIntent(JSON.stringify({ ...createReceipt(), extraKey: "unexpected" })),
      /unexpected key "extraKey"/,
    );
    assert.throws(
      () =>
        parseApprovalIntent(
          `{"__proto__":{"polluted":true},"prNumber":12,"headSha":"${SAMPLE_SHA}","evaluatedAt":"2026-06-01T12:00:00Z","admitExecutor":false}`,
        ),
      /unexpected key "__proto__"/,
    );
    assert.throws(
      () => validateApprovalIntentReceipt({ prNumber: 12, headSha: SAMPLE_SHA }),
      /missing required key/,
    );
    for (const badPr of [0, -1, 1.5, "12"]) {
      assert.throws(
        () => validateApprovalIntentReceipt({ ...createReceipt(), prNumber: badPr }),
        /Invalid approval intent prNumber/,
      );
    }
    for (const badSha of ["abc", SAMPLE_SHA.toUpperCase(), `${SAMPLE_SHA}0`, 42]) {
      assert.throws(
        () => validateApprovalIntentReceipt({ ...createReceipt(), headSha: badSha }),
        /Invalid approval intent headSha/,
      );
    }
    for (const badTime of [
      "",
      " 2026-06-01T12:00:00Z",
      "2026-02-29T12:00:00Z",
      "2026-13-01T12:00:00Z",
      "2026-06-01T12:00:00+24:00",
    ]) {
      assert.throws(
        () => validateApprovalIntentReceipt({ ...createReceipt(), evaluatedAt: badTime }),
        /evaluatedAt/,
      );
    }
    assert.throws(
      () => validateApprovalIntentReceipt({ ...createReceipt(), admitExecutor: "false" }),
      /Invalid approval intent admitExecutor/,
    );
  });

  it("validates strict ISO timestamps including leap days and offsets", () => {
    assert.ok(Number.isFinite(parseStrictIsoTimestamp("2024-02-29T23:59:59+05:30", "ts")));
    assert.throws(() => parseStrictIsoTimestamp("not-a-timestamp", "ts"), /malformed ISO/);
    assert.throws(() => parseStrictIsoTimestamp("2025-02-29T00:00:00Z", "ts"), /out-of-range/);
  });
});

describe("approval-intent regular-file I/O", () => {
  it("writes atomically with mode 0600, overwrites regular files, and rejects unsafe targets", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "repo-kit-intent-"));
    try {
      const targetPath = join(tempDir, "intent.json");
      const first = createReceipt();
      writeApprovalIntentFile(targetPath, first);
      assert.equal(statSync(targetPath).mode & 0o777, 0o600);
      assert.deepEqual(readApprovalIntentFile(targetPath), first);

      const second = createReceipt({ headSha: OTHER_SHA, admitExecutor: true });
      writeApprovalIntentFile(targetPath, second);
      assert.deepEqual(readApprovalIntentFile(targetPath), second);
      assert.throws(() => readApprovalIntentFile(targetPath, 16), /maximum size/);

      const symlinkPath = join(tempDir, "link.json");
      symlinkSync(targetPath, symlinkPath);
      assert.throws(() => readApprovalIntentFile(symlinkPath), /regular non-symlink/);
      assert.throws(() => writeApprovalIntentFile(symlinkPath, first), /regular non-symlink/);

      const hardLinkPath = join(tempDir, "hardlink.json");
      linkSync(targetPath, hardLinkPath);
      assert.throws(() => readApprovalIntentFile(hardLinkPath), /nlink=1/);
      assert.throws(() => writeApprovalIntentFile(hardLinkPath, first), /nlink=1/);

      const nestedDir = join(tempDir, "directory");
      mkdirSync(nestedDir);
      assert.throws(() => readApprovalIntentFile(nestedDir), /regular non-symlink/);
      assert.throws(() => writeApprovalIntentFile(nestedDir, first), /regular non-symlink/);

      const missingTarget = join(tempDir, "missing.json");
      writeFileSync(join(tempDir, "note.txt"), "ok");
      assert.throws(() => readApprovalIntentFile(missingTarget), /ENOENT/);

      const symlinkDir = join(tempDir, "linked-dir");
      symlinkSync(tempDir, symlinkDir);
      assert.throws(
        () => readApprovalIntentFile(join(symlinkDir, "intent.json")),
        /non-directory or symlink/,
      );
      assert.throws(
        () => writeApprovalIntentFile(join(symlinkDir, "new.json"), first),
        /non-directory or symlink/,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports already dismissed review IDs on partial failure and rejects missing app config", async () => {
    let callCount = 0;
    const partialFetch: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(JSON.stringify({ state: "DISMISSED" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ state: "APPROVED" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    await assert.rejects(
      () =>
        dismissStaleBotReviews(
          "acme/ledger",
          7,
          SAMPLE_SHA,
          "Sample Bot",
          "",
          [
            { id: 11, commitId: OTHER_SHA },
            { id: 22, commitId: OTHER_SHA },
          ],
          { token: "test-token", fetchImpl: partialFetch },
          ["test-token"],
        ),
      /Failed to dismiss stale review 22.*already dismissed: 11/,
    );
    await assert.rejects(
      () =>
        withInstallationToken(
          {
            identity: {
              repository: "acme/ledger",
              repositoryId: 1,
              organizationId: 2,
              operatorActorIds: [3],
            },
            environment: {},
          },
          "failed",
          async () => ({ value: true }),
        ),
      /missing GitHub App configuration/,
    );
  });

  it("aborts invalidation without dismissing when PR head advances during reviews fetch", async () => {
    const config = createRunnerConfig();
    const state = createInitialState();
    state.reviews = [approvalReview(501, OTHER_SHA, "2026-01-01T00:08:00Z")];
    let pullCalls = 0;
    const inner = createMockFetch(state);
    const racingFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/pulls/7")) {
        pullCalls += 1;
        if (pullCalls >= 2) state.headSha = OTHER_SHA;
      }
      return inner(input, init);
    };
    await assert.rejects(
      () =>
        runReviewApprovalWorkflow({
          config,
          mode: "invalidate",
          pullRequestNumber: 7,
          actorId: 42,
          readToken: READ_TOKEN,
          clientId: "Iv1.sample",
          privateKey: PRIVATE_KEY_PEM,
          environment: {},
          fetchImplementation: racingFetch,
        }),
      /changed during invalidation/,
    );
    assert.deepEqual(state.dismissedIds, []);
    assert.equal(state.mintCount, 0);
  });
});
