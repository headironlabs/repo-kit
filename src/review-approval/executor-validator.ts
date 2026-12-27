import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import type { ExecutorFreezeConfig } from "../config.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";

export interface ExtractedModuleSpecifiers {
  readonly localSpecifiers: readonly string[];
  readonly bareSpecifiers: readonly string[];
  readonly invalidSpecifiers: readonly string[];
  readonly hasDynamicNonLiteralSpecifier: boolean;
}

const BARE_PACKAGE_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const INDEX_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const MODULE_EXTENSIONS = ["", ...INDEX_EXTENSIONS, ".json"] as const;
const TS_EXTENSION_MAP: Readonly<Record<string, string>> = {
  ".mjs": ".mts",
  ".cjs": ".cts",
  ".jsx": ".tsx",
};
export const SOURCE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
export const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]sx?$/;

export function toPosixRelative(repositoryRoot: string, absolutePath: string): string {
  return path.relative(repositoryRoot, absolutePath).split(path.sep).join("/");
}

export function isInsideCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function hasCanonicalRegularStat(
  canonicalRoot: string,
  candidateAbsolute: string,
  kind: "file" | "directory",
):
  | { readonly ok: true; readonly relativePath: string }
  | { readonly ok: false; readonly reason: string } {
  if (!isInsideCanonicalRoot(canonicalRoot, candidateAbsolute)) {
    return { ok: false, reason: `escapes repository root` };
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(candidateAbsolute);
  } catch {
    return { ok: false, reason: `missing` };
  }
  if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
    return { ok: false, reason: `not a regular ${kind}` };
  }
  let realPath: string;
  try {
    realPath = realpathSync(candidateAbsolute);
  } catch {
    return { ok: false, reason: `cannot resolve canonical path` };
  }
  if (realPath !== candidateAbsolute) {
    return { ok: false, reason: `traverses a symbolic link` };
  }
  return { ok: true, relativePath: toPosixRelative(canonicalRoot, candidateAbsolute) };
}

export function verifyCanonicalRegularFile(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  problems: string[],
): string | null {
  const candidateAbsolute = path.resolve(baseDirectory, target);
  const check = hasCanonicalRegularStat(canonicalRoot, candidateAbsolute, "file");
  if (!check.ok) {
    problems.push(`${label} references invalid file "${target}" (${check.reason})`);
    return null;
  }
  return candidateAbsolute;
}

export function verifyCanonicalFrozenFile(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): string | null {
  const candidateAbsolute = verifyCanonicalRegularFile(
    canonicalRoot,
    baseDirectory,
    target,
    label,
    problems,
  );
  if (!candidateAbsolute) return null;
  const relativePath = toPosixRelative(canonicalRoot, candidateAbsolute);
  if (!isFrozenExecutorPath(relativePath, config)) {
    problems.push(`${label} references non-frozen file "${relativePath}"`);
    return null;
  }
  return candidateAbsolute;
}

export function verifyCanonicalFrozenDirectory(
  canonicalRoot: string,
  baseDirectory: string,
  target: string,
  label: string,
  problems: string[],
): string | null {
  const candidateAbsolute = path.resolve(baseDirectory, target);
  const check = hasCanonicalRegularStat(canonicalRoot, candidateAbsolute, "directory");
  if (!check.ok) {
    problems.push(`${label} references invalid directory "${target}" (${check.reason})`);
    return null;
  }
  return candidateAbsolute;
}

export function collectRegularDirectoryFiles(
  canonicalRoot: string,
  directoryPath: string,
  problems: string[],
): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    const fullPath = path.join(directoryPath, entry.name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      problems.push(
        `Frozen directory contains symlink: "${toPosixRelative(canonicalRoot, fullPath)}"`,
      );
    } else if (stat.isDirectory()) {
      results.push(...collectRegularDirectoryFiles(canonicalRoot, fullPath, problems));
    } else if (stat.isFile()) {
      const check = hasCanonicalRegularStat(canonicalRoot, fullPath, "file");
      if (check.ok) results.push(fullPath);
      else
        problems.push(`Frozen file "${toPosixRelative(canonicalRoot, fullPath)}" ${check.reason}`);
    }
  }
  return results;
}

function extractBarePackageName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith("/") ||
    specifier.startsWith("\\") ||
    specifier.includes(":")
  ) {
    return null;
  }
  const parts = specifier.split("/");
  const candidate = specifier.startsWith("@")
    ? parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : ""
    : (parts[0] ?? "");
  return BARE_PACKAGE_PATTERN.test(candidate) ? candidate : null;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return /\.(?:ts|mts|cts)$/.test(filePath) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

export function extractModuleSpecifiers(
  filePath: string,
  sourceText: string,
): ExtractedModuleSpecifiers {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const localSpecifiers: string[] = [];
  const bareSpecifiers: string[] = [];
  const invalidSpecifiers: string[] = [];
  let hasDynamicNonLiteralSpecifier = false;

  const classify = (specifier: string): void => {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      localSpecifiers.push(specifier);
    } else if (!isBuiltin(specifier)) {
      if (extractBarePackageName(specifier) === null) invalidSpecifiers.push(specifier);
      else bareSpecifiers.push(specifier);
    }
  };

  const handleCall = (node: ts.CallExpression): void => {
    const callee = unwrapExpression(node.expression);
    if (callee.kind === ts.SyntaxKind.ImportKeyword) {
      if (
        node.arguments.length >= 1 &&
        node.arguments.length <= 2 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        classify(node.arguments[0]!.text);
      } else hasDynamicNonLiteralSpecifier = true;
      return;
    }
    if (ts.isIdentifier(callee)) {
      if (callee.text === "createRequire") {
        hasDynamicNonLiteralSpecifier = true;
        return;
      }
      if (callee.text === "require") {
        if (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
          classify(node.arguments[0]!.text);
        } else hasDynamicNonLiteralSpecifier = true;
      }
      return;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const objectExpression = unwrapExpression(callee.expression);
      const property = callee.name.text;
      if (
        ts.isIdentifier(objectExpression) &&
        objectExpression.text === "require" &&
        property === "resolve"
      ) {
        if (
          node.arguments.length >= 1 &&
          node.arguments.length <= 2 &&
          ts.isStringLiteral(node.arguments[0]!)
        ) {
          classify(node.arguments[0]!.text);
        } else hasDynamicNonLiteralSpecifier = true;
      } else if (
        ts.isIdentifier(objectExpression) &&
        objectExpression.text === "module" &&
        property === "require"
      ) {
        if (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
          classify(node.arguments[0]!.text);
        } else hasDynamicNonLiteralSpecifier = true;
      } else if (
        (ts.isIdentifier(objectExpression) &&
          objectExpression.text === "process" &&
          property === "dlopen") ||
        property === "createRequire"
      ) {
        hasDynamicNonLiteralSpecifier = true;
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      classify(node.moduleSpecifier.text);
      if (
        ts.isImportDeclaration(node) &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const element of node.importClause.namedBindings.elements) {
          if ((element.propertyName?.text ?? element.name.text) === "createRequire") {
            hasDynamicNonLiteralSpecifier = true;
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      if (ts.isStringLiteral(node.moduleReference.expression))
        classify(node.moduleReference.expression.text);
      else hasDynamicNonLiteralSpecifier = true;
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        classify(node.argument.literal.text);
      } else hasDynamicNonLiteralSpecifier = true;
    } else if (ts.isCallExpression(node)) {
      handleCall(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { localSpecifiers, bareSpecifiers, invalidSpecifiers, hasDynamicNonLiteralSpecifier };
}

function addModuleCandidateVariants(candidates: Set<string>, basePath: string): void {
  const rewrittenTs = basePath.replace(
    /\.(?:m|c)?jsx?$/,
    (match) => TS_EXTENSION_MAP[match] ?? ".ts",
  );
  if (rewrittenTs !== basePath) candidates.add(rewrittenTs);
  for (const extension of MODULE_EXTENSIONS) candidates.add(`${basePath}${extension}`);
  for (const extension of INDEX_EXTENSIONS) {
    candidates.add(path.join(basePath, `index${extension}`));
  }
}

function addPackageMainCandidates(
  canonicalRoot: string,
  basePath: string,
  fromRelativePath: string,
  config: ExecutorFreezeConfig,
  candidates: Set<string>,
  problems: string[],
): { readonly path: string; readonly validFrozen: boolean } | null {
  const packageJsonPath = path.join(basePath, "package.json");
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(packageJsonPath);
  } catch {
    return null;
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return null;
  candidates.add(packageJsonPath);
  const packageCheck = hasCanonicalRegularStat(canonicalRoot, packageJsonPath, "file");
  if (!packageCheck.ok || !isFrozenExecutorPath(packageCheck.relativePath, config)) {
    return { path: packageJsonPath, validFrozen: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    problems.push(
      `Frozen module "${fromRelativePath}" has unreadable "${packageCheck.relativePath}"`,
    );
    return { path: packageJsonPath, validFrozen: false };
  }
  const main =
    typeof parsed === "object" && parsed !== null && "main" in parsed ? parsed.main : null;
  if (typeof main === "string" && main.length > 0) {
    addModuleCandidateVariants(candidates, path.resolve(basePath, main));
  }
  return { path: packageJsonPath, validFrozen: true };
}

function resolveAllLocalCandidates(
  canonicalRoot: string,
  fromFile: string,
  fromRelativePath: string,
  specifier: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): { readonly existing: string[]; readonly unresolvedPackageMain: boolean } {
  const basePath = path.resolve(path.dirname(fromFile), specifier);
  const candidates = new Set<string>();
  addModuleCandidateVariants(candidates, basePath);
  const packageEntry = addPackageMainCandidates(
    canonicalRoot,
    basePath,
    fromRelativePath,
    config,
    candidates,
    problems,
  );
  const existing: string[] = [];
  for (const candidate of candidates) {
    try {
      const stat = lstatSync(candidate);
      if (stat.isFile() || stat.isSymbolicLink()) existing.push(candidate);
    } catch {
      // Ignore missing entries or entries removed concurrently during scan.
    }
  }
  const unresolvedPackageMain =
    packageEntry !== null &&
    packageEntry.validFrozen &&
    existing.every((candidate) => candidate === packageEntry.path);
  return { existing, unresolvedPackageMain };
}

export function checkTransitiveClosure(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  initialRoots: readonly string[],
  problems: string[],
): void {
  const allowedBareImports = new Set(config.allowedBareImports);
  const queue = [...initialRoots];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile) || currentFile.endsWith(".json")) continue;
    const check = hasCanonicalRegularStat(canonicalRoot, currentFile, "file");
    if (!check.ok) continue;
    visited.add(currentFile);
    const extracted = extractModuleSpecifiers(currentFile, readFileSync(currentFile, "utf8"));
    if (extracted.hasDynamicNonLiteralSpecifier) {
      problems.push(
        `Frozen module "${check.relativePath}" contains a dynamic or non-literal loader reference`,
      );
    }
    for (const invalid of extracted.invalidSpecifiers) {
      problems.push(`Frozen module "${check.relativePath}" uses invalid specifier "${invalid}"`);
    }
    for (const specifier of extracted.bareSpecifiers) {
      const packageName = extractBarePackageName(specifier)!;
      if (!allowedBareImports.has(packageName)) {
        problems.push(
          `Frozen module "${check.relativePath}" imports unallowlisted package "${packageName}"`,
        );
      }
    }
    for (const specifier of extracted.localSpecifiers) {
      const { existing: resolvedCandidates, unresolvedPackageMain } = resolveAllLocalCandidates(
        canonicalRoot,
        currentFile,
        check.relativePath,
        specifier,
        config,
        problems,
      );
      if (resolvedCandidates.length === 0) {
        problems.push(
          `Frozen module "${check.relativePath}" has unresolved local import "${specifier}"`,
        );
        continue;
      }
      for (const candidate of resolvedCandidates) {
        const verified = verifyCanonicalFrozenFile(
          canonicalRoot,
          canonicalRoot,
          toPosixRelative(canonicalRoot, candidate),
          `Frozen module "${check.relativePath}"`,
          config,
          problems,
        );
        if (verified && SOURCE_FILE_PATTERN.test(verified) && !visited.has(verified)) {
          queue.push(verified);
        }
      }
      if (unresolvedPackageMain) {
        problems.push(
          `Frozen module "${check.relativePath}" has unresolved local import "${specifier}"`,
        );
      }
    }
  }
}

export function collectFrozenClosureRoots(
  canonicalRoot: string,
  config: ExecutorFreezeConfig,
  problems: string[],
): string[] {
  const closureRoots: string[] = [];
  for (const relativePath of config.exactFiles) {
    const verified = verifyCanonicalFrozenFile(
      canonicalRoot,
      canonicalRoot,
      relativePath,
      "Frozen exactFiles entry",
      config,
      problems,
    );
    if (verified && SOURCE_FILE_PATTERN.test(verified)) closureRoots.push(verified);
  }
  for (const prefix of config.prefixes) {
    const directoryPath = verifyCanonicalFrozenDirectory(
      canonicalRoot,
      canonicalRoot,
      prefix,
      "Frozen prefix",
      problems,
    );
    if (!directoryPath) continue;
    for (const filePath of collectRegularDirectoryFiles(canonicalRoot, directoryPath, problems)) {
      if (SOURCE_FILE_PATTERN.test(filePath) && !TEST_FILE_PATTERN.test(filePath)) {
        closureRoots.push(filePath);
      }
    }
  }
  return closureRoots;
}
