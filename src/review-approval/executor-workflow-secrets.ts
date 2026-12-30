import type { ExecutorFreezeConfig } from "../config.ts";
import { isPlainRecord } from "./executor-markdownlint-config.ts";

export const TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS = new Set([
  "workflow_dispatch",
  "schedule",
  "release",
  "deployment",
  "deployment_status",
  "repository_dispatch",
  "push",
]);

export const UNTRUSTED_PULL_REQUEST_WORKFLOW_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "discussion",
  "discussion_comment",
  "fork",
  "workflow_call",
  "merge_group",
  "workflow_run",
  "check_run",
  "check_suite",
  "status",
  "issues",
  "watch",
  "gollum",
  "public",
  "create",
  "delete",
]);

const SECRETS_TOKEN_PATTERN = /(?<![.\w-])secrets(?![\w-])/gi;
const SECRET_PROPERTY_PATTERN = /^\s*\.\s*([A-Za-z_][A-Za-z0-9_-]*)(?![A-Za-z0-9_-])/;
const GLOB_BRANCH_PATTERN = /[*?[\]\\!]/;

function validateWorkflowTriggerTopLevelKeys(
  workflowDocument: Record<string, unknown>,
  workflowLabel: string,
  problems: string[],
): void {
  for (const key of Object.keys(workflowDocument)) {
    if (key === "true" || (key.toLowerCase() === "on" && key !== "on")) {
      problems.push(`${workflowLabel} uses ambiguous top-level trigger key "${key}"`);
    }
  }
}

export function extractWorkflowTriggers(
  rawOn: unknown,
  workflowLabel: string,
  problems: string[],
): Set<string> | null {
  if (typeof rawOn === "string") {
    const trimmed = rawOn.trim().toLowerCase();
    if (!trimmed) {
      problems.push(`${workflowLabel} defines an empty "on" trigger`);
      return null;
    }
    return new Set([trimmed]);
  }
  if (Array.isArray(rawOn)) {
    if (rawOn.length === 0) {
      problems.push(`${workflowLabel} defines an empty "on" trigger list`);
      return null;
    }
    const triggers = new Set<string>();
    for (const item of rawOn) {
      if (typeof item !== "string" || !item.trim()) {
        problems.push(`${workflowLabel} contains an invalid "on" trigger entry`);
        return null;
      }
      triggers.add(item.trim().toLowerCase());
    }
    return triggers;
  }
  if (isPlainRecord(rawOn)) {
    const triggers = new Set<string>();
    for (const rawKey of Object.keys(rawOn)) {
      const normalized = rawKey.trim().toLowerCase();
      if (!normalized) {
        problems.push(`${workflowLabel} defines an empty "on" trigger key`);
        return null;
      }
      if (triggers.has(normalized)) {
        problems.push(`${workflowLabel} contains duplicate "on" trigger key "${rawKey}"`);
        return null;
      }
      triggers.add(normalized);
    }
    if (triggers.size === 0) {
      problems.push(`${workflowLabel} defines an empty "on" trigger mapping`);
      return null;
    }
    return triggers;
  }
  problems.push(`${workflowLabel} is missing a valid "on" trigger definition`);
  return null;
}

export function findUntrustedWorkflowTriggers(triggers: ReadonlySet<string>): string[] {
  return [...triggers]
    .filter((event) => !TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS.has(event))
    .sort((left, right) => left.localeCompare(right));
}

function validateTrustedPushTriggerScope(
  workflowDocument: Record<string, unknown>,
  triggers: ReadonlySet<string>,
  workflowLabel: string,
  problems: string[],
): void {
  if (!triggers.has("push")) return;
  if (!isPlainRecord(workflowDocument.on)) {
    problems.push(`${workflowLabel} must restrict "push" triggers to explicit branch names`);
    return;
  }
  const pushKey = Object.keys(workflowDocument.on).find(
    (key) => key.trim().toLowerCase() === "push",
  );
  const pushConfig = pushKey !== undefined ? workflowDocument.on[pushKey] : undefined;
  if (!isPlainRecord(pushConfig)) {
    problems.push(`${workflowLabel} must restrict "push" triggers to explicit branch names`);
    return;
  }
  for (const [rawKey, value] of Object.entries(pushConfig)) {
    const normalizedKey = rawKey.trim().toLowerCase();
    if (
      (normalizedKey === "branches-ignore" ||
        normalizedKey === "tags" ||
        normalizedKey === "tags-ignore") &&
      value !== undefined
    ) {
      problems.push(`${workflowLabel} "on.push" must not use "${rawKey}"`);
    }
  }
  const branches = pushConfig.branches;
  if (!Array.isArray(branches) || branches.length === 0) {
    problems.push(`${workflowLabel} "on.push" must specify a non-empty "branches" list`);
    return;
  }
  for (const branch of branches) {
    if (
      typeof branch !== "string" ||
      branch.trim().length === 0 ||
      branch !== branch.trim() ||
      GLOB_BRANCH_PATTERN.test(branch)
    ) {
      problems.push(`${workflowLabel} "on.push.branches" must use exact non-glob branch names`);
      return;
    }
  }
}

function extractStrippedExpressions(
  input: string,
  workflowLabel: string,
  problems: string[],
): string[] {
  const expressions: string[] = [];
  let cursor = 0;
  while (cursor < input.length) {
    const start = input.indexOf("${{", cursor);
    if (start === -1) break;
    let index = start + 3;
    let stripped = "";
    let inSingleQuote = false;
    let closed = false;
    while (index < input.length) {
      const char = input[index]!;
      if (inSingleQuote) {
        if (char === "'") {
          if (input[index + 1] === "'") {
            index += 2;
            continue;
          }
          inSingleQuote = false;
          stripped += "''";
        }
        index += 1;
        continue;
      }
      if (char === "'") {
        inSingleQuote = true;
        index += 1;
        continue;
      }
      if (char === "}" && input[index + 1] === "}") {
        expressions.push(stripped);
        cursor = index + 2;
        closed = true;
        break;
      }
      stripped += char;
      index += 1;
    }
    if (inSingleQuote) {
      problems.push(`${workflowLabel} contains an unclosed string literal in expression`);
      return expressions;
    }
    if (!closed) {
      problems.push(`${workflowLabel} contains an unclosed "\${{" expression`);
      return expressions;
    }
  }
  return expressions;
}

function collectStrings(value: unknown, output: string[], visited: WeakSet<object>): void {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (value === null || typeof value !== "object" || visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output, visited);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    output.push(key);
    collectStrings(entry, output, visited);
  }
}

function inspectJobSecretsFields(
  workflowDocument: Record<string, unknown>,
  workflowLabel: string,
  problems: string[],
): boolean {
  if (!isPlainRecord(workflowDocument.jobs)) return false;
  let sawDisallowed = false;
  for (const jobName of Object.keys(workflowDocument.jobs).sort((a, b) => a.localeCompare(b))) {
    const rawJob = workflowDocument.jobs[jobName];
    if (
      !isPlainRecord(rawJob) ||
      !Object.hasOwn(rawJob, "secrets") ||
      rawJob.secrets === undefined
    ) {
      continue;
    }
    if (typeof rawJob.secrets === "string" && rawJob.secrets.trim().toLowerCase() === "inherit") {
      problems.push(`${workflowLabel} job "${jobName}" must not use "secrets: inherit"`);
      sawDisallowed = true;
      continue;
    }
    if (!isPlainRecord(rawJob.secrets)) {
      problems.push(`${workflowLabel} job "${jobName}" secrets field must be a mapping`);
      sawDisallowed = true;
      continue;
    }
    for (const [secretKey, secretValue] of Object.entries(rawJob.secrets)) {
      if (
        typeof secretValue !== "string" &&
        typeof secretValue !== "number" &&
        typeof secretValue !== "boolean"
      ) {
        problems.push(
          `${workflowLabel} job "${jobName}" secret "${secretKey}" must be a scalar value`,
        );
        sawDisallowed = true;
      }
    }
  }
  return sawDisallowed;
}

export function validateWorkflowPrivilegedSecrets(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): void {
  const workflowLabel = `Workflow "${relativeWorkflow}"`;
  validateWorkflowTriggerTopLevelKeys(workflowDocument, workflowLabel, problems);
  const sawDisallowedJobSecrets = inspectJobSecretsFields(
    workflowDocument,
    workflowLabel,
    problems,
  );
  const strings: string[] = [];
  collectStrings(workflowDocument, strings, new WeakSet<object>());
  const referencedSecrets = new Set<string>();
  let sawDynamicSecret = false;
  for (const text of strings) {
    if (!text.includes("${{")) continue;
    const expressions = extractStrippedExpressions(text, workflowLabel, problems);
    for (const expression of expressions) {
      SECRETS_TOKEN_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SECRETS_TOKEN_PATTERN.exec(expression)) !== null) {
        const afterToken = expression.slice(match.index + match[0].length);
        const propertyMatch = SECRET_PROPERTY_PATTERN.exec(afterToken);
        if (!propertyMatch) {
          sawDynamicSecret = true;
          problems.push(`${workflowLabel} uses dynamic or non-property secrets expression`);
          continue;
        }
        const secretName = propertyMatch[1]!.toUpperCase();
        if (secretName !== "GITHUB_TOKEN") {
          referencedSecrets.add(secretName);
        }
      }
    }
  }
  if (referencedSecrets.size === 0 && !sawDynamicSecret && !sawDisallowedJobSecrets) return;
  const configuredSecrets = Object.hasOwn(config.privilegedWorkflowSecrets ?? {}, relativeWorkflow)
    ? config.privilegedWorkflowSecrets![relativeWorkflow]!
    : [];
  const allowedSecrets = new Set(configuredSecrets.map((name) => name.toUpperCase()));
  for (const secretName of [...referencedSecrets].sort((left, right) =>
    left.localeCompare(right),
  )) {
    if (!allowedSecrets.has(secretName)) {
      problems.push(
        `${workflowLabel} references unauthorized or undeclared secret "${secretName}"`,
      );
    }
  }
  const triggers = extractWorkflowTriggers(workflowDocument.on, workflowLabel, problems);
  if (triggers) {
    for (const event of findUntrustedWorkflowTriggers(triggers)) {
      problems.push(
        `${workflowLabel} references privileged secrets while enabled on untrusted trigger "${event}"`,
      );
    }
    validateTrustedPushTriggerScope(workflowDocument, triggers, workflowLabel, problems);
  }
}

export function isConfiguredNonPullRequestWorkflow(
  relativeWorkflow: string,
  config: ExecutorFreezeConfig,
): boolean {
  return (config.nonPullRequestWorkflows ?? []).includes(relativeWorkflow);
}

export function evaluateNonPullRequestWorkflow(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  callerLabel: string | undefined,
  config: ExecutorFreezeConfig,
  workflowLabel: string,
  problems: string[],
): boolean {
  if (!isConfiguredNonPullRequestWorkflow(relativeWorkflow, config)) return false;
  if (callerLabel !== undefined) {
    problems.push(`${workflowLabel} must not be invoked as a local reusable workflow`);
  }
  validateWorkflowTriggerTopLevelKeys(workflowDocument, workflowLabel, problems);
  const triggers = extractWorkflowTriggers(workflowDocument.on, workflowLabel, problems);
  if (triggers) {
    for (const event of findUntrustedWorkflowTriggers(triggers)) {
      problems.push(
        `${workflowLabel} is configured as non-pull-request but allows untrusted trigger "${event}"`,
      );
    }
    validateTrustedPushTriggerScope(workflowDocument, triggers, workflowLabel, problems);
  }
  return true;
}

export function evaluateWorkflowSecurityPolicy(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  callerLabel: string | undefined,
  config: ExecutorFreezeConfig,
  workflowLabel: string,
  problems: string[],
): boolean {
  const isNonPullRequestWorkflow = evaluateNonPullRequestWorkflow(
    workflowDocument,
    relativeWorkflow,
    callerLabel,
    config,
    workflowLabel,
    problems,
  );
  validateWorkflowPrivilegedSecrets(workflowDocument, relativeWorkflow, config, problems);
  return isNonPullRequestWorkflow;
}

export function validateConfiguredWorkflowInventory(
  discoveredWorkflowPaths: ReadonlySet<string>,
  config: ExecutorFreezeConfig,
  problems: string[],
): void {
  const seenFolded = new Map<string, string>();
  for (const workflowPath of [...discoveredWorkflowPaths].sort((left, right) =>
    left.localeCompare(right),
  )) {
    const folded = workflowPath.toLowerCase();
    const existing = seenFolded.get(folded);
    if (existing !== undefined) {
      problems.push(
        `Workflows directory contains case-colliding workflow paths "${existing}" and "${workflowPath}"`,
      );
    } else {
      seenFolded.set(folded, workflowPath);
    }
  }
  const configuredPaths = new Set<string>([
    ...Object.keys(config.privilegedWorkflowSecrets ?? {}),
    ...(config.nonPullRequestWorkflows ?? []),
  ]);
  for (const workflowPath of [...configuredPaths].sort((left, right) =>
    left.localeCompare(right),
  )) {
    if (!discoveredWorkflowPaths.has(workflowPath)) {
      problems.push(
        `Configured workflow "${workflowPath}" does not exist under .github/workflows/`,
      );
    }
  }
}
