import { realpathSync } from "node:fs";
import path from "node:path";
import { isInsideCanonicalRoot } from "./executor-resolver.ts";

export interface ShellEnvironmentAssignment {
  readonly name: string;
  readonly value: string;
  readonly hadDynamicExpansion: boolean;
  readonly hasNonPathDynamicExpansion?: boolean;
  readonly pathSafeValue?: string;
  readonly isAppend?: boolean;
}

export const DANGEROUS_WORKFLOW_ENV_KEYS: ReadonlySet<string> = new Set([
  // Node / TLS
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_REPL_EXTERNAL_MODULE",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_EXTRA_CA_CERTS",
  "NODE_COMPILE_CACHE",
  "NODE_V8_COVERAGE",
  "NODE_REDIRECT_WARNINGS",
  "NODE_DEBUG",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  // Loader / Shell
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "CDPATH",
  "IFS",
  "PS4",
  "PROMPT_COMMAND",
  "GLOBIGNORE",
  "SHELL",
  "PAGER",
  "EDITOR",
  "VISUAL",
  // Git
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "GIT_CONFIG",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_PAGER",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
  "GIT_TEMPLATE_DIR",
  "GIT_HOOKS_PATH",
  // Package managers / Toolchains / Interpreters
  "PNPM_HOME",
  "COREPACK_HOME",
  "XDG_CONFIG_HOME",
  "HOME",
  "CARGO_HOME",
  "RUSTC_WRAPPER",
  "RUSTFLAGS",
  "UV_INDEX_URL",
  "PIP_INDEX_URL",
  "PERL5OPT",
  "PERL5LIB",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "RUBYLIB",
]);

export const DANGEROUS_CONFIG_ENVIRONMENT_PATTERN =
  /^(?:NPM|PNPM)_CONFIG_(?:SCRIPT_SHELL|USERCONFIG|GLOBALCONFIG|PNPMFILE|GLOBAL_PNPMFILE|PREFIX|IGNORE_SCRIPTS|NODE_OPTIONS|GLOBAL_BIN_DIR|CAFILE|NODE_GYP|REGISTRY|STORE_DIR)$/;

export const DANGEROUS_ENVIRONMENT_PREFIX_PATTERNS: readonly RegExp[] = [
  /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/,
  /^BASH_FUNC_/,
];

const hasErrorCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;
const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

export function normalizeEnvironmentKey(key: string): string {
  return key.trim().toUpperCase().replaceAll("-", "_");
}

export function isDangerousWorkflowEnvironmentKey(key: string): boolean {
  const normalized = normalizeEnvironmentKey(key);
  return (
    DANGEROUS_WORKFLOW_ENV_KEYS.has(normalized) ||
    DANGEROUS_CONFIG_ENVIRONMENT_PATTERN.test(normalized) ||
    DANGEROUS_ENVIRONMENT_PREFIX_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

function checkResolvedPathSegment(
  canonicalRoot: string,
  segment: string,
  label: string,
  problems: string[],
): boolean {
  const resolvedSegment = path.resolve(segment);
  if (isInsideCanonicalRoot(canonicalRoot, resolvedSegment)) {
    addProblem(problems, label, `sets PATH inside repository root "${segment}"`);
    return false;
  }
  let probe = resolvedSegment;
  while (true) {
    try {
      const realProbe = realpathSync.native(probe);
      const suffix = path.relative(probe, resolvedSegment);
      const realCandidate = suffix ? path.resolve(realProbe, suffix) : realProbe;
      if (isInsideCanonicalRoot(canonicalRoot, realCandidate)) {
        addProblem(problems, label, `sets PATH resolving inside repository root "${segment}"`);
        return false;
      }
      return true;
    } catch (error: unknown) {
      if (hasErrorCode(error, "ENOTDIR") || hasErrorCode(error, "ELOOP")) {
        addProblem(problems, label, `sets PATH with invalid directory "${segment}"`);
        return false;
      }
      if (!hasErrorCode(error, "ENOENT")) {
        addProblem(problems, label, `sets PATH with unreadable directory "${segment}"`);
        return false;
      }
      const parent = path.dirname(probe);
      if (parent === probe) return true;
      probe = parent;
    }
  }
}

export function validatePathAssignment(
  assignment: ShellEnvironmentAssignment,
  canonicalRoot: string,
  label: string,
  problems: string[],
): void {
  if (assignment.isAppend === true) {
    return addProblem(problems, label, 'appends to PATH via "+="');
  }
  if (
    assignment.hasNonPathDynamicExpansion === true ||
    (assignment.hadDynamicExpansion && assignment.pathSafeValue === undefined)
  ) {
    return addProblem(problems, label, "sets PATH with unverified dynamic expansion");
  }
  const pathValue = assignment.pathSafeValue ?? assignment.value;
  if (!pathValue) return addProblem(problems, label, "sets empty PATH");
  for (const segment of pathValue.split(":")) {
    if (segment === "$PATH") continue;
    if (!segment) return addProblem(problems, label, "sets PATH with empty segment");
    if (segment.includes("$")) {
      return addProblem(problems, label, `sets PATH with concatenated expansion "${segment}"`);
    }
    if (segment.includes("\0")) return addProblem(problems, label, "sets PATH with NUL byte");
    if (!segment.startsWith("/")) {
      return addProblem(problems, label, `sets PATH with relative segment "${segment}"`);
    }
    const parts = segment.split("/");
    if (parts.includes(".") || parts.includes("..")) {
      return addProblem(problems, label, `sets PATH with non-canonical segment "${segment}"`);
    }
    if (!checkResolvedPathSegment(canonicalRoot, segment, label, problems)) return;
  }
}

export function validateEnvironmentAssignments(
  assignments: readonly ShellEnvironmentAssignment[],
  canonicalRoot: string,
  label: string,
  problems: string[],
): void {
  for (const assignment of assignments) {
    if (normalizeEnvironmentKey(assignment.name) === "PATH") {
      validatePathAssignment(assignment, canonicalRoot, label, problems);
    } else if (isDangerousWorkflowEnvironmentKey(assignment.name)) {
      addProblem(problems, label, `sets dangerous environment variable "${assignment.name}"`);
    }
  }
}

const ALLOWED_CONTAINER_VALUE_FLAGS = new Set([
  "--cpus",
  "--memory",
  "--memory-swap",
  "--memory-reservation",
  "--shm-size",
  "--pids-limit",
  "--ulimit",
  "--label",
]);
const ALLOWED_CONTAINER_BOOLEAN_FLAGS = new Set(["--read-only"]);
const CONTROL_CHARACTER_PATTERN = /[\x00-\x1f\x7f]/;
const SHELL_OPERATOR_CHARACTERS = new Set([";", "&", "|", "<", ">", "(", ")"]);

function splitStaticOptionWords(
  rawOptions: string,
):
  | { readonly ok: true; readonly words: string[] }
  | { readonly ok: false; readonly reason: string } {
  const words: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: "none" | "single" | "double" = "none";
  for (let index = 0; index < rawOptions.length; index += 1) {
    const character = rawOptions[index]!;
    if (quote === "none") {
      if (character === " " || character === "\t") {
        if (hasWord) {
          words.push(current);
          current = "";
          hasWord = false;
        }
        continue;
      }
      if (CONTROL_CHARACTER_PATTERN.test(character)) {
        return { ok: false, reason: "contain invalid syntax: control character" };
      }
      if (SHELL_OPERATOR_CHARACTERS.has(character)) {
        return { ok: false, reason: "must not contain shell operators or subshells" };
      }
      if (character === "$" || character === "`") {
        return { ok: false, reason: "must not contain dynamic shell expansions" };
      }
      if (character === "\\") {
        return { ok: false, reason: "contain invalid syntax: backslash escape" };
      }
      if (character === "'") {
        quote = "single";
        hasWord = true;
        continue;
      }
      if (character === '"') {
        quote = "double";
        hasWord = true;
        continue;
      }
      current += character;
      hasWord = true;
    } else if (quote === "single") {
      if (CONTROL_CHARACTER_PATTERN.test(character)) {
        return { ok: false, reason: "contain invalid syntax: control character" };
      }
      if (character === "'") quote = "none";
      else current += character;
    } else {
      if (CONTROL_CHARACTER_PATTERN.test(character)) {
        return { ok: false, reason: "contain invalid syntax: control character" };
      }
      if (character === "$" || character === "`") {
        return { ok: false, reason: "must not contain dynamic shell expansions" };
      }
      if (character === "\\") {
        return { ok: false, reason: "contain invalid syntax: backslash escape" };
      }
      if (character === '"') quote = "none";
      else current += character;
    }
  }
  if (quote !== "none") {
    return { ok: false, reason: "contain invalid syntax: unclosed quote" };
  }
  if (hasWord) words.push(current);
  return { ok: true, words };
}

export function checkContainerOptions(
  rawOptions: unknown,
  label: string,
  problems: string[],
): void {
  if (rawOptions === undefined) return;
  if (typeof rawOptions !== "string") {
    problems.push(`${label} options must be a string`);
    return;
  }
  if (rawOptions.includes("${{")) {
    problems.push(`${label} options must not contain dynamic GitHub Actions expressions`);
    return;
  }
  if (!rawOptions.trim()) return;
  const parsed = splitStaticOptionWords(rawOptions);
  if (!parsed.ok) {
    problems.push(`${label} options ${parsed.reason}`);
    return;
  }
  for (let index = 0; index < parsed.words.length; index += 1) {
    const token = parsed.words[index]!;
    if (ALLOWED_CONTAINER_BOOLEAN_FLAGS.has(token)) continue;
    const equalIndex = token.indexOf("=");
    if (equalIndex !== -1) {
      const flagName = token.slice(0, equalIndex);
      const flagValue = token.slice(equalIndex + 1);
      if (!ALLOWED_CONTAINER_VALUE_FLAGS.has(flagName) || !flagValue) {
        problems.push(`${label} options contain disallowed flag or argument "${token}"`);
      }
      continue;
    }
    if (!ALLOWED_CONTAINER_VALUE_FLAGS.has(token)) {
      problems.push(`${label} options contain disallowed flag or argument "${token}"`);
      continue;
    }
    const nextToken = parsed.words[index + 1];
    if (!nextToken || nextToken.startsWith("-")) {
      problems.push(`${label} options flag "${token}" requires a static non-flag value`);
      return;
    }
    index += 1;
  }
}
