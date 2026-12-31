#!/usr/bin/env node
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

export type NodeVersionCheckOptions = {
  readonly secondaryPinnedVersion?: string;
  readonly secondaryLabel?: string;
};

export type VerifyNodeOptions = {
  readonly secondaryVersionFile?: string;
};

const SEMVER_PATTERN = /^(\d+\.\d+\.\d+)$/;

function readRegularUtf8(filePath: string, label: string): string {
  const info = lstatSync(filePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Expected regular non-symlink ${label}: ${filePath}`);
  }
  return readFileSync(filePath, "utf8");
}

function resolveSafeRelativePath(root: string, relPath: string): string {
  if (!relPath || isAbsolute(relPath) || relPath.split(/[\\/]+/).includes("..")) {
    throw new Error(`Secondary version file must be a safe relative path: ${relPath}`);
  }
  const canonicalRoot = realpathSync(root);
  const parts = normalize(relPath)
    .split(sep)
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0) {
    throw new Error(`Secondary version file must be a safe relative path: ${relPath}`);
  }
  let cursor = canonicalRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    const info = lstatSync(cursor);
    if (info.isSymbolicLink()) {
      throw new Error(`Secondary version file must not traverse symlinks: ${relPath}`);
    }
  }
  const canonicalTarget = realpathSync(cursor);
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(`Secondary version file escapes workspace root: ${relPath}`);
  }
  return canonicalTarget;
}

export function pinnedNodeVersion(toolVersionsContent: string): string | undefined {
  if (toolVersionsContent.includes("\r")) return undefined;
  const lines = toolVersionsContent
    .split("\n")
    .filter((line) => /^\s*nodejs(?:[\s-]|$)/.test(line));
  if (lines.length !== 1) return undefined;
  return lines[0]?.match(/^nodejs (\d+\.\d+\.\d+)$/)?.[1];
}

export function nodeVersionProblems(
  toolVersionsContent: string,
  runningVersion: string,
  options: NodeVersionCheckOptions = {},
): string[] {
  const pinned = pinnedNodeVersion(toolVersionsContent);
  if (!pinned) {
    return ['.tool-versions must contain exactly one "nodejs x.y.z" line'];
  }
  const problems: string[] = [];
  if (runningVersion !== pinned) {
    problems.push(`Node.js ${runningVersion} is running but .tool-versions pins ${pinned}`);
  }
  if (options.secondaryPinnedVersion !== undefined) {
    const label = options.secondaryLabel ?? "secondary Node version file";
    const match = SEMVER_PATTERN.exec(options.secondaryPinnedVersion.trim());
    if (!match?.[1]) {
      problems.push(`${label} must contain a bare x.y.z Node.js version`);
    } else if (match[1] !== pinned) {
      problems.push(`${label} pins ${match[1]} but .tool-versions pins ${pinned}`);
    }
  }
  return problems;
}

export function verifyRepositoryNodeVersion(
  workspaceRoot = process.cwd(),
  options: VerifyNodeOptions = {},
): void {
  const root = resolve(workspaceRoot);
  const toolVersions = readRegularUtf8(join(root, ".tool-versions"), ".tool-versions");
  let secondaryPinnedVersion: string | undefined;
  if (options.secondaryVersionFile !== undefined) {
    secondaryPinnedVersion = readRegularUtf8(
      resolveSafeRelativePath(root, options.secondaryVersionFile),
      options.secondaryVersionFile,
    );
  }
  const problems = nodeVersionProblems(toolVersions, process.versions.node, {
    secondaryPinnedVersion,
    secondaryLabel: options.secondaryVersionFile,
  });
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
}

function parseCliOptions(argv: readonly string[]): {
  readonly root: string;
  readonly secondaryVersionFile?: string;
} {
  let root = process.cwd();
  let secondaryVersionFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory path");
      root = resolve(next);
      i += 1;
    } else if (arg === "--secondary-version-file") {
      const next = argv[i + 1];
      if (!next) throw new Error("--secondary-version-file requires a relative path");
      secondaryVersionFile = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { root, secondaryVersionFile };
}

if (import.meta.main) {
  try {
    const { root, secondaryVersionFile } = parseCliOptions(process.argv.slice(2));
    verifyRepositoryNodeVersion(root, { secondaryVersionFile });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}
