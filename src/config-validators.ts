import type { ReviewApprovalConfig } from "./config.ts";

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
    assertValid(
      typeof item === "string" && item.trim().length > 0,
      `${label} contains an empty entry`,
    );
  }
}

export function assertOptionalStringArray(
  values: readonly string[] | undefined,
  label: string,
): void {
  if (values === undefined) return;
  assertValid(Array.isArray(values), `${label} must be an array`);
  for (const item of values) {
    assertValid(typeof item === "string" && item.trim().length > 0, `${label} has invalid entry`);
  }
}

export function validateReviewApproval(review: ReviewApprovalConfig): void {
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
    for (const workflow of review.ciVerification.trustedWorkflows) {
      assertSafeRelativePath(workflow.path, "trustedWorkflows[].path");
      if (workflow.workflowId !== undefined) {
        assertPositiveSafeInt(workflow.workflowId, "trustedWorkflows[].workflowId");
      }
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
  const freeze = review.executorFreeze;
  assertValid(
    freeze.mode === "directory-lock" || freeze.mode === "entrypoint-closure",
    "executorFreeze.mode must be directory-lock or entrypoint-closure",
  );
  assertNonEmptyStrings(freeze.exactFiles, "executorFreeze.exactFiles");
  for (const filePath of freeze.exactFiles) {
    assertSafeRelativePath(filePath, "executorFreeze.exactFiles[]");
  }
  for (const prefix of freeze.prefixes) {
    assertSafeRelativePath(prefix, "executorFreeze.prefixes[]");
  }
  for (const manifestPath of freeze.frozenWorkspaceManifests ?? []) {
    assertSafeRelativePath(manifestPath, "executorFreeze.frozenWorkspaceManifests[]");
  }
  assertOptionalStringArray(freeze.allowedRootFiles, "executorFreeze.allowedRootFiles");
  assertOptionalStringArray(
    freeze.allowedSubdirectoryRoots,
    "executorFreeze.allowedSubdirectoryRoots",
  );
  assertOptionalStringArray(freeze.protectedRootExact, "executorFreeze.protectedRootExact");
  assertOptionalStringArray(freeze.protectedRootPrefixes, "executorFreeze.protectedRootPrefixes");
  assertOptionalStringArray(
    freeze.frozenPackageJsonFields,
    "executorFreeze.frozenPackageJsonFields",
  );
  assertOptionalStringArray(
    freeze.forbiddenLifecycleScripts,
    "executorFreeze.forbiddenLifecycleScripts",
  );
  assertOptionalStringArray(freeze.allowedDocsExtensions, "executorFreeze.allowedDocsExtensions");
  for (const extension of freeze.allowedDocsExtensions ?? []) {
    assertValid(
      extension.startsWith(".") && extension.length > 1,
      `executorFreeze.allowedDocsExtensions entry must start with '.': ${extension}`,
    );
  }
}
