import type { ReviewApprovalConfig } from "./config-types.ts";

const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;
const BARE_PACKAGE_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const DOCS_EXTENSION_PATTERN = /^\.[a-z0-9]+$/i;
const WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const SAFE_BRANCH_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

function assertValidBranchName(value: unknown, label: string): asserts value is string {
  assertCleanString(value, label);
  assertValid(
    SAFE_BRANCH_REF_PATTERN.test(value) &&
      !value.includes("..") &&
      !value.includes("//") &&
      !value.endsWith("/") &&
      !value.endsWith(".") &&
      !value.endsWith(".lock"),
    `${label} must be a valid Git branch name: ${value}`,
  );
}

function assertValidBranchPrefix(value: unknown, label: string): asserts value is string {
  assertCleanString(value, label);
  assertValid(
    SAFE_BRANCH_REF_PATTERN.test(value) &&
      !value.includes("..") &&
      !value.includes("//") &&
      !value.endsWith(".lock"),
    `${label} must be a valid Git branch prefix: ${value}`,
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertValid(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Invalid RepoKitConfig: ${message}`);
  }
}

export function assertPositiveSafeInt(value: unknown, label: string): void {
  assertValid(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    `${label} must be a positive safe integer`,
  );
}

export function assertCleanString(value: unknown, label: string): asserts value is string {
  assertValid(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value === value.trim() &&
      !ASCII_CONTROL_PATTERN.test(value),
    `${label} must be a non-empty trimmed string without control characters`,
  );
}

export function assertNormalizedRelativeFilePath(value: unknown, label: string): void {
  assertCleanString(value, label);
  assertValid(
    !value.startsWith("/") &&
      !value.endsWith("/") &&
      !value.includes("\\") &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split("/").some((segment) => segment === "" || segment === "." || segment === ".."),
    `${label} must be a normalized relative POSIX file path without parent traversal`,
  );
}

export function assertNormalizedDirectoryPrefix(value: unknown, label: string): void {
  assertCleanString(value, label);
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  assertNormalizedRelativeFilePath(trimmed, label);
}

export function assertSafeRelativePath(value: unknown, label: string): void {
  assertValid(typeof value === "string" && value.trim().length > 0, `${label} must be non-empty`);
  assertValid(
    !value.startsWith("/") &&
      !value.startsWith("\\") &&
      !/^[A-Za-z]:/.test(value) &&
      !value.split(/[\\/]+/).includes(".."),
    `${label} must be a relative path without parent traversal`,
  );
}

export function assertNonEmptyStrings(values: readonly string[] | undefined, label: string): void {
  assertValid(Array.isArray(values) && values.length > 0, `${label} must be a non-empty array`);
  for (const item of values) {
    assertCleanString(item, `${label}[]`);
  }
}

export function assertOptionalStringArray(
  values: readonly string[] | undefined,
  label: string,
): void {
  if (values === undefined) return;
  assertValid(Array.isArray(values), `${label} must be an array`);
  for (const item of values) {
    assertCleanString(item, `${label}[]`);
  }
}

function assertSingleSegmentName(value: unknown, label: string, forbidLeadingDot: boolean): void {
  assertCleanString(value, label);
  assertValid(
    !value.includes("/") &&
      !value.includes("\\") &&
      value !== "." &&
      value !== ".." &&
      (!forbidLeadingDot || !value.startsWith(".")),
    `${label} must be a valid single path segment: ${value}`,
  );
}

function validateWorkflowFreezePolicies(freeze: ReviewApprovalConfig["executorFreeze"]): void {
  if (freeze.privilegedWorkflowSecrets !== undefined) {
    assertValid(
      isPlainObject(freeze.privilegedWorkflowSecrets),
      "executorFreeze.privilegedWorkflowSecrets must be an object",
    );
    const seenWorkflowKeys = new Set<string>();
    for (const [workflowPath, secretNames] of Object.entries(freeze.privilegedWorkflowSecrets)) {
      assertNormalizedRelativeFilePath(workflowPath, "privilegedWorkflowSecrets key");
      assertValid(
        WORKFLOW_PATH_PATTERN.test(workflowPath),
        `privilegedWorkflowSecrets key must be a workflow file under .github/workflows/: ${workflowPath}`,
      );
      const foldedWorkflow = workflowPath.toLowerCase();
      assertValid(
        !seenWorkflowKeys.has(foldedWorkflow),
        `duplicate privilegedWorkflowSecrets workflow key: ${workflowPath}`,
      );
      seenWorkflowKeys.add(foldedWorkflow);
      assertNonEmptyStrings(secretNames, `privilegedWorkflowSecrets[${workflowPath}]`);
      const seenSecrets = new Set<string>();
      for (const secretName of secretNames) {
        assertValid(
          ENV_KEY_PATTERN.test(secretName),
          `privilegedWorkflowSecrets[${workflowPath}] must use UPPER_SNAKE_CASE: ${secretName}`,
        );
        const normalizedSecret = secretName.toUpperCase();
        assertValid(
          normalizedSecret !== "GITHUB_TOKEN",
          `privilegedWorkflowSecrets[${workflowPath}] must not list standard GITHUB_TOKEN`,
        );
        assertValid(
          !seenSecrets.has(normalizedSecret),
          `duplicate secret "${secretName}" in privilegedWorkflowSecrets[${workflowPath}]`,
        );
        seenSecrets.add(normalizedSecret);
      }
    }
  }
  if (freeze.nonPullRequestWorkflows !== undefined) {
    assertOptionalStringArray(
      freeze.nonPullRequestWorkflows,
      "executorFreeze.nonPullRequestWorkflows",
    );
    const seenWorkflows = new Set<string>();
    for (const workflowPath of freeze.nonPullRequestWorkflows) {
      assertNormalizedRelativeFilePath(workflowPath, "executorFreeze.nonPullRequestWorkflows[]");
      assertValid(
        WORKFLOW_PATH_PATTERN.test(workflowPath),
        `executorFreeze.nonPullRequestWorkflows entry must be a workflow file under .github/workflows/: ${workflowPath}`,
      );
      const folded = workflowPath.toLowerCase();
      assertValid(
        !seenWorkflows.has(folded),
        `duplicate executorFreeze.nonPullRequestWorkflows entry: ${workflowPath}`,
      );
      seenWorkflows.add(folded);
    }
  }
  if (freeze.entrypointPolicy !== undefined) {
    assertValid(
      isPlainObject(freeze.entrypointPolicy),
      "executorFreeze.entrypointPolicy must be an object",
    );
    const seenEntries = new Set<string>();
    for (const [entryPath, rule] of Object.entries(freeze.entrypointPolicy)) {
      assertNormalizedRelativeFilePath(entryPath, "executorFreeze.entrypointPolicy key");
      const folded = entryPath.toLowerCase();
      assertValid(
        !seenEntries.has(folded),
        `duplicate executorFreeze.entrypointPolicy entry: ${entryPath}`,
      );
      seenEntries.add(folded);
      assertValid(
        isPlainObject(rule),
        `executorFreeze.entrypointPolicy[${entryPath}] must be an object`,
      );
      if (rule.kind === "frozen-executor") continue;
      if (rule.kind === "reviewed-check") {
        assertCleanString(rule.reason, `executorFreeze.entrypointPolicy[${entryPath}].reason`);
        continue;
      }
      throw new Error(
        `Invalid RepoKitConfig: unsupported entrypointPolicy kind for ${entryPath}: ${String((rule as { kind?: unknown }).kind)}`,
      );
    }
  }
  if (freeze.entrypointSeeds !== undefined) {
    assertOptionalStringArray(freeze.entrypointSeeds, "executorFreeze.entrypointSeeds");
    const seenSeeds = new Set<string>();
    for (const seedPath of freeze.entrypointSeeds) {
      assertNormalizedRelativeFilePath(seedPath, "executorFreeze.entrypointSeeds[]");
      const folded = seedPath.toLowerCase();
      assertValid(
        !seenSeeds.has(folded),
        `duplicate executorFreeze.entrypointSeeds entry: ${seedPath}`,
      );
      seenSeeds.add(folded);
    }
  }
  if (freeze.entrypointPolicy !== undefined) {
    const reviewedCheckPaths = new Set<string>();
    for (const [entryPath, rule] of Object.entries(freeze.entrypointPolicy)) {
      if (rule.kind === "reviewed-check") reviewedCheckPaths.add(entryPath.toLowerCase());
    }
    for (const seedPath of freeze.entrypointSeeds ?? []) {
      assertValid(
        !reviewedCheckPaths.has(seedPath.toLowerCase()),
        `executorFreeze.entrypointSeeds entry "${seedPath}" conflicts with reviewed-check entrypointPolicy`,
      );
    }
    for (const exactFile of freeze.exactFiles ?? []) {
      assertValid(
        !reviewedCheckPaths.has(exactFile.toLowerCase()),
        `executorFreeze.exactFiles entry "${exactFile}" conflicts with reviewed-check entrypointPolicy`,
      );
    }
  }
}

function validateExecutorFreeze(freeze: ReviewApprovalConfig["executorFreeze"]): void {
  assertValid(isPlainObject(freeze), "reviewApproval.executorFreeze must be an object");
  assertValid(
    freeze.mode === "directory-lock" || freeze.mode === "entrypoint-closure",
    "executorFreeze.mode must be directory-lock or entrypoint-closure",
  );
  if (freeze.mode === "entrypoint-closure") {
    assertValid(
      freeze.allowedRootFiles === undefined &&
        freeze.allowedSubdirectoryRoots === undefined &&
        freeze.allowedDocsExtensions === undefined,
      "entrypoint-closure mode must not specify directory-lock allowlist fields",
    );
  }
  assertNonEmptyStrings(freeze.exactFiles, "executorFreeze.exactFiles");
  for (const filePath of freeze.exactFiles) {
    assertNormalizedRelativeFilePath(filePath, "executorFreeze.exactFiles[]");
  }
  assertValid(Array.isArray(freeze.prefixes), "executorFreeze.prefixes must be an array");
  for (const prefix of freeze.prefixes) {
    assertNormalizedDirectoryPrefix(prefix, "executorFreeze.prefixes[]");
  }
  assertValid(
    Array.isArray(freeze.allowedBareImports),
    "executorFreeze.allowedBareImports must be an array",
  );
  for (const packageName of freeze.allowedBareImports) {
    assertValid(
      typeof packageName === "string" && BARE_PACKAGE_PATTERN.test(packageName),
      `executorFreeze.allowedBareImports contains invalid package name: ${String(packageName)}`,
    );
  }
  assertNonEmptyStrings(freeze.frozenPackageJsonScripts, "executorFreeze.frozenPackageJsonScripts");
  if (freeze.frozenWorkspaceManifests !== undefined) {
    assertValid(
      Array.isArray(freeze.frozenWorkspaceManifests),
      "executorFreeze.frozenWorkspaceManifests must be an array",
    );
    const seenManifests = new Set<string>();
    for (const manifestPath of freeze.frozenWorkspaceManifests) {
      assertNormalizedRelativeFilePath(manifestPath, "executorFreeze.frozenWorkspaceManifests[]");
      assertValid(
        /^[^/].*\/package\.json$/.test(manifestPath),
        `executorFreeze.frozenWorkspaceManifests entry must be a subdirectory package.json: ${manifestPath}`,
      );
      const folded = manifestPath.toLowerCase();
      assertValid(
        !seenManifests.has(folded),
        `duplicate executorFreeze.frozenWorkspaceManifests entry: ${manifestPath}`,
      );
      seenManifests.add(folded);
    }
  }
  validateWorkflowFreezePolicies(freeze);
  if (freeze.frozenPackageJsonFields !== undefined) {
    assertNonEmptyStrings(freeze.frozenPackageJsonFields, "executorFreeze.frozenPackageJsonFields");
  }
  if (freeze.forbiddenLifecycleScripts !== undefined) {
    assertNonEmptyStrings(
      freeze.forbiddenLifecycleScripts,
      "executorFreeze.forbiddenLifecycleScripts",
    );
  }
  assertOptionalStringArray(freeze.allowedRootFiles, "executorFreeze.allowedRootFiles");
  for (const name of freeze.allowedRootFiles ?? []) {
    assertSingleSegmentName(name, "executorFreeze.allowedRootFiles[]", false);
  }
  assertOptionalStringArray(
    freeze.allowedSubdirectoryRoots,
    "executorFreeze.allowedSubdirectoryRoots",
  );
  for (const name of freeze.allowedSubdirectoryRoots ?? []) {
    assertSingleSegmentName(name, "executorFreeze.allowedSubdirectoryRoots[]", true);
  }
  assertOptionalStringArray(freeze.protectedRootExact, "executorFreeze.protectedRootExact");
  for (const name of freeze.protectedRootExact ?? []) {
    assertSingleSegmentName(name, "executorFreeze.protectedRootExact[]", false);
  }
  assertOptionalStringArray(freeze.protectedRootPrefixes, "executorFreeze.protectedRootPrefixes");
  for (const name of freeze.protectedRootPrefixes ?? []) {
    assertSingleSegmentName(name, "executorFreeze.protectedRootPrefixes[]", false);
  }
  assertOptionalStringArray(freeze.allowedDocsExtensions, "executorFreeze.allowedDocsExtensions");
  for (const extension of freeze.allowedDocsExtensions ?? []) {
    assertValid(
      DOCS_EXTENSION_PATTERN.test(extension),
      `executorFreeze.allowedDocsExtensions entry must match .ext: ${extension}`,
    );
  }
  assertOptionalStringArray(
    freeze.allowedDynamicImportFiles,
    "executorFreeze.allowedDynamicImportFiles",
  );
  const seenDynamicImportFiles = new Set<string>();
  for (const filePath of freeze.allowedDynamicImportFiles ?? []) {
    assertNormalizedRelativeFilePath(filePath, "executorFreeze.allowedDynamicImportFiles[]");
    const normalizedKey = filePath.toLowerCase();
    assertValid(
      !seenDynamicImportFiles.has(normalizedKey),
      `duplicate executorFreeze.allowedDynamicImportFiles entry: ${filePath}`,
    );
    seenDynamicImportFiles.add(normalizedKey);
  }
}

export function validateReviewApproval(review: ReviewApprovalConfig): void {
  assertValid(isPlainObject(review), "reviewApproval must be an object");
  if (review.workflowFile !== undefined) {
    assertNormalizedRelativeFilePath(review.workflowFile, "reviewApproval.workflowFile");
  }
  if (review.controlBranch !== undefined) {
    assertCleanString(review.controlBranch, "reviewApproval.controlBranch");
  }
  if (review.environment !== undefined) {
    assertCleanString(review.environment, "reviewApproval.environment");
  }
  assertValid(
    Array.isArray(review.targetBranches) && review.targetBranches.length > 0,
    "reviewApproval.targetBranches must be non-empty",
  );
  const promotionPrefixesByBase = new Map<string, string[]>();
  for (const rule of review.targetBranches) {
    assertValid(isPlainObject(rule), "reviewApproval.targetBranches[] must be an object");
    assertCleanString(rule.base, "reviewApproval.targetBranches[].base");
    assertValid(
      isPlainObject(rule.allowedHeads),
      "reviewApproval.targetBranches[].allowedHeads must be an object",
    );
    const allowedHeads =
      rule.allowedHeads as ReviewApprovalConfig["targetBranches"][number]["allowedHeads"];
    if (allowedHeads.kind === "exact") {
      assertCleanString(allowedHeads.branch, "exact head branch");
    } else if (allowedHeads.kind === "non-protected") {
      if (allowedHeads.forbiddenPrefixes !== undefined) {
        assertNonEmptyStrings(
          allowedHeads.forbiddenPrefixes,
          "reviewApproval.targetBranches[].allowedHeads.forbiddenPrefixes",
        );
      }
    } else if (allowedHeads.kind === "promotion") {
      assertValidBranchPrefix(
        allowedHeads.prefix,
        "reviewApproval.targetBranches[].allowedHeads.prefix",
      );
      assertValidBranchName(
        allowedHeads.sourceBranch,
        "reviewApproval.targetBranches[].allowedHeads.sourceBranch",
      );
      assertValid(
        allowedHeads.sourceBranch !== rule.base,
        "promotion sourceBranch must differ from base branch",
      );
      assertValid(
        !allowedHeads.sourceBranch.startsWith(allowedHeads.prefix),
        "promotion sourceBranch must not start with promotion prefix",
      );
      const existingPrefixes = promotionPrefixesByBase.get(rule.base) ?? [];
      const overlappingPrefix = existingPrefixes.find(
        (existing) =>
          existing.startsWith(allowedHeads.prefix) || allowedHeads.prefix.startsWith(existing),
      );
      assertValid(
        overlappingPrefix === undefined,
        `overlapping promotion prefixes for base "${rule.base}": "${overlappingPrefix}" and "${allowedHeads.prefix}"`,
      );
      existingPrefixes.push(allowedHeads.prefix);
      promotionPrefixesByBase.set(rule.base, existingPrefixes);
    } else {
      throw new Error(
        `Invalid RepoKitConfig: unsupported allowedHeads.kind: ${String((allowedHeads as { kind?: unknown }).kind)}`,
      );
    }
    if (
      rule.requireProviderReview !== undefined &&
      typeof rule.requireProviderReview !== "boolean"
    ) {
      throw new Error(
        "Invalid RepoKitConfig: reviewApproval.targetBranches[].requireProviderReview must be a boolean",
      );
    }
    if (
      rule.requireProviderReview === false &&
      allowedHeads.kind !== "exact" &&
      allowedHeads.kind !== "promotion"
    ) {
      throw new Error(
        'Invalid RepoKitConfig: reviewApproval.targetBranches[].requireProviderReview may only be false when allowedHeads.kind is "exact" or "promotion"',
      );
    }
  }
  assertValid(
    isPlainObject(review.reviewProviders),
    "reviewApproval.reviewProviders must be an object",
  );
  assertNonEmptyStrings(review.reviewProviders.accepted, "reviewApproval.reviewProviders.accepted");
  for (const provider of review.reviewProviders.accepted) {
    assertValid(
      provider === "codex" || provider === "cubic",
      `unsupported review provider: ${provider}`,
    );
  }
  assertValid(
    isPlainObject(review.ciVerification),
    "reviewApproval.ciVerification must be an object",
  );
  if (review.ciVerification.kind === "ruleset-workflow") {
    assertValid(
      Array.isArray(review.ciVerification.trustedWorkflows) &&
        review.ciVerification.trustedWorkflows.length > 0,
      "reviewApproval.ciVerification.trustedWorkflows must be non-empty",
    );
    for (const workflow of review.ciVerification.trustedWorkflows) {
      assertValid(isPlainObject(workflow), "trustedWorkflows[] must be an object");
      assertNormalizedRelativeFilePath(workflow.path, "trustedWorkflows[].path");
      if (workflow.workflowId !== undefined) {
        assertPositiveSafeInt(workflow.workflowId, "trustedWorkflows[].workflowId");
      }
    }
  } else {
    throw new Error(
      `Invalid RepoKitConfig: unsupported ciVerification.kind: ${String((review.ciVerification as { kind?: unknown }).kind)}`,
    );
  }
  validateExecutorFreeze(review.executorFreeze);
}
