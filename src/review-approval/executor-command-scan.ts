import path from "node:path";
import { posix } from "node:path";
import { splitCommandSegments, type ParsedCommandSegment } from "./executor-command-words.ts";
import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";

export interface CommandEntrypointContext {
  readonly canonicalRoot: string;
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly frozenScriptNames?: ReadonlySet<string>;
  readonly scriptWorkingDirectory?: string;
  readonly visitedScripts: Set<string>;
  readonly discovered: Set<string>;
  readonly problems: string[];
}

const SCRIPT_TOKEN_PATTERN =
  /^[A-Za-z0-9_.*@+-]+(?:\/[A-Za-z0-9_.*@+-]+)*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/i;
const TEST_OR_SPEC_PATTERN = /\.(?:test|spec)\.[^/]+$/i;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DISALLOWED_LEADING_COMMANDS = new Set(
  "cd,pushd,popd,source,eval,.,{,},!,then,do,else,elif,time,nice,nohup,timeout,stdbuf,setsid".split(
    ",",
  ),
);
const WRAPPER_COMMANDS = new Set(["builtin", "command", "exec", "env"]);
const SAFE_ENV_BOOLEAN_FLAGS = new Set(["-i", "--ignore-environment", "-0", "--null"]);
const SAFE_ENV_VALUE_FLAGS = new Set(["-u", "--unset"]);
const NODE_EXECUTABLES = new Set(["node", "tsx"]);
const SHELL_EXECUTABLES = new Set(["bash", "sh", "zsh", "dash"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm"]);
const URL_SCHEME_PATTERN = /^(?:file|data|https?):/i;
const FALLBACK_URL_SCHEME_PATTERN = /^(?:file|data):/i;
const SHORT_SHELL_EVAL_PATTERN = /^-(?!-)[A-Za-z]*[cs]/;
const SHORT_NODE_EVAL_PATTERN = /^-[ep]/i;
const NODE_INLINE_EVAL_CLUSTER = /^-[A-Za-z]*[ep][A-Za-z]*$/;
const NODE_VALUE_FLAGS = new Set([
  "--conditions",
  "-C",
  "--env-file",
  "--env-file-if-exists",
  "--input-type",
  "--max-old-space-size",
  "--test-concurrency",
  "--test-name-pattern",
  "--test-reporter-destination",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--title",
  "--unhandled-rejections",
]);
const BUILTIN_TEST_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);
const NODE_LOADER_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--test-reporter",
]);
const PM_SCRIPT_REDIRECT_FLAGS = new Set([
  "-C",
  "--dir",
  "--prefix",
  "--filter",
  "--filter-prod",
  "-F",
  "--workspace",
  "--workspaces",
  "-r",
  "--recursive",
]);
const PM_COMMON_SAFE_BOOLEAN_FLAGS = new Set(["-s", "--silent", "-q", "--quiet"]);
const PM_KNOWN_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "list",
  "ls",
  "outdated",
  "audit",
  "why",
  "pack",
  "publish",
  "version",
  "stage",
  "config",
  "env",
  "store",
  "cache",
  "view",
  "info",
  "ping",
  "whoami",
  "link",
  "unlink",
  "prune",
  "dedupe",
  "patch",
  "rebuild",
  "ci",
  "help",
]);
const EXPORT_DECLARATION_COMMANDS = new Set(["export", "declare", "typeset", "readonly"]);
const SYSTEM_BIN_PREFIXES = ["/usr/bin/", "/usr/local/bin/", "/bin/", "/opt/homebrew/bin/"];

function recordDiscoveredToken(
  rawToken: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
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
  const normalizedToken = posix.normalize(rawToken);
  if (rawToken.includes("*")) {
    const isSafeTestGlob =
      TEST_OR_SPEC_PATTERN.test(normalizedToken) &&
      !path.isAbsolute(normalizedToken) &&
      !normalizedToken.startsWith("../") &&
      !normalizedToken.includes("/../");
    if (isSafeTestGlob) return;
    context.problems.push(`${label} uses unsupported wildcard script token "${rawToken}"`);
    return;
  }
  if (normalizedToken.startsWith("node_modules/") || normalizedToken.startsWith(".cache/")) {
    return;
  }
  const absoluteTarget = path.resolve(workingDirectory, normalizedToken);
  const relativeTarget = path
    .relative(context.canonicalRoot, absoluteTarget)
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

function expandPackageScript(
  scriptName: string,
  label: string,
  context: CommandEntrypointContext,
): void {
  const scriptDirectory = context.scriptWorkingDirectory ?? context.canonicalRoot;
  if (!scriptName || scriptName.includes("$")) {
    context.problems.push(`${label} references dynamic package.json script "${scriptName}"`);
    return;
  }
  const body = context.rootScripts[scriptName];
  if (body === undefined) {
    context.problems.push(`${label} references unknown root package.json script "${scriptName}"`);
    return;
  }
  if (
    !context.scriptWorkingDirectory &&
    context.frozenScriptNames !== undefined &&
    !context.frozenScriptNames.has(scriptName)
  ) {
    context.problems.push(`${label} delegates to non-frozen package.json script "${scriptName}"`);
  }
  for (const hookPrefix of ["pre", "post"] as const) {
    const hookName = `${hookPrefix}${scriptName}`;
    if (Object.hasOwn(context.rootScripts, hookName)) {
      context.problems.push(`${label} triggers forbidden lifecycle hook "${hookName}"`);
      if (!context.visitedScripts.has(hookName)) {
        context.visitedScripts.add(hookName);
        collectCommandEntrypoints(
          context.rootScripts[hookName]!,
          `package.json script "${hookName}"`,
          scriptDirectory,
          context,
        );
      }
    }
  }
  if (context.visitedScripts.has(scriptName)) return;
  context.visitedScripts.add(scriptName);
  collectCommandEntrypoints(body, `package.json script "${scriptName}"`, scriptDirectory, context);
}

function checkInlineEnvAssignment(word: string, label: string, problems: string[]): boolean {
  const key = word.slice(0, word.indexOf("="));
  if (!isDangerousWorkflowEnvironmentKey(key)) return true;
  problems.push(`${label} sets dangerous environment variable "${key}"`);
  return false;
}

function unwrapCommandWords(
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
    const base = posix.basename(word).toLowerCase();
    if (word.includes("$")) {
      problems.push(`${label} uses dynamic command name "${word}"`);
      return null;
    }
    if (DISALLOWED_LEADING_COMMANDS.has(base)) {
      problems.push(`${label} uses disallowed command "${word}"`);
      return null;
    }
    if (!WRAPPER_COMMANDS.has(base)) return words.slice(index);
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
          continue;
        }
        if (SAFE_ENV_BOOLEAN_FLAGS.has(flag)) {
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
        if (flag.startsWith("-")) {
          problems.push(`${label} uses disallowed env flag "${flag}"`);
          return null;
        }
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
  return null;
}

function inspectNodeInvocation(
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (segment.pipedIn || segment.hasStdinInput) {
    context.problems.push(`${label} uses disallowed stdin script evaluation`);
  }
  let afterSeparator = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!afterSeparator && arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && arg.startsWith("-")) {
      if (arg === "-") {
        context.problems.push(`${label} uses disallowed stdin script evaluation`);
        return;
      }
      if (arg === "--run" || arg.startsWith("--run=")) {
        const script = arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length);
        expandPackageScript(script, label, context);
        return;
      }
      if (
        arg === "--eval" ||
        arg === "--print" ||
        arg.startsWith("--eval=") ||
        arg.startsWith("--print=") ||
        SHORT_NODE_EVAL_PATTERN.test(arg) ||
        NODE_INLINE_EVAL_CLUSTER.test(arg)
      ) {
        context.problems.push(`${label} uses disallowed inline script evaluation`);
        return;
      }
      if (arg.startsWith("-r") && arg.length > 2) {
        const value = arg.slice(2);
        if (URL_SCHEME_PATTERN.test(value) || value.includes("$")) {
          context.problems.push(`${label} uses disallowed module loader target "${value}"`);
        } else {
          recordDiscoveredToken(value, label, workingDirectory, context);
        }
        continue;
      }
      const equalIndex = arg.indexOf("=");
      const flagName = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
      if (NODE_LOADER_FLAGS.has(flagName)) {
        const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
        if (equalIndex === -1) index += 1;
        if (!value || URL_SCHEME_PATTERN.test(value) || value.includes("$")) {
          context.problems.push(`${label} uses disallowed module loader target "${value}"`);
        } else if (!(flagName === "--test-reporter" && BUILTIN_TEST_REPORTERS.has(value))) {
          recordDiscoveredToken(value, label, workingDirectory, context);
        }
        continue;
      }
      if (equalIndex === -1 && NODE_VALUE_FLAGS.has(flagName)) index += 1;
      continue;
    }
    if (arg === "-") {
      context.problems.push(`${label} uses disallowed stdin script evaluation`);
      return;
    }
    recordDiscoveredToken(arg, label, workingDirectory, context);
    return;
  }
}

function inspectShellInvocation(
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (segment.pipedIn || segment.hasStdinInput) {
    context.problems.push(`${label} uses disallowed stdin shell evaluation`);
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      const target = args[index + 1];
      if (target) recordDiscoveredToken(target, label, workingDirectory, context);
      return;
    }
    if (arg.startsWith("-")) {
      if (arg === "-" || SHORT_SHELL_EVAL_PATTERN.test(arg)) {
        context.problems.push(`${label} uses disallowed inline shell evaluation`);
        return;
      }
      continue;
    }
    recordDiscoveredToken(arg, label, workingDirectory, context);
    if (args[index + 1] === "run" || args[index + 1] === "run-script") {
      expandPackageScript(args[index + 2] ?? "", label, context);
    }
    return;
  }
}

function inspectPackageManagerInvocation(
  manager: string,
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--run" || arg.startsWith("--run=")) {
      const script = arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length);
      expandPackageScript(script, label, context);
      return;
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    const isTightRedirect =
      arg.startsWith("-C") ||
      arg.startsWith("-F") ||
      (arg.startsWith("-r") && !arg.startsWith("--")) ||
      (manager === "npm" && (arg.startsWith("-w") || flagName === "--workspace-root"));
    if (PM_SCRIPT_REDIRECT_FLAGS.has(flagName) || isTightRedirect) {
      context.problems.push(`${label} uses disallowed package manager redirection flag "${arg}"`);
      return;
    }
    if (
      PM_COMMON_SAFE_BOOLEAN_FLAGS.has(arg) ||
      (manager === "pnpm" && (arg === "-w" || arg === "--workspace-root")) ||
      arg.startsWith("--loglevel=")
    ) {
      index += 1;
      continue;
    }
    if (arg === "-v" || arg === "--version") return;
    if (arg.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  const subcommand = args[index];
  if (!subcommand) return;
  if (subcommand === "dlx") {
    context.problems.push(`${label} uses disallowed package manager subcommand "dlx"`);
    return;
  }
  if (subcommand === "exec") {
    const rest = args[index + 1] === "--" ? args.slice(index + 2) : args.slice(index + 1);
    inspectCommandWords(rest, segment, label, workingDirectory, context);
    return;
  }
  if (subcommand === "run" || subcommand === "run-script") {
    expandPackageScript(args[index + 1] ?? "", label, context);
    return;
  }
  if (subcommand === "test" || subcommand === "t") {
    if (Object.hasOwn(context.rootScripts, "test")) expandPackageScript("test", label, context);
    return;
  }
  if (subcommand === "start" || subcommand === "restart" || subcommand === "stop") {
    if (Object.hasOwn(context.rootScripts, subcommand)) {
      expandPackageScript(subcommand, label, context);
    }
    return;
  }
  if (PM_KNOWN_SUBCOMMANDS.has(subcommand)) return;
  if (manager === "pnpm") expandPackageScript(subcommand, label, context);
}

function inspectCommandWords(
  rawWords: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  const words = unwrapCommandWords(rawWords, label, context.problems);
  if (!words || words.length === 0) return;
  const cmd = words[0]!;
  const cmdBase = posix.basename(cmd).toLowerCase();
  const args = words.slice(1);
  if (NODE_EXECUTABLES.has(cmdBase)) {
    inspectNodeInvocation(args, segment, label, workingDirectory, context);
  } else if (SHELL_EXECUTABLES.has(cmdBase)) {
    inspectShellInvocation(args, segment, label, workingDirectory, context);
  } else if (PACKAGE_MANAGERS.has(cmdBase)) {
    inspectPackageManagerInvocation(cmdBase, args, segment, label, workingDirectory, context);
  } else if (EXPORT_DECLARATION_COMMANDS.has(cmdBase)) {
    for (const arg of args) {
      if (ENV_ASSIGNMENT_PATTERN.test(arg)) checkInlineEnvAssignment(arg, label, context.problems);
    }
  } else if (cmd.includes("/") && !SYSTEM_BIN_PREFIXES.some((prefix) => cmd.startsWith(prefix))) {
    recordDiscoveredToken(cmd, label, workingDirectory, context);
  }
  for (const token of args) {
    if (FALLBACK_URL_SCHEME_PATTERN.test(token)) {
      context.problems.push(`${label} uses disallowed URL script target "${token}"`);
    } else if (SCRIPT_TOKEN_PATTERN.test(token)) {
      recordDiscoveredToken(token, label, workingDirectory, context);
    }
  }
}

export function collectCommandEntrypoints(
  command: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (/(?:file:\/\/|data:)/i.test(command)) {
    context.problems.push(`${label} uses disallowed URL scheme`);
  }
  const segments = splitCommandSegments(command, label, context.problems);
  for (const segment of segments) {
    inspectCommandWords(segment.words, segment, label, workingDirectory, context);
  }
}
