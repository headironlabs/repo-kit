import path from "node:path";
import { posix } from "node:path";
import { splitCommandSegments, type ParsedCommandSegment } from "./executor-command-words.ts";

export interface CommandEntrypointContext {
  readonly canonicalRoot: string;
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly visitedScripts: Set<string>;
  readonly discovered: Set<string>;
  readonly problems: string[];
}

const SCRIPT_TOKEN_PATTERN =
  /^[A-Za-z0-9_.*@+-]+(?:\/[A-Za-z0-9_.*@+-]+)*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/i;
const TEST_OR_SPEC_PATTERN = /\.(?:test|spec)\.[^/]+$/i;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DIRECTORY_OR_EVAL_COMMANDS = new Set(["cd", "pushd", "popd", "source", "eval", "."]);
const WRAPPER_COMMANDS = new Set(["builtin", "command", "exec", "env"]);
const NODE_EXECUTABLES = new Set(["node", "tsx"]);
const SHELL_EXECUTABLES = new Set(["bash", "sh", "zsh", "dash"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm"]);
const URL_SCHEME_PATTERN = /^(?:file|data|https?):/i;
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
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--title",
  "--use-openssl-ca",
]);
const NODE_LOADER_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
]);
const PM_SCRIPT_REDIRECT_FLAGS = new Set(["-C", "--dir", "--prefix", "--filter", "-F"]);
const PM_SAFE_BOOLEAN_FLAGS = new Set([
  "-w",
  "--workspace-root",
  "-s",
  "--silent",
  "-q",
  "--quiet",
]);
const PM_KNOWN_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "exec",
  "dlx",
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
  if (!scriptName || scriptName.includes("$")) {
    context.problems.push(`${label} references dynamic package.json script "${scriptName}"`);
    return;
  }
  const body = context.rootScripts[scriptName];
  if (body === undefined) {
    context.problems.push(`${label} references unknown root package.json script "${scriptName}"`);
    return;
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
          context.canonicalRoot,
          context,
        );
      }
    }
  }
  if (context.visitedScripts.has(scriptName)) return;
  context.visitedScripts.add(scriptName);
  collectCommandEntrypoints(
    body,
    `package.json script "${scriptName}"`,
    context.canonicalRoot,
    context,
  );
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
      index += 1;
      continue;
    }
    const base = posix.basename(word).toLowerCase();
    if (word.includes("$")) {
      problems.push(`${label} uses dynamic command name "${word}"`);
      return null;
    }
    if (DIRECTORY_OR_EVAL_COMMANDS.has(base)) {
      problems.push(`${label} uses disallowed command "${word}"`);
      return null;
    }
    if (!WRAPPER_COMMANDS.has(base)) {
      return words.slice(index);
    }
    index += 1;
    if (base === "env") {
      while (index < words.length) {
        const flag = words[index]!;
        if (
          flag === "-C" ||
          flag === "--chdir" ||
          flag.startsWith("--chdir=") ||
          flag.startsWith("-C")
        ) {
          problems.push(`${label} uses disallowed directory change via env "${flag}"`);
          return null;
        }
        if (flag === "--") {
          index += 1;
          break;
        }
        if (flag === "-u" || flag === "--unset" || flag === "-S" || flag === "--split-string") {
          index += 2;
          continue;
        }
        if (flag.startsWith("-") || ENV_ASSIGNMENT_PATTERN.test(flag)) {
          index += 1;
          continue;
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
  if (segment.pipedIn || segment.hasHeredoc) {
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
      if (arg === "--run") {
        expandPackageScript(args[index + 1] ?? "", label, context);
        return;
      }
      if (arg.startsWith("--run=")) {
        expandPackageScript(arg.slice("--run=".length), label, context);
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
      const equalIndex = arg.indexOf("=");
      const flagName = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
      if (NODE_LOADER_FLAGS.has(flagName)) {
        const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
        if (equalIndex === -1) index += 1;
        if (!value || URL_SCHEME_PATTERN.test(value) || value.includes("$")) {
          context.problems.push(`${label} uses disallowed module loader target "${value}"`);
        } else {
          recordDiscoveredToken(value, label, workingDirectory, context);
        }
        continue;
      }
      if (equalIndex === -1 && NODE_VALUE_FLAGS.has(flagName)) {
        index += 1;
      }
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
  if (segment.pipedIn || segment.hasHeredoc) {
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
  label: string,
  context: CommandEntrypointContext,
): void {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--run") {
      expandPackageScript(args[index + 1] ?? "", label, context);
      return;
    }
    if (arg.startsWith("--run=")) {
      expandPackageScript(arg.slice("--run=".length), label, context);
      return;
    }
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (PM_SCRIPT_REDIRECT_FLAGS.has(flagName)) {
      context.problems.push(`${label} uses disallowed package manager redirection flag "${arg}"`);
      return;
    }
    if (PM_SAFE_BOOLEAN_FLAGS.has(arg) || arg.startsWith("--loglevel=")) {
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
  if (manager === "pnpm") {
    expandPackageScript(subcommand, label, context);
  }
}

export function collectCommandEntrypoints(
  command: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (/file:\/\//i.test(command)) {
    context.problems.push(`${label} uses disallowed file:// URL`);
  }
  const segments = splitCommandSegments(command, label, context.problems);
  for (const segment of segments) {
    const words = unwrapCommandWords(segment.words, label, context.problems);
    if (!words || words.length === 0) continue;
    const cmd = words[0]!;
    const cmdBase = posix.basename(cmd).toLowerCase();
    const args = words.slice(1);
    if (NODE_EXECUTABLES.has(cmdBase)) {
      inspectNodeInvocation(args, segment, label, workingDirectory, context);
    } else if (SHELL_EXECUTABLES.has(cmdBase)) {
      inspectShellInvocation(args, segment, label, workingDirectory, context);
    } else if (PACKAGE_MANAGERS.has(cmdBase)) {
      inspectPackageManagerInvocation(cmdBase, args, label, context);
    } else if (cmd.includes("/") && !SYSTEM_BIN_PREFIXES.some((prefix) => cmd.startsWith(prefix))) {
      recordDiscoveredToken(cmd, label, workingDirectory, context);
    }
    for (const token of args) {
      if (URL_SCHEME_PATTERN.test(token) && token.toLowerCase().startsWith("file:")) {
        context.problems.push(`${label} uses disallowed file:// script target "${token}"`);
      } else if (SCRIPT_TOKEN_PATTERN.test(token)) {
        recordDiscoveredToken(token, label, workingDirectory, context);
      }
    }
  }
}
