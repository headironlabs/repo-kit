import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ManagedToolSpec, ReleaseSpec } from "./catalog.ts";
import {
  assertExistingAncestorDirectories,
  assertOutsideForbiddenDirs,
  assertRegularNonSymlinkFile,
  ensureRegularDirectoryTree,
  streamRegularFileSha256,
} from "./fs-guards.ts";
import { assertRegularDirectory, pathEntryExists } from "./install-lock.ts";

export const TOOLS_CACHE_ROOT_ENV = "REPO_KIT_TOOLS_CACHE_ROOT";
export const WORKSPACE_ROOT_ENV = "REPO_KIT_WORKSPACE_ROOT";

const AMBIENT_GIT_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
] as const;

export interface ResolveToolsCacheRootOptions {
  readonly cacheRoot?: string;
  readonly workspaceRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

function normalizeCacheRootInput(raw: string, label: string, workspaceRoot: string): string {
  if (raw.includes("\0")) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty directory path`);
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspaceRoot, trimmed);
}

export function resolveWorkspaceRoot(
  explicit?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (explicit !== undefined && explicit.includes("\0")) {
    throw new Error("workspaceRoot must not contain NUL bytes");
  }
  const hasExplicit = explicit !== undefined && explicit.trim().length > 0;
  const raw = hasExplicit ? explicit : environment[WORKSPACE_ROOT_ENV];
  if (raw === undefined || raw.trim().length === 0) {
    return process.cwd();
  }
  if (!hasExplicit && raw.includes("\0")) {
    throw new Error(`${WORKSPACE_ROOT_ENV} must not contain NUL bytes`);
  }
  return resolve(raw.trim());
}

export function resolveToolsCacheRoot(options: ResolveToolsCacheRootOptions = {}): string {
  const environment = options.environment ?? process.env;
  const workspaceRoot = resolveWorkspaceRoot(options.workspaceRoot, environment);
  let resolvedCacheRoot: string;
  if (options.cacheRoot !== undefined) {
    resolvedCacheRoot = normalizeCacheRootInput(options.cacheRoot, "cacheRoot", workspaceRoot);
  } else {
    const fromEnvironment = environment[TOOLS_CACHE_ROOT_ENV];
    if (fromEnvironment !== undefined && fromEnvironment !== "") {
      resolvedCacheRoot = normalizeCacheRootInput(
        fromEnvironment,
        TOOLS_CACHE_ROOT_ENV,
        workspaceRoot,
      );
    } else {
      resolvedCacheRoot = join(workspaceRoot, ".cache", "repo-kit-tools");
    }
  }
  assertOutsideForbiddenDirs(resolvedCacheRoot, workspaceRoot, "cache-root");
  return resolvedCacheRoot;
}

export function resolveMainWorktreeToolsRoot(workspaceRoot: string): string | undefined {
  const sanitizedEnvironment: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  for (const key of AMBIENT_GIT_VARIABLES) delete sanitizedEnvironment[key];
  let output: string;
  try {
    output = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      {
        cwd: resolve(workspaceRoot),
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
        env: sanitizedEnvironment,
      },
    );
  } catch {
    return undefined;
  }
  const lines = output.trim().split(/\r?\n/);
  if (lines.length !== 2) return undefined;
  const gitDir = resolve(lines[0]!);
  const gitCommonDir = resolve(lines[1]!);
  if (gitDir === gitCommonDir || basename(gitCommonDir) !== ".git") {
    return undefined;
  }
  try {
    assertRegularDirectory(dirname(gitCommonDir));
    const mainWorktreeRoot = realpathSync(dirname(gitCommonDir));
    assertRegularDirectory(mainWorktreeRoot);
    return join(mainWorktreeRoot, ".cache", "repo-kit-tools");
  } catch {
    return undefined;
  }
}

export function tryCopyVerifiedBinaryFromRoot(
  spec: ManagedToolSpec,
  release: ReleaseSpec,
  installDir: string,
  workspaceRoot: string,
  sourceRoot: string | undefined,
  sourceLabel: string,
  verifyBinary: (spec: ManagedToolSpec, binaryPath: string, expectedSha: string) => string,
  externalSourceRoot = false,
): string | undefined {
  if (!sourceRoot) return undefined;
  const candidate = join(sourceRoot, spec.name, spec.version, spec.binaryName);
  const finalBinary = join(installDir, spec.binaryName);
  if (resolve(candidate) === resolve(finalBinary)) return undefined;
  let stagedBinary: string | undefined;
  try {
    assertOutsideForbiddenDirs(installDir, workspaceRoot, spec.name);
    if (externalSourceRoot) {
      assertExistingAncestorDirectories(dirname(candidate), workspaceRoot);
    } else {
      assertRegularDirectory(dirname(candidate));
    }
    if (!pathEntryExists(candidate)) return undefined;
    assertRegularNonSymlinkFile(candidate);
    ensureRegularDirectoryTree(installDir, workspaceRoot);
    stagedBinary = join(installDir, `.${spec.binaryName}.${randomUUID()}.tmp`);
    streamRegularFileSha256(
      candidate,
      release.binarySha256,
      `${spec.name} ${spec.version} ${sourceLabel}`,
      stagedBinary,
    );
    chmodSync(stagedBinary, 0o755);
    verifyBinary(spec, stagedBinary, release.binarySha256);
    renameSync(stagedBinary, finalBinary);
    stagedBinary = undefined;
    verifyBinary(spec, finalBinary, release.binarySha256);
    return finalBinary;
  } catch {
    if (stagedBinary !== undefined) rmSync(stagedBinary, { force: true });
    return undefined;
  }
}

export function tryCopyVerifiedMainWorktreeBinary(
  spec: ManagedToolSpec,
  release: ReleaseSpec,
  installDir: string,
  workspaceRoot: string,
  verifyBinary: (spec: ManagedToolSpec, binaryPath: string, expectedSha: string) => string,
): string | undefined {
  const mainToolsRoot = resolveMainWorktreeToolsRoot(workspaceRoot);
  return tryCopyVerifiedBinaryFromRoot(
    spec,
    release,
    installDir,
    workspaceRoot,
    mainToolsRoot,
    "main worktree cache",
    verifyBinary,
    true,
  );
}
