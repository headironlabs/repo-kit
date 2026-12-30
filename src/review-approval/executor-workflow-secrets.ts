import type { ExecutorFreezeConfig } from "../config.ts";
import { isPlainRecord } from "./executor-markdownlint-config.ts";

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
]);

const SECRETS_TOKEN_PATTERN = /(?<![.\w])secrets\b/gi;
const SECRET_PROPERTY_PATTERN = /^\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)\b/;

export function extractWorkflowTriggers(
  rawOn: unknown,
  workflowLabel: string,
  problems: string[],
): Set<string> | null {
  if (typeof rawOn === "string") {
    const trimmed = rawOn.trim();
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
      triggers.add(item.trim());
    }
    return triggers;
  }
  if (isPlainRecord(rawOn)) {
    const keys = Object.keys(rawOn)
      .map((key) => key.trim())
      .filter((key) => key.length > 0);
    if (keys.length === 0) {
      problems.push(`${workflowLabel} defines an empty "on" trigger mapping`);
      return null;
    }
    return new Set(keys);
  }
  problems.push(`${workflowLabel} is missing a valid "on" trigger definition`);
  return null;
}

export function findUntrustedWorkflowTriggers(triggers: ReadonlySet<string>): string[] {
  return [...triggers]
    .filter((event) => UNTRUSTED_PULL_REQUEST_WORKFLOW_EVENTS.has(event))
    .sort((left, right) => left.localeCompare(right));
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
  if (value === null || typeof value !== "object") return;
  if (visited.has(value)) return;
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

export function validateWorkflowPrivilegedSecrets(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): void {
  const workflowLabel = `Workflow "${relativeWorkflow}"`;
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
  if (referencedSecrets.size === 0 && !sawDynamicSecret) return;
  const allowedSecrets = new Set<string>();
  const foldedWorkflow = relativeWorkflow.toLowerCase();
  for (const [configuredWorkflow, secretNames] of Object.entries(
    config.privilegedWorkflowSecrets ?? {},
  )) {
    if (configuredWorkflow.toLowerCase() !== foldedWorkflow) continue;
    for (const name of secretNames) {
      allowedSecrets.add(name.toUpperCase());
    }
  }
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
  }
}

export function evaluateNonPullRequestWorkflow(
  workflowDocument: Record<string, unknown>,
  relativeWorkflow: string,
  callerLabel: string | undefined,
  config: ExecutorFreezeConfig,
  workflowLabel: string,
  problems: string[],
): boolean {
  const nonPullRequestSet = new Set(
    (config.nonPullRequestWorkflows ?? []).map((entry) => entry.toLowerCase()),
  );
  if (!nonPullRequestSet.has(relativeWorkflow.toLowerCase())) return false;
  if (callerLabel !== undefined) {
    problems.push(`${workflowLabel} must not be invoked as a local reusable workflow`);
  }
  const triggers = extractWorkflowTriggers(workflowDocument.on, workflowLabel, problems);
  if (triggers) {
    for (const event of findUntrustedWorkflowTriggers(triggers)) {
      problems.push(
        `${workflowLabel} is configured as non-pull-request but allows untrusted trigger "${event}"`,
      );
    }
  }
  return true;
}

export function validateConfiguredWorkflowInventory(
  discoveredWorkflowPaths: ReadonlySet<string>,
  config: ExecutorFreezeConfig,
  problems: string[],
): void {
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
