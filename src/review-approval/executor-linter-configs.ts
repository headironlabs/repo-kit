import path from "node:path";
import {
  collectTargetDirectories,
  entryExistsNoFollow,
  isPlainRecord,
  parseStrictYamlObject,
  stripUtf8Bom,
  validateMarkdownlintConfigDiscovery,
} from "./executor-markdownlint-config.ts";
import {
  readRegularTextNoFollow,
  verifyFrozenReference,
  type CommandValidationState,
} from "./executor-node-commands.ts";
import { isFrozenExecutorPath, parseStrictJsonObject } from "./executor-policy.ts";
import {
  extractBarePackageName,
  isInsideCanonicalRoot,
  resolveAllLocalCandidates,
  toPosixRelative,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
} from "./executor-resolver.ts";
import type { ShellToken } from "./executor-shell.ts";
import { SOURCE_FILE_PATTERN } from "./executor-validator.ts";

export { validateMarkdownlintConfigDiscovery };

const PRETTIER_CONFIG_FILES = [
  "package.json",
  "package.yaml",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.json5",
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  ".prettierrc.ts",
  ".prettierrc.cts",
  ".prettierrc.mts",
  ".prettierrc.toml",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "prettier.config.ts",
  "prettier.config.cts",
  "prettier.config.mts",
] as const;
const UNSUPPORTED_PRETTIER_FILES = new Set([".prettierrc.json5", ".prettierrc.toml"]);
const UNSAFE_PLUGIN_PATTERN = /[\x00-\x1f\x7f\\?#%]/;
const PRETTIER_VALUE_FLAGS = new Set(
  "--arrow-parens,--embedded-language-formatting,--end-of-line,--experimental-operator-position,--html-whitespace-sensitivity,--object-wrap,--parser,--print-width,--prose-wrap,--quote-props,--tab-width,--trailing-comma,--config,--config-precedence,--find-config-path,--ignore-path,--plugin,--cursor-offset,--range-end,--range-start,--cache-location,--cache-strategy,--file-info,-h,--help,--log-level,--loglevel,--stdin-filepath".split(
    ",",
  ),
);
const LOCAL_SHADOW_EXTENSIONS = [
  "",
  ".js",
  ".cjs",
  ".mjs",
  ".ts",
  ".cts",
  ".mts",
  ".json",
] as const;

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

function hasLocalShadowForBareSpecifier(
  specifier: string,
  searchDirectories: readonly string[],
): boolean {
  for (const directory of searchDirectories) {
    for (const extension of LOCAL_SHADOW_EXTENSIONS) {
      if (entryExistsNoFollow(path.resolve(directory, `${specifier}${extension}`)) !== false) {
        return true;
      }
    }
  }
  return false;
}

function validatePrettierPluginSpecifier(
  state: CommandValidationState,
  workingDirectory: string,
  configFullPath: string,
  configRelativePath: string,
  specifier: unknown,
  label: string,
): void {
  if (
    typeof specifier !== "string" ||
    !specifier.trim() ||
    specifier !== specifier.trim() ||
    specifier.startsWith("file://") ||
    path.isAbsolute(specifier) ||
    UNSAFE_PLUGIN_PATTERN.test(specifier)
  ) {
    return addProblem(state.problems, label, "contains invalid Prettier plugin specifier");
  }
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const { existing, unresolvedPackageMain } = resolveAllLocalCandidates(
      state.canonicalRoot,
      configFullPath,
      configRelativePath,
      specifier,
      state.config,
      state.problems,
    );
    if (existing.length === 0) {
      return addProblem(state.problems, label, `has unresolved local plugin "${specifier}"`);
    }
    for (const candidate of existing) {
      if (!isInsideCanonicalRoot(state.canonicalRoot, candidate)) {
        addProblem(state.problems, label, `plugin "${specifier}" escapes repository root`);
      } else {
        verifyFrozenReference(
          state,
          state.canonicalRoot,
          toPosixRelative(state.canonicalRoot, candidate),
          label,
          "node-file",
        );
      }
    }
    if (unresolvedPackageMain) {
      addProblem(state.problems, label, `has unresolved local plugin "${specifier}"`);
    }
    return;
  }
  const packageName = extractBarePackageName(specifier);
  if (packageName === null || !state.allowedBareImports.has(packageName)) {
    return addProblem(
      state.problems,
      label,
      `references unallowlisted Prettier plugin "${packageName ?? specifier}"`,
    );
  }
  const shadowDirectories = [...new Set([workingDirectory, path.dirname(configFullPath)])];
  if (hasLocalShadowForBareSpecifier(specifier, shadowDirectories)) {
    addProblem(
      state.problems,
      label,
      `local path shadows allowlisted bare Prettier plugin "${specifier}"`,
    );
  }
}

function validatePrettierPluginList(
  state: CommandValidationState,
  workingDirectory: string,
  configFullPath: string,
  configRelativePath: string,
  plugins: unknown,
  label: string,
  fieldLabel: string,
): void {
  if (plugins === undefined) return;
  if (!Array.isArray(plugins)) {
    return addProblem(state.problems, label, `${fieldLabel} must be an array`);
  }
  for (const plugin of plugins) {
    validatePrettierPluginSpecifier(
      state,
      workingDirectory,
      configFullPath,
      configRelativePath,
      plugin,
      label,
    );
  }
}

function validatePrettierConfigValue(
  state: CommandValidationState,
  workingDirectory: string,
  configFullPath: string,
  configRelativePath: string,
  value: unknown,
  label: string,
): void {
  if (typeof value === "string") {
    return validatePrettierPluginSpecifier(
      state,
      workingDirectory,
      configFullPath,
      configRelativePath,
      value,
      label,
    );
  }
  if (!isPlainRecord(value)) {
    return addProblem(state.problems, label, "must be a config object or package specifier");
  }
  validatePrettierPluginList(
    state,
    workingDirectory,
    configFullPath,
    configRelativePath,
    value.plugins,
    label,
    'Prettier "plugins"',
  );
  if (Object.hasOwn(value, "overrides") && value.overrides !== undefined) {
    if (!Array.isArray(value.overrides)) {
      return addProblem(state.problems, label, 'Prettier "overrides" must be an array');
    }
    for (const entry of value.overrides) {
      if (isPlainRecord(entry) && isPlainRecord(entry.options)) {
        validatePrettierPluginList(
          state,
          workingDirectory,
          configFullPath,
          configRelativePath,
          entry.options.plugins,
          label,
          'Prettier override "plugins"',
        );
      }
    }
  }
}

function hasPrettierNoConfigFlag(tokens: readonly ShellToken[]): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.value === "--") return false;
    if (token.value === "--no-config" && !token.hadDynamicExpansion) return true;
    if (
      token.value.startsWith("-") &&
      !token.value.includes("=") &&
      PRETTIER_VALUE_FLAGS.has(token.value)
    ) {
      index += 1;
    }
  }
  return false;
}

function validatePrettierRootManifest(
  candidatePath: string,
  relativePath: string,
  workingDirectory: string,
  state: CommandValidationState,
  label: string,
): void {
  if (entryExistsNoFollow(candidatePath) === false) return;
  const verified = verifyCanonicalRegularFile(
    state.canonicalRoot,
    state.canonicalRoot,
    relativePath,
    label,
    state.problems,
  );
  if (!verified) return;
  const rawContent = readRegularTextNoFollow(verified);
  const parsed = parseStrictJsonObject(
    relativePath,
    rawContent === null ? null : stripUtf8Bom(rawContent),
  );
  if (typeof parsed === "string") {
    return addProblem(state.problems, label, `cannot validate root package.json: ${parsed}`);
  }
  if (!Object.hasOwn(parsed, "prettier") || parsed.prettier === undefined) return;
  const rootLocked =
    isFrozenExecutorPath(relativePath, state.config) || state.config.mode === "directory-lock";
  if (!rootLocked) {
    addProblem(
      state.problems,
      label,
      'uses Prettier config in unlocked root "package.json" without "--no-config"',
    );
  }
  validatePrettierConfigValue(
    state,
    workingDirectory,
    verified,
    relativePath,
    parsed.prettier,
    label,
  );
}

export function validatePrettierConfigDiscovery(
  tokens: readonly ShellToken[],
  workingDirectory: string,
  state: CommandValidationState,
  label: string,
): void {
  if (hasPrettierNoConfigFlag(tokens)) return;
  const directories = collectTargetDirectories(
    tokens,
    workingDirectory,
    PRETTIER_VALUE_FLAGS,
    "prettier",
    state,
    label,
  );
  for (const directory of directories) {
    for (const filename of PRETTIER_CONFIG_FILES) {
      const candidatePath = path.join(directory, filename);
      const relativePath = toPosixRelative(state.canonicalRoot, candidatePath);
      if (relativePath === "package.json") {
        validatePrettierRootManifest(candidatePath, relativePath, workingDirectory, state, label);
        continue;
      }
      if (!isFrozenExecutorPath(relativePath, state.config)) {
        addProblem(
          state.problems,
          label,
          `implicit Prettier config path "${relativePath}" is not frozen; pass "--no-config"`,
        );
        continue;
      }
      if (entryExistsNoFollow(candidatePath) === false) continue;
      const verified = verifyCanonicalFrozenFile(
        state.canonicalRoot,
        state.canonicalRoot,
        relativePath,
        label,
        state.config,
        state.problems,
      );
      if (!verified) continue;
      if (UNSUPPORTED_PRETTIER_FILES.has(filename)) {
        addProblem(state.problems, label, `uses unsupported Prettier config "${relativePath}"`);
      } else if (SOURCE_FILE_PATTERN.test(verified)) {
        state.explicitEntrypoints.add(relativePath);
      } else {
        const rawContent = readRegularTextNoFollow(verified);
        if (rawContent === null) {
          addProblem(state.problems, label, `cannot read Prettier config "${relativePath}"`);
          continue;
        }
        const content = stripUtf8Bom(rawContent);
        const isJsonFile =
          filename === "package.json" ||
          filename === ".prettierrc.json" ||
          (filename === ".prettierrc" && content.trimStart().startsWith("{"));
        const parsed = isJsonFile
          ? parseStrictJsonObject(relativePath, content)
          : parseStrictYamlObject(relativePath, content);
        if (typeof parsed === "string") {
          addProblem(state.problems, label, `invalid Prettier config: ${parsed}`);
        } else if (filename === "package.json" || filename === "package.yaml") {
          if (Object.hasOwn(parsed, "prettier") && parsed.prettier !== undefined) {
            validatePrettierConfigValue(
              state,
              workingDirectory,
              verified,
              relativePath,
              parsed.prettier,
              label,
            );
          }
        } else {
          validatePrettierConfigValue(
            state,
            workingDirectory,
            verified,
            relativePath,
            parsed,
            label,
          );
        }
      }
    }
  }
}
