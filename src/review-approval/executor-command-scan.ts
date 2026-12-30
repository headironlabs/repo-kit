import { isBuiltin } from "node:module";
import path from "node:path";
import { posix } from "node:path";
import {
  ENV_ASSIGNMENT_PATTERN,
  EXPORT_DECLARATION_COMMANDS,
  checkInlineEnvAssignment,
  splitCommandSegments,
  unwrapCommandWords,
  type ParsedCommandSegment,
} from "./executor-command-words.ts";
import { extractBarePackageName } from "./executor-resolver.ts";

export interface CommandEntrypointContext {
  readonly canonicalRoot: string;
  readonly rootScripts: Readonly<Record<string, string>>;
  readonly frozenScriptNames?: ReadonlySet<string>;
  readonly allowedBareImports?: ReadonlySet<string>;
  readonly scriptWorkingDirectory?: string;
  readonly visitedScripts: Set<string>;
  readonly discovered: Set<string>;
  readonly problems: string[];
}

const SCRIPT_TOKEN_PATTERN =
  /^[A-Za-z0-9_.*@+-]+(?:\/[A-Za-z0-9_.*@+-]+)*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/i;
const TEST_OR_SPEC_PATTERN = /\.(?:test|spec)\.[^/]+$/i;
const NODE_EXECUTABLES = new Set(["node", "tsx"]);
const SHELL_EXECUTABLES = new Set(["bash", "sh", "zsh", "dash"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm"]);
const URL_SCHEME_PATTERN = /^(?:file|data|https?):/i;
const FALLBACK_URL_SCHEME_PATTERN = /^(?:file|data):/i;
const SHELL_FLAG_TOKEN_PATTERN = /^[+-][A-Za-z]+$/;
const SHELL_OPTION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const SHELL_BOOLEAN_CHARS = new Set(["e", "u", "x", "f", "C", "v", "n"]);
const NODE_BOOLEAN_FLAGS = new Set([
  "--test",
  "--no-warnings",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--enable-source-maps",
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--no-deprecation",
  "--trace-warnings",
  "--trace-uncaught",
  "--check",
  "-c",
]);
const NODE_VALUE_FLAGS = new Set([
  "--test-concurrency",
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-timeout",
  "--conditions",
  "-C",
  "--unhandled-rejections",
]);
const NODE_LOADER_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--test-reporter",
]);
const BUILTIN_TEST_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);
const PM_SAFE_BOOLEAN_FLAGS = new Set([
  "-s",
  "--silent",
  "-q",
  "--quiet",
  "--frozen-lockfile",
  "--ignore-scripts",
  "--ignore-pnpmfile",
]);
const SYSTEM_BIN_PREFIXES = ["/usr/bin/", "/usr/local/bin/", "/bin/", "/opt/homebrew/bin/"];

function recordDiscoveredToken(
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
  const normalizedToken = posix.normalize(rawToken);
  if (rawToken.includes("*")) {
    const isSafeTestGlob =
      TEST_OR_SPEC_PATTERN.test(normalizedToken) &&
      !path.isAbsolute(normalizedToken) &&
      !normalizedToken.startsWith("../") &&
      !normalizedToken.includes("/../");
    if (!isSafeTestGlob) {
      context.problems.push(`${label} uses unsupported wildcard script token "${rawToken}"`);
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
    .relative(context.canonicalRoot, path.resolve(workingDirectory, normalizedToken))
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

function validateLoaderOperand(
  flagName: string,
  value: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (
    !value ||
    value.includes("$") ||
    URL_SCHEME_PATTERN.test(value) ||
    value.split(/[\\/]/).includes("..")
  ) {
    context.problems.push(`${label} uses disallowed module loader target "${value}"`);
    return;
  }
  if (flagName === "--test-reporter" && BUILTIN_TEST_REPORTERS.has(value)) return;
  if (value.startsWith("node:")) {
    if (!isBuiltin(value)) {
      context.problems.push(`${label} uses unknown node builtin loader "${value}"`);
    }
    return;
  }
  const isPathLike =
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("/") ||
    value.includes("\\") ||
    (!value.startsWith("@") && SCRIPT_TOKEN_PATTERN.test(value));
  if (isPathLike) {
    recordDiscoveredToken(value, label, workingDirectory, context, true);
    return;
  }
  const packageName = extractBarePackageName(value);
  if (!packageName || !context.allowedBareImports?.has(packageName)) {
    context.problems.push(`${label} uses disallowed bare preload module "${value}"`);
  }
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
    if (!Object.hasOwn(context.rootScripts, hookName)) continue;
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
  if (context.visitedScripts.has(scriptName)) return;
  context.visitedScripts.add(scriptName);
  collectCommandEntrypoints(body, `package.json script "${scriptName}"`, scriptDirectory, context);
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
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      const target = args[index + 1];
      if (!target || target === "-") {
        context.problems.push(`${label} uses disallowed node script target "${target ?? ""}"`);
      } else {
        recordDiscoveredToken(target, label, workingDirectory, context, true);
      }
      return;
    }
    if (!arg.startsWith("-")) {
      recordDiscoveredToken(arg, label, workingDirectory, context, true);
      return;
    }
    if (arg === "-") {
      context.problems.push(`${label} uses disallowed stdin script evaluation`);
      return;
    }
    if (arg === "--run" || arg.startsWith("--run=")) {
      expandPackageScript(
        arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length),
        label,
        context,
      );
      return;
    }
    if (NODE_BOOLEAN_FLAGS.has(arg)) continue;
    if (arg.startsWith("--max-old-space-size=")) {
      if (!arg.slice("--max-old-space-size=".length)) {
        context.problems.push(`${label} uses disallowed node flag "${arg}"`);
      }
      continue;
    }
    if (arg.startsWith("-r") && arg.length > 2) {
      validateLoaderOperand("-r", arg.slice(2), label, workingDirectory, context);
      continue;
    }
    const equalIndex = arg.indexOf("=");
    const flagName = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
    if (NODE_LOADER_FLAGS.has(flagName)) {
      const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
      if (equalIndex === -1) index += 1;
      validateLoaderOperand(flagName, value, label, workingDirectory, context);
      continue;
    }
    if (NODE_VALUE_FLAGS.has(flagName)) {
      const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
      if (equalIndex === -1) index += 1;
      if (!value) context.problems.push(`${label} node flag "${flagName}" requires an operand`);
      continue;
    }
    context.problems.push(`${label} uses disallowed node flag "${arg}"`);
    return;
  }
  context.problems.push(`${label} node invocation requires a script target`);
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
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
      return;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
    if (!SHELL_FLAG_TOKEN_PATTERN.test(arg)) {
      context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
      return;
    }
    const flags = arg.slice(1);
    for (let pos = 0; pos < flags.length; pos += 1) {
      const flag = flags[pos]!;
      if (flag === "o" || flag === "O") {
        const optionName = args[index + 1];
        if (
          pos !== flags.length - 1 ||
          !optionName ||
          !SHELL_OPTION_NAME_PATTERN.test(optionName)
        ) {
          context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
          return;
        }
        index += 1;
      } else if (!SHELL_BOOLEAN_CHARS.has(flag)) {
        context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
        return;
      }
    }
    index += 1;
  }
  const target = args[index];
  if (!target) {
    context.problems.push(`${label} shell invocation requires a script target`);
    return;
  }
  recordDiscoveredToken(target, label, workingDirectory, context);
  if (posix.basename(target).toLowerCase() === "pnpm.sh" && args.length > index + 1) {
    inspectPackageManagerInvocation(
      "pnpm",
      args.slice(index + 1),
      segment,
      label,
      workingDirectory,
      context,
    );
  } else if (args[index + 1] === "run" || args[index + 1] === "run-script") {
    const scriptIndex = args[index + 2] === "--if-present" ? index + 3 : index + 2;
    expandPackageScript(args[scriptIndex] ?? "", label, context);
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
      expandPackageScript(
        arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length),
        label,
        context,
      );
      return;
    }
    if (
      PM_SAFE_BOOLEAN_FLAGS.has(arg) ||
      (manager === "pnpm" && (arg === "-w" || arg === "--workspace-root")) ||
      (arg.startsWith("--loglevel=") && arg.length > "--loglevel=".length)
    ) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      context.problems.push(`${label} uses disallowed package manager flag "${arg}"`);
      return;
    }
    break;
  }
  const subcommand = args[index];
  if (!subcommand) {
    context.problems.push(`${label} package manager invocation requires a subcommand`);
    return;
  }
  if (subcommand === "install" || subcommand === "i" || subcommand === "ci") return;
  if (subcommand === "run" || subcommand === "run-script") {
    const scriptIndex = args[index + 1] === "--if-present" ? index + 2 : index + 1;
    expandPackageScript(args[scriptIndex] ?? "", label, context);
    return;
  }
  if (
    subcommand === "test" ||
    subcommand === "t" ||
    subcommand === "start" ||
    subcommand === "stop" ||
    subcommand === "restart"
  ) {
    const canonical = subcommand === "t" ? "test" : subcommand;
    if (Object.hasOwn(context.rootScripts, canonical)) {
      expandPackageScript(canonical, label, context);
    }
    return;
  }
  if (subcommand === "exec") {
    const rest = args[index + 1] === "--" ? args.slice(index + 2) : args.slice(index + 1);
    const first = rest[0];
    if (!first || first.startsWith("-")) {
      context.problems.push(`${label} uses disallowed package manager exec invocation`);
      return;
    }
    inspectCommandWords(rest, segment, label, workingDirectory, context);
    return;
  }
  if (manager === "pnpm" && Object.hasOwn(context.rootScripts, subcommand)) {
    expandPackageScript(subcommand, label, context);
    return;
  }
  context.problems.push(`${label} uses disallowed package manager subcommand "${subcommand}"`);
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
