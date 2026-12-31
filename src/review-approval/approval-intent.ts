import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import type { RepositoryIdentityConfig } from "../config.ts";
import {
  assertRegularNonSymlinkFile,
  assertTrustedDirectoryChain,
  pathEntryExists,
  readRegularFileBytesNoFollow,
} from "../fs-security.ts";
import { mintInstallationToken } from "./credentials.ts";
import { asObject, githubJson, type GitHubRequestOptions } from "./github-client.ts";
import { HEX_COMMIT_SHA_PATTERN } from "./provider-cubic.ts";
import { redactSecrets, toSafeErrorMessage } from "./secret-redaction.ts";

export interface ApprovalIntentReceipt {
  readonly prNumber: number;
  readonly headSha: string;
  readonly evaluatedAt: string;
  readonly admitExecutor: boolean;
}

export interface ApprovalIntentExpected {
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly admitExecutor: boolean;
  readonly now?: () => number;
  readonly maxAgeMs?: number;
  readonly maxFutureSkewMs?: number;
}

const ALLOWED_INTENT_KEYS = new Set(["prNumber", "headSha", "evaluatedAt", "admitExecutor"]);
const DEFAULT_MAX_INTENT_BYTES = 16_384;
const DEFAULT_MAX_INTENT_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export function parseStrictIsoTimestamp(value: unknown, label: string): number {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: missing or empty timestamp`);
  }
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) throw new Error(`Invalid ${label}: malformed ISO timestamp "${trimmed}"`);
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const offsetHours = match[7] ? Number(match[8]) : 0;
  const offsetMinutes = match[7] ? Number(match[9]) : 0;
  const utcDate = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute!, second!));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month! - 1 ||
    utcDate.getUTCDate() !== day ||
    utcDate.getUTCHours() !== hour ||
    utcDate.getUTCMinutes() !== minute ||
    utcDate.getUTCSeconds() !== second ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    throw new Error(`Invalid ${label}: out-of-range ISO timestamp "${trimmed}"`);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ${label}: unparseable "${trimmed}"`);
  return parsed;
}

function assertValidIntentPath(filePath: string): string {
  if (typeof filePath !== "string" || filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new Error("Approval intent file path must be a non-empty path without null bytes");
  }
  return resolve(filePath);
}

export function validateApprovalIntentReceipt(value: unknown): ApprovalIntentReceipt {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Approval intent receipt must be a JSON object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Approval intent receipt must be a plain JSON object");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (!ALLOWED_INTENT_KEYS.has(key)) {
      throw new Error(`Approval intent receipt contains unexpected key "${key}"`);
    }
  }
  for (const requiredKey of ALLOWED_INTENT_KEYS) {
    if (!Object.hasOwn(record, requiredKey)) {
      throw new Error(`Approval intent receipt is missing required key "${requiredKey}"`);
    }
  }
  const prNumber = record.prNumber;
  if (typeof prNumber !== "number" || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid approval intent prNumber: ${String(prNumber)}`);
  }
  const headSha = record.headSha;
  if (typeof headSha !== "string" || !HEX_COMMIT_SHA_PATTERN.test(headSha)) {
    throw new Error(`Invalid approval intent headSha: ${String(headSha)}`);
  }
  const evaluatedAt = record.evaluatedAt;
  if (typeof evaluatedAt !== "string") {
    throw new Error(`Invalid approval intent evaluatedAt: ${String(evaluatedAt)}`);
  }
  if (evaluatedAt !== evaluatedAt.trim()) {
    throw new Error("Invalid approval intent evaluatedAt: unexpected leading or trailing spaces");
  }
  parseStrictIsoTimestamp(evaluatedAt, "approval intent evaluatedAt");
  const admitExecutor = record.admitExecutor;
  if (typeof admitExecutor !== "boolean") {
    throw new Error(`Invalid approval intent admitExecutor: ${String(admitExecutor)}`);
  }
  return { prNumber, headSha, evaluatedAt, admitExecutor };
}

export function serializeApprovalIntent(receipt: ApprovalIntentReceipt): string {
  const validated = validateApprovalIntentReceipt(receipt);
  return `${JSON.stringify(validated, null, 2)}\n`;
}

function assertNoDuplicateJsonKeys(rawText: string): void {
  const sourceFile = ts.parseJsonText("approval-intent.json", rawText);
  if (sourceFile.statements.length !== 1) {
    throw new Error("Approval intent JSON must contain a single object");
  }
  const root = sourceFile.statements[0]!.expression;
  if (!ts.isObjectLiteralExpression(root)) {
    throw new Error("Approval intent receipt must be a JSON object");
  }
  const seenKeys = new Set<string>();
  for (const property of root.properties) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error("Approval intent JSON contains unsupported object syntax");
    }
    const key = ts.isStringLiteral(property.name)
      ? property.name.text
      : property.name.getText(sourceFile);
    if (seenKeys.has(key)) {
      throw new Error(`Approval intent JSON contains duplicate key "${key}"`);
    }
    seenKeys.add(key);
  }
}

export function parseApprovalIntent(
  rawText: string,
  maxBytes = DEFAULT_MAX_INTENT_BYTES,
): ApprovalIntentReceipt {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new Error("Approval intent receipt text must be non-empty");
  }
  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    throw new Error(`Approval intent receipt exceeds maximum size (${maxBytes} bytes)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed approval intent JSON: ${detail}`);
  }
  assertNoDuplicateJsonKeys(rawText);
  return validateApprovalIntentReceipt(parsed);
}

export function assertApprovalIntentMatches(
  receipt: ApprovalIntentReceipt,
  expected: ApprovalIntentExpected,
): void {
  const mismatches: string[] = [];
  if (receipt.prNumber !== expected.pullRequestNumber) {
    mismatches.push(`prNumber ${receipt.prNumber} != ${expected.pullRequestNumber}`);
  }
  if (receipt.headSha !== expected.headSha) {
    mismatches.push(`headSha ${receipt.headSha} != ${expected.headSha}`);
  }
  if (receipt.admitExecutor !== expected.admitExecutor) {
    mismatches.push(`admitExecutor ${receipt.admitExecutor} != ${expected.admitExecutor}`);
  }
  const maxAgeMs = expected.maxAgeMs ?? DEFAULT_MAX_INTENT_AGE_MS;
  const maxFutureSkewMs = expected.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error(`Invalid approval intent maxAgeMs: ${String(maxAgeMs)}`);
  }
  if (!Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) {
    throw new Error(`Invalid approval intent maxFutureSkewMs: ${String(maxFutureSkewMs)}`);
  }
  const nowMs = (expected.now ?? Date.now)();
  if (!Number.isFinite(nowMs)) throw new Error("Invalid clock timestamp for approval intent check");
  const evaluatedAtMs = parseStrictIsoTimestamp(receipt.evaluatedAt, "approval intent evaluatedAt");
  if (evaluatedAtMs > nowMs + maxFutureSkewMs) {
    mismatches.push(`evaluatedAt ${receipt.evaluatedAt} is in the future`);
  } else if (nowMs - evaluatedAtMs > maxAgeMs) {
    mismatches.push(`evaluatedAt ${receipt.evaluatedAt} expired`);
  }
  if (mismatches.length > 0) {
    throw new Error(`Approval intent mismatch: ${mismatches.join("; ")}`);
  }
}

function assertTrustedParentChain(parentDir: string): void {
  if (typeof process.getuid === "function") {
    assertTrustedDirectoryChain(parentDir, process.getuid(), "Approval intent directory", false);
  }
}

export function readApprovalIntentFile(
  filePath: string,
  maxBytes = DEFAULT_MAX_INTENT_BYTES,
): ApprovalIntentReceipt {
  const resolvedPath = assertValidIntentPath(filePath);
  assertTrustedParentChain(dirname(resolvedPath));
  const content = readRegularFileBytesNoFollow(resolvedPath, {
    maxBytes,
    disallowHardLinks: true,
    label: `approval intent receipt (${resolvedPath})`,
  });
  return parseApprovalIntent(content.toString("utf8"), maxBytes);
}

function assertWritableRegularTarget(resolvedPath: string): void {
  if (!pathEntryExists(resolvedPath)) return;
  const existing = assertRegularNonSymlinkFile(resolvedPath);
  if (existing.nlink > 1) {
    throw new Error(`Expected unlinked regular file (nlink=1): ${resolvedPath}`);
  }
}

export function writeApprovalIntentFile(filePath: string, receipt: ApprovalIntentReceipt): void {
  const resolvedPath = assertValidIntentPath(filePath);
  const serialized = Buffer.from(serializeApprovalIntent(receipt), "utf8");
  const parentDir = dirname(resolvedPath);
  assertTrustedParentChain(parentDir);
  assertWritableRegularTarget(resolvedPath);
  const tempPath = join(parentDir, `.approval-intent-${randomBytes(8).toString("hex")}.tmp`);
  let descriptor: number | null = null;
  let createdTemp = false;
  try {
    descriptor = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    createdTemp = true;
    let written = 0;
    while (written < serialized.length) {
      written += writeSync(descriptor, serialized, written, serialized.length - written);
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    assertWritableRegularTarget(resolvedPath);
    renameSync(tempPath, resolvedPath);
    createdTemp = false;
  } catch (error) {
    if (descriptor !== null) {
      closeSync(descriptor);
    }
    if (createdTemp) {
      try {
        if (pathEntryExists(tempPath)) unlinkSync(tempPath);
      } catch {
        // Best-effort cleanup of staging file.
      }
    }
    throw error;
  }
}

export async function dismissBotReview(
  repository: string,
  pullRequestNumber: number,
  reviewId: number,
  message: string,
  writeOptions: GitHubRequestOptions,
  secrets: readonly (string | undefined)[],
): Promise<{ readonly state: string | null }> {
  const path = `/repos/${repository}/pulls/${pullRequestNumber}/reviews/${reviewId}/dismissals`;
  const response = asObject(
    await githubJson(path, {
      ...writeOptions,
      method: "PUT",
      body: { message: redactSecrets(message, secrets) },
    }),
  );
  return { state: typeof response?.state === "string" ? response.state : null };
}

export async function dismissStaleBotReviews(
  repository: string,
  pullRequestNumber: number,
  headSha: string,
  displayName: string,
  correlationTag: string,
  stale: readonly { readonly id: number; readonly commitId: string }[],
  writeOptions: GitHubRequestOptions,
  secrets: readonly (string | undefined)[],
): Promise<number[]> {
  const dismissed: number[] = [];
  for (const entry of stale) {
    const suffix = dismissed.length > 0 ? ` (already dismissed: ${dismissed.join(", ")})` : "";
    const message = `${displayName} invalidated stale approval on PR #${pullRequestNumber} (approved ${entry.commitId || "unknown"}, current head ${headSha})${correlationTag}.`;
    let response: { readonly state: string | null };
    try {
      response = await dismissBotReview(
        repository,
        pullRequestNumber,
        entry.id,
        message,
        writeOptions,
        secrets,
      );
    } catch (error) {
      const detail = toSafeErrorMessage(error, "unknown error", secrets);
      throw new Error(`Failed to dismiss stale review ${entry.id}: ${detail}${suffix}`);
    }
    if (response.state?.toUpperCase() !== "DISMISSED") {
      throw new Error(
        `Failed to dismiss stale review ${entry.id}: unexpected state "${response.state ?? "null"}"${suffix}`,
      );
    }
    dismissed.push(entry.id);
  }
  return dismissed;
}

export interface ScopedInstallationContext {
  readonly identity: Readonly<RepositoryIdentityConfig>;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly readToken?: string;
  readonly clientId?: string;
  readonly privateKey?: string;
  readonly fetchImplementation?: typeof fetch;
  readonly apiBaseUrl?: string;
  readonly now?: () => number;
}

export async function withInstallationToken<TResult>(
  context: ScopedInstallationContext,
  failureLabel: string,
  run: (
    writeOptions: GitHubRequestOptions,
    secrets: readonly (string | undefined)[],
  ) => Promise<{ readonly value: TResult; readonly submittedReviewId?: number }>,
): Promise<TResult> {
  const appConfig = context.identity.app;
  if (!appConfig) throw new Error("Repository identity is missing GitHub App configuration");
  const { clientIdEnv, privateKeyEnv } = appConfig;
  if (!clientIdEnv || !privateKeyEnv) {
    throw new Error("GitHub App credential environment variable names are not configured");
  }
  const privateKeyValue = context.privateKey ?? context.environment[privateKeyEnv];
  const clientIdValue = context.clientId ?? context.environment[clientIdEnv];
  const mintSecrets = [context.readToken, privateKeyValue, clientIdValue];
  let installation: Awaited<ReturnType<typeof mintInstallationToken>>;
  try {
    installation = await mintInstallationToken(context.identity, {
      environment: { [clientIdEnv]: clientIdValue, [privateKeyEnv]: privateKeyValue },
      fetchImplementation: context.fetchImplementation,
      apiBaseUrl: context.apiBaseUrl,
      now: context.now,
    });
  } catch (error) {
    throw new Error(toSafeErrorMessage(error, "installation token minting failed", mintSecrets));
  }
  const secrets = [context.readToken, installation.token, privateKeyValue, clientIdValue];
  let primaryError: unknown;
  let value: TResult | undefined;
  let submittedReviewId = 0;
  try {
    const writeOptions: GitHubRequestOptions = {
      token: installation.token,
      fetchImpl: context.fetchImplementation,
      apiBaseUrl: context.apiBaseUrl,
    };
    const outcome = await run(writeOptions, secrets);
    value = outcome.value;
    submittedReviewId = outcome.submittedReviewId ?? 0;
  } catch (error) {
    primaryError = new Error(toSafeErrorMessage(error, failureLabel, secrets));
  } finally {
    try {
      await installation.revoke();
    } catch (revocationError) {
      const revokeMessage = toSafeErrorMessage(revocationError, "revocation failed", secrets);
      if (primaryError !== undefined) {
        primaryError = new Error(
          `${toSafeErrorMessage(primaryError, "error", secrets)}; ${revokeMessage}`,
        );
      } else if (submittedReviewId > 0) {
        primaryError = new Error(
          `${revokeMessage} (approval review ${submittedReviewId} was submitted and verified before revocation failed)`,
        );
      } else {
        primaryError = new Error(revokeMessage);
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return value!;
}
