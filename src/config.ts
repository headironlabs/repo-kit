export interface AppIdentityConfig {
  readonly id: number;
  readonly slug: string;
  readonly botLogin: string;
  readonly clientIdEnv?: string;
  readonly privateKeyEnv?: string;
}

export interface RepositoryIdentityConfig {
  readonly repository: `${string}/${string}`;
  readonly repositoryId: number;
  readonly organizationId: number;
  readonly operatorActorIds: readonly number[];
  readonly app?: AppIdentityConfig;
}

export interface GuardrailLimitsConfig {
  readonly mode: "zero-debt" | "ratchet";
  readonly maxFileLines?: number;
  readonly maxFunctionLines?: number;
  readonly includeTestsInFileSize?: boolean;
  readonly fileSizeBaselinePath?: string;
  readonly functionLengthBaselinePath?: string;
  readonly allowedExemptReasons?: readonly string[];
}

export interface GuardrailAllowlistEntry {
  readonly pathPrefix: string;
  readonly identifier: string;
  readonly reason: string;
}

export interface GuardrailNamingConfig {
  readonly bannedTokens?: readonly string[];
  readonly scopedExtraBannedTokens?: Readonly<Record<string, readonly string[]>>;
  readonly forbiddenRepoTerms?: readonly string[];
  readonly allowlist?: readonly GuardrailAllowlistEntry[];
}

export interface GuardrailRustConfig {
  readonly enforceModuleLayout: boolean;
  readonly zeroIoLeafCrates?: readonly string[];
  readonly crateDependencyAllowlist?: Readonly<Record<string, readonly string[]>>;
  readonly forbiddenLockPackages?: readonly string[];
}

export interface GuardrailSqlConfig {
  readonly allowedSchemas: readonly string[];
  readonly runtimeGrantees: readonly string[];
  readonly enforcePluralTableNames?: boolean;
  readonly forbidBooleanColumnPrefixes?: boolean;
  readonly enforceLockOrderBy?: boolean;
}

export interface GuardrailOpenApiExemptions {
  readonly pathPrefixes?: readonly string[];
  readonly deprecatedOperationIds?: readonly string[];
  readonly emptyRequestBodySchemas?: readonly string[];
}

export interface GuardrailOpenApiConfig {
  readonly specGlobs: readonly string[];
  readonly requiredPathPrefixes: readonly string[];
  readonly allowedLeafExtensions?: readonly string[];
  readonly extraBannedActionSegments?: readonly string[];
  readonly sameOriginDownloadPathPatterns?: readonly string[];
  readonly forbidDeprecated?: boolean;
  readonly frozenCompatExemptions?: GuardrailOpenApiExemptions;
}

export interface GuardrailRegistryDocConfig {
  readonly path: string;
}

export interface GuardrailsConfig {
  readonly limits: GuardrailLimitsConfig;
  readonly naming?: GuardrailNamingConfig;
  readonly rust?: GuardrailRustConfig;
  readonly sql?: GuardrailSqlConfig;
  readonly openapi?: GuardrailOpenApiConfig;
  readonly registryDoc?: GuardrailRegistryDocConfig;
}

export interface BranchAdmissionRule {
  readonly base: string;
  readonly allowedHeads:
    | {
        readonly kind: "non-protected";
        readonly forbiddenPrefixes?: readonly string[];
      }
    | { readonly kind: "exact"; readonly branch: string };
}

export interface ReviewProvidersConfig {
  readonly accepted: readonly ("codex" | "cubic")[];
  readonly enforceSecurityReviewWhenPresent?: boolean;
}

export type CiVerificationPolicy =
  | {
      readonly kind: "ruleset-workflow";
      readonly trustedWorkflows: ReadonlyArray<{
        readonly path: string;
        readonly workflowId?: number;
      }>;
    }
  | {
      readonly kind: "native-receipt";
      readonly unifiedWorkflow: string;
      readonly jobNamePrefix: string;
      readonly receiptMarker: string;
    };

export interface ExecutorFreezeConfig {
  readonly mode: "directory-lock" | "entrypoint-closure";
  readonly exactFiles: readonly string[];
  readonly prefixes: readonly string[];
  readonly allowedBareImports: readonly string[];
  readonly frozenPackageJsonScripts: readonly string[];
  readonly frozenWorkspaceManifests?: readonly string[];
  readonly privilegedWorkflowSecrets?: Readonly<Record<string, readonly string[]>>;
}

export interface ReviewApprovalConfig {
  readonly workflowFile?: string;
  readonly controlBranch?: string;
  readonly environment?: string;
  readonly targetBranches: readonly BranchAdmissionRule[];
  readonly reviewProviders: ReviewProvidersConfig;
  readonly ciVerification: CiVerificationPolicy;
  readonly executorFreeze: ExecutorFreezeConfig;
}

export interface RepoKitConfig {
  readonly identity: RepositoryIdentityConfig;
  readonly guardrails: GuardrailsConfig;
  readonly reviewApproval?: ReviewApprovalConfig;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const SCHEMA_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

function assertValid(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Invalid RepoKitConfig: ${message}`);
  }
}

function assertPositiveSafeInt(value: unknown, label: string): void {
  assertValid(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} must be a positive safe integer`,
  );
}

function assertSafeRelativePath(value: unknown, label: string): void {
  assertValid(typeof value === "string" && value.trim().length > 0, `${label} must be non-empty`);
  assertValid(
    !value.startsWith("/") &&
      !value.startsWith("\\") &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]+/).includes(".."),
    `${label} must be a relative path without parent traversal`,
  );
}

function assertNonEmptyStrings(values: readonly string[] | undefined, label: string): void {
  assertValid(Array.isArray(values) && values.length > 0, `${label} must be a non-empty array`);
  for (const item of values) {
    assertValid(
      typeof item === "string" && item.trim().length > 0,
      `${label} contains an empty entry`,
    );
  }
}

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

function assertOptionalStringArray(values: readonly string[] | undefined, label: string): void {
  if (values === undefined) return;
  assertValid(Array.isArray(values), `${label} must be an array`);
  for (const item of values) {
    assertValid(typeof item === "string" && item.trim().length > 0, `${label} has invalid entry`);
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

function validateGuardrails(guardrails: GuardrailsConfig): void {
  validateLimits(guardrails.limits);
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
    assertNonEmptyStrings(guardrails.sql.runtimeGrantees, "guardrails.sql.runtimeGrantees");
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
  if (guardrails.registryDoc !== undefined) {
    assertSafeRelativePath(guardrails.registryDoc.path, "guardrails.registryDoc.path");
  }
}

function validateReviewApproval(review: ReviewApprovalConfig): void {
  assertValid(review.targetBranches.length > 0, "reviewApproval.targetBranches must be non-empty");
  for (const rule of review.targetBranches) {
    assertValid(
      rule.base.trim().length > 0,
      "reviewApproval.targetBranches[].base must be non-empty",
    );
    if (rule.allowedHeads.kind === "exact") {
      assertValid(
        rule.allowedHeads.branch.trim().length > 0,
        "exact head branch must be non-empty",
      );
    } else if (rule.allowedHeads.kind === "non-protected") {
      if (rule.allowedHeads.forbiddenPrefixes !== undefined) {
        assertNonEmptyStrings(
          rule.allowedHeads.forbiddenPrefixes,
          "reviewApproval.targetBranches[].allowedHeads.forbiddenPrefixes",
        );
      }
    } else {
      throw new Error(
        `Invalid RepoKitConfig: unsupported allowedHeads.kind: ${String((rule.allowedHeads as { kind?: unknown }).kind)}`,
      );
    }
  }
  assertNonEmptyStrings(review.reviewProviders.accepted, "reviewApproval.reviewProviders.accepted");
  for (const provider of review.reviewProviders.accepted) {
    assertValid(
      provider === "codex" || provider === "cubic",
      `unsupported review provider: ${provider}`,
    );
  }
  if (review.ciVerification.kind === "ruleset-workflow") {
    assertValid(
      review.ciVerification.trustedWorkflows.length > 0,
      "reviewApproval.ciVerification.trustedWorkflows must be non-empty",
    );
    for (const wf of review.ciVerification.trustedWorkflows) {
      assertSafeRelativePath(wf.path, "trustedWorkflows[].path");
      if (wf.workflowId !== undefined)
        assertPositiveSafeInt(wf.workflowId, "trustedWorkflows[].workflowId");
    }
  } else if (review.ciVerification.kind === "native-receipt") {
    assertSafeRelativePath(review.ciVerification.unifiedWorkflow, "ciVerification.unifiedWorkflow");
    assertValid(
      review.ciVerification.jobNamePrefix.trim().length > 0,
      "ciVerification.jobNamePrefix must be non-empty",
    );
    assertValid(
      review.ciVerification.receiptMarker.trim().length > 0,
      "ciVerification.receiptMarker must be non-empty",
    );
  } else {
    throw new Error(
      `Invalid RepoKitConfig: unsupported ciVerification.kind: ${String((review.ciVerification as { kind?: unknown }).kind)}`,
    );
  }
  assertValid(
    review.executorFreeze.mode === "directory-lock" ||
      review.executorFreeze.mode === "entrypoint-closure",
    "executorFreeze.mode must be directory-lock or entrypoint-closure",
  );
  assertNonEmptyStrings(review.executorFreeze.exactFiles, "executorFreeze.exactFiles");
  for (const filePath of review.executorFreeze.exactFiles) {
    assertSafeRelativePath(filePath, "executorFreeze.exactFiles[]");
  }
  for (const prefix of review.executorFreeze.prefixes) {
    assertSafeRelativePath(prefix, "executorFreeze.prefixes[]");
  }
  for (const manifestPath of review.executorFreeze.frozenWorkspaceManifests ?? []) {
    assertSafeRelativePath(manifestPath, "executorFreeze.frozenWorkspaceManifests[]");
  }
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value === null || typeof value !== "object") return value;
  for (const item of Object.values(value as Record<string, unknown>)) {
    deepFreeze(item);
  }
  return Object.freeze(value);
}

export function defineRepoKitConfig(input: RepoKitConfig): Readonly<RepoKitConfig> {
  validateIdentity(input.identity);
  validateGuardrails(input.guardrails);
  if (input.reviewApproval !== undefined) {
    validateReviewApproval(input.reviewApproval);
  }
  const cloned = structuredClone(input);
  const normalized: RepoKitConfig = {
    ...cloned,
    guardrails: {
      ...cloned.guardrails,
      limits: {
        ...cloned.guardrails.limits,
        maxFileLines: cloned.guardrails.limits.maxFileLines ?? 500,
        maxFunctionLines: cloned.guardrails.limits.maxFunctionLines ?? 150,
      },
    },
  };
  return deepFreeze(normalized);
}
