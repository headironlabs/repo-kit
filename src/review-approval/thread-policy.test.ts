import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateCodexThreadDispositions,
  evaluateReviewThreadDispositions,
} from "./thread-policy.ts";

describe("review thread disposition policy", () => {
  it("requires a subsequent human reply on resolved Codex threads", () => {
    const missingReply = evaluateCodexThreadDispositions([
      {
        id: "thread-1",
        isResolved: true,
        comments: [
          {
            createdAt: "2026-12-27T01:00:00Z",
            body: "P2: Missing guard",
            author: { __typename: "Bot", login: "chatgpt-codex-connector" },
          },
        ],
      },
    ]);
    assert.equal(missingReply.length, 1);
    assert.match(missingReply[0]!, /missing a subsequent non-bot disposition reply/);

    const validReply = evaluateCodexThreadDispositions([
      {
        id: "thread-2",
        isResolved: true,
        comments: [
          {
            createdAt: "2026-12-27T01:00:00Z",
            body: "P2: Missing guard",
            author: { __typename: "Bot", login: "chatgpt-codex-connector" },
          },
          {
            createdAt: "2026-12-27T01:02:00Z",
            body: "Fixed in commit abc1234.",
            author: { __typename: "User", login: "alice" },
          },
        ],
      },
    ]);
    assert.deepEqual(validReply, []);
  });

  it("allows Cubic verified auto-resolution while rejecting silent human resolution", () => {
    const autoResolved = evaluateReviewThreadDispositions(
      [
        {
          id: "cubic-auto",
          isResolved: true,
          resolvedBy: { __typename: "User", login: "cubic-dev-ai[bot]" },
          comments: [
            {
              createdAt: "2026-12-27T01:00:00Z",
              body: "P2: Use join().\n\n✅ Addressed in [`8b30b4c`](https://example.invalid/8b30b4c)",
              author: { __typename: "Bot", login: "cubic-dev-ai" },
            },
          ],
        },
      ],
      ["cubic"],
    );
    assert.deepEqual(autoResolved, []);

    const silentHumanResolve = evaluateReviewThreadDispositions(
      [
        {
          id: "cubic-silent",
          isResolved: true,
          resolvedBy: { __typename: "User", login: "alice" },
          comments: [
            {
              createdAt: "2026-12-27T01:00:00Z",
              body: "P2: Use join().\n\n✅ Addressed in [`8b30b4c`](https://example.invalid/8b30b4c)",
              author: { __typename: "Bot", login: "cubic-dev-ai" },
            },
          ],
        },
      ],
      ["cubic"],
    );
    assert.equal(silentHumanResolve.length, 1);
    assert.match(silentHumanResolve[0]!, /Cubic review thread/);
  });

  it("fails closed on invalid author or timestamp in resolved threads", () => {
    const badTimestamp = evaluateReviewThreadDispositions([
      {
        id: "bad-time",
        isResolved: true,
        comments: [
          {
            createdAt: "not-a-timestamp",
            body: "note",
            author: { __typename: "User", login: "alice" },
          },
        ],
      },
    ]);
    assert.match(badTimestamp[0]!, /invalid timestamp/);
  });

  it("honors the selected provider list without blocking on unselected providers", () => {
    const mixedThreads = [
      {
        id: "codex-unreplied",
        isResolved: true,
        comments: [
          {
            createdAt: "2026-12-27T01:00:00Z",
            body: "P2: Codex note",
            author: { __typename: "Bot", login: "chatgpt-codex-connector" },
          },
        ],
      },
      {
        id: "cubic-unreplied",
        isResolved: true,
        resolvedBy: { __typename: "User", login: "alice" },
        comments: [
          {
            createdAt: "2026-12-27T01:00:00Z",
            body: "P2: Cubic note",
            author: { __typename: "Bot", login: "cubic-dev-ai" },
          },
        ],
      },
    ];

    const codexOnly = evaluateCodexThreadDispositions(mixedThreads);
    assert.equal(codexOnly.length, 1);
    assert.match(codexOnly[0]!, /codex-unreplied/);

    const cubicOnly = evaluateReviewThreadDispositions(mixedThreads, ["cubic"]);
    assert.equal(cubicOnly.length, 1);
    assert.match(cubicOnly[0]!, /cubic-unreplied/);

    assert.deepEqual(evaluateReviewThreadDispositions(mixedThreads, []), []);
  });
});
