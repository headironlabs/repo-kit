import path from "node:path";
import { posix } from "node:path";
import type { ExecutorEntrypointRule, ExecutorFreezeConfig } from "../config.ts";
import {
  collectCommandEntrypoints,
  type CommandEntrypointContext,
} from "./executor-command-scan.ts";
import { readAndValidateManifest } from "./executor-manifest-policy.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";
import {
  SOURCE_FILE_PATTERN,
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
  readonly normalizedKey: string;
  readonly rule: ExecutorEntrypointRule;
}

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
    const normalizedKey = normalizePolicyPath(policyPath);
    const foldedKey = normalizedKey.toLowerCase();
    const existing = byFoldedPath.get(foldedKey);
    if (existing !== undefined) {
      problems.push(
        `Duplicate executorFreeze.entrypointPolicy entry "${policyPath}" collides with "${existing.key}"`,
      );
      continue;
    }
    byFoldedPath.set(foldedKey, { key: policyPath, normalizedKey, rule: policy[policyPath]! });
  }
  return byFoldedPath;
}

function isCoveredByFrozenPrefix(relativePath: string, config: ExecutorFreezeConfig): boolean {
  for (const rawPrefix of config.prefixes) {
    const prefix = rawPrefix.endsWith("/") ? rawPrefix : `${rawPrefix}/`;
    const directory = prefix.slice(0, -1);
    if (relativePath === directory || relativePath.startsWith(prefix)) return true;
  }
  return false;
}

function isInspectableEntrypointFile(filePath: string): boolean {
  return SOURCE_FILE_PATTERN.test(filePath) || !NON_JS_ENTRYPOINT_PATTERN.test(filePath);
}

function classifyDiscoveredEntrypoints(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  sortedEntrypoints: readonly string[],
  frozenEntrypointFiles: string[],
  problems: string[],
): void {
  const policy = config.entrypointPolicy;
  if (policy === undefined) {
    for (const relativePath of sortedEntrypoints) {
      const verified = verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relativePath,
        `Script entrypoint "${relativePath}"`,
        config,
        problems,
      );
      if (verified && isInspectableEntrypointFile(verified)) {
        frozenEntrypointFiles.push(verified);
      }
    }
    return;
  }

  const policyByFoldedPath = buildNormalizedEntrypointPolicy(policy, problems);
  const seenDiscoveredFolded = new Map<string, string>();
  const requiredFolded = new Set<string>();
  for (const relativePath of sortedEntrypoints) {
    const normalizedRelativePath = normalizePolicyPath(relativePath);
    const foldedRelativePath = normalizedRelativePath.toLowerCase();
    const colliding = seenDiscoveredFolded.get(foldedRelativePath);
    if (colliding !== undefined) {
      problems.push(
        `Case-colliding script entrypoints "${colliding}" and "${relativePath}" are not allowed`,
      );
      continue;
    }
    seenDiscoveredFolded.set(foldedRelativePath, relativePath);
    if (isCoveredByFrozenPrefix(relativePath, config)) {
      const verified = verifyCanonicalFrozenFile(
        canonicalRoot,
        canonicalRoot,
        relativePath,
        `Frozen script entrypoint "${relativePath}"`,
        config,
        problems,
      );
      if (verified && isInspectableEntrypointFile(verified)) {
        frozenEntrypointFiles.push(verified);
      }
      continue;
    }
    requiredFolded.add(foldedRelativePath);
    const entry = policyByFoldedPath.get(foldedRelativePath);
    if (!entry) {
      problems.push(
        `Script entrypoint "${relativePath}" is missing from executorFreeze.entrypointPolicy`,
      );
      continue;
    }
    if (entry.normalizedKey !== normalizedRelativePath) {
      problems.push(
        `entrypointPolicy entry "${entry.key}" casing does not match discovered entrypoint "${relativePath}"`,
      );
      continue;
    }
    if (entry.rule.kind === "reviewed-check") {
      verifyCanonicalRegularFile(
        canonicalRoot,
        canonicalRoot,
        relativePath,
        `Reviewed-check entrypoint "${relativePath}"`,
        problems,
      );
      continue;
    }
    if (!isFrozenExecutorPath(relativePath, config)) {
      problems.push(`entrypointPolicy entry "${entry.key}" marked frozen-executor is not frozen`);
      continue;
    }
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      relativePath,
      `Frozen script entrypoint "${relativePath}"`,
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
}

export function validateManifestsAndCollectEntrypoints(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  runBlocks: readonly WorkflowRunBlock[],
  problems: string[],
): EntrypointValidationResult {
  const rootManifest = readAndValidateManifest(
    canonicalRoot,
    "package.json",
    config,
    true,
    problems,
  );
  const rootScripts = rootManifest?.scripts ?? {};
  const frozenEntrypointFiles: string[] = [...(rootManifest?.binaryEntrypoints ?? [])];
  const workspaceManifests: Array<{
    readonly manifestPath: string;
    readonly manifestDirectory: string;
    readonly scripts: Readonly<Record<string, string>>;
  }> = [];
  for (const manifestPath of config.frozenWorkspaceManifests ?? []) {
    const loaded = readAndValidateManifest(canonicalRoot, manifestPath, config, false, problems);
    if (!loaded) continue;
    frozenEntrypointFiles.push(...loaded.binaryEntrypoints);
    workspaceManifests.push({
      manifestPath,
      manifestDirectory: loaded.manifestDirectory,
      scripts: loaded.scripts,
    });
  }

  const sharedVisited = new Set<string>();
  const context: CommandEntrypointContext = {
    canonicalRoot,
    rootScripts,
    freezeConfig: config,
    frozenScriptNames: new Set(config.frozenPackageJsonScripts),
    allowedBareImports: new Set(config.allowedBareImports),
    visitedScripts: sharedVisited,
    discovered: new Set<string>(),
    problems,
  };
  const workspaceContexts = workspaceManifests
    .map((workspace) => ({
      workspace,
      context: {
        canonicalRoot,
        rootScripts: workspace.scripts,
        freezeConfig: config,
        allowedBareImports: new Set(config.allowedBareImports),
        scriptWorkingDirectory: workspace.manifestDirectory,
        visitedScripts: sharedVisited,
        discovered: context.discovered,
        problems,
        rootContext: context,
      } satisfies CommandEntrypointContext,
    }))
    .sort(
      (left, right) =>
        right.workspace.manifestDirectory.length - left.workspace.manifestDirectory.length,
    );

  for (const block of runBlocks) {
    const matched = workspaceContexts.find(
      ({ workspace }) =>
        block.workingDirectory === workspace.manifestDirectory ||
        block.workingDirectory.startsWith(`${workspace.manifestDirectory}${path.sep}`),
    );
    collectCommandEntrypoints(
      block.command,
      block.label,
      block.workingDirectory,
      matched ? matched.context : context,
    );
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    const body = rootScripts[scriptName];
    const visitKey = `${canonicalRoot}\0${scriptName}`;
    if (body === undefined || sharedVisited.has(visitKey)) continue;
    sharedVisited.add(visitKey);
    collectCommandEntrypoints(body, `package.json script "${scriptName}"`, canonicalRoot, context);
  }
  for (const { workspace, context: workspaceContext } of workspaceContexts) {
    for (const scriptName of config.frozenPackageJsonScripts) {
      const body = workspace.scripts[scriptName];
      const visitKey = `${workspace.manifestDirectory}\0${scriptName}`;
      if (body === undefined || sharedVisited.has(visitKey)) continue;
      sharedVisited.add(visitKey);
      collectCommandEntrypoints(
        body,
        `Frozen script "${scriptName}" in "${workspace.manifestPath}"`,
        workspace.manifestDirectory,
        workspaceContext,
      );
    }
  }

  const sortedEntrypoints = [...context.discovered].sort(cmpAscii);
  const uniqueFrozen: string[] = [];
  const seenFrozen = new Set<string>();
  for (const filePath of frozenEntrypointFiles) {
    if (seenFrozen.has(filePath)) continue;
    seenFrozen.add(filePath);
    uniqueFrozen.push(filePath);
  }
  classifyDiscoveredEntrypoints(canonicalRoot, config, sortedEntrypoints, uniqueFrozen, problems);
  return { frozenEntrypointFiles: uniqueFrozen, classifiedEntrypoints: sortedEntrypoints };
}
