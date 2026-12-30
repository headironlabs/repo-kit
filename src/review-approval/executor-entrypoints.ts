import path from "node:path";
import { posix } from "node:path";
import type { ExecutorEntrypointRule, ExecutorFreezeConfig } from "../config.ts";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import {
  getEffectiveForbiddenLifecycleScripts,
  isFrozenExecutorPath,
  parseStrictJsonObject,
} from "./executor-policy.ts";
import {
  SOURCE_FILE_PATTERN,
  toPosixRelative,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
} from "./executor-validator.ts";

export interface WorkflowRunBlock {
  readonly label: string;
  readonly workingDirectory: string;
  readonly command: string;
}

export interface EntrypointValidationResult {
  readonly frozenEntrypointFiles: readonly string[];
  readonly classifiedEntrypoints: readonly string[];
}

interface NormalizedPolicyEntry {
  readonly key: string;
  readonly rule: ExecutorEntrypointRule;
}

const SCRIPT_TOKEN_PATTERN =
  /(?:^|[\s"'`(\[=:,;|&])(?:\.\/)?([A-Za-z0-9_.*-]+(?:\/[A-Za-z0-9_.*-]+)*\.(?:ts|tsx|mts|cts|js|mjs|cjs|sh))(?=$|[\s"'`),;\]:&|])/gm;
const NODE_LAUNCHER_PATTERN =
  /(?:^|[\s;&|(`])node\s+(?!-)(?:\.\/)?([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)(?=$|[\s"'`),;\]:&|])/gm;
const PACKAGE_SCRIPT_CALL_PATTERN =
  /\b(?:node\s+--run(?:\s+|=)|(?:pnpm|npm)\s+(?:--run(?:\s+|=)|run\s+))([A-Za-z0-9:_-]+)/g;
const INLINE_EVAL_PATTERN =
  /(?:^|[\s;|&(])(?:(?:node|tsx)\s+(?:-[ep]|--eval|--print)(?:=|\s|$)|(?:bash|sh)\s+-c(?:\s|$))/;
const TEST_OR_SPEC_PATTERN = /\.(?:test|spec)\.[^/]+$/;
const NON_JS_ENTRYPOINT_PATTERN = /\.(?:sh|bash|zsh|json|jsonc|ya?ml|toml|md|txt)$/i;

const cmpAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function normalizePolicyPath(filePath: string): string {
  const posixPath = filePath.replaceAll("\\", "/");
  const normalized = posix.normalize(posixPath);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function buildNormalizedEntrypointPolicy(
  policy: Readonly<Record<string, ExecutorEntrypointRule>>,
  problems: string[],
): Map<string, NormalizedPolicyEntry> {
  const byFoldedPath = new Map<string, NormalizedPolicyEntry>();
  for (const policyPath of Object.keys(policy).sort(cmpAscii)) {
    const foldedKey = normalizePolicyPath(policyPath).toLowerCase();
    const existing = byFoldedPath.get(foldedKey);
    if (existing !== undefined) {
      problems.push(
        `Duplicate executorFreeze.entrypointPolicy entry "${policyPath}" collides with "${existing.key}"`,
      );
      continue;
    }
    byFoldedPath.set(foldedKey, { key: policyPath, rule: policy[policyPath]! });
  }
  return byFoldedPath;
}

function readManifestScripts(
  canonicalRoot: string,
  manifestRelativePath: string,
  config: ExecutorFreezeConfig,
  requireFrozenScripts: boolean,
  problems: string[],
): Record<string, string> | null {
  const verified = requireFrozenScripts
    ? verifyCanonicalRegularFile(
        canonicalRoot,
        canonicalRoot,
        manifestRelativePath,
        `Manifest "${manifestRelativePath}"`,
        problems,
      )
    : verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        manifestRelativePath,
        `Manifest "${manifestRelativePath}"`,
        config,
        problems,
      );
  if (!verified) return null;
  let content: string;
  try {
    const raw = readRegularFileBytesNoFollow(verified, {
      maxBytes: 2 * 1024 * 1024,
      disallowHardLinks: true,
      label: manifestRelativePath,
    });
    if (raw.includes(0)) {
      problems.push(`Manifest "${manifestRelativePath}" contains binary NUL byte`);
      return null;
    }
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    problems.push(`Manifest "${manifestRelativePath}" cannot be read: ${detail}`);
    return null;
  }
  const parsed = parseStrictJsonObject(manifestRelativePath, content);
  if (typeof parsed === "string") {
    problems.push(`Manifest "${manifestRelativePath}" failed strict JSON validation: ${parsed}`);
    return null;
  }
  const scriptsRaw = parsed.scripts;
  if (scriptsRaw === undefined) {
    if (requireFrozenScripts && config.frozenPackageJsonScripts.length > 0) {
      problems.push(`Manifest "${manifestRelativePath}" is missing required "scripts" object`);
    }
    return {};
  }
  if (!scriptsRaw || typeof scriptsRaw !== "object" || Array.isArray(scriptsRaw)) {
    problems.push(`Manifest "${manifestRelativePath}" field "scripts" must be an object`);
    return null;
  }
  const scripts: Record<string, string> = {};
  for (const [name, value] of Object.entries(scriptsRaw as Record<string, unknown>)) {
    if (typeof value !== "string") {
      problems.push(`Manifest "${manifestRelativePath}" script "${name}" must be a string`);
      continue;
    }
    scripts[name] = value;
  }
  for (const hook of getEffectiveForbiddenLifecycleScripts(config)) {
    if (Object.hasOwn(scripts, hook)) {
      problems.push(`Manifest "${manifestRelativePath}" forbids lifecycle script "${hook}"`);
    }
  }
  if (requireFrozenScripts) {
    for (const scriptName of config.frozenPackageJsonScripts) {
      if (!Object.hasOwn(scripts, scriptName) || !scripts[scriptName]!.trim()) {
        problems.push(
          `Manifest "${manifestRelativePath}" is missing required frozen script "${scriptName}"`,
        );
      }
      for (const prefix of ["pre", "post"] as const) {
        const hookName = `${prefix}${scriptName}`;
        if (Object.hasOwn(scripts, hookName)) {
          problems.push(`Manifest "${manifestRelativePath}" forbids lifecycle hook "${hookName}"`);
        }
      }
    }
  }
  return scripts;
}

function isCoveredByFrozenPrefix(relativePath: string, config: ExecutorFreezeConfig): boolean {
  for (const rawPrefix of config.prefixes) {
    const prefix = rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
    const directory = prefix.slice(0, -1);
    if (relativePath === directory || relativePath.startsWith(prefix)) return true;
  }
  return false;
}

function recordDiscoveredToken(
  rawToken: string,
  label: string,
  workingDirectory: string,
  canonicalRoot: string,
  discovered: Set<string>,
  problems: string[],
): void {
  if (rawToken.startsWith("node_modules/") || rawToken.startsWith(".cache/")) return;
  if (rawToken.includes("*")) {
    if (TEST_OR_SPEC_PATTERN.test(rawToken)) return;
    problems.push(`${label} uses unsupported wildcard script token "${rawToken}"`);
    return;
  }
  if (TEST_OR_SPEC_PATTERN.test(rawToken)) return;
  const normalizedToken = posix.normalize(rawToken);
  if (normalizedToken.startsWith("node_modules/") || normalizedToken.startsWith(".cache/")) {
    return;
  }
  const absoluteTarget = path.resolve(workingDirectory, normalizedToken);
  const relativeTarget = toPosixRelative(canonicalRoot, absoluteTarget);
  if (
    !relativeTarget ||
    relativeTarget.startsWith("../") ||
    relativeTarget === ".." ||
    path.isAbsolute(relativeTarget)
  ) {
    problems.push(`${label} references script outside repository root: "${rawToken}"`);
    return;
  }
  discovered.add(relativeTarget);
}

function isInspectableEntrypointFile(filePath: string): boolean {
  return SOURCE_FILE_PATTERN.test(filePath) || !NON_JS_ENTRYPOINT_PATTERN.test(filePath);
}

function collectCommandEntrypoints(
  command: string,
  label: string,
  workingDirectory: string,
  canonicalRoot: string,
  rootScripts: Readonly<Record<string, string>>,
  visitedScripts: Set<string>,
  discovered: Set<string>,
  problems: string[],
): void {
  if (INLINE_EVAL_PATTERN.test(command)) {
    problems.push(`${label} uses disallowed inline script evaluation`);
  }
  SCRIPT_TOKEN_PATTERN.lastIndex = 0;
  for (const match of command.matchAll(SCRIPT_TOKEN_PATTERN)) {
    recordDiscoveredToken(match[1]!, label, workingDirectory, canonicalRoot, discovered, problems);
  }
  NODE_LAUNCHER_PATTERN.lastIndex = 0;
  for (const match of command.matchAll(NODE_LAUNCHER_PATTERN)) {
    recordDiscoveredToken(match[1]!, label, workingDirectory, canonicalRoot, discovered, problems);
  }
  PACKAGE_SCRIPT_CALL_PATTERN.lastIndex = 0;
  for (const match of command.matchAll(PACKAGE_SCRIPT_CALL_PATTERN)) {
    const scriptName = match[1]!;
    const scriptBody = rootScripts[scriptName];
    if (scriptBody === undefined) {
      problems.push(`${label} references unknown root package.json script "${scriptName}"`);
      continue;
    }
    if (visitedScripts.has(scriptName)) continue;
    visitedScripts.add(scriptName);
    collectCommandEntrypoints(
      scriptBody,
      `package.json script "${scriptName}"`,
      canonicalRoot,
      canonicalRoot,
      rootScripts,
      visitedScripts,
      discovered,
      problems,
    );
  }
}

export function validateManifestsAndCollectEntrypoints(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  runBlocks: readonly WorkflowRunBlock[],
  problems: string[],
): EntrypointValidationResult {
  const rootScripts =
    readManifestScripts(canonicalRoot, "package.json", config, true, problems) ?? {};
  for (const manifestPath of config.frozenWorkspaceManifests ?? []) {
    readManifestScripts(canonicalRoot, manifestPath, config, false, problems);
  }

  const discovered = new Set<string>();
  const visitedScripts = new Set<string>();
  for (const block of runBlocks) {
    collectCommandEntrypoints(
      block.command,
      block.label,
      block.workingDirectory,
      canonicalRoot,
      rootScripts,
      visitedScripts,
      discovered,
      problems,
    );
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    const body = rootScripts[scriptName];
    if (body === undefined || visitedScripts.has(scriptName)) continue;
    visitedScripts.add(scriptName);
    collectCommandEntrypoints(
      body,
      `package.json script "${scriptName}"`,
      canonicalRoot,
      canonicalRoot,
      rootScripts,
      visitedScripts,
      discovered,
      problems,
    );
  }

  const sortedEntrypoints = [...discovered].sort(cmpAscii);
  const frozenEntrypointFiles: string[] = [];
  const policy = config.entrypointPolicy;
  if (policy === undefined) {
    for (const relPath of sortedEntrypoints) {
      const verified = verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relPath,
        `Script entrypoint "${relPath}"`,
        config,
        problems,
      );
      if (verified && isInspectableEntrypointFile(verified)) {
        frozenEntrypointFiles.push(verified);
      }
    }
    return { frozenEntrypointFiles, classifiedEntrypoints: sortedEntrypoints };
  }

  const policyByFoldedPath = buildNormalizedEntrypointPolicy(policy, problems);
  const requiredFolded = new Set<string>();
  for (const relPath of sortedEntrypoints) {
    if (isCoveredByFrozenPrefix(relPath, config)) {
      const verified = verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relPath,
        `Frozen script entrypoint "${relPath}"`,
        config,
        problems,
      );
      if (verified && isInspectableEntrypointFile(verified)) {
        frozenEntrypointFiles.push(verified);
      }
      continue;
    }
    const foldedRelPath = normalizePolicyPath(relPath).toLowerCase();
    requiredFolded.add(foldedRelPath);
    const entry = policyByFoldedPath.get(foldedRelPath);
    if (!entry) {
      problems.push(
        `Script entrypoint "${relPath}" is missing from executorFreeze.entrypointPolicy`,
      );
      continue;
    }
    if (entry.rule.kind === "reviewed-check") {
      verifyCanonicalRegularFile(
        canonicalRoot,
        canonicalRoot,
        relPath,
        `Reviewed-check entrypoint "${relPath}"`,
        problems,
      );
      continue;
    }
    if (!isFrozenExecutorPath(relPath, config)) {
      problems.push(`entrypointPolicy entry "${entry.key}" marked frozen-executor is not frozen`);
      continue;
    }
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      relPath,
      `Frozen script entrypoint "${relPath}"`,
      config,
      problems,
    );
    if (verified && isInspectableEntrypointFile(verified)) {
      frozenEntrypointFiles.push(verified);
    }
  }
  for (const [foldedKey, entry] of policyByFoldedPath.entries()) {
    if (!requiredFolded.has(foldedKey)) {
      problems.push(`Obsolete executorFreeze.entrypointPolicy entry "${entry.key}"`);
    }
  }
  return { frozenEntrypointFiles, classifiedEntrypoints: sortedEntrypoints };
}
