export interface AppIdentityConfig {
  readonly id: number;
  readonly slug: string;
  readonly displayName?: string;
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
  readonly warnFileLines?: number;
  readonly maxFileLines?: number;
  readonly warnFunctionLines?: number;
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

export interface GuardrailsConfig {
  readonly limits: GuardrailLimitsConfig;
  readonly scanRoots?: readonly string[];
  readonly excludePaths?: readonly string[];
  readonly binaryAssetPaths?: readonly string[];
  readonly naming?: GuardrailNamingConfig;
  readonly rust?: GuardrailRustConfig;
  readonly sql?: GuardrailSqlConfig;
  readonly openapi?: GuardrailOpenApiConfig;
}

export interface BranchAdmissionRule {
  readonly base: string;
  readonly allowedHeads:
    | {
        readonly kind: "non-protected";
        readonly forbiddenPrefixes?: readonly string[];
      }
    | { readonly kind: "exact"; readonly branch: string }
    | {
        readonly kind: "promotion";
        readonly prefix: string;
        readonly sourceBranch: string;
      };
  readonly requireProviderReview?: boolean;
}

export interface ReviewProvidersConfig {
  readonly accepted: readonly ("codex" | "cubic")[];
  readonly enforceSecurityReviewWhenPresent?: boolean;
}

export type CiVerificationPolicy = {
  readonly kind: "ruleset-workflow";
  readonly trustedWorkflows: ReadonlyArray<{
    readonly path: string;
    readonly workflowId?: number;
  }>;
};

export type ExecutorEntrypointRule =
  | { readonly kind: "frozen-executor" }
  | { readonly kind: "reviewed-check"; readonly reason: string };

export interface ExecutorFreezeConfig {
  readonly mode: "directory-lock" | "entrypoint-closure";
  readonly exactFiles: readonly string[];
  readonly prefixes: readonly string[];
  readonly allowedBareImports: readonly string[];
  readonly frozenPackageJsonScripts: readonly string[];
  readonly frozenWorkspaceManifests?: readonly string[];
  readonly privilegedWorkflowSecrets?: Readonly<Record<string, readonly string[]>>;
  readonly nonPullRequestWorkflows?: readonly string[];
  readonly entrypointPolicy?: Readonly<Record<string, ExecutorEntrypointRule>>;
  readonly entrypointSeeds?: readonly string[];
  readonly allowedRootFiles?: readonly string[];
  readonly allowedSubdirectoryRoots?: readonly string[];
  readonly protectedRootExact?: readonly string[];
  readonly protectedRootPrefixes?: readonly string[];
  readonly frozenPackageJsonFields?: readonly string[];
  readonly forbiddenLifecycleScripts?: readonly string[];
  readonly allowedDocsExtensions?: readonly string[];
  readonly allowedDynamicImportFiles?: readonly string[];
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
