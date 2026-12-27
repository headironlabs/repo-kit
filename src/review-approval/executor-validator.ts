import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS,
  DEFAULT_FROZEN_PACKAGE_JSON_FIELDS,
  isFrozenExecutorPath,
} from "./executor-policy.ts";

export interface ExtractedModuleSpecifiers {
  readonly localSpecifiers: readonly string[];
  readonly bareSpecifiers: readonly string[];
  readonly hasDynamicNonLiteralSpecifier: boolean;
}

const SCRIPT_PATH_PATTERN =
  /(?:\.github\/review-approval|tools|scripts|src)\/[A-Za-z0-9._/-]+\.(?:ts|mts|cts|js|mjs|cjs|sh)/g;
const NODE_RUN_PATTERN = /node\s+--run\s+([A-Za-z0-9:_-]+)/g;
const MODULE_EXTENSIONS = ["", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"] as const;
const SOURCE_FILE_PATTERN = /\.(?:ts|mts|cts|js|mjs|cjs)$/;
const TEST_FILE_PATTERN = /\.test\.[cm]?[jt]s$/;

function toPosixRelative(repositoryRoot: string, absolutePath: string): string {
  return path.relative(repositoryRoot, absolutePath).split(path.sep).join("/");
}

function isInsideCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function extractBarePackageName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function scriptKindFor(filePath: string): ts.ScriptKind {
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
  let hasDynamicNonLiteralSpecifier = false;

  const classify = (specifier: string): void => {
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      localSpecifiers.push(specifier);
    } else if (!isBuiltin(specifier)) {
      bareSpecifiers.push(specifier);
    }
  };

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      classify(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      if (ts.isStringLiteral(node.moduleReference.expression)) {
        classify(node.moduleReference.expression.text);
      } else {
        hasDynamicNonLiteralSpecifier = true;
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequireCall) {
        if (node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
          classify(node.arguments[0]!.text);
        } else {
          hasDynamicNonLiteralSpecifier = true;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { localSpecifiers, bareSpecifiers, hasDynamicNonLiteralSpecifier };
}

function collectRegularDirectoryFiles(
  repositoryRoot: string,
  directoryPath: string,
  problems: string[],
): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    const fullPath = path.join(directoryPath, entry.name);
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      problems.push(
        `Frozen directory contains symlink: "${toPosixRelative(repositoryRoot, fullPath)}"`,
      );
    } else if (stat.isDirectory()) {
      results.push(...collectRegularDirectoryFiles(repositoryRoot, fullPath, problems));
    } else if (stat.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function resolveRegularLocalModule(fromFile: string, specifier: string): string | null {
  const basePath = path.resolve(path.dirname(fromFile), specifier);
  const candidates: string[] = [];
  for (const extension of MODULE_EXTENSIONS) {
    candidates.push(`${basePath}${extension}`);
  }
  const rewrittenTs = basePath.replace(/\.(?:m|c)?js$/, (match) =>
    match === ".mjs" ? ".mts" : match === ".cjs" ? ".cts" : ".ts",
  );
  if (rewrittenTs !== basePath) {
    candidates.push(rewrittenTs);
  }
  for (const extension of [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]) {
    candidates.push(path.join(basePath, `index${extension}`));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && lstatSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function checkManifestFile(
  canonicalRoot: string,
  relativePath: string,
  config: ExecutorFreezeConfig,
  isRootManifest: boolean,
): string[] {
  const problems: string[] = [];
  const fullPath = path.join(canonicalRoot, relativePath);
  if (!existsSync(fullPath) || !lstatSync(fullPath).isFile()) {
    return [`Missing regular file ${relativePath}`];
  }
  if (!isInsideCanonicalRoot(canonicalRoot, realpathSync(fullPath))) {
    return [`Manifest escapes repository root: "${relativePath}"`];
  }
  const manifestObject = JSON.parse(readFileSync(fullPath, "utf8")) as Record<string, unknown>;
  const scriptsRaw = manifestObject.scripts;
  const scripts =
    scriptsRaw && typeof scriptsRaw === "object" && !Array.isArray(scriptsRaw)
      ? (scriptsRaw as Record<string, unknown>)
      : {};
  const forbiddenHooks = config.forbiddenLifecycleScripts ?? DEFAULT_FORBIDDEN_LIFECYCLE_SCRIPTS;
  for (const hook of forbiddenHooks) {
    if (Object.hasOwn(scripts, hook)) {
      problems.push(`${relativePath} contains forbidden lifecycle script "${hook}"`);
    }
  }
  if (!isRootManifest) return problems;

  const frozenFields = config.frozenPackageJsonFields ?? DEFAULT_FROZEN_PACKAGE_JSON_FIELDS;
  for (const field of frozenFields) {
    if (!(field in manifestObject)) {
      problems.push(`package.json missing frozen field "${field}"`);
    }
  }
  for (const scriptName of config.frozenPackageJsonScripts) {
    const value = scripts[scriptName];
    if (typeof value !== "string") {
      problems.push(`package.json missing frozen script "${scriptName}"`);
      continue;
    }
    for (const prefix of ["pre", "post"] as const) {
      if (Object.hasOwn(scripts, `${prefix}${scriptName}`)) {
        problems.push(`package.json contains forbidden hook "${prefix}${scriptName}"`);
      }
    }
    for (const match of value.matchAll(SCRIPT_PATH_PATTERN)) {
      const target = match[0];
      const targetAbsolute = path.join(canonicalRoot, target);
      if (!existsSync(targetAbsolute) || !lstatSync(targetAbsolute).isFile()) {
        problems.push(
          `Frozen script "${scriptName}" references missing or non-regular "${target}"`,
        );
      } else if (!isFrozenExecutorPath(target, config)) {
        problems.push(`Frozen script "${scriptName}" references non-frozen path "${target}"`);
      }
    }
  }
  return problems;
}

function checkWorkflowFiles(canonicalRoot: string, config: ExecutorFreezeConfig): string[] {
  const problems: string[] = [];
  const workflowsDirectory = path.join(canonicalRoot, ".github/workflows");
  if (!existsSync(workflowsDirectory)) return ["Missing .github/workflows directory"];
  if (!lstatSync(workflowsDirectory).isDirectory()) {
    return [".github/workflows must be a regular directory"];
  }
  for (const filePath of collectRegularDirectoryFiles(
    canonicalRoot,
    workflowsDirectory,
    problems,
  )) {
    if (!/\.ya?ml$/.test(filePath)) continue;
    const relativeWorkflow = toPosixRelative(canonicalRoot, filePath);
    const content = readFileSync(filePath, "utf8");
    for (const match of content.matchAll(SCRIPT_PATH_PATTERN)) {
      const target = match[0];
      const targetAbsolute = path.join(canonicalRoot, target);
      if (!existsSync(targetAbsolute) || !lstatSync(targetAbsolute).isFile()) {
        problems.push(
          `Workflow "${relativeWorkflow}" references missing or non-regular path "${target}"`,
        );
      } else if (!isFrozenExecutorPath(target, config)) {
        problems.push(`Workflow "${relativeWorkflow}" references non-frozen path "${target}"`);
      }
    }
    for (const match of content.matchAll(NODE_RUN_PATTERN)) {
      const scriptName = match[1]!;
      if (!config.frozenPackageJsonScripts.includes(scriptName)) {
        problems.push(`Workflow "${relativeWorkflow}" runs non-frozen script "${scriptName}"`);
      }
    }
  }
  return problems;
}

function checkTransitiveClosure(canonicalRoot: string, config: ExecutorFreezeConfig): string[] {
  const problems: string[] = [];
  const allowedBareImports = new Set(config.allowedBareImports);
  const queue: string[] = [];
  for (const relativePath of config.exactFiles) {
    if (SOURCE_FILE_PATTERN.test(relativePath)) {
      queue.push(path.join(canonicalRoot, relativePath));
    }
  }
  for (const prefix of config.prefixes) {
    const directoryPath = path.join(canonicalRoot, prefix);
    if (!existsSync(directoryPath) || !lstatSync(directoryPath).isDirectory()) continue;
    for (const filePath of collectRegularDirectoryFiles(canonicalRoot, directoryPath, problems)) {
      if (SOURCE_FILE_PATTERN.test(filePath) && !TEST_FILE_PATTERN.test(filePath)) {
        queue.push(filePath);
      }
    }
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const currentFile = queue.shift()!;
    if (visited.has(currentFile) || !existsSync(currentFile) || currentFile.endsWith(".json")) {
      continue;
    }
    visited.add(currentFile);
    const relativeCurrent = toPosixRelative(canonicalRoot, currentFile);
    if (!isInsideCanonicalRoot(canonicalRoot, realpathSync(currentFile))) {
      problems.push(`Frozen module escapes repository root: "${relativeCurrent}"`);
      continue;
    }
    const extracted = extractModuleSpecifiers(currentFile, readFileSync(currentFile, "utf8"));
    if (extracted.hasDynamicNonLiteralSpecifier) {
      problems.push(`Frozen module "${relativeCurrent}" contains a non-literal import or require`);
    }
    for (const specifier of extracted.bareSpecifiers) {
      const packageName = extractBarePackageName(specifier);
      if (!allowedBareImports.has(packageName)) {
        problems.push(
          `Frozen module "${relativeCurrent}" imports unallowlisted package "${packageName}"`,
        );
      }
    }
    for (const specifier of extracted.localSpecifiers) {
      const resolved = resolveRegularLocalModule(currentFile, specifier);
      if (!resolved) {
        problems.push(
          `Frozen module "${relativeCurrent}" has unresolved local import "${specifier}"`,
        );
        continue;
      }
      const canonicalTarget = realpathSync(resolved);
      const targetRelative = toPosixRelative(canonicalRoot, canonicalTarget);
      if (
        !isInsideCanonicalRoot(canonicalRoot, canonicalTarget) ||
        !isFrozenExecutorPath(targetRelative, config)
      ) {
        problems.push(
          `Frozen module "${relativeCurrent}" imports non-frozen file "${targetRelative}"`,
        );
        continue;
      }
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }
  return problems;
}

export function validateExecutorFreeze(
  repositoryRoot: string,
  config: ExecutorFreezeConfig,
): string[] {
  const canonicalRoot = realpathSync(repositoryRoot);
  const problems: string[] = [];
  for (const relativePath of config.exactFiles) {
    const fullPath = path.join(canonicalRoot, relativePath);
    if (!existsSync(fullPath) || !lstatSync(fullPath).isFile()) {
      problems.push(`Frozen exactFiles entry missing or not a regular file: "${relativePath}"`);
    } else if (!isInsideCanonicalRoot(canonicalRoot, realpathSync(fullPath))) {
      problems.push(`Frozen exactFiles entry escapes repository root: "${relativePath}"`);
    }
  }
  for (const prefix of config.prefixes) {
    const fullPath = path.join(canonicalRoot, prefix);
    if (!existsSync(fullPath) || !lstatSync(fullPath).isDirectory()) {
      problems.push(`Frozen prefix missing or not a regular directory: "${prefix}"`);
    } else if (!isInsideCanonicalRoot(canonicalRoot, realpathSync(fullPath))) {
      problems.push(`Frozen prefix escapes repository root: "${prefix}"`);
    }
  }
  problems.push(...checkManifestFile(canonicalRoot, "package.json", config, true));
  for (const manifestPath of config.frozenWorkspaceManifests ?? []) {
    problems.push(...checkManifestFile(canonicalRoot, manifestPath, config, false));
  }
  problems.push(...checkWorkflowFiles(canonicalRoot, config));
  problems.push(...checkTransitiveClosure(canonicalRoot, config));
  return problems;
}
