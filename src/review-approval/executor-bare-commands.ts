import { lstatSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import type { CommandEntrypointContext } from "./executor-command-words.ts";
import { findDisallowedStaticLinterConfig } from "./executor-config-plugins.ts";
import { isInsideCanonicalRoot } from "./executor-resolver.ts";
import {
  SOURCE_FILE_PATTERN,
  hasNodeShebang,
  readFirstHeaderLine,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";

const PURE_INERT_COMMANDS = new Set(
  "true,false,:,pwd,echo,test,[,cat,head,tail,wc,uniq,tr,cut,uname,date,shasum,sha256sum".split(
    ",",
  ),
);
const SAFE_RM_FLAGS = new Set(["-f", "-r", "-R", "-rf", "-fr", "--force", "--recursive", "--"]);
const GLOB_META_PATTERN = /[*?[]/;
const DYNAMIC_PRETTIER_CONFIGS = [
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  ".prettierrc.ts",
  ".prettierrc.cts",
  ".prettierrc.mts",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "prettier.config.ts",
  "prettier.config.cts",
  "prettier.config.mts",
] as const;
const DYNAMIC_MARKDOWNLINT_CONFIGS = [".markdownlint-cli2.cjs", ".markdownlint-cli2.mjs"] as const;
const TSC_INFO_FLAGS = new Set(["-v", "--version", "-h", "--help"]);
const TSC_NO_VALUE_FLAGS = new Set([
  "--noEmit",
  "--strict",
  "--skipLibCheck",
  "--isolatedModules",
  "--verbatimModuleSyntax",
  "--allowImportingTsExtensions",
  "--rewriteRelativeImportExtensions",
  "--erasableSyntaxOnly",
  "--noUncheckedIndexedAccess",
  "--exactOptionalPropertyTypes",
  "--noImplicitOverride",
  "--noUnusedLocals",
  "--noUnusedParameters",
  "--noFallthroughCasesInSwitch",
  "--declaration",
  "-d",
  "--emitDeclarationOnly",
  "--sourceMap",
  "--inlineSourceMap",
  "--esModuleInterop",
  "--allowSyntheticDefaultImports",
  "--forceConsistentCasingInFileNames",
  "--resolveJsonModule",
  "--checkJs",
  "--allowJs",
  "--noEmitOnError",
  "--listFiles",
  "--listEmittedFiles",
  "--composite",
  "--incremental",
  "--stripInternal",
  "--removeComments",
]);
const POSIX_SHELL_SHEBANG_PATTERN = /^#!\s*\/(?:usr\/)?bin\/(?:env\s+)?(?:ba|z|da)?sh(?:\s|$)/;

function hasPathEntry(candidatePath: string, canonicalRoot: string): boolean | "error" {
  if (!isInsideCanonicalRoot(canonicalRoot, candidatePath)) return "error";
  try {
    lstatSync(candidatePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return "error";
  }
}

function hasSymlinkAlongPath(canonicalRoot: string, targetPath: string): boolean | "error" {
  const relative = path.relative(canonicalRoot, targetPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return "error";
  let cursor = canonicalRoot;
  for (const segment of relative.split(path.sep)) {
    cursor = path.join(cursor, segment);
    try {
      const metadata = lstatSync(cursor);
      if (metadata.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return "error";
    }
  }
  return false;
}

function isFrozenRemovalTarget(
  relativeTarget: string,
  config: ExecutorFreezeConfig | undefined,
): boolean {
  if (!relativeTarget || relativeTarget === "package.json") return true;
  if (!config) return false;
  const targetPrefix = `${relativeTarget}/`;
  const exactPaths = [...config.exactFiles, ...(config.frozenWorkspaceManifests ?? [])];
  if (exactPaths.some((exact) => exact === relativeTarget || exact.startsWith(targetPrefix))) {
    return true;
  }
  if (
    config.protectedRootExact?.includes(relativeTarget) ||
    config.protectedRootPrefixes?.some((prefix) => relativeTarget.startsWith(prefix))
  ) {
    return true;
  }
  return config.prefixes.some((rawPrefix) => {
    const prefix = rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
    const directory = prefix.slice(0, -1);
    return (
      relativeTarget === directory ||
      relativeTarget.startsWith(prefix) ||
      directory.startsWith(targetPrefix)
    );
  });
}

function validateRmCommand(
  args: readonly string[],
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  let parsingFlags = true;
  const targets: string[] = [];
  for (const arg of args) {
    if (parsingFlags && arg.startsWith("-")) {
      if (!SAFE_RM_FLAGS.has(arg)) {
        context.problems.push(`${label} uses disallowed rm flag "${arg}"`);
        return;
      }
      if (arg === "--") parsingFlags = false;
      continue;
    }
    targets.push(arg);
  }
  if (targets.length === 0) {
    context.problems.push(`${label} rm invocation requires at least one target`);
    return;
  }
  for (const target of targets) {
    if (
      !target ||
      target.includes("$") ||
      target.startsWith("~") ||
      GLOB_META_PATTERN.test(target) ||
      target.split(/[\\/]/).includes("..")
    ) {
      context.problems.push(`${label} uses disallowed rm target "${target}"`);
      return;
    }
    const resolvedTarget = path.resolve(workingDirectory, target);
    if (!isInsideCanonicalRoot(context.canonicalRoot, resolvedTarget)) {
      context.problems.push(`${label} rm target escapes repository root: "${target}"`);
      return;
    }
    const symlinkCheck = hasSymlinkAlongPath(context.canonicalRoot, resolvedTarget);
    if (symlinkCheck !== false) {
      context.problems.push(`${label} rm target traverses symlink or unreadable path: "${target}"`);
      return;
    }
    const relativeTarget = path
      .relative(context.canonicalRoot, resolvedTarget)
      .split(path.sep)
      .join("/");
    if (isFrozenRemovalTarget(relativeTarget, context.freezeConfig)) {
      context.problems.push(`${label} rm target touches frozen path: "${relativeTarget || "."}"`);
      return;
    }
  }
}

function hasDynamicConfigInAncestors(
  workingDirectory: string,
  canonicalRoot: string,
  fileNames: readonly string[],
): string | null {
  let cursor = workingDirectory;
  while (isInsideCanonicalRoot(canonicalRoot, cursor)) {
    for (const fileName of fileNames) {
      const check = hasPathEntry(path.join(cursor, fileName), canonicalRoot);
      if (check === true) return fileName;
      if (check === "error") return `${fileName} (unreadable)`;
    }
    if (cursor === canonicalRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function validateTypeScriptCompiler(
  args: readonly string[],
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (args.length === 1 && TSC_INFO_FLAGS.has(args[0]!)) return;
  let projectPath: string | null = null;
  let hasExplicitSourceFile = false;
  let parsingFlags = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.includes("$") || arg.startsWith("@")) {
      context.problems.push(`${label} uses disallowed tsc argument "${arg}"`);
      return;
    }
    if (parsingFlags && arg === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags) {
      if (
        arg === "-b" ||
        arg === "--build" ||
        arg.startsWith("--build=") ||
        arg === "--init" ||
        arg.startsWith("--init=")
      ) {
        context.problems.push(`${label} uses disallowed tsc flag "${arg}"`);
        return;
      }
      if (arg === "-p" || arg === "--project") {
        const operand = args[index + 1];
        if (!operand || projectPath !== null) {
          context.problems.push(`${label} uses invalid tsc project flag "${arg}"`);
          return;
        }
        projectPath = operand;
        index += 1;
        continue;
      }
      if (arg.startsWith("--project=")) {
        const operand = arg.slice("--project=".length);
        if (!operand || projectPath !== null) {
          context.problems.push(`${label} uses invalid tsc project flag "${arg}"`);
          return;
        }
        projectPath = operand;
        continue;
      }
      if (arg.startsWith("-p") && arg.length > 2) {
        if (projectPath !== null) {
          context.problems.push(`${label} uses duplicate tsc project flag "${arg}"`);
          return;
        }
        projectPath = arg.slice(2);
        continue;
      }
    }
    if (!parsingFlags || !arg.startsWith("-")) {
      const previousArg = index > 0 ? args[index - 1] : undefined;
      if (
        SOURCE_FILE_PATTERN.test(arg) &&
        (!parsingFlags ||
          previousArg === undefined ||
          !previousArg.startsWith("-") ||
          TSC_NO_VALUE_FLAGS.has(previousArg))
      ) {
        hasExplicitSourceFile = true;
      }
    }
  }
  if (projectPath === null && hasExplicitSourceFile) return;
  let resolvedConfig = path.resolve(workingDirectory, projectPath ?? "tsconfig.json");
  if (!isInsideCanonicalRoot(context.canonicalRoot, resolvedConfig)) {
    context.problems.push(`${label} tsc project escapes repository root`);
    return;
  }
  if (projectPath !== null) {
    if (
      resolvedConfig !== context.canonicalRoot &&
      hasSymlinkAlongPath(context.canonicalRoot, resolvedConfig) !== false
    ) {
      context.problems.push(
        `${label} tsc project traverses symlink or unreadable path: "${projectPath}"`,
      );
      return;
    }
    try {
      const projectMetadata = lstatSync(resolvedConfig);
      if (projectMetadata.isDirectory()) {
        resolvedConfig = path.join(resolvedConfig, "tsconfig.json");
        if (!isInsideCanonicalRoot(context.canonicalRoot, resolvedConfig)) {
          context.problems.push(`${label} tsc project escapes repository root`);
          return;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        context.problems.push(
          `${label} tsc project "${projectPath}" cannot be inspected: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
    }
  }
  const relativeConfig = path
    .relative(context.canonicalRoot, resolvedConfig)
    .split(path.sep)
    .join("/");
  verifyCanonicalFrozenFile(
    context.canonicalRoot,
    context.canonicalRoot,
    relativeConfig,
    `${label} tsc project "${relativeConfig}"`,
    context.freezeConfig!,
    context.problems,
  );
}

function validateConfigTool(
  commandBase: string,
  args: readonly string[],
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  const freezeConfig = context.freezeConfig;
  if (
    !freezeConfig ||
    freezeConfig.mode !== "directory-lock" ||
    Boolean(freezeConfig.allowedSubdirectoryRoots?.length)
  ) {
    context.problems.push(`${label} uses disallowed "${commandBase}" outside full directory-lock`);
    return;
  }
  if (commandBase === "tsc") {
    validateTypeScriptCompiler(args, label, workingDirectory, context);
    return;
  }
  if (args.some((arg) => arg.includes("$"))) {
    context.problems.push(`${label} uses dynamic argument in "${commandBase}"`);
    return;
  }
  if (commandBase === "prettier") {
    if (
      args.some((arg) => {
        const lowered = arg.toLowerCase();
        return lowered.startsWith("--plugin") || lowered.startsWith("--config");
      })
    ) {
      context.problems.push(`${label} uses disallowed prettier config or plugin flag`);
      return;
    }
    if (!args.includes("--no-config")) {
      const dynamicConfig = hasDynamicConfigInAncestors(
        workingDirectory,
        context.canonicalRoot,
        DYNAMIC_PRETTIER_CONFIGS,
      );
      if (dynamicConfig) {
        context.problems.push(`${label} found dynamic prettier config "${dynamicConfig}"`);
        return;
      }
      const staticViolation = findDisallowedStaticLinterConfig(
        "prettier",
        workingDirectory,
        context.canonicalRoot,
      );
      if (staticViolation) {
        context.problems.push(`${label} found disallowed prettier config: ${staticViolation}`);
      }
    }
    return;
  }
  if (args.some((arg) => arg.toLowerCase().startsWith("--config"))) {
    context.problems.push(`${label} uses disallowed markdownlint-cli2 config flag`);
    return;
  }
  const dynamicConfig = hasDynamicConfigInAncestors(
    workingDirectory,
    context.canonicalRoot,
    DYNAMIC_MARKDOWNLINT_CONFIGS,
  );
  if (dynamicConfig) {
    context.problems.push(`${label} found dynamic markdownlint-cli2 config "${dynamicConfig}"`);
    return;
  }
  const staticViolation = findDisallowedStaticLinterConfig(
    "markdownlint-cli2",
    workingDirectory,
    context.canonicalRoot,
  );
  if (staticViolation) {
    context.problems.push(`${label} found disallowed markdownlint-cli2 config: ${staticViolation}`);
  }
}

function hasAllowedExecutableFile(
  commandName: string,
  workingDirectory: string,
  canonicalRoot: string,
): boolean {
  const resolved = path.resolve(workingDirectory, commandName);
  if (!isInsideCanonicalRoot(canonicalRoot, resolved)) return false;
  if (SOURCE_FILE_PATTERN.test(resolved) || /\.sh$/i.test(resolved)) return true;
  if (hasNodeShebang(resolved)) return true;
  const firstLine = readFirstHeaderLine(resolved);
  return firstLine !== "" && POSIX_SHELL_SHEBANG_PATTERN.test(firstLine);
}

export function validateBareCommand(
  commandName: string,
  commandBase: string,
  args: readonly string[],
  isLocalExecutable: boolean,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
): void {
  if (isLocalExecutable) {
    if (!hasAllowedExecutableFile(commandName, workingDirectory, context.canonicalRoot)) {
      context.problems.push(`${label} uses disallowed local executable "${commandName}"`);
    }
    return;
  }
  if (PURE_INERT_COMMANDS.has(commandBase)) {
    if (commandBase === "[" && args.at(-1) !== "]") {
      context.problems.push(`${label} has unclosed "[" test command`);
    }
    return;
  }
  if (commandBase === "printf") {
    let formatIndex = 0;
    while (formatIndex < args.length) {
      const arg = args[formatIndex]!;
      if (arg === "--") {
        formatIndex += 1;
        break;
      }
      if (/^-[A-Za-z]*v/.test(arg)) {
        context.problems.push(`${label} uses disallowed printf flag "${arg}"`);
        return;
      }
      if (!arg.startsWith("-")) break;
      formatIndex += 1;
    }
    if (args[formatIndex]?.includes("$")) {
      context.problems.push(`${label} uses dynamic printf format string`);
    }
    return;
  }
  if (commandBase === "rm") {
    validateRmCommand(args, label, workingDirectory, context);
    return;
  }
  if (commandBase === "tsc" || commandBase === "prettier" || commandBase === "markdownlint-cli2") {
    validateConfigTool(commandBase, args, label, workingDirectory, context);
    return;
  }
  context.problems.push(`${label} uses disallowed command "${commandBase}"`);
}
