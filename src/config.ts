import type {
  GuardrailLimitsConfig,
  GuardrailsConfig,
  RepoKitConfig,
  RepositoryIdentityConfig,
} from "./config-types.ts";
import {
  assertCleanString,
  assertNonEmptyStrings,
  assertNormalizedDirectoryPrefix,
  assertNormalizedRelativeFilePath,
  assertOptionalStringArray,
  assertPositiveSafeInt,
  assertSafeRelativePath,
  assertValid,
  validateReviewApproval,
} from "./config-validators.ts";

export type * from "./config-types.ts";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const SCHEMA_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

function validateIdentity(identity: RepositoryIdentityConfig): void {
  assertValid(REPO_PATTERN.test(identity.repository), "identity.repository must match owner/repo");
  const [owner, name] = identity.repository.split("/");
  assertValid(
    owner !== "." && owner !== ".." && name !== "." && name !== "..",
    "identity.repository segments cannot be . or ..",
  );
  assertPositiveSafeInt(identity.repositoryId, "identity.repositoryId");
  assertPositiveSafeInt(identity.organizationId, "identity.organizationId");
  assertValid(
    Array.isArray(identity.operatorActorIds) && identity.operatorActorIds.length > 0,
    "identity.operatorActorIds must be a non-empty array",
  );
  const seen = new Set<number>();
  for (const actorId of identity.operatorActorIds) {
    assertPositiveSafeInt(actorId, "identity.operatorActorIds[]");
    assertValid(!seen.has(actorId), `duplicate operatorActorId: ${actorId}`);
    seen.add(actorId);
  }
  if (identity.app !== undefined) {
    assertPositiveSafeInt(identity.app.id, "identity.app.id");
    assertValid(
      SLUG_PATTERN.test(identity.app.slug),
      "identity.app.slug must be lowercase kebab-case",
    );
    if (identity.app.displayName !== undefined) {
      assertCleanString(identity.app.displayName, "identity.app.displayName");
    }
    assertValid(
      identity.app.botLogin.endsWith("[bot]") && identity.app.botLogin.length > "[bot]".length,
      "identity.app.botLogin must end with [bot]",
    );
    if (identity.app.clientIdEnv !== undefined) {
      assertValid(
        ENV_NAME_PATTERN.test(identity.app.clientIdEnv),
        "identity.app.clientIdEnv must be UPPER_SNAKE_CASE",
      );
    }
    if (identity.app.privateKeyEnv !== undefined) {
      assertValid(
        ENV_NAME_PATTERN.test(identity.app.privateKeyEnv),
        "identity.app.privateKeyEnv must be UPPER_SNAKE_CASE",
      );
    }
  }
}

function validateLimits(limits: GuardrailLimitsConfig): void {
  const maxFileLines = limits.maxFileLines ?? 500;
  const maxFunctionLines = limits.maxFunctionLines ?? 150;
  assertValid(
    Number.isInteger(maxFileLines) && maxFileLines >= 1 && maxFileLines <= 5000,
    "guardrails.limits.maxFileLines must be an integer between 1 and 5000",
  );
  assertValid(
    Number.isInteger(maxFunctionLines) && maxFunctionLines >= 1 && maxFunctionLines <= 1000,
    "guardrails.limits.maxFunctionLines must be an integer between 1 and 1000",
  );
  if (limits.warnFileLines !== undefined) {
    assertPositiveSafeInt(limits.warnFileLines, "guardrails.limits.warnFileLines");
    assertValid(
      limits.warnFileLines < maxFileLines,
      `guardrails.limits.warnFileLines must be strictly less than maxFileLines (${maxFileLines})`,
    );
  }
  if (limits.warnFunctionLines !== undefined) {
    assertPositiveSafeInt(limits.warnFunctionLines, "guardrails.limits.warnFunctionLines");
    assertValid(
      limits.warnFunctionLines < maxFunctionLines,
      `guardrails.limits.warnFunctionLines must be strictly less than maxFunctionLines (${maxFunctionLines})`,
    );
  }
  if (limits.mode === "zero-debt") {
    assertValid(
      limits.fileSizeBaselinePath === undefined && limits.functionLengthBaselinePath === undefined,
      "zero-debt mode must not configure baseline paths",
    );
    return;
  }
  assertValid(limits.mode === "ratchet", "guardrails.limits.mode must be zero-debt or ratchet");
  assertValid(
    limits.fileSizeBaselinePath !== undefined || limits.functionLengthBaselinePath !== undefined,
    "ratchet mode requires at least one baseline path",
  );
  if (limits.fileSizeBaselinePath !== undefined) {
    assertSafeRelativePath(limits.fileSizeBaselinePath, "guardrails.limits.fileSizeBaselinePath");
  }
  if (limits.functionLengthBaselinePath !== undefined) {
    assertSafeRelativePath(
      limits.functionLengthBaselinePath,
      "guardrails.limits.functionLengthBaselinePath",
    );
  }
}

function assertSafeOpenApiGlob(pattern: string, label: string): void {
  assertValid(pattern.length <= 256, `${label} exceeds max length 256: ${pattern}`);
  for (const seg of pattern.split("/")) {
    if (seg === "**") continue;
    const starRuns = seg.match(/\*+/g)?.length ?? 0;
    assertValid(starRuns <= 2, `${label} segment has too many wildcards: ${pattern}`);
  }
}

function validateScopePaths(
  paths: readonly string[] | undefined,
  label: string,
  requireNonEmpty: boolean,
): void {
  if (paths === undefined) return;
  if (requireNonEmpty) {
    assertNonEmptyStrings(paths, label);
  } else {
    assertOptionalStringArray(paths, label);
  }
  const seen = new Set<string>();
  for (const entry of paths) {
    assertNormalizedDirectoryPrefix(entry, `${label}[]`);
    const normalized = (entry.endsWith("/") ? entry.slice(0, -1) : entry)
      .normalize("NFC")
      .toLowerCase();
    assertValid(!seen.has(normalized), `duplicate ${label} entry: ${entry}`);
    seen.add(normalized);
  }
}

function validateGuardrails(guardrails: GuardrailsConfig): void {
  validateLimits(guardrails.limits);
  validateScopePaths(guardrails.scanRoots, "guardrails.scanRoots", true);
  validateScopePaths(guardrails.excludePaths, "guardrails.excludePaths", false);
  assertOptionalStringArray(guardrails.binaryAssetPaths, "guardrails.binaryAssetPaths");
  const seenBinaryAssetPaths = new Set<string>();
  for (const entry of guardrails.binaryAssetPaths ?? []) {
    assertNormalizedRelativeFilePath(entry, "guardrails.binaryAssetPaths[]");
    const foldKey = entry.normalize("NFC").toLowerCase();
    assertValid(
      !seenBinaryAssetPaths.has(foldKey),
      `duplicate guardrails.binaryAssetPaths entry: ${entry}`,
    );
    seenBinaryAssetPaths.add(foldKey);
  }
  if (guardrails.naming?.bannedTokens !== undefined) {
    assertNonEmptyStrings(guardrails.naming.bannedTokens, "guardrails.naming.bannedTokens");
  }
  assertOptionalStringArray(
    guardrails.naming?.forbiddenRepoTerms,
    "guardrails.naming.forbiddenRepoTerms",
  );
  if (guardrails.naming?.allowlist !== undefined) {
    assertValid(
      Array.isArray(guardrails.naming.allowlist),
      "guardrails.naming.allowlist must be an array",
    );
  }
  for (const entry of guardrails.naming?.allowlist ?? []) {
    assertSafeRelativePath(entry.pathPrefix, "guardrails.naming.allowlist[].pathPrefix");
    assertValid(
      entry.identifier.trim().length > 0,
      "guardrails.naming.allowlist[].identifier must be non-empty",
    );
    assertValid(
      entry.reason.trim().length > 0,
      "guardrails.naming.allowlist[].reason must be non-empty",
    );
  }
  if (guardrails.sql !== undefined) {
    assertNonEmptyStrings(guardrails.sql.allowedSchemas, "guardrails.sql.allowedSchemas");
    for (const schema of guardrails.sql.allowedSchemas) {
      assertValid(SCHEMA_NAME_PATTERN.test(schema), `invalid SQL schema name: ${schema}`);
    }
    assertValid(
      Array.isArray(guardrails.sql.runtimeGrantees),
      "guardrails.sql.runtimeGrantees must be an array",
    );
    assertOptionalStringArray(guardrails.sql.runtimeGrantees, "guardrails.sql.runtimeGrantees");
  }
  if (guardrails.openapi !== undefined) {
    assertNonEmptyStrings(guardrails.openapi.specGlobs, "guardrails.openapi.specGlobs");
    assertNonEmptyStrings(
      guardrails.openapi.requiredPathPrefixes,
      "guardrails.openapi.requiredPathPrefixes",
    );
    for (const prefix of guardrails.openapi.requiredPathPrefixes) {
      assertValid(prefix.startsWith("/"), `OpenAPI path prefix must start with /: ${prefix}`);
    }
    const openapi = guardrails.openapi;
    assertOptionalStringArray(openapi.allowedLeafExtensions, "openapi.allowedLeafExtensions");
    assertOptionalStringArray(
      openapi.sameOriginDownloadPathPatterns,
      "openapi.sameOriginDownloadPathPatterns",
    );
    assertValid(openapi.specGlobs.length <= 64, "openapi.specGlobs exceeds max count 64");
    assertValid(
      (openapi.sameOriginDownloadPathPatterns?.length ?? 0) <= 64,
      "openapi.sameOriginDownloadPathPatterns exceeds max count 64",
    );
    for (const pattern of openapi.specGlobs) assertSafeOpenApiGlob(pattern, "openapi.specGlobs");
    for (const pattern of openapi.sameOriginDownloadPathPatterns ?? []) {
      assertSafeOpenApiGlob(pattern, "openapi.sameOriginDownloadPathPatterns");
    }
    const exempt = openapi.frozenCompatExemptions;
    if (exempt !== undefined) {
      assertValid(
        typeof exempt === "object" && exempt !== null && !Array.isArray(exempt),
        "guardrails.openapi.frozenCompatExemptions must be an object",
      );
      for (const [k, v] of [
        ["pathPrefixes", exempt.pathPrefixes],
        ["deprecatedOperationIds", exempt.deprecatedOperationIds],
        ["emptyRequestBodySchemas", exempt.emptyRequestBodySchemas],
      ] as const) {
        assertOptionalStringArray(v, `guardrails.openapi.frozenCompatExemptions.${k}`);
      }
      for (const prefix of exempt.pathPrefixes ?? []) {
        assertValid(
          prefix.startsWith("/"),
          `OpenAPI exempt path prefix must start with /: ${prefix}`,
        );
      }
    }
    if (openapi.extraBannedActionSegments !== undefined) {
      assertNonEmptyStrings(openapi.extraBannedActionSegments, "openapi.extraBannedActionSegments");
      for (const seg of openapi.extraBannedActionSegments) {
        assertValid(
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(seg),
          `OpenAPI banned action segment must be lowercase kebab-case: ${seg}`,
        );
      }
    }
  }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): Readonly<T> {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) {
    throw new Error("Invalid RepoKitConfig: circular reference detected");
  }
  seen.add(value as object);
  for (const item of Object.values(value as Record<string, unknown>)) {
    deepFreeze(item, seen);
  }
  seen.delete(value as object);
  return Object.freeze(value);
}

export function defineRepoKitConfig(input: RepoKitConfig): Readonly<RepoKitConfig> {
  const cloned = structuredClone(input);
  validateIdentity(cloned.identity);
  validateGuardrails(cloned.guardrails);
  if (cloned.reviewApproval !== undefined) {
    validateReviewApproval(cloned.reviewApproval);
  }
  const normalized: RepoKitConfig = {
    ...cloned,
    guardrails: {
      ...cloned.guardrails,
      ...(cloned.guardrails.scanRoots !== undefined
        ? {
            scanRoots: cloned.guardrails.scanRoots.map((entry) =>
              entry.endsWith("/") ? entry.slice(0, -1) : entry,
            ),
          }
        : {}),
      ...(cloned.guardrails.excludePaths !== undefined
        ? {
            excludePaths: cloned.guardrails.excludePaths.map((entry) =>
              entry.endsWith("/") ? entry.slice(0, -1) : entry,
            ),
          }
        : {}),
      limits: {
        ...cloned.guardrails.limits,
        maxFileLines: cloned.guardrails.limits.maxFileLines ?? 500,
        maxFunctionLines: cloned.guardrails.limits.maxFunctionLines ?? 150,
      },
    },
    ...(cloned.reviewApproval !== undefined
      ? {
          reviewApproval: {
            ...cloned.reviewApproval,
            executorFreeze: {
              ...cloned.reviewApproval.executorFreeze,
              prefixes: cloned.reviewApproval.executorFreeze.prefixes.map((prefix) =>
                prefix.endsWith("/") ? prefix : `${prefix}/`,
              ),
            },
          },
        }
      : {}),
  };
  return deepFreeze(normalized);
}
