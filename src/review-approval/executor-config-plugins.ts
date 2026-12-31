import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import { parseStrictJsonObject } from "./executor-policy.ts";
import { isInsideCanonicalRoot } from "./executor-resolver.ts";
import { isPlainRecord, parseStrictYamlObject, stripUtf8Bom } from "./executor-yaml.ts";

const DYNAMIC_PRETTIER_CONFIGS = [
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  ".prettierrc.ts",
  ".prettierrc.cts",
  ".prettierrc.mts",
  ".prettierrc.toml",
  ".prettierrc.json5",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "prettier.config.ts",
  "prettier.config.cts",
  "prettier.config.mts",
] as const;

const DYNAMIC_MARKDOWNLINT_CONFIGS = [".markdownlint-cli2.cjs", ".markdownlint-cli2.mjs"] as const;

const PRETTIER_STATIC_CONFIGS = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  "package.json",
  "package.yaml",
] as const;

const MARKDOWNLINT_STATIC_CONFIGS = [
  ".markdownlint-cli2.jsonc",
  ".markdownlint-cli2.json",
  ".markdownlint-cli2.yaml",
  ".markdownlint-cli2.yml",
  ".markdownlint.jsonc",
  ".markdownlint.json",
  ".markdownlint.yaml",
  ".markdownlint.yml",
] as const;

const FORBIDDEN_MARKDOWNLINT_KEYS = [
  "customRules",
  "extends",
  "modulePaths",
  "markdownItPlugins",
] as const;

const PRETTIER_VALUE_FLAGS = new Set(
  "--parser,--tab-width,--print-width,--prose-wrap,--quote-props,--trailing-comma,--arrow-parens,--end-of-line,--html-whitespace-sensitivity,--embedded-language-formatting,--stdin-filepath,--ignore-path,--cache-location,--cache-strategy,--log-level,--object-wrap,--range-start,--range-end".split(
    ",",
  ),
);

const IGNORED_SCAN_DIRECTORIES = new Set([".git", "node_modules", ".cache", "dist"]);
const GLOB_META_PATTERN = /[*?[]/;
const MAX_STATIC_CONFIG_BYTES = 256 * 1024;

function stripJsoncCommentsAndTrailingCommas(content: string): string | null {
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]!;
    if (inString) {
      withoutComments += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      withoutComments += character;
      continue;
    }
    if (character === "/" && content[index + 1] === "/") {
      index += 2;
      while (index < content.length && content[index] !== "\n") index += 1;
      if (index < content.length) withoutComments += "\n";
      continue;
    }
    if (character === "/" && content[index + 1] === "*") {
      const endIndex = content.indexOf("*/", index + 2);
      if (endIndex === -1) return null;
      index = endIndex + 1;
      continue;
    }
    withoutComments += character;
  }
  if (inString) return null;
  let result = "";
  inString = false;
  escaped = false;
  for (let index = 0; index < withoutComments.length; index += 1) {
    const character = withoutComments[index]!;
    if (inString) {
      result += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      result += character;
      continue;
    }
    if (character === ",") {
      let probe = index + 1;
      while (probe < withoutComments.length && /\s/.test(withoutComments[probe]!)) probe += 1;
      if (withoutComments[probe] === "}" || withoutComments[probe] === "]") continue;
    }
    result += character;
  }
  return result;
}

function parseStaticConfigObject(
  fileName: string,
  content: string,
): Record<string, unknown> | string {
  const normalized = stripUtf8Bom(content);
  if (fileName.endsWith(".json")) return parseStrictJsonObject(fileName, normalized);
  if (fileName.endsWith(".jsonc")) {
    const stripped = stripJsoncCommentsAndTrailingCommas(normalized);
    if (stripped === null) return `${fileName} contains malformed JSONC comment or string`;
    return parseStrictJsonObject(fileName, stripped);
  }
  if (fileName.endsWith(".yml") || fileName.endsWith(".yaml")) {
    return parseStrictYamlObject(fileName, normalized);
  }
  return normalized.trimStart().startsWith("{")
    ? parseStrictJsonObject(fileName, normalized)
    : parseStrictYamlObject(fileName, normalized);
}

function checkPrettierConfigObject(
  fileName: string,
  parsed: Record<string, unknown>,
): string | null {
  let target: unknown = parsed;
  if (fileName === "package.json" || fileName === "package.yaml") {
    if (!Object.hasOwn(parsed, "prettier")) return null;
    target = parsed.prettier;
  }
  if (!isPlainRecord(target)) return `${fileName} uses non-object prettier config`;
  if (Object.hasOwn(target, "plugins")) return `${fileName} declares prettier plugins`;
  if (Object.hasOwn(target, "overrides")) {
    if (!Array.isArray(target.overrides)) return `${fileName} uses invalid prettier overrides`;
    for (const override of target.overrides) {
      if (!isPlainRecord(override) || !Object.hasOwn(override, "options")) continue;
      if (!isPlainRecord(override.options)) {
        return `${fileName} uses invalid prettier override options`;
      }
      if (Object.hasOwn(override.options, "plugins")) {
        return `${fileName} declares prettier override plugins`;
      }
    }
  }
  return null;
}

function checkMarkdownlintConfigObject(
  fileName: string,
  parsed: Record<string, unknown>,
): string | null {
  for (const key of FORBIDDEN_MARKDOWNLINT_KEYS) {
    if (Object.hasOwn(parsed, key)) {
      return `${fileName} declares disallowed markdownlint key "${key}"`;
    }
  }
  if (Object.hasOwn(parsed, "config")) {
    if (!isPlainRecord(parsed.config)) {
      return `${fileName} uses non-object markdownlint config field`;
    }
    for (const key of FORBIDDEN_MARKDOWNLINT_KEYS) {
      if (Object.hasOwn(parsed.config, key)) {
        return `${fileName} declares disallowed markdownlint config key "${key}"`;
      }
    }
  }
  return null;
}

function collectTargetDirectories(
  tool: "prettier" | "markdownlint-cli2",
  args: readonly string[],
  workingDirectory: string,
  canonicalRoot: string,
):
  | { readonly ok: true; readonly directories: Set<string> }
  | { readonly ok: false; readonly reason: string } {
  const directories = new Set<string>();
  const addAncestors = (directory: string): void => {
    let cursor = directory;
    while (isInsideCanonicalRoot(canonicalRoot, cursor)) {
      directories.add(cursor);
      if (cursor === canonicalRoot) break;
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  };
  const addDescendants = (directory: string): string | null => {
    const stack = [directory];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (!isInsideCanonicalRoot(canonicalRoot, current)) continue;
      directories.add(current);
      let entries: string[];
      try {
        entries = readdirSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return `cannot list directory "${path.relative(canonicalRoot, current) || "."}"`;
      }
      for (const entry of entries) {
        if (IGNORED_SCAN_DIRECTORIES.has(entry)) continue;
        const child = path.join(current, entry);
        if (!isInsideCanonicalRoot(canonicalRoot, child)) continue;
        try {
          const metadata = lstatSync(child);
          if (!metadata.isSymbolicLink() && metadata.isDirectory()) stack.push(child);
        } catch {
          continue;
        }
      }
    }
    return null;
  };
  addAncestors(workingDirectory);
  let parsingFlags = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (parsingFlags && arg === "--") {
      parsingFlags = false;
      continue;
    }
    if (parsingFlags && arg.startsWith("-")) {
      const equalIndex = arg.indexOf("=");
      const flagName = equalIndex === -1 ? arg : arg.slice(0, equalIndex);
      if (tool === "prettier" && equalIndex === -1 && PRETTIER_VALUE_FLAGS.has(flagName)) {
        index += 1;
      }
      continue;
    }
    if (arg.startsWith("!") || (tool === "markdownlint-cli2" && arg.startsWith("#"))) continue;
    if (arg.includes("$")) return { ok: false, reason: `dynamic target argument "${arg}"` };
    const staticPart = arg.split(/[*?[]/, 1)[0] ?? "";
    const hasGlob = GLOB_META_PATTERN.test(arg);
    let candidate = staticPart || ".";
    if (hasGlob && staticPart && !staticPart.endsWith("/") && !staticPart.endsWith(path.sep)) {
      const lastSlash = Math.max(staticPart.lastIndexOf("/"), staticPart.lastIndexOf("\\"));
      candidate = lastSlash === -1 ? "." : staticPart.slice(0, lastSlash);
    }
    const resolved = path.resolve(workingDirectory, candidate);
    if (!isInsideCanonicalRoot(canonicalRoot, resolved)) {
      return { ok: false, reason: `target "${arg}" escapes repository root` };
    }
    let targetDirectory = resolved;
    let walkSubdirectories = hasGlob;
    try {
      const metadata = lstatSync(resolved);
      if (metadata.isSymbolicLink()) return { ok: false, reason: `target "${arg}" is a symlink` };
      if (metadata.isDirectory()) walkSubdirectories = true;
      else targetDirectory = path.dirname(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        targetDirectory = hasGlob ? resolved : path.dirname(resolved);
      } else {
        return { ok: false, reason: `target "${arg}" cannot be inspected` };
      }
    }
    addAncestors(targetDirectory);
    if (walkSubdirectories) {
      const walkError = addDescendants(targetDirectory);
      if (walkError) return { ok: false, reason: walkError };
    }
  }
  return { ok: true, directories };
}

export function findDisallowedLinterConfig(
  tool: "prettier" | "markdownlint-cli2",
  args: readonly string[],
  workingDirectory: string,
  canonicalRoot: string,
): string | null {
  const collected = collectTargetDirectories(tool, args, workingDirectory, canonicalRoot);
  if (!collected.ok) return collected.reason;
  const dynamicNames =
    tool === "prettier" ? DYNAMIC_PRETTIER_CONFIGS : DYNAMIC_MARKDOWNLINT_CONFIGS;
  const staticNames = tool === "prettier" ? PRETTIER_STATIC_CONFIGS : MARKDOWNLINT_STATIC_CONFIGS;
  for (const directory of collected.directories) {
    for (const fileName of dynamicNames) {
      const candidatePath = path.join(directory, fileName);
      if (!isInsideCanonicalRoot(canonicalRoot, candidatePath)) {
        return `${fileName} escapes repository root`;
      }
      try {
        lstatSync(candidatePath);
        return `dynamic ${tool} config "${fileName}"`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return `${fileName} cannot be inspected`;
        }
      }
    }
    for (const fileName of staticNames) {
      const candidatePath = path.join(directory, fileName);
      if (!isInsideCanonicalRoot(canonicalRoot, candidatePath)) {
        return `${fileName} escapes repository root`;
      }
      try {
        lstatSync(candidatePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        return `${fileName} cannot be inspected`;
      }
      let content: string;
      try {
        content = readRegularFileBytesNoFollow(candidatePath, {
          maxBytes: MAX_STATIC_CONFIG_BYTES,
          disallowHardLinks: true,
          label: fileName,
        }).toString("utf8");
      } catch (error) {
        return `${fileName} cannot be read safely: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      const parsed = parseStaticConfigObject(fileName, content);
      if (typeof parsed === "string") return parsed;
      const violation =
        tool === "prettier"
          ? checkPrettierConfigObject(fileName, parsed)
          : checkMarkdownlintConfigObject(fileName, parsed);
      if (violation) return violation;
    }
  }
  return null;
}
