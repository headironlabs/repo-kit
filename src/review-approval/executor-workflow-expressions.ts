import path from "node:path";
import {
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
} from "./executor-validator.ts";

export interface LocalActionContext {
  readonly actionRelative: string;
  readonly actionDirectory: string;
}

const ACTION_PATH_EXPRESSION_PATTERN =
  /^github\s*(?:\.\s*action_path|\[\s*(['"])action_path\1\s*])$/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const UNSAFE_RELATIVE_TARGET_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const SAFE_SUBSTITUTED_PATH_PATTERN = /^[A-Za-z0-9._/@:+-]+$/;
const IMMUTABLE_COMMIT_SHA_PATTERN = /@[0-9a-f]{40}$/;
const IMMUTABLE_IMAGE_DIGEST_PATTERN = /@sha256:[0-9a-f]{64}$/;
const WORKFLOW_DIRECTORY_PREFIX = ".github/workflows/";

const failNull = (problems: string[], message: string): null => (problems.push(message), null);

export const isUnsafeRelativePath = (value: string, forbidDollar: boolean): boolean =>
  !value ||
  value.startsWith("/") ||
  value.startsWith("~") ||
  WINDOWS_DRIVE_PATTERN.test(value) ||
  (forbidDollar && value.includes("$")) ||
  UNSAFE_RELATIVE_TARGET_PATTERN.test(value);

export const isLocalWorkflowUsesPath = (relativePath: string): boolean =>
  relativePath.startsWith(WORKFLOW_DIRECTORY_PREFIX) &&
  /\.ya?ml$/i.test(relativePath) &&
  relativePath.length > WORKFLOW_DIRECTORY_PREFIX.length;

function validateRelativeLocalPath(
  rawPath: string,
  label: string,
  problems: string[],
): string | null {
  if (isUnsafeRelativePath(rawPath, false) || rawPath.includes("@")) {
    return failNull(problems, `${label} uses invalid local path "${rawPath}"`);
  }
  const segments = rawPath.split("/");
  return segments.some((segment) => !segment || segment === "." || segment === "..")
    ? failNull(problems, `${label} uses non-canonical or traversing local path "${rawPath}"`)
    : segments.join("/");
}

export function validateUsesValue(
  rawUses: unknown,
  label: string,
  problems: string[],
): { readonly kind: "local"; readonly relativePath: string } | { readonly kind: "remote" } | null {
  if (typeof rawUses !== "string") {
    return failNull(problems, `${label} uses value must be a string`);
  }
  if (!rawUses || rawUses !== rawUses.trim() || UNSAFE_RELATIVE_TARGET_PATTERN.test(rawUses)) {
    return failNull(problems, `${label} uses invalid or unsafe reference "${rawUses}"`);
  }
  if (rawUses.includes("${{")) {
    return failNull(problems, `${label} uses dynamic expression in uses reference "${rawUses}"`);
  }
  if (
    rawUses.startsWith("../") ||
    rawUses === ".." ||
    rawUses.startsWith("/") ||
    rawUses.startsWith("~")
  ) {
    return failNull(
      problems,
      `${label} uses disallowed relative or absolute reference "${rawUses}"`,
    );
  }
  if (!rawUses.startsWith("./")) return { kind: "remote" };
  const relativePath = validateRelativeLocalPath(rawUses.slice(2), label, problems);
  return relativePath ? { kind: "local", relativePath } : null;
}

function computeSubstitutedActionPath(
  canonicalRoot: string,
  baseDirectory: string,
  actionContext: LocalActionContext,
): string | null {
  const baseRelative = toPosixRelative(canonicalRoot, baseDirectory);
  const rawRelative = baseRelative
    ? path.posix.relative(baseRelative, actionContext.actionRelative)
    : actionContext.actionRelative;
  const normalized = rawRelative || ".";
  return SAFE_SUBSTITUTED_PATH_PATTERN.test(normalized) ? normalized : null;
}

export function findBalancedExpressionEnd(source: string, startIndex: number): number {
  let inSingleQuote = false;
  for (let index = startIndex; index < source.length; index += 1) {
    const character = source[index]!;
    if (inSingleQuote) {
      if (character === "'") {
        if (source[index + 1] === "'") index += 1;
        else inSingleQuote = false;
      }
      continue;
    }
    if (character === "'") inSingleQuote = true;
    else if (character === "}" && source[index + 1] === "}") return index;
  }
  return -1;
}

function substituteActionPathExpressions(
  rawText: string,
  canonicalRoot: string,
  actionContext: LocalActionContext,
  label: string,
  problems: string[],
): string | null {
  const actionReplacement = computeSubstitutedActionPath(
    canonicalRoot,
    canonicalRoot,
    actionContext,
  );
  if (actionReplacement === null) {
    return failNull(problems, `${label} local action path contains unsupported characters`);
  }
  let output = "";
  for (let index = 0; index < rawText.length; index += 1) {
    if (!rawText.startsWith("${{", index)) {
      output += rawText[index]!;
      continue;
    }
    const endIndex = findBalancedExpressionEnd(rawText, index + 3);
    if (endIndex === -1) {
      return failNull(problems, `${label} contains unclosed GitHub Actions expression`);
    }
    const innerExpression = rawText.slice(index + 3, endIndex).trim();
    if (!ACTION_PATH_EXPRESSION_PATTERN.test(innerExpression)) {
      return failNull(problems, `${label} uses invalid or dynamic working-directory "${rawText}"`);
    }
    output += actionReplacement;
    index = endIndex + 1;
  }
  return output;
}

export function resolveWorkingDirectory(
  rawDirectory: unknown,
  fallback: string,
  canonicalRoot: string,
  actionContext: LocalActionContext | undefined,
  label: string,
  problems: string[],
): string | null {
  if (rawDirectory === undefined) return fallback;
  if (typeof rawDirectory !== "string") {
    return failNull(problems, `${label} working-directory must be a string`);
  }
  if (!rawDirectory.trim() || rawDirectory !== rawDirectory.trim()) {
    return failNull(problems, `${label} working-directory must be a non-empty trimmed path`);
  }
  let candidate = rawDirectory;
  if (actionContext) {
    const substituted = substituteActionPathExpressions(
      candidate,
      canonicalRoot,
      actionContext,
      label,
      problems,
    );
    if (substituted === null) return null;
    candidate = substituted;
  }
  if (isUnsafeRelativePath(candidate, true)) {
    return failNull(
      problems,
      `${label} uses invalid or dynamic working-directory "${rawDirectory}"`,
    );
  }
  if (candidate.split("/").some((segment) => segment === "..")) {
    return failNull(
      problems,
      `${label} uses non-canonical or traversing working-directory "${rawDirectory}"`,
    );
  }
  if (!isInsideCanonicalRoot(canonicalRoot, path.resolve(canonicalRoot, candidate))) {
    return failNull(
      problems,
      `${label} working-directory "${rawDirectory}" escapes repository root`,
    );
  }
  return verifyCanonicalFrozenDirectory(canonicalRoot, canonicalRoot, candidate, label, problems);
}

export function hasDisallowedRunExpression(
  command: string,
  allowActionPath: boolean,
  label: string,
  problems: string[],
): boolean {
  let foundDisallowed = false;
  for (let index = 0; index < command.length; index += 1) {
    if (!command.startsWith("${{", index)) continue;
    const endIndex = findBalancedExpressionEnd(command, index + 3);
    if (endIndex === -1) {
      problems.push(`${label} contains unclosed GitHub Actions expression`);
      return true;
    }
    const innerExpression = command.slice(index + 3, endIndex).trim();
    if (!allowActionPath || !ACTION_PATH_EXPRESSION_PATTERN.test(innerExpression)) {
      problems.push(
        `${label} must not interpolate GitHub Actions expression "${innerExpression}" directly in run; pass it via step env instead`,
      );
      foundDisallowed = true;
    }
    index = endIndex + 1;
  }
  return foundDisallowed;
}

export function validateContainerImage(rawImage: unknown, label: string, problems: string[]): void {
  if (typeof rawImage !== "string" || !rawImage.trim() || rawImage !== rawImage.trim()) {
    problems.push(`${label} image must be a non-empty string`);
    return;
  }
  const digestIndex = rawImage.indexOf("@sha256:");
  if (
    rawImage.includes("${{") ||
    /\s/.test(rawImage) ||
    digestIndex <= 0 ||
    !IMMUTABLE_IMAGE_DIGEST_PATTERN.test(rawImage)
  ) {
    problems.push(`${label} image "${rawImage}" must be pinned by an immutable sha256 digest`);
  }
}

export function validateRemoteUsesPin(rawUses: string, label: string, problems: string[]): void {
  if (rawUses.toLowerCase().startsWith("docker://")) {
    const reference = rawUses.slice("docker://".length);
    const digestIndex = reference.indexOf("@sha256:");
    if (
      digestIndex <= 0 ||
      /\s/.test(reference) ||
      !IMMUTABLE_IMAGE_DIGEST_PATTERN.test(reference)
    ) {
      problems.push(
        `${label} remote docker reference "${rawUses}" must be pinned by a sha256 digest`,
      );
    }
    return;
  }
  const atIndex = rawUses.indexOf("@");
  if (
    atIndex <= 0 ||
    atIndex !== rawUses.lastIndexOf("@") ||
    !IMMUTABLE_COMMIT_SHA_PATTERN.test(rawUses)
  ) {
    problems.push(`${label} remote reference "${rawUses}" must be pinned to a 40-hex commit SHA`);
  }
}
