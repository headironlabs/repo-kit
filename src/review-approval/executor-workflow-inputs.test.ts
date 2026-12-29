import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import { checkWorkflowFiles } from "./executor-workflow.ts";

const PINNED_SHA = "0123456789abcdef0123456789abcdef01234567";

function createConfiguration(overrides: Partial<ExecutorFreezeConfig> = {}): ExecutorFreezeConfig {
  return {
    mode: "entrypoint-closure",
    exactFiles: ["package.json"],
    prefixes: [".github/", "tools/"],
    allowedBareImports: ["yaml"],
    frozenPackageJsonScripts: ["check:preflight"],
    ...overrides,
  };
}

function withTemporaryRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-workflow-inputs-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function writeTextFile(canonicalRoot: string, relativePath: string, content: string): void {
  const fullPath = path.join(canonicalRoot, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function validateWorkflowDirectory(root: string, configuration: ExecutorFreezeConfig): string[] {
  const problems: string[] = [];
  checkWorkflowFiles(root, configuration, new Set(), problems);
  return problems;
}

describe("remote action and with-input expression policy", () => {
  it("rejects code-interpreting remote actions case-insensitively and allows safe static actions", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
jobs:
  safe:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${PINNED_SHA}
        with:
          persist-credentials: false
          fetch-depth: 0
          ref: "\${{ github.event.pull_request.head.sha }}"
  blocked:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/github-script@${PINNED_SHA}
      - uses: Custom-Org/GitHub-Script@${PINNED_SHA}
      - uses: docker://ghcr.io/actions/github-script@sha256:${"a".repeat(64)}
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(!problems.some((item) => item.includes('job "safe"')));
      for (const target of [
        `actions/github-script@${PINNED_SHA}`,
        `Custom-Org/GitHub-Script@${PINNED_SHA}`,
        `docker://ghcr.io/actions/github-script@sha256:${"a".repeat(64)}`,
      ]) {
        assert.ok(
          problems.some(
            (item) => item.includes("disallowed code-interpreting action") && item.includes(target),
          ),
          `Expected blocked action: ${target}`,
        );
      }
    });
  });

  it("rejects code-evaluating keys, non-scalar values, and untrusted expressions in step.with and job.with", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
jobs:
  inputs:
    runs-on: ubuntu-latest
    steps:
      - uses: owner/tool@${PINNED_SHA}
        with:
          script: "console.log(1)"
          command: "echo ok"
          inline_script: "console.log(2)"
          node-options: "--require ./evil.cjs"
          title: "\${{ github.event.pull_request.title }}"
          body: "\${{ github.event['pull_request']['body'] }}"
          head: "\${{ github.head_ref }}"
          comment: "\${{ github['event'].comment.body }}"
          dump: "\${{ toJSON(github.event.pull_request) }}"
          workflowRun: "\${{ github.event.workflow_run.display_title }}"
          releaseBody: "\${{ github.event.release.body }}"
          nested:
            key: value
          list:
            - item
          empty: null
  reusable:
    uses: owner/repo/.github/workflows/ci.yml@${PINNED_SHA}
    with:
      label: "\${{ github.event.pull_request.head['label'] }}"
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      for (const expected of [
        'with input "script" uses disallowed code-evaluating input key',
        'with input "command" uses disallowed code-evaluating input key',
        'with input "inline_script" uses disallowed code-evaluating input key',
        'with input "node-options" uses disallowed code-evaluating input key',
        'with input "title" contains untrusted GitHub event expression',
        'with input "body" contains untrusted GitHub event expression',
        'with input "head" contains untrusted GitHub event expression',
        'with input "comment" contains untrusted GitHub event expression',
        'with input "dump" contains untrusted GitHub event expression',
        'with input "workflowRun" contains untrusted GitHub event expression',
        'with input "releaseBody" contains untrusted GitHub event expression',
        'with input "nested" must be a scalar value',
        'with input "list" must be a scalar value',
        'with input "empty" must be a scalar value',
        'with input "label" contains untrusted GitHub event expression',
      ]) {
        assert.ok(
          problems.some((item) => item.includes(expected)),
          `Expected "${expected}"; got: ${problems.join(" | ")}`,
        );
      }
    });
  });

  it("enforces with-input expression rules inside local composite actions", () => {
    withTemporaryRepository((root) => {
      writeTextFile(
        root,
        ".github/workflows/ci.yml",
        `name: CI
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/local-helper
`,
      );
      writeTextFile(
        root,
        ".github/actions/local-helper/action.yml",
        `name: LocalHelper
runs:
  using: composite
  steps:
    - uses: owner/tool@${PINNED_SHA}
      with:
        subject: "\${{ github.event.issue.title }}"
`,
      );
      const problems = validateWorkflowDirectory(root, createConfiguration());
      assert.ok(
        problems.some(
          (item) =>
            item.includes('with input "subject"') &&
            item.includes("untrusted GitHub event expression"),
        ),
      );
    });
  });
});
