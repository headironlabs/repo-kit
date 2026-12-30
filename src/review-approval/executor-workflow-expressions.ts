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

export interface ExpressionFoldActionOptions {
  readonly canonicalRoot: string;
  readonly stepDirectory: string;
  readonly actionContext: LocalActionContext;
  readonly prefixDotSlash: boolean;
}

type QuoteMode = "none" | "single" | "ansiSingle" | "double";

const ACTION_PATH_EXPRESSION_PATTERN =
  /^github\s*(?:\.\s*action_path|\[\s*['"]action_path['"]\s*])$/i;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const UNSAFE_RELATIVE_TARGET_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const SAFE_SUBSTITUTED_PATH_PATTERN = /^[A-Za-z0-9._/@:+-]+$/;
const BARE_ACTION_PATH_VAR = "$GITHUB_ACTION_PATH";
const BRACED_ACTION_PATH_PREFIX = "${GITHUB_ACTION_PATH";
const IMMUTABLE_COMMIT_SHA_PATTERN = /@[0-9a-f]{40}$/;
const IMMUTABLE_IMAGE_DIGEST_PATTERN = /@sha256:[0-9a-f]{64}$/;
const DIRECTORY_CHANGE_COMMANDS = new Set(["cd", "pushd", "popd", "source", "eval", "."]);
const DIR_WRAPPER_COMMANDS = new Set(["builtin", "command", "exec", "env"]);
const SAFE_ENV_FLAGS = new Set(["-i", "--ignore-environment", "-0", "--null"]);
const SAFE_ENV_VALUE_FLAGS = new Set(["-u", "--unset"]);
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ANSI_C_ESCAPE_PATTERN = /\$'[^']*\\[xXuU0-7]/;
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
  prefixDotSlash: boolean,
): string | null {
  const baseRelative = toPosixRelative(canonicalRoot, baseDirectory);
  const rawRelative = baseRelative
    ? path.posix.relative(baseRelative, actionContext.actionRelative)
    : actionContext.actionRelative;
  const normalized = rawRelative || ".";
  if (!SAFE_SUBSTITUTED_PATH_PATTERN.test(normalized)) return null;
  if (
    !prefixDotSlash ||
    normalized === "." ||
    normalized.startsWith("./") ||
    normalized.startsWith("../")
  ) {
    return normalized;
  }
  return `./${normalized}`;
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

function parseActionPathVariable(
  source: string,
  index: number,
  label: string,
  problems: string[],
): { readonly matched: true; readonly nextIndex: number } | { readonly matched: false } | null {
  if (source.startsWith(BRACED_ACTION_PATH_PREFIX, index)) {
    const afterCharacter = source[index + BRACED_ACTION_PATH_PREFIX.length];
    if (afterCharacter === "}") {
      return { matched: true, nextIndex: index + BRACED_ACTION_PATH_PREFIX.length };
    }
    if (afterCharacter !== undefined && /[A-Za-z0-9_]/.test(afterCharacter)) {
      return { matched: false };
    }
    return failNull(
      problems,
      `${label} uses unsupported parameter expansion on GITHUB_ACTION_PATH`,
    );
  }
  if (source.startsWith(BARE_ACTION_PATH_VAR, index)) {
    const afterCharacter = source[index + BARE_ACTION_PATH_VAR.length];
    if (afterCharacter === undefined || !/[A-Za-z0-9_]/.test(afterCharacter)) {
      return { matched: true, nextIndex: index + BARE_ACTION_PATH_VAR.length - 1 };
    }
  }
  return { matched: false };
}

function hasDisallowedDirectorySegment(segment: string): boolean {
  const words = segment
    .replace(/\$\{?IFS\}?/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let index = 0;
  while (index < words.length) {
    const rawWord = words[index]!;
    if (index === 0 && rawWord.includes("$'")) return true;
    const word = rawWord.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
    if (!word || ENV_ASSIGNMENT_PATTERN.test(word)) {
      index += 1;
      continue;
    }
    const base = path.posix.basename(word).toLowerCase();
    if (DIRECTORY_CHANGE_COMMANDS.has(base)) return true;
    if (!DIR_WRAPPER_COMMANDS.has(base)) return false;
    index += 1;
    if (base === "env") {
      while (index < words.length) {
        const flag = words[index]!.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
        if (flag === "--") {
          index += 1;
          break;
        }
        if (ENV_ASSIGNMENT_PATTERN.test(flag) || SAFE_ENV_FLAGS.has(flag)) {
          index += 1;
          continue;
        }
        if (SAFE_ENV_VALUE_FLAGS.has(flag)) {
          index += 2;
          continue;
        }
        if (flag.startsWith("--unset=")) {
          index += 1;
          continue;
        }
        if (flag.startsWith("-")) return true;
        break;
      }
    } else {
      while (index < words.length && words[index]!.startsWith("-")) {
        const flag = words[index]!;
        index += 1;
        if (flag === "--") break;
      }
    }
  }
  return false;
}

function hasDirectoryChangeBeforeActionPath(
  markedText: string,
  marker: string,
  label: string,
  problems: string[],
): boolean {
  const lastMarkerIndex = markedText.lastIndexOf(marker);
  if (lastMarkerIndex === -1) return false;
  const prefix = markedText.slice(0, lastMarkerIndex);
  if (ANSI_C_ESCAPE_PATTERN.test(prefix)) {
    problems.push(`${label} must not reference github.action_path after changing directory`);
    return true;
  }
  const segments = prefix.split(/[;\n&|(`{]+/);
  for (const segment of segments) {
    if (hasDisallowedDirectorySegment(segment)) {
      problems.push(`${label} must not reference github.action_path after changing directory`);
      return true;
    }
  }
  return false;
}

function advanceQuoteState(
  rawText: string,
  index: number,
  state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean },
): void {
  const character = rawText[index]!;
  if (state.inComment) {
    if (character === "\n") state.inComment = false;
  } else if (state.escaped) {
    state.escaped = false;
  } else if (state.quoteMode === "single") {
    if (character === "'") state.quoteMode = "none";
  } else if (state.quoteMode === "ansiSingle") {
    if (character === "\\") state.escaped = true;
    else if (character === "'") state.quoteMode = "none";
  } else if (state.quoteMode === "double") {
    if (character === "\\") state.escaped = true;
    else if (character === '"') state.quoteMode = "none";
  } else if (character === "\\") {
    state.escaped = true;
  } else if (character === "'") {
    state.quoteMode = "single";
  } else if (character === '"') {
    state.quoteMode = "double";
  } else if (character === "#" && (index === 0 || /[\s;&|()]/.test(rawText[index - 1]!))) {
    state.inComment = true;
  }
}

export function foldGitHubExpressions(
  rawText: string,
  label: string,
  problems: string[],
  actionOptions?: ExpressionFoldActionOptions,
): string | null {
  let actionReplacement: string | null = null;
  if (actionOptions) {
    actionReplacement = computeSubstitutedActionPath(
      actionOptions.canonicalRoot,
      actionOptions.stepDirectory,
      actionOptions.actionContext,
      actionOptions.prefixDotSlash,
    );
    if (actionReplacement === null) {
      return failNull(problems, `${label} local action path contains unsupported shell characters`);
    }
  }
  let marker = "__GHA_ACTION_PATH_MARKER__";
  while (rawText.includes(marker)) marker += "_X";
  let output = "";
  let markedOutput = "";
  let usedActionPath = false;
  const quoteState: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  for (let index = 0; index < rawText.length; index += 1) {
    const character = rawText[index]!;
    if (rawText.startsWith("${{", index)) {
      const endIndex = findBalancedExpressionEnd(rawText, index + 3);
      if (endIndex === -1) {
        return failNull(problems, `${label} contains unclosed GitHub Actions expression`);
      }
      const innerExpression = rawText.slice(index + 3, endIndex).trim();
      const inSingleQuote =
        quoteState.quoteMode === "single" || quoteState.quoteMode === "ansiSingle";
      if (actionReplacement !== null && ACTION_PATH_EXPRESSION_PATTERN.test(innerExpression)) {
        output += actionReplacement;
        markedOutput += marker;
        usedActionPath = true;
      } else if (inSingleQuote && !quoteState.inComment) {
        return failNull(
          problems,
          `${label} embeds dynamic GitHub Actions expression inside single quotes`,
        );
      } else {
        output += "$__GHA_EXPR__";
        markedOutput += "$__GHA_EXPR__";
      }
      index = endIndex + 1;
      quoteState.escaped = false;
      continue;
    }
    const inAnySingle = quoteState.quoteMode === "single" || quoteState.quoteMode === "ansiSingle";
    if (
      actionReplacement !== null &&
      !inAnySingle &&
      !quoteState.inComment &&
      !quoteState.escaped
    ) {
      const parsedVariable = parseActionPathVariable(rawText, index, label, problems);
      if (parsedVariable === null) return null;
      if (parsedVariable.matched) {
        output += actionReplacement;
        markedOutput += marker;
        usedActionPath = true;
        index = parsedVariable.nextIndex;
        continue;
      }
    }
    if (
      quoteState.quoteMode === "none" &&
      !quoteState.inComment &&
      !quoteState.escaped &&
      rawText.startsWith("$'", index)
    ) {
      output += "$'";
      markedOutput += "$'";
      quoteState.quoteMode = "ansiSingle";
      index += 1;
      continue;
    }
    output += character;
    markedOutput += character;
    advanceQuoteState(rawText, index, quoteState);
  }
  if (
    usedActionPath &&
    actionOptions?.prefixDotSlash &&
    hasDirectoryChangeBeforeActionPath(markedOutput, marker, label, problems)
  ) {
    return null;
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
    const substituted = foldGitHubExpressions(candidate, label, problems, {
      canonicalRoot,
      stepDirectory: canonicalRoot,
      actionContext,
      prefixDotSlash: false,
    });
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
