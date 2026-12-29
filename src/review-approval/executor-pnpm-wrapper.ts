import { lstatSync } from "node:fs";
import path from "node:path";
import { validateDownloadHelperFile } from "./executor-download-helper.ts";
import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";
import { readRegularTextNoFollow, type CommandValidationState } from "./executor-node-commands.ts";
import { verifyCanonicalFrozenFile } from "./executor-resolver.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

const PNPM_WRAPPER_PATHS = new Set(["scripts/pnpm.sh", "tools/deps/pnpm.sh"]);
const RELATIVE_TARGET_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const DIST_FALLBACK_PATTERN = /^dist\/[A-Za-z0-9._/-]+\.js$/;
const ASSIGNMENT_PREFIX_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const STANDALONE_SCRIPT_DIR_LINE =
  'script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"';
const STANDALONE_RELEASE_URL =
  'release_url="https://github.com/pnpm/pnpm/releases/download/v${version}/${asset}"';
const STANDALONE_PNPM_BIN_LINE = 'pnpm_bin="$install_dir/bin/pnpm"';
const STANDALONE_PNPM_BIN_DIR_LINE = 'pnpm_bin_dir="$(dirname -- "$pnpm_bin")"';
const STANDALONE_PATH_LINE = 'PATH="${pnpm_bin_dir}${PATH:+:$PATH}"';
const STANDALONE_EXEC_LINE = 'exec "$pnpm_bin" "$@"';
const STANDALONE_VERSION_PROBE_LINE = 'actual_ver="$("$bin_path" --version)"';
const STANDALONE_INSTALL_DIR_NORMALIZED_LINE = 'install_dir="$(normalize_path "$trimmed_install")"';
const STANDALONE_BASH_CALL_PATTERN =
  /^bash "\$root\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)" "\$release_url" "\$archive_path"$/;
const STANDALONE_ROOT_REF_PATTERN = /\$\{?root\}?\/([A-Za-z0-9._/-]+)/g;
const STANDALONE_PINNED_VERSION_PATTERN = /^PINNED_VERSION="[0-9]+\.[0-9]+\.[0-9]+"$/;
const STANDALONE_SHA_LINE_PATTERN = /^(?:sha256|binary_sha256)="[0-9a-f]{64}"$/;
const STANDALONE_INSTALL_DIR_PATTERN =
  /^install_dir="\$root\/\.cache\/[A-Za-z0-9._-]+\/pnpm\/\$version"$/;
const STATIC_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const FUNCTION_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const STANDALONE_SAFE_PROCESS_SUBSTITUTIONS = new Set([
  'done < <(tar --list --gzip --file "$archive_path")',
  'done < <(find "$unpack_dir" -type f)',
]);
const THIN_MISSING_MESSAGE_PATTERN = /^printf 'Missing [A-Za-z0-9._ -]+ under %s\\n' "\$root" >&2$/;
const STANDALONE_ALLOWED_COMMANDS = new Set(
  "local,return,break,continue,exit,set,export,trap,read,unset,printf,cd,dirname,pwd,mkdir,rm,rmdir,mv,chmod,mktemp,ls,find,tar,stat,date,sleep,kill,uname,command,sha256sum,shasum,awk,bash,exec,true,false,function".split(
    ",",
  ),
);
const ALLOWED_TAR_FLAGS = new Set([
  "--list",
  "--extract",
  "--gzip",
  "--no-same-owner",
  "--file",
  "--directory",
  "--strip-components",
  "-x",
  "-z",
  "-t",
  "-f",
  "-C",
]);
const STANDALONE_SAFE_TRAPS = new Set([
  "cleanup_install|EXIT",
  "exit 130|INT",
  "exit 143|TERM",
  "-|EXIT|INT|TERM",
]);
const CRITICAL_SINGLETON_VARIABLES = new Set([
  "script_dir",
  "root",
  "release_url",
  "PINNED_VERSION",
  "pnpm_bin",
  "pnpm_bin_dir",
  "PATH",
]);
const CRITICAL_NO_MUTATE_VARIABLES = new Set([
  ...CRITICAL_SINGLETON_VARIABLES,
  "install_dir",
  "bin_path",
]);

interface SegmentCounters {
  readonly counts: Map<string, number>;
  readonly criticalAssignments: Map<string, number>;
}

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

export const isPnpmWrapperPath = (relativePath: string): boolean =>
  PNPM_WRAPPER_PATHS.has(relativePath);

function entryExistsNoFollow(filePath: string): boolean | null {
  try {
    lstatSync(filePath);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? false : null;
  }
}

function isSafeRelativeTarget(target: string): boolean {
  return (
    RELATIVE_TARGET_PATTERN.test(target) &&
    !target.split("/").some((segment) => segment === "." || segment === "..")
  );
}

function expectedRootTraversal(relativeWrapperPath: string): string {
  return Array.from({ length: relativeWrapperPath.split("/").length - 1 }, () => "..").join("/");
}

const increment = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1);
};

function validateThinPnpmLauncher(
  lines: readonly string[],
  relativePath: string,
  state: CommandValidationState,
  label: string,
): boolean {
  const expectedUp = expectedRootTraversal(relativePath);
  if (
    lines.length < 9 ||
    lines[0] !== "#!/usr/bin/env bash" ||
    lines[1] !== "set -euo pipefail" ||
    lines[2] !== STANDALONE_SCRIPT_DIR_LINE ||
    lines[3] !== `root="$(cd -- "\${script_dir}/${expectedUp}" && pwd -P)"`
  ) {
    return false;
  }
  let cursor = 4;
  let primaryVerified = false;
  let branchCount = 0;
  while (cursor + 2 < lines.length && lines[cursor]!.startsWith('if [[ -f "${root}/')) {
    const conditionMatch = /^if \[\[ -f "\$\{root\}\/([A-Za-z0-9._/-]+)" \]\]; then$/.exec(
      lines[cursor]!,
    );
    const execMatch = /^exec node "\$\{root\}\/([A-Za-z0-9._/-]+)" pnpm exec -- "\$@"$/u.exec(
      lines[cursor + 1]!,
    );
    if (!conditionMatch || !execMatch || conditionMatch[1] !== execMatch[1]) return false;
    if (lines[cursor + 2] !== "fi") return false;
    const target = conditionMatch[1]!;
    if (!isSafeRelativeTarget(target)) return false;
    branchCount += 1;
    cursor += 3;
    if (branchCount > 1 && primaryVerified && DIST_FALLBACK_PATTERN.test(target)) {
      if (entryExistsNoFollow(path.resolve(state.canonicalRoot, target)) === false) continue;
    }
    const verified = verifyCanonicalFrozenFile(
      state.canonicalRoot,
      state.canonicalRoot,
      target,
      label,
      state.config,
      state.problems,
    );
    if (verified) {
      state.explicitEntrypoints.add(target);
      if (branchCount === 1) primaryVerified = true;
    }
  }
  return (
    branchCount > 0 &&
    cursor + 2 === lines.length &&
    THIN_MISSING_MESSAGE_PATTERN.test(lines[cursor]!) &&
    lines[cursor + 1] === "exit 1"
  );
}

function validateSpecialStandaloneCommand(
  head: string,
  args: readonly ShellToken[],
  label: string,
  problems: string[],
): boolean {
  if (head === "command") {
    const ok =
      args.length === 2 &&
      args[0]!.value === "-v" &&
      !args[0]!.hadDynamicExpansion &&
      !args[1]!.hadDynamicExpansion &&
      STATIC_NAME_PATTERN.test(args[1]!.value);
    if (!ok) addProblem(problems, label, 'pnpm wrapper uses unsupported "command" invocation');
    return ok;
  }
  if (head === "tar") {
    for (const token of args) {
      if (token.value === "--") return true;
      if (!token.value.startsWith("-")) continue;
      if (token.hadDynamicExpansion) {
        addProblem(problems, label, 'pnpm wrapper uses dynamic "tar" flag');
        return false;
      }
      if (!/^--strip-components=\d+$/.test(token.value) && !ALLOWED_TAR_FLAGS.has(token.value)) {
        addProblem(problems, label, `pnpm wrapper uses disallowed "tar" flag "${token.value}"`);
        return false;
      }
    }
    return true;
  }
  if (head === "find") {
    const ok =
      args.length === 3 &&
      !args[0]!.value.startsWith("-") &&
      !args[1]!.hadDynamicExpansion &&
      args[1]!.value === "-type" &&
      !args[2]!.hadDynamicExpansion &&
      (args[2]!.value === "f" || args[2]!.value === "l");
    if (!ok) addProblem(problems, label, 'pnpm wrapper uses unsupported "find" invocation');
    return ok;
  }
  if (head === "awk") {
    const ok =
      args.length === 1 && args[0]!.value === "{print $1}" && !args[0]!.hadDynamicExpansion;
    if (!ok) addProblem(problems, label, 'pnpm wrapper uses unsupported "awk" invocation');
    return ok;
  }
  if (head === "export") {
    const ok = args.length === 1 && args[0]!.value === "PATH" && !args[0]!.hadDynamicExpansion;
    if (!ok) addProblem(problems, label, "pnpm wrapper exports unexpected variable");
    return ok;
  }
  if (head === "trap") {
    const ok = STANDALONE_SAFE_TRAPS.has(args.map((token) => token.value).join("|"));
    if (!ok) addProblem(problems, label, 'pnpm wrapper uses unsupported "trap"');
    return ok;
  }
  if (head === "unset" || head === "read") {
    const bad = args.some((token) => CRITICAL_NO_MUTATE_VARIABLES.has(token.value));
    if (bad) addProblem(problems, label, `pnpm wrapper mutates critical variable via "${head}"`);
    return !bad;
  }
  if (head === "local") {
    const bad = args.some((token) => {
      const name = ASSIGNMENT_PREFIX_PATTERN.exec(token.value)?.[1] ?? token.value;
      return CRITICAL_SINGLETON_VARIABLES.has(name);
    });
    if (bad) addProblem(problems, label, "pnpm wrapper shadows critical variable with local");
    return !bad;
  }
  if (head === "printf") {
    const bad = args.some((token) => !token.hadDynamicExpansion && /^-[^ -]*v/.test(token.value));
    if (bad) addProblem(problems, label, 'pnpm wrapper uses forbidden "printf -v"');
    return !bad;
  }
  return true;
}

function validateStandaloneSegment(
  tokens: readonly ShellToken[],
  declaredFunctions: ReadonlySet<string>,
  branchDepth: number,
  counters: SegmentCounters,
  label: string,
  problems: string[],
): boolean {
  let start = 0;
  while (
    start < tokens.length &&
    tokens[start]!.value === "!" &&
    !tokens[start]!.hadDynamicExpansion
  ) {
    start += 1;
  }
  if (start >= tokens.length) return true;
  let commandIndex = start;
  while (commandIndex < tokens.length) {
    const token = tokens[commandIndex]!;
    const match = ASSIGNMENT_PREFIX_PATTERN.exec(token.value);
    if (!match || !token.hasBareAssignmentPrefix) break;
    const key = match[1]!;
    if (key === "bin_path") {
      addProblem(problems, label, 'pnpm wrapper reassigns critical variable "bin_path"');
      return false;
    }
    if (CRITICAL_NO_MUTATE_VARIABLES.has(key)) {
      if (CRITICAL_SINGLETON_VARIABLES.has(key) && branchDepth !== 0) {
        addProblem(problems, label, `pnpm wrapper assigns critical variable "${key}" in branch`);
        return false;
      }
      increment(counters.criticalAssignments, key);
    } else if (key !== "IFS" && isDangerousWorkflowEnvironmentKey(key)) {
      addProblem(problems, label, `pnpm wrapper assigns dangerous variable "${key}"`);
      return false;
    }
    commandIndex += 1;
  }
  if (commandIndex >= tokens.length) return true;
  const head = tokens[commandIndex]!;
  if (head.hadDynamicExpansion) {
    if (
      commandIndex === start &&
      tokens.length === start + 2 &&
      !head.value &&
      tokens[start + 1]!.value === "--version" &&
      !tokens[start + 1]!.hadDynamicExpansion
    ) {
      return true;
    }
    addProblem(problems, label, "pnpm wrapper uses dynamic command head");
    return false;
  }
  if (declaredFunctions.has(head.value)) return true;
  if (!STANDALONE_ALLOWED_COMMANDS.has(head.value)) {
    addProblem(problems, label, `pnpm wrapper uses disallowed command "${head.value}"`);
    return false;
  }
  increment(counters.counts, head.value);
  return validateSpecialStandaloneCommand(
    head.value,
    tokens.slice(commandIndex + 1),
    label,
    problems,
  );
}

function validateStandalonePnpmInstaller(
  content: string,
  lines: readonly string[],
  relativePath: string,
  state: CommandValidationState,
  label: string,
): boolean {
  const expectedUp = expectedRootTraversal(relativePath);
  const rootLine = `root="$(cd -- "\${script_dir}/${expectedUp}" && pwd -P)"`;
  const countLine = (expected: string): number => lines.filter((line) => line === expected).length;
  if (
    lines[0] !== "#!/usr/bin/env bash" ||
    lines[1] !== "set -euo pipefail" ||
    lines.filter((line) => STANDALONE_PINNED_VERSION_PATTERN.test(line)).length !== 1 ||
    countLine(STANDALONE_SCRIPT_DIR_LINE) !== 1 ||
    countLine(rootLine) !== 1 ||
    countLine(STANDALONE_RELEASE_URL) !== 1 ||
    countLine(STANDALONE_PNPM_BIN_LINE) !== 1 ||
    countLine(STANDALONE_PNPM_BIN_DIR_LINE) !== 1 ||
    countLine(STANDALONE_PATH_LINE) !== 1 ||
    lines.filter((line) => STANDALONE_INSTALL_DIR_PATTERN.test(line)).length !== 1 ||
    countLine(STANDALONE_INSTALL_DIR_NORMALIZED_LINE) > 1 ||
    lines[lines.length - 1] !== STANDALONE_EXEC_LINE ||
    lines.filter((line) => STANDALONE_SHA_LINE_PATTERN.test(line)).length < 8
  ) {
    return false;
  }
  for (const line of lines) {
    if (line.includes("`") || line.includes(">(")) return false;
    if (line.includes("<(") && !STANDALONE_SAFE_PROCESS_SUBSTITUTIONS.has(line)) return false;
  }
  const declaredFunctions = new Set<string>();
  const events = [...tokenizeShellEvents(content)];
  for (const event of events) {
    if (event.kind === "syntaxError") return false;
    if (event.kind === "segment" && event.tokens[0]?.value === "function" && event.tokens[1]) {
      const nameToken = event.tokens[1];
      if (
        event.tokens.length !== 2 ||
        nameToken.hadDynamicExpansion ||
        !FUNCTION_NAME_PATTERN.test(nameToken.value) ||
        STANDALONE_ALLOWED_COMMANDS.has(nameToken.value) ||
        declaredFunctions.has(nameToken.value)
      ) {
        return false;
      }
      declaredFunctions.add(nameToken.value);
    }
  }
  const counters: SegmentCounters = { counts: new Map(), criticalAssignments: new Map() };
  let depth = 0;
  for (const event of events) {
    if (event.kind === "branchEnter" || event.kind === "subshellEnter") depth += 1;
    else if (event.kind === "branchExit" || event.kind === "subshellExit") {
      depth = Math.max(0, depth - 1);
    } else if (event.kind === "segment" && event.tokens.length > 0) {
      if (
        !validateStandaloneSegment(
          event.tokens,
          declaredFunctions,
          depth,
          counters,
          label,
          state.problems,
        )
      ) {
        return false;
      }
    }
  }
  for (const key of CRITICAL_SINGLETON_VARIABLES) {
    if ((counters.criticalAssignments.get(key) ?? 0) !== 1) return false;
  }
  const expectedInstallCount = 1 + countLine(STANDALONE_INSTALL_DIR_NORMALIZED_LINE);
  if ((counters.criticalAssignments.get("install_dir") ?? 0) !== expectedInstallCount) return false;
  const bashHelperTargets = lines
    .map((line) => STANDALONE_BASH_CALL_PATTERN.exec(line)?.[1] ?? null)
    .filter((target): target is string => target !== null);
  if (
    (counters.counts.get("exec") ?? 0) !== 1 ||
    countLine(STANDALONE_VERSION_PROBE_LINE) > 1 ||
    bashHelperTargets.length !== (counters.counts.get("bash") ?? 0)
  ) {
    return false;
  }
  const rootTargets = new Set<string>(bashHelperTargets);
  for (const line of lines) {
    for (const match of line.matchAll(STANDALONE_ROOT_REF_PATTERN)) {
      const target = match[1]!;
      if (
        target === "target" ||
        (target.startsWith(".cache/") &&
          !target.split("/").some((segment) => segment === "." || segment === ".."))
      ) {
        continue;
      }
      rootTargets.add(target);
    }
  }
  for (const target of rootTargets) {
    if (!isSafeRelativeTarget(target)) return false;
    const verified = verifyCanonicalFrozenFile(
      state.canonicalRoot,
      state.canonicalRoot,
      target,
      label,
      state.config,
      state.problems,
    );
    if (!verified) return false;
    if (
      bashHelperTargets.includes(target) &&
      !validateDownloadHelperFile(verified, target, state, label)
    ) {
      return false;
    }
  }
  return true;
}

export function validatePnpmWrapperFile(
  verifiedPath: string,
  relativePath: string,
  state: CommandValidationState,
  label: string,
): void {
  const content = readRegularTextNoFollow(verifiedPath);
  if (content === null || content.includes("\r")) {
    return addProblem(state.problems, label, `cannot safely read pnpm wrapper "${relativePath}"`);
  }
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (line.startsWith("#!") || !line.startsWith("#")));
  const beforeProblems = state.problems.length;
  if (validateThinPnpmLauncher(lines, relativePath, state, label)) return;
  if (state.problems.length > beforeProblems) return;
  if (validateStandalonePnpmInstaller(content, lines, relativePath, state, label)) return;
  if (state.problems.length === beforeProblems) {
    addProblem(
      state.problems,
      label,
      `pnpm wrapper "${relativePath}" deviates from canonical frozen bootstrap`,
    );
  }
}
