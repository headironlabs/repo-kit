import { posix } from "node:path";
import {
  ENV_ASSIGNMENT_PATTERN,
  EXPORT_DECLARATION_COMMANDS,
  FALLBACK_URL_SCHEME_PATTERN,
  GLOB_META_PATTERN,
  SCRIPT_TOKEN_PATTERN,
  checkInlineEnvAssignment,
  isCleanSystemBinary,
  isFrozenTestWorkingDirectory,
  recordDiscoveredToken,
  splitCommandSegments,
  unwrapCommandWords,
  type CommandEntrypointContext,
  type ParsedCommandSegment,
} from "./executor-command-words.ts";
import { validateBareCommand } from "./executor-bare-commands.ts";
import { REPO_ROOT_ACTION_PREFIX } from "./executor-workflow-expressions.ts";
import { resolveLocalPreloadToken, validateLoaderOperand } from "./executor-preload-target.ts";

export type { CommandEntrypointContext };

const NODE_EXECUTABLES = new Set(["node", "tsx"]);
const SHELL_EXECUTABLES = new Set(["bash", "sh", "zsh", "dash"]);
const PACKAGE_MANAGERS = new Set(["pnpm", "npm"]);
const SHELL_FLAG_TOKEN_PATTERN = /^[+-][A-Za-z]+$/;
const SHELL_OPTION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const SHELL_BOOLEAN_CHARS = new Set(["e", "u", "x", "f", "C", "v", "n"]);
const NODE_INFO_FLAGS = new Set(["-v", "--version", "-h", "--help"]);
const NODE_BOOLEAN_FLAGS = new Set(
  "--test,--no-warnings,--preserve-symlinks,--preserve-symlinks-main,--enable-source-maps,--experimental-strip-types,--experimental-transform-types,--no-deprecation,--trace-warnings,--trace-uncaught,--check,-c".split(
    ",",
  ),
);
const NODE_VALUE_FLAGS = new Set(
  "--test-concurrency,--test-name-pattern,--test-skip-pattern,--test-timeout,--conditions,-C,--unhandled-rejections".split(
    ",",
  ),
);
const NODE_LOADER_FLAGS = new Set(
  "-r,--require,--import,--loader,--experimental-loader,--test-reporter".split(","),
);
const PM_SAFE_BOOLEAN_FLAGS = new Set(
  "-s,--silent,-q,--quiet,--frozen-lockfile,--ignore-scripts,--ignore-pnpmfile".split(","),
);
const PM_SAFE_INSTALL_FLAGS = new Set([
  "--frozen-lockfile",
  "--ignore-scripts",
  "--ignore-pnpmfile",
  "--offline",
  "--prefer-offline",
  "--no-progress",
  "--silent",
  "-s",
  "--quiet",
  "-q",
]);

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
    const hookVisitKey = `${scriptDirectory}\0${hookName}`;
    if (!context.visitedScripts.has(hookVisitKey)) {
      context.visitedScripts.add(hookVisitKey);
      collectCommandEntrypoints(
        context.rootScripts[hookName]!,
        `package.json script "${hookName}"`,
        scriptDirectory,
        context,
      );
    }
  }
  const visitKey = `${scriptDirectory}\0${scriptName}`;
  if (context.visitedScripts.has(visitKey)) return;
  context.visitedScripts.add(visitKey);
  collectCommandEntrypoints(body, `package.json script "${scriptName}"`, scriptDirectory, context);
}

function recordNodeEntrypoint(
  target: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (GLOB_META_PATTERN.test(target)) {
    recordDiscoveredToken(target, label, workingDirectory, context, true);
    return;
  }
  const resolved = resolveLocalPreloadToken(target, workingDirectory, context.canonicalRoot);
  if (!resolved.ok) {
    context.problems.push(
      `${label} uses disallowed node script target "${target}" (${resolved.reason})`,
    );
    return;
  }
  const baseDirectory = resolved.fromRoot ? context.canonicalRoot : workingDirectory;
  recordDiscoveredToken(resolved.token, label, baseDirectory, context, true);
}

function inspectNodeInvocation(
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
  consumedIndices: Set<number>,
): void {
  if (args.length === 1 && NODE_INFO_FLAGS.has(args[0]!)) {
    consumedIndices.add(0);
    return;
  }
  let inTestMode = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      consumedIndices.add(index);
      const target = args[index + 1];
      if (!target || target === "-") {
        context.problems.push(`${label} uses disallowed node script target "${target ?? ""}"`);
      } else {
        consumedIndices.add(index + 1);
        recordNodeEntrypoint(target, label, workingDirectory, context);
      }
      return;
    }
    if (!arg.startsWith("-")) {
      consumedIndices.add(index);
      recordNodeEntrypoint(arg, label, workingDirectory, context);
      return;
    }
    if (arg === "-") {
      consumedIndices.add(index);
      context.problems.push(`${label} uses disallowed stdin script evaluation`);
      return;
    }
    if (arg === "--run" || arg.startsWith("--run=")) {
      consumedIndices.add(index);
      if (arg === "--run") consumedIndices.add(index + 1);
      expandPackageScript(
        arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length),
        label,
        context,
      );
      return;
    }
    if (NODE_BOOLEAN_FLAGS.has(arg)) {
      consumedIndices.add(index);
      if (arg === "--test") inTestMode = true;
      continue;
    }
    if (arg.startsWith("--max-old-space-size=")) {
      consumedIndices.add(index);
      if (!arg.slice("--max-old-space-size=".length)) {
        context.problems.push(`${label} uses disallowed node flag "${arg}"`);
      }
      continue;
    }
    if (arg.startsWith("-r") && arg.length > 2) {
      consumedIndices.add(index);
      validateLoaderOperand("-r", arg.slice(2), label, workingDirectory, context);
      continue;
    }
    const equalIndex = arg.indexOf("=");
    const flagName = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
    if (NODE_LOADER_FLAGS.has(flagName)) {
      consumedIndices.add(index);
      const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
      if (equalIndex === -1) {
        index += 1;
        consumedIndices.add(index);
      }
      validateLoaderOperand(flagName, value, label, workingDirectory, context);
      continue;
    }
    if (NODE_VALUE_FLAGS.has(flagName)) {
      consumedIndices.add(index);
      const value = equalIndex === -1 ? (args[index + 1] ?? "") : arg.slice(equalIndex + 1);
      if (equalIndex === -1) {
        index += 1;
        consumedIndices.add(index);
      }
      if (!value) context.problems.push(`${label} node flag "${flagName}" requires an operand`);
      continue;
    }
    consumedIndices.add(index);
    context.problems.push(`${label} uses disallowed node flag "${arg}"`);
    return;
  }
  if (inTestMode && isFrozenTestWorkingDirectory(workingDirectory, context)) return;
  context.problems.push(
    inTestMode
      ? `${label} runs Node test without targets in non-frozen directory`
      : segment.pipedIn || segment.hasStdinInput
        ? `${label} uses disallowed stdin script evaluation`
        : `${label} node invocation requires a script target`,
  );
}

function inspectShellInvocation(
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
  consumedIndices: Set<number>,
): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--") {
      consumedIndices.add(index);
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      consumedIndices.add(index);
      context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
      return false;
    }
    if (!arg.startsWith("-") && !arg.startsWith("+")) break;
    consumedIndices.add(index);
    if (!SHELL_FLAG_TOKEN_PATTERN.test(arg)) {
      context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
      return false;
    }
    const flags = arg.slice(1);
    for (let position = 0; position < flags.length; position += 1) {
      const flag = flags[position]!;
      if (flag === "o" || flag === "O") {
        const optionName = args[index + 1];
        if (
          position !== flags.length - 1 ||
          !optionName ||
          !SHELL_OPTION_NAME_PATTERN.test(optionName)
        ) {
          context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
          return false;
        }
        index += 1;
        consumedIndices.add(index);
      } else if (!SHELL_BOOLEAN_CHARS.has(flag)) {
        context.problems.push(`${label} uses disallowed shell flag "${arg}"`);
        return false;
      }
    }
    index += 1;
  }
  const target = args[index];
  if (!target || target === "-") {
    context.problems.push(
      target === "-" || segment.pipedIn || segment.hasStdinInput
        ? `${label} uses disallowed stdin shell evaluation`
        : `${label} shell invocation requires a script target`,
    );
    return false;
  }
  consumedIndices.add(index);
  recordDiscoveredToken(target, label, workingDirectory, context);
  if (posix.basename(target).toLowerCase() === "pnpm.sh" && args.length > index + 1) {
    const subConsumed = new Set<number>();
    const delegated = inspectPackageManagerInvocation(
      "pnpm",
      args.slice(index + 1),
      segment,
      label,
      workingDirectory,
      context,
      subConsumed,
    );
    for (const subIndex of subConsumed) consumedIndices.add(index + 1 + subIndex);
    return delegated;
  }
  return false;
}

function inspectPackageManagerInvocation(
  manager: string,
  args: readonly string[],
  segment: ParsedCommandSegment,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
  consumedIndices: Set<number>,
): boolean {
  let activeContext = context;
  let activeWorkingDirectory = workingDirectory;
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === "--run" || arg.startsWith("--run=")) {
      consumedIndices.add(index);
      if (arg === "--run") consumedIndices.add(index + 1);
      expandPackageScript(
        arg === "--run" ? (args[index + 1] ?? "") : arg.slice("--run=".length),
        label,
        activeContext,
      );
      return false;
    }
    if (manager === "pnpm" && (arg === "-w" || arg === "--workspace-root")) {
      consumedIndices.add(index);
      activeContext = context.rootContext ?? context;
      activeWorkingDirectory = context.canonicalRoot;
      index += 1;
      continue;
    }
    if (
      PM_SAFE_BOOLEAN_FLAGS.has(arg) ||
      (arg.startsWith("--loglevel=") && arg.length > "--loglevel=".length)
    ) {
      consumedIndices.add(index);
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      consumedIndices.add(index);
      context.problems.push(`${label} uses disallowed package manager flag "${arg}"`);
      return false;
    }
    break;
  }
  const subcommand = args[index];
  if (!subcommand) {
    context.problems.push(`${label} package manager invocation requires a subcommand`);
    return false;
  }
  if (subcommand === "install" || subcommand === "i" || subcommand === "ci") {
    consumedIndices.add(index);
    for (let installIndex = index + 1; installIndex < args.length; installIndex += 1) {
      const installArg = args[installIndex]!;
      consumedIndices.add(installIndex);
      const allowedFlag =
        PM_SAFE_INSTALL_FLAGS.has(installArg) ||
        (installArg.startsWith("--loglevel=") && installArg.length > "--loglevel=".length);
      if (!allowedFlag) {
        context.problems.push(`${label} uses disallowed ${subcommand} argument "${installArg}"`);
        return false;
      }
    }
    return false;
  }
  if (subcommand === "run" || subcommand === "run-script") {
    consumedIndices.add(index);
    const hasIfPresent = args[index + 1] === "--if-present";
    if (hasIfPresent) consumedIndices.add(index + 1);
    const scriptIndex = hasIfPresent ? index + 2 : index + 1;
    if (args[scriptIndex] !== undefined) consumedIndices.add(scriptIndex);
    expandPackageScript(args[scriptIndex] ?? "", label, activeContext);
    return false;
  }
  if (
    subcommand === "test" ||
    subcommand === "t" ||
    subcommand === "start" ||
    subcommand === "stop" ||
    subcommand === "restart"
  ) {
    consumedIndices.add(index);
    const canonical = subcommand === "t" ? "test" : subcommand;
    if (
      !Object.hasOwn(activeContext.rootScripts, canonical) ||
      typeof activeContext.rootScripts[canonical] !== "string"
    ) {
      context.problems.push(
        `${label} invokes "${subcommand}" without an explicit "${canonical}" script in package.json`,
      );
      return false;
    }
    expandPackageScript(canonical, label, activeContext);
    return false;
  }
  if (subcommand === "exec") {
    consumedIndices.add(index);
    const rest = args[index + 1] === "--" ? args.slice(index + 2) : args.slice(index + 1);
    const first = rest[0];
    if (!first || first.startsWith("-")) {
      context.problems.push(`${label} uses disallowed package manager exec invocation`);
      return true;
    }
    inspectCommandWords(rest, segment, label, activeWorkingDirectory, activeContext);
    return true;
  }
  if (manager === "pnpm" && Object.hasOwn(activeContext.rootScripts, subcommand)) {
    consumedIndices.add(index);
    expandPackageScript(subcommand, label, activeContext);
    return false;
  }
  context.problems.push(`${label} uses disallowed package manager subcommand "${subcommand}"`);
  return false;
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
  const commandName = words[0]!;
  const commandBase = posix.basename(commandName).toLowerCase();
  const args = words.slice(1);
  const isLocalExecutable =
    (commandName.includes("/") || commandName.includes("\\")) && !isCleanSystemBinary(commandName);
  if (isLocalExecutable) {
    recordDiscoveredToken(commandName, label, workingDirectory, context, true);
  }
  const consumedIndices = new Set<number>();
  let skipFallback = false;
  if (NODE_EXECUTABLES.has(commandBase)) {
    inspectNodeInvocation(args, segment, label, workingDirectory, context, consumedIndices);
  } else if (SHELL_EXECUTABLES.has(commandBase)) {
    skipFallback = inspectShellInvocation(
      args,
      segment,
      label,
      workingDirectory,
      context,
      consumedIndices,
    );
  } else if (PACKAGE_MANAGERS.has(commandBase)) {
    skipFallback = inspectPackageManagerInvocation(
      commandBase,
      args,
      segment,
      label,
      workingDirectory,
      context,
      consumedIndices,
    );
  } else if (EXPORT_DECLARATION_COMMANDS.has(commandBase)) {
    for (const arg of args) {
      if (ENV_ASSIGNMENT_PATTERN.test(arg)) checkInlineEnvAssignment(arg, label, context.problems);
    }
  } else {
    validateBareCommand(
      commandName,
      commandBase,
      args,
      isLocalExecutable,
      label,
      workingDirectory,
      context,
    );
  }
  if (skipFallback) return;
  for (let index = 0; index < args.length; index += 1) {
    if (consumedIndices.has(index)) continue;
    const token = args[index]!;
    if (FALLBACK_URL_SCHEME_PATTERN.test(token)) {
      context.problems.push(`${label} uses disallowed URL script target "${token}"`);
    } else if (
      SCRIPT_TOKEN_PATTERN.test(token) ||
      (token.startsWith(REPO_ROOT_ACTION_PREFIX) &&
        SCRIPT_TOKEN_PATTERN.test(token.slice(REPO_ROOT_ACTION_PREFIX.length)))
    ) {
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
