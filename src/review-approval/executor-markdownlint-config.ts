import { lstatSync } from "node:fs";
import path from "node:path";
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import { readRegularTextNoFollow, type CommandValidationState } from "./executor-node-commands.ts";
import { isFrozenExecutorPath, parseStrictJsonObject } from "./executor-policy.ts";
import {
  isInsideCanonicalRoot,
  toPosixRelative,
  verifyCanonicalFrozenFile,
} from "./executor-resolver.ts";
import type { ShellToken } from "./executor-shell.ts";
import { SOURCE_FILE_PATTERN } from "./executor-validator.ts";

const MARKDOWNLINT_CONFIG_FILES = [
  ".markdownlint-cli2.jsonc",
  ".markdownlint-cli2.yaml",
  ".markdownlint-cli2.cjs",
  ".markdownlint-cli2.mjs",
  ".markdownlint.json",
  ".markdownlint.jsonc",
  ".markdownlint.yaml",
  ".markdownlint.yml",
  ".markdownlint.cjs",
  ".markdownlint.mjs",
] as const;
const MARKDOWNLINT_FORBIDDEN_KEYS = [
  "customRules",
  "markdownItPlugins",
  "extends",
  "outputFormatters",
  "modulePaths",
] as const;
const MAX_CONFIG_DEPTH = 64;
const GLOB_CHARACTER_PATTERN = /[*?[\]{}]/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const hasUnsupportedAnchor = (node: unknown): boolean =>
  node !== null &&
  typeof node === "object" &&
  "anchor" in node &&
  typeof node.anchor === "string" &&
  node.anchor.length > 0;

const hasUnsupportedTag = (node: unknown): boolean =>
  node !== null &&
  typeof node === "object" &&
  "tag" in node &&
  typeof node.tag === "string" &&
  node.tag.length > 0;

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const stripUtf8Bom = (content: string): string =>
  content.startsWith("\uFEFF") ? content.slice(1) : content;

export function entryExistsNoFollow(filePath: string): boolean | null {
  try {
    lstatSync(filePath);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? false : null;
  }
}

function stripJsoncComments(content: string): string | null {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]!;
    const nextCharacter = content[index + 1];
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
    } else if (character === "/" && nextCharacter === "/") {
      index += 1;
      while (index + 1 < content.length && content[index + 1] !== "\n") {
        output += " ";
        index += 1;
      }
      output += "  ";
    } else if (character === "/" && nextCharacter === "*") {
      output += "  ";
      index += 1;
      let closed = false;
      while (index + 1 < content.length) {
        index += 1;
        const inner = content[index]!;
        if (inner === "*" && content[index + 1] === "/") {
          output += "  ";
          index += 1;
          closed = true;
          break;
        }
        output += inner === "\n" ? "\n" : " ";
      }
      if (!closed) return null;
    } else {
      output += character;
    }
  }
  return output;
}

function stripJsoncTrailingCommas(content: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]!;
    if (inString) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
    } else if (character === ",") {
      let lookahead = index + 1;
      while (lookahead < content.length && /[ \t\r\n]/.test(content[lookahead]!)) lookahead += 1;
      const nextToken = content[lookahead];
      if (nextToken === "}" || nextToken === "]") continue;
      output += character;
    } else {
      output += character;
    }
  }
  return output;
}

export function parseStrictYamlObject(
  label: string,
  rawContent: string,
): Record<string, unknown> | string {
  const document = parseDocument(stripUtf8Bom(rawContent), { uniqueKeys: true, merge: false });
  if (document.errors.length > 0) {
    return `${label} is not valid YAML: ${document.errors[0]!.message}`;
  }
  if (!document.contents) return `${label} must be a YAML object`;
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [
    { node: document.contents, depth: 0 },
  ];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    if (depth > MAX_CONFIG_DEPTH) return `${label} exceeds maximum YAML nesting depth`;
    if (isAlias(node)) return `${label} uses unsupported YAML alias`;
    if (hasUnsupportedAnchor(node)) return `${label} uses unsupported YAML anchor`;
    if (hasUnsupportedTag(node)) return `${label} uses unsupported YAML tag`;
    if (isMap(node)) {
      const seenKeys = new Set<string>();
      for (const pair of node.items) {
        if (!isPair(pair) || !isScalar(pair.key)) {
          return `${label} YAML map keys must be scalars`;
        }
        if (hasUnsupportedAnchor(pair.key)) return `${label} uses unsupported YAML anchor`;
        if (hasUnsupportedTag(pair.key)) return `${label} uses unsupported YAML tag`;
        const key = String(pair.key.value);
        if (CONTROL_CHAR_PATTERN.test(key)) {
          return `${label} contains control characters in YAML key`;
        }
        if (key === "<<") return `${label} uses forbidden YAML merge key "<<"`;
        if (FORBIDDEN_YAML_KEYS.has(key)) {
          return `${label} uses forbidden YAML key "${key}"`;
        }
        if (seenKeys.has(key)) return `${label} contains duplicate YAML key "${key}"`;
        seenKeys.add(key);
        stack.push({ node: pair.value, depth: depth + 1 });
      }
    } else if (isSeq(node)) {
      for (const item of node.items) stack.push({ node: item, depth: depth + 1 });
    }
  }
  const parsed = document.toJS({ maxAliasCount: 0 });
  return isPlainRecord(parsed) ? parsed : `${label} must be a YAML object`;
}

function addAncestorsToRoot(
  directories: Set<string>,
  canonicalRoot: string,
  startDirectory: string,
): void {
  if (!isInsideCanonicalRoot(canonicalRoot, startDirectory)) return;
  let current = startDirectory;
  while (true) {
    directories.add(current);
    if (current === canonicalRoot) break;
    const parent = path.dirname(current);
    if (parent === current || !isInsideCanonicalRoot(canonicalRoot, parent)) break;
    current = parent;
  }
}

export function collectTargetDirectories(
  tokens: readonly ShellToken[],
  workingDirectory: string,
  valueFlags: ReadonlySet<string>,
  toolName: string,
  state: CommandValidationState,
  label: string,
): string[] {
  const directories = new Set<string>();
  addAncestorsToRoot(directories, state.canonicalRoot, workingDirectory);
  let afterSeparator = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (!afterSeparator && token.value === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && token.value.startsWith("-")) {
      const equalIndex = token.value.indexOf("=");
      if (equalIndex === -1 && valueFlags.has(token.value)) {
        const flagValue = tokens[index + 1];
        if (
          flagValue &&
          !flagValue.hadDynamicExpansion &&
          (token.value === "--find-config-path" || token.value === "--stdin-filepath")
        ) {
          const resolved = path.resolve(workingDirectory, flagValue.value);
          addAncestorsToRoot(directories, state.canonicalRoot, path.dirname(resolved));
        }
        index += 1;
      }
      continue;
    }
    if (token.hadDynamicExpansion) {
      if (state.config.mode === "entrypoint-closure") {
        state.problems.push(
          `${label} ${toolName} uses dynamic target path in entrypoint-closure mode`,
        );
      }
      continue;
    }
    const globIndex = token.value.search(GLOB_CHARACTER_PATTERN);
    if (globIndex !== -1) {
      if (state.config.mode === "entrypoint-closure") {
        state.problems.push(
          `${label} ${toolName} uses glob target "${token.value}" without static config isolation`,
        );
      }
      const prefix = token.value.slice(0, globIndex);
      const slashIndex = prefix.lastIndexOf("/");
      const staticDirectory = path.resolve(
        workingDirectory,
        slashIndex === -1 ? "." : prefix.slice(0, slashIndex) || ".",
      );
      addAncestorsToRoot(directories, state.canonicalRoot, staticDirectory);
      continue;
    }
    const resolved = path.resolve(workingDirectory, token.value);
    if (!isInsideCanonicalRoot(state.canonicalRoot, resolved)) continue;
    let isDirectory = false;
    try {
      isDirectory = lstatSync(resolved).isDirectory();
    } catch {
      isDirectory = false;
    }
    addAncestorsToRoot(
      directories,
      state.canonicalRoot,
      isDirectory ? resolved : path.dirname(resolved),
    );
  }
  return [...directories];
}

function checkForbiddenMarkdownlintKeys(
  record: Readonly<Record<string, unknown>>,
  relativePath: string,
  section: string,
  label: string,
  problems: string[],
): void {
  for (const forbiddenKey of MARKDOWNLINT_FORBIDDEN_KEYS) {
    if (Object.hasOwn(record, forbiddenKey)) {
      problems.push(
        `${label} markdownlint config "${relativePath}"${section} contains forbidden key "${forbiddenKey}"`,
      );
    }
  }
}

export function validateMarkdownlintConfigDiscovery(
  tokens: readonly ShellToken[],
  workingDirectory: string,
  state: CommandValidationState,
  label: string,
): void {
  const directories = collectTargetDirectories(
    tokens,
    workingDirectory,
    new Set(),
    "markdownlint-cli2",
    state,
    label,
  );
  for (const directory of directories) {
    for (const filename of MARKDOWNLINT_CONFIG_FILES) {
      const candidatePath = path.join(directory, filename);
      const relativePath = toPosixRelative(state.canonicalRoot, candidatePath);
      if (!isFrozenExecutorPath(relativePath, state.config)) {
        state.problems.push(
          `${label} implicit markdownlint config path "${relativePath}" is not frozen`,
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
      if (SOURCE_FILE_PATTERN.test(verified)) {
        state.explicitEntrypoints.add(relativePath);
        continue;
      }
      const rawContent = readRegularTextNoFollow(verified);
      if (rawContent === null) {
        state.problems.push(`${label} cannot read markdownlint config "${relativePath}"`);
        continue;
      }
      let parsed: Record<string, unknown> | string;
      if (filename.endsWith(".yaml") || filename.endsWith(".yml")) {
        parsed = parseStrictYamlObject(relativePath, rawContent);
      } else {
        const cleaned = filename.endsWith(".jsonc")
          ? stripJsoncComments(stripUtf8Bom(rawContent))
          : stripUtf8Bom(rawContent);
        parsed =
          cleaned === null
            ? `${relativePath} contains unterminated block comment`
            : parseStrictJsonObject(
                relativePath,
                filename.endsWith(".jsonc") ? stripJsoncTrailingCommas(cleaned) : cleaned,
              );
      }
      if (typeof parsed === "string") {
        state.problems.push(`${label} invalid markdownlint config: ${parsed}`);
        continue;
      }
      checkForbiddenMarkdownlintKeys(parsed, relativePath, "", label, state.problems);
      if (Object.hasOwn(parsed, "config") && isPlainRecord(parsed.config)) {
        checkForbiddenMarkdownlintKeys(
          parsed.config,
          relativePath,
          " config",
          label,
          state.problems,
        );
      }
      if (Object.hasOwn(parsed, "overrides") && Array.isArray(parsed.overrides)) {
        for (const entry of parsed.overrides) {
          if (!isPlainRecord(entry)) continue;
          checkForbiddenMarkdownlintKeys(
            entry,
            relativePath,
            " overrides[]",
            label,
            state.problems,
          );
          if (Object.hasOwn(entry, "config") && isPlainRecord(entry.config)) {
            checkForbiddenMarkdownlintKeys(
              entry.config,
              relativePath,
              " overrides[].config",
              label,
              state.problems,
            );
          }
        }
      }
    }
  }
}
