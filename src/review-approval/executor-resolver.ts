import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ExecutorFreezeConfig } from "../config.ts";
import { isFrozenExecutorPath, parseStrictJsonObject } from "./executor-policy.ts";

export const INDEX_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".d.ts",
  ".d.mts",
  ".d.cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".node",
] as const;
export const FILE_EXTENSIONS = ["", ...INDEX_EXTENSIONS, ".wasm"] as const;
export const UNSAFE_SPECIFIER_PATTERN = /[\x00-\x1f\x7f\\?#%]/;

const BARE_PACKAGE_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const JS_TO_TS_MAP: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx", ".ts", ".d.ts"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/i;
const TS_TO_DECLARATION_MAP: Readonly<Record<string, readonly string[]>> = {
  ".ts": [".d.ts"],
  ".tsx": [".d.ts"],
  ".mts": [".d.mts"],
  ".cts": [".d.cts"],
};
const MANIFEST_STRING_FIELDS = ["main", "module", "types", "typings"] as const;
const UNSAFE_RELATIVE_PATH_PATTERN = /[\x00-\x1f\x7f\\]/;

export function toPosixRelative(repositoryRoot: string, absolutePath: string): string {
  return path.relative(repositoryRoot, absolutePath).split(path.sep).join("/");
}

export function isInsideCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export function verifyCanonicalRoot(canonicalRoot: string, problems: string[]): boolean {
  try {
    if (!lstatSync(canonicalRoot).isDirectory()) {
      problems.push(`Canonical repository root is not a regular directory: "${canonicalRoot}"`);
      return false;
    }
    if (realpathSync(canonicalRoot) !== canonicalRoot) {
      problems.push(`Repository root is not canonical: "${canonicalRoot}"`);
      return false;
    }
    return true;
  } catch {
    problems.push(`Canonical repository root cannot be verified: "${canonicalRoot}"`);
    return false;
  }
}

export function hasCanonicalRegularStat(
  canonicalRoot: string,
  candidateAbsolute: string,
  kind: "file" | "directory",
):
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly reason: string } {
  if (!isInsideCanonicalRoot(canonicalRoot, candidateAbsolute)) {
    return { ok: false, reason: "escapes repository root" };
  }
  const relativePath = toPosixRelative(canonicalRoot, candidateAbsolute);
  if (UNSAFE_RELATIVE_PATH_PATTERN.test(relativePath) || (kind === "file" && relativePath === "")) {
    return { ok: false, reason: "contains unsafe path characters" };
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(candidateAbsolute);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
    return { ok: false, reason: `not a regular ${kind}` };
  }
  if (kind === "file" && stat.nlink > 1) {
    return { ok: false, reason: "hardlinked file" };
  }
  try {
    if (realpathSync(candidateAbsolute) !== candidateAbsolute) {
      return { ok: false, reason: "traverses a symbolic link" };
    }
  } catch {
    return { ok: false, reason: "cannot resolve canonical path" };
  }
  return { ok: true, relativePath };
}

function verifyCanonicalEntry(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  kind: "file" | "directory",
  label: string,
  problems: string[],
): string | null {
  const candidateAbsolute = path.resolve(baseDirectory, target);
  const check = hasCanonicalRegularStat(canonicalRoot, candidateAbsolute, kind);
  if (!check.ok) {
    problems.push(`${label} references invalid ${kind} "${target}" (${check.reason})`);
    return null;
  }
  return candidateAbsolute;
}

export function verifyCanonicalRegularFile(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  problems: string[],
): string | null {
  return verifyCanonicalEntry(canonicalRoot, baseDirectory, target, "file", label, problems);
}

export function verifyCanonicalFrozenFile(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): string | null {
  const resolved = verifyCanonicalEntry(
    canonicalRoot,
    baseDirectory,
    target,
    "file",
    label,
    problems,
  );
  if (!resolved) return null;
  const relativePath = toPosixRelative(canonicalRoot, resolved);
  if (!isFrozenExecutorPath(relativePath, config)) {
    problems.push(`${label} references non-frozen file "${relativePath}"`);
    return null;
  }
  return resolved;
}

export function verifyCanonicalFrozenDirectory(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  problems: string[],
): string | null {
  return verifyCanonicalEntry(canonicalRoot, baseDirectory, target, "directory", label, problems);
}

export function collectRegularDirectoryFiles(
  canonicalRoot: string,
  directoryPath: string,
  problems: string[],
): string[] {
  const results: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(directoryPath, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  } catch {
    problems.push(
      `Frozen directory cannot be read: "${toPosixRelative(canonicalRoot, directoryPath)}"`,
    );
    return results;
  }
  for (const entry of entries) {
    const fullPath = path.join(directoryPath, entry.name);
    const relativePath = toPosixRelative(canonicalRoot, fullPath);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(fullPath);
    } catch {
      problems.push(`Frozen directory entry cannot be inspected: "${relativePath}"`);
      continue;
    }
    if (stat.isSymbolicLink())
      problems.push(`Frozen directory contains symlink: "${relativePath}"`);
    else if (stat.isDirectory()) {
      results.push(...collectRegularDirectoryFiles(canonicalRoot, fullPath, problems));
    } else if (stat.isFile()) {
      const check = hasCanonicalRegularStat(canonicalRoot, fullPath, "file");
      if (check.ok) results.push(fullPath);
      else problems.push(`Frozen file "${relativePath}" ${check.reason}`);
    } else {
      problems.push(`Frozen directory contains non-regular entry: "${relativePath}"`);
    }
  }
  return results;
}

export function extractBarePackageName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith("/") ||
    specifier.includes(":") ||
    UNSAFE_SPECIFIER_PATTERN.test(specifier)
  ) {
    return null;
  }
  const parts = specifier.split("/");
  const prefixLength = specifier.startsWith("@") ? 2 : 1;
  if (parts.length < prefixLength) return null;
  const candidate = parts.slice(0, prefixLength).join("/");
  if (!BARE_PACKAGE_PATTERN.test(candidate)) return null;
  return parts
    .slice(prefixLength)
    .some((segment) => !segment || segment === "." || segment === "..")
    ? null
    : candidate;
}

function addFileVariants(
  candidates: Set<string>,
  basePath: string,
  fromDeclarationFile = false,
  substitutionShadowCandidates?: Set<string>,
): void {
  const match = /\.(?:js|jsx|mjs|cjs)$/i.exec(basePath);
  if (match) {
    const stem = basePath.slice(0, -match[0].length);
    for (const replacement of JS_TO_TS_MAP[match[0].toLowerCase()] ?? []) {
      const shadowPath = `${stem}${replacement}`;
      candidates.add(shadowPath);
      substitutionShadowCandidates?.add(shadowPath);
    }
  }
  if (fromDeclarationFile && !DECLARATION_FILE_PATTERN.test(basePath)) {
    const declarationMatch = /\.(?:ts|tsx|mts|cts)$/i.exec(basePath);
    if (declarationMatch) {
      const stem = basePath.slice(0, -declarationMatch[0].length);
      for (const replacement of TS_TO_DECLARATION_MAP[declarationMatch[0].toLowerCase()] ?? []) {
        const shadowPath = `${stem}${replacement}`;
        candidates.add(shadowPath);
        substitutionShadowCandidates?.add(shadowPath);
      }
    }
  }
  for (const extension of FILE_EXTENSIONS) candidates.add(`${basePath}${extension}`);
}

function isDirectoryOnlySpecifier(specifier: string): boolean {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.endsWith("/") ||
    specifier.endsWith("/.") ||
    specifier.endsWith("/..")
  );
}

function addDirectoryVariants(candidates: Set<string>, basePath: string): void {
  candidates.add(path.join(basePath, "package.json"));
  for (const extension of INDEX_EXTENSIONS)
    candidates.add(path.join(basePath, `index${extension}`));
}

function addManifestCandidates(
  canonicalRoot: string,
  basePath: string,
  fromRelativePath: string,
  config: ExecutorFreezeConfig,
  candidates: Set<string>,
  problems: string[],
): { readonly path: string; readonly validFrozen: boolean; readonly hadProblem: boolean } | null {
  const packageJsonPath = path.join(basePath, "package.json");
  try {
    lstatSync(packageJsonPath);
  } catch {
    return null;
  }
  candidates.add(packageJsonPath);
  const check = hasCanonicalRegularStat(canonicalRoot, packageJsonPath, "file");
  if (!check.ok || !isFrozenExecutorPath(check.relativePath, config)) {
    return { path: packageJsonPath, validFrozen: false, hadProblem: true };
  }
  const parsed = parseStrictJsonObject(check.relativePath, readFileSync(packageJsonPath, "utf8"));
  if (typeof parsed === "string") {
    problems.push(`Frozen module "${fromRelativePath}" manifest error: ${parsed}`);
    return { path: packageJsonPath, validFrozen: false, hadProblem: true };
  }
  const label = `Frozen module "${fromRelativePath}" manifest "${check.relativePath}"`;
  const targets: string[] = [];
  let hadProblem = false;
  for (const field of MANIFEST_STRING_FIELDS) {
    if (!Object.hasOwn(parsed, field) || parsed[field] === undefined) continue;
    const value = parsed[field];
    if (typeof value !== "string" || !value || UNSAFE_SPECIFIER_PATTERN.test(value)) {
      problems.push(`${label} has invalid "${field}" entrypoint`);
      hadProblem = true;
    } else targets.push(value);
  }
  for (const entry of targets) {
    const targetBase = path.resolve(basePath, entry);
    const relativeTarget = toPosixRelative(canonicalRoot, targetBase);
    if (!isInsideCanonicalRoot(canonicalRoot, targetBase)) {
      problems.push(`${label} entrypoint "${entry}" escapes repository root`);
      hadProblem = true;
      continue;
    }
    const expanded = new Set<string>();
    if (!isDirectoryOnlySpecifier(entry)) addFileVariants(expanded, targetBase);
    addDirectoryVariants(expanded, targetBase);
    let foundAny = false;
    for (const candidate of expanded) {
      candidates.add(candidate);
      try {
        if (!lstatSync(candidate).isDirectory()) foundAny = true;
      } catch {
        // Ignore missing candidate variants.
      }
    }
    if (!foundAny && !isFrozenExecutorPath(relativeTarget, config)) {
      problems.push(
        `${label} entrypoint "${entry}" references non-frozen path "${relativeTarget}"`,
      );
      hadProblem = true;
    }
  }
  return { path: packageJsonPath, validFrozen: true, hadProblem };
}

export function resolveAllLocalCandidates(
  canonicalRoot: string,
  fromFile: string,
  fromRelativePath: string,
  specifier: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): {
  readonly existing: string[];
  readonly absent: string[];
  readonly exactMatch: boolean;
  readonly absentSubstitutionShadows: string[];
  readonly unresolvedPackageMain: boolean;
} {
  const basePath = path.resolve(path.dirname(fromFile), specifier);
  const candidates = new Set<string>();
  const substitutionShadowCandidates = new Set<string>();
  if (isDirectoryOnlySpecifier(specifier)) {
    try {
      if (lstatSync(basePath).isSymbolicLink()) candidates.add(basePath);
    } catch {
      // Missing directories are reported as unresolved.
    }
  } else {
    addFileVariants(
      candidates,
      basePath,
      DECLARATION_FILE_PATTERN.test(fromFile),
      substitutionShadowCandidates,
    );
  }
  addDirectoryVariants(candidates, basePath);
  const entry = addManifestCandidates(
    canonicalRoot,
    basePath,
    fromRelativePath,
    config,
    candidates,
    problems,
  );
  const existing: string[] = [];
  const absent: string[] = [];
  const existingSet = new Set<string>();
  for (const candidate of candidates) {
    try {
      if (candidate === entry?.path || !lstatSync(candidate).isDirectory()) {
        existing.push(candidate);
        existingSet.add(candidate);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        absent.push(candidate);
      } else if (code !== "ENOTDIR") {
        const displayPath = isInsideCanonicalRoot(canonicalRoot, candidate)
          ? toPosixRelative(canonicalRoot, candidate)
          : candidate;
        problems.push(
          `Frozen module "${fromRelativePath}" cannot inspect candidate "${displayPath}" (${String(code ?? error)})`,
        );
      }
    }
  }
  const exactMatch = !isDirectoryOnlySpecifier(specifier) && existingSet.has(basePath);
  const absentSubstitutionShadows = [...substitutionShadowCandidates].filter(
    (candidate) => !existingSet.has(candidate),
  );
  const unresolvedPackageMain =
    entry !== null &&
    entry.validFrozen &&
    !entry.hadProblem &&
    existing.every((item) => item === entry.path);
  return { existing, absent, exactMatch, absentSubstitutionShadows, unresolvedPackageMain };
}
