import { lstatSync } from "node:fs";
import path from "node:path";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import { parseStrictJsonObject } from "./executor-policy.ts";
import { isInsideCanonicalRoot } from "./executor-resolver.ts";
import { isPlainRecord, parseStrictYamlObject } from "./executor-yaml.ts";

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

const MAX_STATIC_CONFIG_BYTES = 256 * 1024;

function stripJsoncComments(content: string): string | null {
  let result = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]!;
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
    if (character === "/" && content[index + 1] === "/") {
      index += 2;
      while (index < content.length && content[index] !== "\n") index += 1;
      if (index < content.length) result += "\n";
      continue;
    }
    if (character === "/" && content[index + 1] === "*") {
      const endIndex = content.indexOf("*/", index + 2);
      if (endIndex === -1) return null;
      index = endIndex + 1;
      continue;
    }
    result += character;
  }
  return inString ? null : result;
}

function parseStaticConfigObject(
  fileName: string,
  content: string,
): Record<string, unknown> | string {
  if (fileName.endsWith(".json")) {
    return parseStrictJsonObject(fileName, content);
  }
  if (fileName.endsWith(".jsonc")) {
    const stripped = stripJsoncComments(content);
    if (stripped === null) return `${fileName} contains malformed JSONC comment or string`;
    return parseStrictJsonObject(fileName, stripped);
  }
  if (fileName.endsWith(".yml") || fileName.endsWith(".yaml")) {
    return parseStrictYamlObject(fileName, content);
  }
  return content.trimStart().startsWith("{")
    ? parseStrictJsonObject(fileName, content)
    : parseStrictYamlObject(fileName, content);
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
    if (!Array.isArray(target.overrides)) {
      return `${fileName} uses invalid prettier overrides`;
    }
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

export function findDisallowedStaticLinterConfig(
  tool: "prettier" | "markdownlint-cli2",
  workingDirectory: string,
  canonicalRoot: string,
): string | null {
  const fileNames = tool === "prettier" ? PRETTIER_STATIC_CONFIGS : MARKDOWNLINT_STATIC_CONFIGS;
  let cursor = workingDirectory;
  while (isInsideCanonicalRoot(canonicalRoot, cursor)) {
    for (const fileName of fileNames) {
      const candidatePath = path.join(cursor, fileName);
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
        const bytes = readRegularFileBytesNoFollow(candidatePath, {
          maxBytes: MAX_STATIC_CONFIG_BYTES,
          disallowHardLinks: true,
          label: fileName,
        });
        content = bytes.toString("utf8");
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
    if (cursor === canonicalRoot) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}
