import path from "node:path";
import { posix } from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";
import {
  consumeHeredocOperator,
  createHeredocLineState,
  finishHeredocLine,
} from "./executor-command-heredoc.ts";
import { hasCanonicalRegularStat } from "./executor-resolver.ts";
import { REPO_ROOT_ACTION_PREFIX } from "./executor-workflow-expressions.ts";

export interface ParsedCommandSegment {
  readonly words: readonly string[];
  readonly pipedIn: boolean;
  readonly hasStdinInput: boolean;
}

export interface CommandEntrypointContext {
  readonly canonicalRoot: string;
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly freezeConfig?: ExecutorFreezeConfig;
  readonly frozenScriptNames?: ReadonlySet<string>;
  readonly allowedBareImports?: ReadonlySet<string>;
  readonly scriptWorkingDirectory?: string;
  readonly visitedScripts: Set<string>;
  readonly discovered: Set<string>;
  readonly problems: string[];
  readonly rootContext?: CommandEntrypointContext;
}

export const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const EXPORT_DECLARATION_COMMANDS = new Set(["export", "declare", "typeset", "readonly"]);
export const SCRIPT_TOKEN_PATTERN =
  /^[A-Za-z0-9_.*@+-]+(?:\/[A-Za-z0-9_.*@+-]+)*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/i;
export const FALLBACK_URL_SCHEME_PATTERN = /^(?:file|data):/i;
export const GLOB_META_PATTERN = /[*?[]/;

function hasTestOrSpecMarker(filePath: string): boolean {
  const lastSlashIndex = filePath.lastIndexOf("/");
  const baseName = (
    lastSlashIndex === -1 ? filePath : filePath.slice(lastSlashIndex + 1)
  ).toLowerCase();
  return (baseName.includes(".test.") || baseName.includes(".spec.")) && !baseName.endsWith(".");
}

function extractStaticGlobDirectory(normalizedToken: string): string {
  const parts = normalizedToken.split("/");
  const staticParts: string[] = [];
  for (const part of parts) {
    if (GLOB_META_PATTERN.test(part)) break;
    staticParts.push(part);
  }
  return staticParts.join("/");
}
export const URL_SCHEME_PATTERN = /^(?:file|data|https?):/i;
const SYSTEM_BINARY_PATH_PATTERN = /^\/(?:usr\/(?:local\/)?)?bin\/[A-Za-z0-9._+-]+$/;

function skipRedirectionTarget(
  command: string,
  startIndex: number,
  label: string,
  problems: string[],
): number {
  let cursor = startIndex;
  while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;
  let quote: "none" | "single" | "double" = "none";
  let escaped = false;
  let sawSubstitution = false;
  while (cursor < command.length) {
    const character = command[cursor]!;
    if (escaped) {
      escaped = false;
    } else if (quote === "single") {
      if (character === "'") quote = "none";
    } else if (quote === "double") {
      if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        quote = "none";
      } else if (character === "`" || (character === "$" && command[cursor + 1] === "(")) {
        sawSubstitution = true;
      }
    } else if (character === "\\") {
      escaped = true;
    } else if (character === "'") {
      quote = "single";
    } else if (character === '"') {
      quote = "double";
    } else if (character === "`" || (character === "$" && command[cursor + 1] === "(")) {
      sawSubstitution = true;
      break;
    } else if (
      character === " " ||
      character === "\t" ||
      character === "\r" ||
      character === "\n" ||
      character === ";" ||
      character === "&" ||
      character === "|" ||
      character === "(" ||
      character === ")" ||
      character === "{" ||
      character === "}" ||
      character === "<" ||
      character === ">"
    ) {
      break;
    }
    cursor += 1;
  }
  if (sawSubstitution) {
    problems.push(`${label} uses disallowed command substitution in redirection target`);
  }
  if (quote !== "none") {
    problems.push(`${label} contains unclosed quote in redirection target`);
  }
  return cursor - 1;
}

const DISALLOWED_LEADING_COMMANDS = new Set(
  "cd,pushd,popd,source,eval,.,{,},!,then,do,else,elif,builtin,time,nice,nohup,timeout,stdbuf,setsid,python,python2,python3,perl,ruby,php,lua,deno,bun,npx,pnpx,corepack,xargs".split(
    ",",
  ),
);
const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const SAFE_ENV_BOOLEAN_FLAGS = new Set(["-i", "--ignore-environment", "-0", "--null"]);
const SAFE_ENV_VALUE_FLAGS = new Set(["-u", "--unset"]);

function hasGroupAfterPipe(command: string, pipeIndex: number): boolean {
  let probe = pipeIndex + 1;
  while (" \t".includes(command[probe] ?? "\0")) probe += 1;
  return "({".includes(command[probe] ?? "\0");
}

function isDoubleQuoteEscapable(nextCharacter: string | undefined): boolean {
  return (
    nextCharacter === "$" ||
    nextCharacter === "`" ||
    nextCharacter === '"' ||
    nextCharacter === "\\" ||
    nextCharacter === "\n"
  );
}

export function splitCommandSegments(
  command: string,
  label: string,
  problems: string[],
): ParsedCommandSegment[] {
  const segments: ParsedCommandSegment[] = [];
  let words: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: "none" | "single" | "double" = "none";
  let escaped = false;
  let inComment = false;
  let pipedIn = false;
  let hasStdinInput = false;
  const heredocState = createHeredocLineState();

  const flushWord = (): void => {
    if (!hasWord) return;
    words.push(current);
    [current, hasWord] = ["", false];
  };
  const dropDescriptorOrFlushWord = (): void => {
    if (hasWord && /^[0-9]+$/.test(current)) [current, hasWord] = ["", false];
    else flushWord();
  };
  const flushSegment = (nextPipedIn: boolean): void => {
    flushWord();
    if (words.length > 0 || hasStdinInput) segments.push({ words, pipedIn, hasStdinInput });
    [words, pipedIn, hasStdinInput] = [[], nextPipedIn, false];
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (inComment) {
      if (character === "\n") {
        inComment = false;
        flushSegment(false);
        index = finishHeredocLine(command, index, heredocState, label, problems);
      }
      continue;
    }
    if (escaped) {
      current += character;
      hasWord = true;
      escaped = false;
      continue;
    }
    if (quote === "single") {
      if (character === "'") quote = "none";
      else current += character;
      continue;
    }
    if (quote === "double") {
      if (character === "\\") {
        if (isDoubleQuoteEscapable(command[index + 1])) escaped = true;
        else current += character;
      } else if (character === '"') {
        quote = "none";
      } else {
        if (character === "`" || (character === "$" && command[index + 1] === "(")) {
          problems.push(`${label} uses disallowed command substitution`);
        }
        current += character;
      }
      continue;
    }
    if (character === "\\") {
      if (command[index + 1] === "\n") index += 1;
      else [escaped, hasWord] = [true, true];
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character === "'" ? "single" : "double";
      hasWord = true;
      continue;
    }
    if (character === "#" && !hasWord) {
      inComment = true;
      continue;
    }
    if (character === " " || character === "\t" || character === "\r") {
      flushWord();
      continue;
    }
    if (character === "`" || ("$<>".includes(character) && command[index + 1] === "(")) {
      problems.push(`${label} uses disallowed command substitution`);
      flushSegment(false);
      continue;
    }
    if ("\n;)".includes(character)) {
      flushSegment(false);
      if (character === "\n")
        index = finishHeredocLine(command, index, heredocState, label, problems);
      continue;
    }
    if (character === "(" || ("{}".includes(character) && !words.length && !hasWord)) {
      flushSegment(character === "}" ? false : pipedIn);
      continue;
    }
    if (character === "&" && command[index + 1] === ">") {
      flushWord();
      index = skipRedirectionTarget(
        command,
        index + (command[index + 2] === ">" ? 3 : 2),
        label,
        problems,
      );
      continue;
    }
    if (character === "&") {
      if (command[index + 1] === "&") index += 1;
      flushSegment(false);
      continue;
    }
    if (character === ">") {
      dropDescriptorOrFlushWord();
      if (">&".includes(command[index + 1] ?? "\0")) index += 1;
      index = skipRedirectionTarget(command, index + 1, label, problems);
      continue;
    }
    if (character === "|") {
      if (command[index + 1] === "|") {
        index += 1;
        flushSegment(false);
      } else {
        if (hasGroupAfterPipe(command, index)) {
          problems.push(`${label} uses disallowed pipeline into group or subshell`);
        }
        flushSegment(true);
      }
      continue;
    }
    if (character === "<") {
      hasStdinInput = true;
      dropDescriptorOrFlushWord();
      index =
        command[index + 1] === "<" && command[index + 2] !== "<"
          ? consumeHeredocOperator(command, index, heredocState)
          : skipRedirectionTarget(command, index + 1, label, problems);
      continue;
    }
    current += character;
    hasWord = true;
  }
  if (quote !== "none") {
    problems.push(`${label} contains unclosed quote`);
  }
  flushSegment(false);
  return segments;
}

export function checkInlineEnvAssignment(word: string, label: string, problems: string[]): boolean {
  const key = word.slice(0, word.indexOf("="));
  if (!isDangerousWorkflowEnvironmentKey(key)) return true;
  problems.push(`${label} sets dangerous environment variable "${key}"`);
  return false;
}

export function unwrapCommandWords(
  words: readonly string[],
  label: string,
  problems: string[],
): readonly string[] | null {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (ENV_ASSIGNMENT_PATTERN.test(word)) {
      if (!checkInlineEnvAssignment(word, label, problems)) return null;
      index += 1;
      continue;
    }
    if (word.includes("$")) {
      problems.push(`${label} uses dynamic command name "${word}"`);
      return null;
    }
    const base = posix.basename(word).toLowerCase();
    if (DISALLOWED_LEADING_COMMANDS.has(base)) {
      problems.push(`${label} uses disallowed command "${word}"`);
      return null;
    }
    if (base !== "env" && base !== "command" && base !== "exec") {
      if (base === "find" && words.slice(index + 1).some((arg) => FIND_EXEC_FLAGS.has(arg))) {
        problems.push(`${label} uses disallowed find execution flag`);
        return null;
      }
      return words.slice(index);
    }
    index += 1;
    if (base === "env") {
      while (index < words.length) {
        const flag = words[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (ENV_ASSIGNMENT_PATTERN.test(flag)) {
          if (!checkInlineEnvAssignment(flag, label, problems)) return null;
          index += 1;
        } else if (SAFE_ENV_BOOLEAN_FLAGS.has(flag) || flag.startsWith("--unset=")) {
          index += 1;
        } else if (SAFE_ENV_VALUE_FLAGS.has(flag)) {
          if (!words[index + 1]) {
            problems.push(`${label} env flag "${flag}" requires an operand`);
            return null;
          }
          index += 2;
        } else if (flag.startsWith("-")) {
          problems.push(`${label} uses disallowed env flag "${flag}"`);
          return null;
        } else {
          break;
        }
      }
      if (index >= words.length) {
        problems.push(`${label} env invocation is missing a command`);
        return null;
      }
    } else if (words[index] === "--") {
      index += 1;
    } else if (words[index]?.startsWith("-")) {
      problems.push(`${label} uses disallowed ${base} flag "${words[index]}"`);
      return null;
    }
  }
  return null;
}

export function isCleanSystemBinary(command: string): boolean {
  if (!SYSTEM_BINARY_PATH_PATTERN.test(command)) return false;
  const parts = command.split("/");
  return !parts.includes("..") && !parts.includes(".");
}

export function isFrozenTestWorkingDirectory(
  workingDirectory: string,
  context: CommandEntrypointContext,
): boolean {
  if (!context.freezeConfig || context.freezeConfig.mode !== "directory-lock") return false;
  const check = hasCanonicalRegularStat(context.canonicalRoot, workingDirectory, "directory");
  if (!check.ok || !check.relativePath) return false;
  return context.freezeConfig.prefixes.some((rawPrefix) => {
    const prefix = rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
    return check.relativePath === prefix.slice(0, -1) || check.relativePath.startsWith(prefix);
  });
}

export function resolveTokenAgainstRoot(
  rawToken: string,
  workingDirectory: string,
  canonicalRoot: string,
):
  | {
      readonly ok: true;
      readonly normalized: string;
      readonly resolvedPath: string;
      readonly anchoredRoot: boolean;
    }
  | { readonly ok: false; readonly reason: string } {
  if (rawToken.startsWith(REPO_ROOT_ACTION_PREFIX)) {
    const subPath = rawToken.slice(REPO_ROOT_ACTION_PREFIX.length);
    if (!subPath || subPath.startsWith("/") || subPath.includes("\\")) {
      return { ok: false, reason: "invalid anchored action path" };
    }
    if (subPath.split("/").includes("..")) {
      return { ok: false, reason: "anchored action path traversal" };
    }
    const normalized = posix.normalize(subPath);
    return {
      ok: true,
      normalized,
      resolvedPath: path.resolve(canonicalRoot, normalized),
      anchoredRoot: true,
    };
  }
  const normalized = posix.normalize(rawToken);
  return {
    ok: true,
    normalized,
    resolvedPath: path.resolve(workingDirectory, normalized),
    anchoredRoot: false,
  };
}

export function recordDiscoveredToken(
  rawToken: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
  disallowExternalCachePaths = false,
): void {
  if (!rawToken) return;
  if (URL_SCHEME_PATTERN.test(rawToken)) {
    context.problems.push(`${label} uses disallowed URL script target "${rawToken}"`);
    return;
  }
  if (rawToken.includes("$")) {
    context.problems.push(`${label} uses dynamic script target "${rawToken}"`);
    return;
  }
  const resolved = resolveTokenAgainstRoot(rawToken, workingDirectory, context.canonicalRoot);
  if (!resolved.ok) {
    context.problems.push(
      `${label} uses disallowed script target "${rawToken}" (${resolved.reason})`,
    );
    return;
  }
  const normalizedToken = resolved.normalized;
  if (GLOB_META_PATTERN.test(rawToken)) {
    const isSafeTestGlob =
      hasTestOrSpecMarker(normalizedToken) &&
      !path.isAbsolute(normalizedToken) &&
      !normalizedToken.startsWith("../") &&
      !normalizedToken.includes("/../");
    if (!isSafeTestGlob) {
      context.problems.push(`${label} uses disallowed wildcard path "${rawToken}"`);
      return;
    }
    const staticDirectory = extractStaticGlobDirectory(normalizedToken);
    if (
      !staticDirectory ||
      !isFrozenTestWorkingDirectory(path.resolve(workingDirectory, staticDirectory), context)
    ) {
      context.problems.push(`${label} uses test glob outside frozen directory: "${rawToken}"`);
    }
    return;
  }
  if (normalizedToken.startsWith("node_modules/") || normalizedToken.startsWith(".cache/")) {
    if (disallowExternalCachePaths) {
      context.problems.push(`${label} uses disallowed external cache target "${rawToken}"`);
    }
    return;
  }
  const relativeTarget = path
    .relative(context.canonicalRoot, resolved.resolvedPath)
    .split(path.sep)
    .join("/");
  if (
    !relativeTarget ||
    relativeTarget.startsWith("../") ||
    relativeTarget === ".." ||
    path.isAbsolute(relativeTarget)
  ) {
    context.problems.push(`${label} references script outside repository root: "${rawToken}"`);
    return;
  }
  context.discovered.add(relativeTarget);
}
