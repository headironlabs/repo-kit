import { readFileSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  getEffectiveForbiddenLifecycleScripts,
  getEffectiveFrozenPackageJsonFields,
  parseStrictJsonObject,
} from "./executor-policy.ts";
import {
  SOURCE_FILE_PATTERN,
  toPosixRelative,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
} from "./executor-validator.ts";

const SCRIPT_FILE_TOKEN_PATTERN =
  /(?:^|[\s"'`=;&|()])((?:\.\.?\/)?[A-Za-z0-9._/-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|bash|zsh|py|rb))(?=$|[\s"'`=;&|()])/g;
const ASSIGNMENT_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PACKAGE_MANAGER_NAMES = new Set(["npm", "pnpm", "pnpm.sh", "yarn", "bun"]);
const COMMAND_WRAPPERS = new Set(["env", "exec", "command", "time"]);
const NODE_LOADER_FLAGS = new Set([
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
]);
const NODE_VALUE_FLAGS = new Set([
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--input-type",
  "--title",
  "--max-old-space-size",
  "--diagnostic-dir",
  "--redirect-warnings",
  "--heapsnapshot-signal",
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
]);
const NODE_INLINE_CODE_FLAGS = new Set(["--eval", "-e", "--print", "-p"]);
const UNSAFE_DYNAMIC_PATTERN = /[$*?[\]]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function tokenizeShellSegments(command: string): string[][] {
  const normalized = command.replace(/\\\r?\n/g, " ");
  const segments: string[][] = [];
  let segment: string[] = [];
  let token = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const flushToken = (): void => {
    if (inToken) segment.push(token);
    token = "";
    inToken = false;
  };
  const flushSegment = (): void => {
    flushToken();
    if (segment.length > 0) segments.push(segment);
    segment = [];
  };
  for (let index = 0; index < normalized.length; index += 1) {
    const ch = normalized[index]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else token += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && '"\\`'.includes(normalized[index + 1] ?? "\0")) {
        token += normalized[++index]!;
      } else token += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (ch === "\\" && index + 1 < normalized.length) {
      token += normalized[++index]!;
      inToken = true;
    } else if (ch === "#" && !inToken) {
      while (index < normalized.length && normalized[index] !== "\n") index += 1;
      flushSegment();
    } else if (ch === " " || ch === "\t" || ch === "\r") flushToken();
    else if (";&|\n()`".includes(ch)) flushSegment();
    else {
      token += ch;
      inToken = true;
    }
  }
  flushSegment();
  return segments;
}

function stripCommandWrappers(segment: readonly string[]): readonly string[] {
  let index = 0;
  while (
    index < segment.length &&
    (ASSIGNMENT_PREFIX_PATTERN.test(segment[index]!) || COMMAND_WRAPPERS.has(segment[index]!))
  ) {
    index += 1;
  }
  return segment.slice(index);
}

function isLocalCandidate(token: string, allowExtensionless: boolean): boolean {
  if (
    !token ||
    token.startsWith("/") ||
    token.startsWith("node:") ||
    token.includes("://") ||
    UNSAFE_DYNAMIC_PATTERN.test(token)
  ) {
    return false;
  }
  if (allowExtensionless) return true;
  return (
    !token.startsWith("@") &&
    (token.startsWith("./") ||
      token.startsWith("../") ||
      token.includes("/") ||
      SOURCE_FILE_PATTERN.test(token))
  );
}

function parseNodeSegment(segment: readonly string[]): {
  delegation: string | null;
  invocations: string[];
} {
  const invocations: string[] = [];
  const pushLocal = (target: string | undefined, allowExtensionless: boolean): void => {
    if (target && isLocalCandidate(target, allowExtensionless)) {
      invocations.push(path.posix.normalize(target));
    }
  };
  for (let index = 1; index < segment.length; index += 1) {
    const token = segment[index]!;
    if (token === "--") {
      pushLocal(segment[index + 1], true);
      return { delegation: null, invocations };
    }
    if (token === "--run") return { delegation: segment[index + 1] ?? "", invocations };
    if (token.startsWith("--run=")) return { delegation: token.slice(6), invocations };
    if (NODE_INLINE_CODE_FLAGS.has(token)) return { delegation: null, invocations };
    const equalsIndex = token.indexOf("=");
    if (equalsIndex !== -1 && NODE_LOADER_FLAGS.has(token.slice(0, equalsIndex))) {
      pushLocal(token.slice(equalsIndex + 1), false);
    } else if (NODE_LOADER_FLAGS.has(token)) pushLocal(segment[++index], false);
    else if (NODE_VALUE_FLAGS.has(token)) index += 1;
    else if (!token.startsWith("-")) {
      pushLocal(token, true);
      return { delegation: null, invocations };
    }
  }
  return { delegation: null, invocations };
}

export function extractScriptDelegations(command: string): string[] {
  const scripts: string[] = [];
  for (const rawSegment of tokenizeShellSegments(command)) {
    const segment = stripCommandWrappers(rawSegment);
    const executable = segment[0] ?? "";
    const baseName = executable.slice(executable.lastIndexOf("/") + 1);
    if (baseName === "node") {
      const { delegation } = parseNodeSegment(segment);
      if (delegation !== null) scripts.push(delegation);
    } else if (PACKAGE_MANAGER_NAMES.has(baseName)) {
      for (let index = 1; index < segment.length; index += 1) {
        if (segment[index] === "run") {
          scripts.push(segment[index + 1] ?? "");
          break;
        }
        if (!segment[index]!.startsWith("-")) break;
      }
    }
  }
  return scripts;
}

export function extractNodeScriptInvocations(command: string): string[] {
  const invocations: string[] = [];
  for (const rawSegment of tokenizeShellSegments(command)) {
    const segment = stripCommandWrappers(rawSegment);
    if (
      (segment[0] ?? "").endsWith("node") &&
      (segment[0] === "node" || segment[0]!.endsWith("/node"))
    ) {
      invocations.push(...parseNodeSegment(segment).invocations);
    }
  }
  return invocations;
}

export function extractScriptFileReferences(command: string): string[] {
  const normalized = command.replace(/\\\r?\n/g, " ");
  const references: string[] = [];
  for (const match of normalized.matchAll(SCRIPT_FILE_TOKEN_PATTERN)) {
    const token = match[1]!;
    if (!token.includes("://") && !token.startsWith("/") && !token.includes("$")) {
      references.push(path.posix.normalize(token));
    }
  }
  return references;
}

export function validateShellCommand(
  command: string,
  canonicalRoot: string,
  workingDirectory: string,
  label: string,
  config: ExecutorFreezeConfig,
  explicitEntrypoints: Set<string>,
  problems: string[],
): void {
  const relativeDirectory = toPosixRelative(canonicalRoot, workingDirectory);
  for (const scriptName of extractScriptDelegations(command)) {
    if (!scriptName || scriptName.includes("$")) {
      problems.push(`${label} invokes a dynamic or unparseable package script`);
      continue;
    }
    if (relativeDirectory && relativeDirectory !== ".") {
      const subManifest = `${relativeDirectory}/package.json`;
      if (!config.frozenWorkspaceManifests?.includes(subManifest)) {
        problems.push(
          `${label} runs script "${scriptName}" in non-frozen manifest "${subManifest}"`,
        );
      }
    }
    if (!config.frozenPackageJsonScripts.includes(scriptName)) {
      problems.push(`${label} runs non-frozen script "${scriptName}"`);
    }
  }
  const checked = new Set<string>();
  const verifyRef = (reference: string, requireSourceExtension: boolean): void => {
    const key = path.posix.normalize(path.posix.join(relativeDirectory || ".", reference));
    if (checked.has(key)) return;
    checked.add(key);
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      workingDirectory,
      reference,
      label,
      config,
      problems,
    );
    if (
      verified &&
      !verified.toLowerCase().endsWith(".json") &&
      (!requireSourceExtension || SOURCE_FILE_PATTERN.test(verified))
    ) {
      explicitEntrypoints.add(toPosixRelative(canonicalRoot, verified));
    }
  };
  for (const invocation of extractNodeScriptInvocations(command)) verifyRef(invocation, false);
  for (const reference of extractScriptFileReferences(command)) verifyRef(reference, true);
}

export function checkManifestFile(
  canonicalRoot: string,
  relativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
  explicitEntrypoints: Set<string>,
  problems: string[],
): void {
  const label = `Manifest "${relativePath}"`;
  const fullPath = isRootManifest
    ? verifyCanonicalRegularFile(canonicalRoot, canonicalRoot, relativePath, label, problems)
    : verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relativePath,
        label,
        config,
        problems,
      );
  if (!fullPath) return;
  const manifest = parseStrictJsonObject(relativePath, readFileSync(fullPath, "utf8"));
  if (typeof manifest === "string") {
    problems.push(manifest);
    return;
  }
  if (manifest.scripts !== undefined && !isRecord(manifest.scripts)) {
    problems.push(`${relativePath} scripts field must be an object`);
    return;
  }
  const scripts = manifest.scripts ?? {};
  for (const hook of getEffectiveForbiddenLifecycleScripts(config)) {
    if (Object.hasOwn(scripts, hook)) {
      problems.push(`${relativePath} contains forbidden lifecycle script "${hook}"`);
    }
  }
  if (isRootManifest) {
    for (const field of getEffectiveFrozenPackageJsonFields(config)) {
      if (!Object.hasOwn(manifest, field))
        problems.push(`package.json missing frozen field "${field}"`);
    }
  }
  const manifestDirectory = path.dirname(fullPath);
  for (const scriptName of config.frozenPackageJsonScripts) {
    if (!Object.hasOwn(scripts, scriptName)) {
      if (isRootManifest) problems.push(`package.json missing frozen script "${scriptName}"`);
      continue;
    }
    if (typeof scripts[scriptName] !== "string") {
      problems.push(`${relativePath} frozen script "${scriptName}" must be a string`);
      continue;
    }
    for (const prefix of ["pre", "post"] as const) {
      if (Object.hasOwn(scripts, `${prefix}${scriptName}`)) {
        problems.push(`${relativePath} contains forbidden hook "${prefix}${scriptName}"`);
      }
    }
    validateShellCommand(
      scripts[scriptName],
      canonicalRoot,
      manifestDirectory,
      `Frozen script "${scriptName}" in "${relativePath}"`,
      config,
      explicitEntrypoints,
      problems,
    );
  }
}
