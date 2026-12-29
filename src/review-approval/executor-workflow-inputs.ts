import { isPlainRecord } from "./executor-markdownlint-config.ts";
import { findBalancedExpressionEnd } from "./executor-workflow-expressions.ts";

const CODE_EVALUATING_INPUT_KEYS = new Set([
  "script",
  "command",
  "commands",
  "run",
  "code",
  "eval",
  "inline_script",
  "inlinescript",
  "entrypoint",
  "args",
  "node_options",
  "env",
]);

const SAFE_GITHUB_EVENT_PATHS = new Set([
  "github.event.pull_request.number",
  "github.event.pull_request.head.sha",
  "github.event.pull_request.base.sha",
  "github.event.pull_request.state",
  "github.event.pull_request.draft",
  "github.event.pull_request.merged",
  "github.event.repository.id",
  "github.event.repository.name",
  "github.event.repository.full_name",
  "github.event.repository.default_branch",
]);

const GITHUB_HEAD_REF_PATTERN = /\bgithub\.head_ref(?![a-z0-9_])/;
const GITHUB_EVENT_PATH_PATTERN = /\bgithub\.event(?![a-z0-9_])(?:\.[a-z0-9_]+)*/g;

export function isDisallowedRemoteAction(rawUses: string): boolean {
  let reference = rawUses.trim().toLowerCase();
  if (reference.startsWith("docker://")) {
    reference = reference.slice("docker://".length);
  }
  const atIndex = reference.indexOf("@");
  if (atIndex !== -1) reference = reference.slice(0, atIndex);
  const colonIndex = reference.lastIndexOf(":");
  if (colonIndex > reference.lastIndexOf("/")) {
    reference = reference.slice(0, colonIndex);
  }
  return (
    reference === "github-script" ||
    reference.endsWith("/github-script") ||
    reference.includes("/github-script/")
  );
}

function normalizeExpressionPaths(expression: string): string {
  let normalized = expression.toLowerCase();
  let previous = "";
  while (normalized !== previous) {
    previous = normalized;
    normalized = normalized.replace(/\s*\[\s*['"]([a-z_][a-z0-9_]*)['"]\s*\]/g, ".$1");
  }
  return normalized.replace(/\s*\.\s*/g, ".");
}

function hasUntrustedEventExpression(expression: string): boolean {
  const normalized = normalizeExpressionPaths(expression);
  if (GITHUB_HEAD_REF_PATTERN.test(normalized)) return true;
  for (const match of normalized.matchAll(GITHUB_EVENT_PATH_PATTERN)) {
    const matchedPath = match[0];
    const remainder = normalized.slice((match.index ?? 0) + matchedPath.length);
    if (/^\s*\[/.test(remainder) || !SAFE_GITHUB_EVENT_PATHS.has(matchedPath)) {
      return true;
    }
  }
  return false;
}

function checkUntrustedInputExpression(
  value: string,
  inputKey: string,
  label: string,
  problems: string[],
): void {
  for (let index = 0; index < value.length; index += 1) {
    if (!value.startsWith("${{", index)) continue;
    const endIndex = findBalancedExpressionEnd(value, index + 3);
    if (endIndex === -1) {
      problems.push(
        `${label} with input "${inputKey}" contains unclosed GitHub Actions expression`,
      );
      return;
    }
    const innerExpression = value.slice(index + 3, endIndex).trim();
    if (hasUntrustedEventExpression(innerExpression)) {
      problems.push(
        `${label} with input "${inputKey}" contains untrusted GitHub event expression "${innerExpression}"`,
      );
    }
    index = endIndex + 1;
  }
}

export function validateActionInputs(
  rawWith: unknown,
  isRemoteUses: boolean,
  label: string,
  problems: string[],
): void {
  if (rawWith === undefined) return;
  if (!isPlainRecord(rawWith)) {
    problems.push(`${label} with field must be a mapping`);
    return;
  }
  for (const key of Object.keys(rawWith).sort()) {
    const value = rawWith[key];
    const isScalar =
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean";
    if (!isScalar) {
      problems.push(`${label} with input "${key}" must be a scalar value`);
      continue;
    }
    const hasExpression = typeof value === "string" && value.includes("${{");
    const normalizedKey = key.trim().toLowerCase().replaceAll("-", "_");
    if (CODE_EVALUATING_INPUT_KEYS.has(normalizedKey) && (isRemoteUses || hasExpression)) {
      problems.push(`${label} with input "${key}" uses disallowed code-evaluating input key`);
      continue;
    }
    if (hasExpression) {
      checkUntrustedInputExpression(value, key, label, problems);
    }
  }
}
