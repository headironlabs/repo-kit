import type { ExecutorFreezeConfig } from "../config.ts";
import { isPlainRecord } from "./executor-yaml.ts";

export const TRUSTED_NON_PULL_REQUEST_WORKFLOW_EVENTS = new Set([
  "workflow_dispatch",
  "schedule",
  "release",
  "deployment",
  "deployment_status",
  "repository_dispatch",
  "push",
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

function hasStaticJobEnvironment(rawEnvironment: unknown): boolean {
  if (typeof rawEnvironment === "string") {
    const trimmed = rawEnvironment.trim();
    return trimmed.length > 0 && !trimmed.includes("${{");
  }
  if (!isPlainRecord(rawEnvironment)) return false;
  const keys = Object.keys(rawEnvironment);
  if (keys.length === 0 || !keys.every((key) => key === "name" || key === "url")) return false;
  if (typeof rawEnvironment.name !== "string") return false;
  const trimmedName = rawEnvironment.name.trim();
  if (trimmedName.length === 0 || trimmedName.includes("${{")) return false;
  if (rawEnvironment.url !== undefined) {
    if (typeof rawEnvironment.url !== "string" || /\bsecrets\b/i.test(rawEnvironment.url)) {
      return false;
    }
  }
  return true;
}

function collectPrivilegedSecretsInNode(
  value: unknown,
  workflowLabel: string,
  problems: string[],
): { readonly secretNames: Set<string>; readonly sawDynamicSecret: boolean } {
  const strings: string[] = [];
  collectStrings(value, strings, new WeakSet<object>());
  const secretNames = new Set<string>();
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
          secretNames.add(secretName);
        }
      }
    }
  }
  return { secretNames, sawDynamicSecret };
}

function inspectJobSecretsMapping(
  rawJob: Record<string, unknown>,
  jobLabel: string,
  problems: string[],
): boolean {
  if (!Object.hasOwn(rawJob, "secrets") || rawJob.secrets === undefined) return false;
  if (typeof rawJob.secrets === "string" && rawJob.secrets.trim().toLowerCase() === "inherit") {
    problems.push(`${jobLabel} must not use "secrets: inherit"`);
    return true;
  }
  if (!isPlainRecord(rawJob.secrets)) {
    problems.push(`${jobLabel} secrets field must be a mapping`);
    return true;
  }
  let sawDisallowed = false;
  for (const [secretKey, secretValue] of Object.entries(rawJob.secrets)) {
    if (
      typeof secretValue !== "string" &&
      typeof secretValue !== "number" &&
      typeof secretValue !== "boolean"
    ) {
      problems.push(`${jobLabel} secret "${secretKey}" must be a scalar value`);
      sawDisallowed = true;
    }
  }
  return sawDisallowed;
}

function findConfiguredSecretNames(
  map: Readonly<Record<string, readonly string[]>> | undefined,
  relativeWorkflow: string,
): readonly string[] {
  if (!map) return [];
  const folded = relativeWorkflow.toLowerCase();
  for (const [key, names] of Object.entries(map)) {
    if (key.toLowerCase() === folded) return names;
  }
  return [];
}

export function validateWorkflowPrivilegedSecrets(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): void {
  const workflowLabel = `Workflow "${relativeWorkflow}"`;
  validateWorkflowTriggerTopLevelKeys(workflowDocument, workflowLabel, problems);
  const configuredSecrets = findConfiguredSecretNames(
    config.privilegedWorkflowSecrets,
    relativeWorkflow,
  );
  const allowedSecrets = new Set(configuredSecrets.map((name) => name.toUpperCase()));

  const topLevelWithoutJobs: Record<string, unknown> = { ...workflowDocument };
  delete topLevelWithoutJobs.jobs;
  const topLevelScan = collectPrivilegedSecretsInNode(topLevelWithoutJobs, workflowLabel, problems);
  if (topLevelScan.secretNames.size > 0) {
    for (const secretName of [...topLevelScan.secretNames].sort()) {
      problems.push(
        `${workflowLabel} references privileged secret "${secretName}" outside a job with a static GitHub environment`,
      );
    }
  }

  let sawPrivilegedUsage = topLevelScan.secretNames.size > 0 || topLevelScan.sawDynamicSecret;
  if (isPlainRecord(workflowDocument.jobs)) {
    for (const jobName of Object.keys(workflowDocument.jobs).sort((a, b) => a.localeCompare(b))) {
      const rawJob = workflowDocument.jobs[jobName];
      if (!isPlainRecord(rawJob)) continue;
      const jobLabel = `${workflowLabel} job "${jobName}"`;
      const sawDisallowedJobSecrets = inspectJobSecretsMapping(rawJob, jobLabel, problems);
      const jobScan = collectPrivilegedSecretsInNode(rawJob, jobLabel, problems);
      if (jobScan.secretNames.size === 0 && !jobScan.sawDynamicSecret && !sawDisallowedJobSecrets) {
        continue;
      }
      sawPrivilegedUsage = true;
      if (rawJob.uses !== undefined) {
        problems.push(`${jobLabel} must not pass privileged secrets into a reusable workflow call`);
      }
      if (jobScan.secretNames.size > 0 && !hasStaticJobEnvironment(rawJob.environment)) {
        problems.push(
          `${jobLabel} references privileged secrets without a static GitHub environment`,
        );
      }
      for (const secretName of [...jobScan.secretNames].sort()) {
        if (!allowedSecrets.has(secretName)) {
          problems.push(`${jobLabel} references undeclared secret "${secretName}"`);
        }
      }
    }
  }

  if (!sawPrivilegedUsage) return;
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
  const folded = relativeWorkflow.toLowerCase();
  return (config.nonPullRequestWorkflows ?? []).some((entry) => entry.toLowerCase() === folded);
}

export function evaluateWorkflowSecurityPolicy(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  callerLabel: string | undefined,
  config: ExecutorFreezeConfig,
  workflowLabel: string,
  problems: string[],
): boolean {
  validateWorkflowTriggerTopLevelKeys(workflowDocument, workflowLabel, problems);
  const isNonPullRequest = isConfiguredNonPullRequestWorkflow(relativeWorkflow, config);
  const triggers = extractWorkflowTriggers(workflowDocument.on, workflowLabel, problems);
  if (isNonPullRequest) {
    if (callerLabel !== undefined) {
      problems.push(`${workflowLabel} must not be invoked as a local reusable workflow`);
    }
    if (triggers) {
      for (const event of findUntrustedWorkflowTriggers(triggers)) {
        problems.push(
          `${workflowLabel} is configured as non-pull-request but allows untrusted trigger "${event}"`,
        );
      }
      validateTrustedPushTriggerScope(workflowDocument, triggers, workflowLabel, problems);
    }
  } else if (triggers) {
    for (const event of [...triggers].sort()) {
      if (event !== "pull_request" && event !== "workflow_call") {
        problems.push(
          `${workflowLabel} must only use pull_request or workflow_call unless listed in nonPullRequestWorkflows (found "${event}")`,
        );
      }
    }
  }
  validateWorkflowPrivilegedSecrets(workflowDocument, relativeWorkflow, config, problems);
  return isNonPullRequest;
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
