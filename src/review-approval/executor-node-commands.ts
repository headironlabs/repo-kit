import { lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import type { ExecutorFreezeConfig } from "../config.ts";
import type { ParsedNodeInvocation } from "./executor-cli-parser.ts";
import { hasNodeShebang, readRegularNoFollow } from "./executor-manifest.ts";
import { isFrozenExecutorPath } from "./executor-policy.ts";
import { UNSAFE_SPECIFIER_PATTERN } from "./executor-specifiers.ts";
import {
  SOURCE_FILE_PATTERN,
  extractBarePackageName,
  extractModuleSpecifiers,
  hasCanonicalRegularStat,
  isInsideCanonicalRoot,
  resolveAllLocalCandidates,
  toPosixRelative,
  verifyCanonicalFrozenFile,
} from "./executor-validator.ts";

export { hasNodeShebang };

export type EntrypointRegistrationMode = "none" | "source-or-shebang" | "node-file";
export type DelegatedScriptValidator = (
  scriptName: string,
  hadDynamicExpansion: boolean,
  directory: string,
  label: string,
) => void;

export interface CommandValidationState {
  readonly canonicalRoot: string;
  readonly config: ExecutorFreezeConfig;
  readonly allowedBareImports: ReadonlySet<string>;
  readonly explicitEntrypoints: Set<string>;
  readonly problems: string[];
  readonly verifiedByKey: Map<string, string | null>;
  readonly activeScripts: Set<string>;
  readonly validatedScripts: Set<string>;
  readonly visitedFiles: Set<string>;
}

const DANGEROUS_PRELOAD_BUILTINS = new Set(["module", "node:module", "vm", "node:vm"]);
// Keep child_process permitted because frozen workflow inline scripts invoke read-only probes.
const INLINE_FORBIDDEN_BUILTINS = new Set([
  "worker_threads",
  "node:worker_threads",
  "inspector",
  "node:inspector",
  "repl",
  "node:repl",
]);
const GLOB_METACHARACTER_PATTERN = /[*?]/;
const DISALLOWED_TEST_GLOB_PATTERN = /[[\]{}]/;

const hasErrorCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;
const addProblem = (state: CommandValidationState, label: string, detail: string): void => {
  state.problems.push(`${label} ${detail}`);
};

export function readRegularTextNoFollow(filePath: string): string | null {
  return readRegularNoFollow(filePath, (descriptor) => {
    const content = readFileSync(descriptor);
    return content.includes(0) ? null : content.toString("utf8");
  });
}

export function isUnderFrozenPrefix(relativePath: string, config: ExecutorFreezeConfig): boolean {
  if (!relativePath || relativePath === ".") return false;
  return config.prefixes.some((prefix) => {
    const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return relativePath === normalized.slice(0, -1) || relativePath.startsWith(normalized);
  });
}

export function verifyFrozenReference(
  state: CommandValidationState,
  directory: string,
  target: string,
  label: string,
  registrationMode: EntrypointRegistrationMode,
): string | null {
  const resolvedCandidate = path.resolve(directory, target);
  const cacheKey = isInsideCanonicalRoot(state.canonicalRoot, resolvedCandidate)
    ? toPosixRelative(state.canonicalRoot, resolvedCandidate)
    : resolvedCandidate;
  let verified: string | null;
  if (state.verifiedByKey.has(cacheKey)) verified = state.verifiedByKey.get(cacheKey)!;
  else {
    verified = verifyCanonicalFrozenFile(
      state.canonicalRoot,
      directory,
      target,
      label,
      state.config,
      state.problems,
    );
    state.verifiedByKey.set(cacheKey, verified);
  }
  if (!verified || registrationMode === "none" || verified.toLowerCase().endsWith(".json")) {
    return verified;
  }
  if (
    registrationMode === "node-file" ||
    SOURCE_FILE_PATTERN.test(verified) ||
    hasNodeShebang(verified)
  ) {
    state.explicitEntrypoints.add(toPosixRelative(state.canonicalRoot, verified));
  }
  return verified;
}

function inspectOptionalSegment(walkedPath: string, isLeaf: boolean): string | null {
  let metadata: Stats;
  try {
    metadata = lstatSync(walkedPath);
  } catch (error: unknown) {
    return hasErrorCode(error, "ENOENT") ? "missing" : "cannot inspect";
  }
  if (metadata.isSymbolicLink()) return "traverses a symbolic link";
  if (!isLeaf && !metadata.isDirectory()) return "has a non-directory ancestor";
  if (isLeaf && !metadata.isFile()) return "references a non-regular file";
  if (isLeaf && metadata.nlink > 1) return "references a hardlinked file";
  try {
    return realpathSync.native(walkedPath) === walkedPath ? null : "uses a non-canonical path";
  } catch {
    return "cannot resolve canonical path";
  }
}

export function validateOptionalFrozenPath(
  state: CommandValidationState,
  directory: string,
  target: string,
  label: string,
): void {
  if (
    !target ||
    target.includes("\0") ||
    target.endsWith("/") ||
    target.endsWith("/.") ||
    UNSAFE_SPECIFIER_PATTERN.test(target)
  ) {
    return addProblem(state, label, `references invalid optional frozen path "${target}"`);
  }
  const candidate = path.resolve(directory, target);
  if (!isInsideCanonicalRoot(state.canonicalRoot, candidate)) {
    return addProblem(state, label, `optional path "${target}" escapes repository root`);
  }
  const relativePath = toPosixRelative(state.canonicalRoot, candidate);
  if (!relativePath || !isFrozenExecutorPath(relativePath, state.config)) {
    return addProblem(state, label, `optional path "${target}" is not frozen`);
  }
  let walkedPath: string;
  let rawSegments: string[];
  if (target.startsWith("/")) {
    const rootPrefix = `${state.canonicalRoot}/`;
    if (!target.startsWith(rootPrefix)) {
      return addProblem(state, label, `optional path "${target}" escapes repository root`);
    }
    walkedPath = state.canonicalRoot;
    rawSegments = target.slice(rootPrefix.length).split("/");
  } else {
    walkedPath = directory;
    rawSegments = target.split("/");
  }
  for (let index = 0; index < rawSegments.length; index += 1) {
    const segment = rawSegments[index]!;
    if (!segment || segment === ".") continue;
    walkedPath = path.resolve(walkedPath, segment);
    if (!isInsideCanonicalRoot(state.canonicalRoot, walkedPath)) {
      return addProblem(state, label, `optional path "${target}" escapes repository root`);
    }
    const reason = inspectOptionalSegment(walkedPath, index === rawSegments.length - 1);
    if (reason === "missing") return;
    if (reason !== null) return addProblem(state, label, `optional path "${target}" ${reason}`);
  }
}

function resolveAndVerifyLocalModule(
  state: CommandValidationState,
  directory: string,
  specifier: string,
  label: string,
  description: string,
): void {
  if (!specifier || specifier.startsWith("/") || UNSAFE_SPECIFIER_PATTERN.test(specifier)) {
    return addProblem(state, label, `uses invalid ${description} "${specifier}"`);
  }
  const anchorFile = path.join(directory, "__command__.mjs");
  const { existing, unresolvedPackageMain } = resolveAllLocalCandidates(
    state.canonicalRoot,
    anchorFile,
    toPosixRelative(state.canonicalRoot, anchorFile),
    specifier,
    state.config,
    state.problems,
  );
  if (existing.length === 0) {
    return addProblem(state, label, `has unresolved ${description} "${specifier}"`);
  }
  for (const candidate of existing) {
    if (!isInsideCanonicalRoot(state.canonicalRoot, candidate)) {
      addProblem(state, label, `${description} "${specifier}" escapes repository root`);
    } else {
      const relative = toPosixRelative(state.canonicalRoot, candidate);
      verifyFrozenReference(state, state.canonicalRoot, relative, label, "node-file");
    }
  }
  if (unresolvedPackageMain) {
    addProblem(state, label, `has unresolved ${description} "${specifier}"`);
  }
}

function validatePreloadOrReporter(
  state: CommandValidationState,
  directory: string,
  specifier: string,
  label: string,
): void {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return resolveAndVerifyLocalModule(state, directory, specifier, label, "Node preload/reporter");
  }
  if (isBuiltin(specifier)) {
    if (DANGEROUS_PRELOAD_BUILTINS.has(specifier)) {
      addProblem(state, label, `preloads forbidden Node builtin "${specifier}"`);
    }
    return;
  }
  const packageName = extractBarePackageName(specifier);
  if (packageName === null) {
    return addProblem(state, label, `uses invalid Node preload/reporter "${specifier}"`);
  }
  if (!state.allowedBareImports.has(packageName)) {
    addProblem(state, label, `preloads unallowlisted package "${packageName}" via "${specifier}"`);
  }
}

function validateTestTarget(
  state: CommandValidationState,
  directory: string,
  target: string,
  label: string,
): void {
  const invalid = !target || target.startsWith("/") || /[$\\\0]/.test(target);
  if (invalid) return addProblem(state, label, `uses invalid test/bench target "${target}"`);
  if (DISALLOWED_TEST_GLOB_PATTERN.test(target)) {
    return addProblem(state, label, `test/bench target "${target}" uses disallowed glob syntax`);
  }
  if (target.split("/").includes("..")) {
    return addProblem(state, label, `test/bench target "${target}" contains parent traversal`);
  }
  const globIndex = target.search(GLOB_METACHARACTER_PATTERN);
  if (globIndex === -1) {
    const candidate = path.resolve(directory, target);
    let isDirectory = false;
    try {
      isDirectory = lstatSync(candidate).isDirectory();
    } catch {
      isDirectory = false;
    }
    // Frozen *.test.* files are excluded from closure scanning by executor-validator.ts,
    // while concrete non-test targets are registered here for transitive inspection.
    if (!isDirectory) {
      return void verifyFrozenReference(state, directory, target, label, "node-file");
    }
    const check = hasCanonicalRegularStat(state.canonicalRoot, candidate, "directory");
    if (!check.ok || !isUnderFrozenPrefix(check.relativePath, state.config)) {
      addProblem(state, label, `test/bench directory "${target}" is not under frozen paths`);
    }
    return;
  }
  const prefixBeforeGlob = target.slice(0, globIndex);
  const slashIndex = prefixBeforeGlob.lastIndexOf("/");
  const staticBase = slashIndex === -1 ? "" : prefixBeforeGlob.slice(0, slashIndex);
  const baseDirectory = path.resolve(directory, staticBase || ".");
  const check = hasCanonicalRegularStat(state.canonicalRoot, baseDirectory, "directory");
  if (!check.ok) {
    return addProblem(state, label, `test/bench "${target}" invalid base (${check.reason})`);
  }
  if (!isUnderFrozenPrefix(check.relativePath, state.config)) {
    const shown = check.relativePath || ".";
    addProblem(state, label, `test/bench "${target}" base "${shown}" is not under frozen paths`);
  }
}

function findForbiddenInlineBuiltins(sourceFile: ts.SourceFile): string[] {
  const found: string[] = [];
  const checkLiteral = (node: ts.Node | undefined): void => {
    if (node && ts.isStringLiteralLike(node) && INLINE_FORBIDDEN_BUILTINS.has(node.text)) {
      found.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      checkLiteral(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      checkLiteral(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      checkLiteral(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(callee) && callee.text === "require";
      const isGetBuiltin =
        ts.isPropertyAccessExpression(callee) && callee.name.text === "getBuiltinModule";
      if (isDynamicImport || isRequireCall || isGetBuiltin) checkLiteral(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function validateInlineEvaluation(
  state: CommandValidationState,
  directory: string,
  code: string,
  hadDynamicExpansion: boolean,
  label: string,
): void {
  if (hadDynamicExpansion) {
    return addProblem(state, label, "inline Node evaluation uses dynamic expansion");
  }
  const sourceFile = ts.createSourceFile(
    "<inline>.mts",
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const parseDiagnostics =
    (sourceFile as { readonly parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (parseDiagnostics.length > 0) {
    return addProblem(state, label, "inline Node evaluation contains syntax errors");
  }
  for (const builtin of findForbiddenInlineBuiltins(sourceFile)) {
    addProblem(state, label, `inline Node evaluation imports forbidden builtin "${builtin}"`);
  }
  const extracted = extractModuleSpecifiers("<inline>.mts", code);
  if (extracted.hasDynamicNonLiteralSpecifier) {
    addProblem(state, label, "inline Node evaluation contains dynamic loader reference");
  }
  for (const invalid of extracted.invalidSpecifiers) {
    addProblem(state, label, `inline Node evaluation uses invalid specifier "${invalid}"`);
  }
  for (const specifier of extracted.bareSpecifiers) {
    const packageName = extractBarePackageName(specifier);
    if (packageName === null || !state.allowedBareImports.has(packageName)) {
      addProblem(state, label, `inline Node evaluation imports "${packageName ?? specifier}"`);
    }
  }
  for (const specifier of extracted.localSpecifiers) {
    resolveAndVerifyLocalModule(state, directory, specifier, label, "inline Node local import");
  }
}

export function validateNodeInvocation(
  state: CommandValidationState,
  directory: string,
  label: string,
  parsedNode: ParsedNodeInvocation,
  delegateScript: DelegatedScriptValidator,
): void {
  if (parsedNode.readsStdin) return addProblem(state, label, "reads Node script from stdin");
  if (parsedNode.unrecognizedFlag !== null) {
    return addProblem(state, label, `uses unrecognized Node flag "${parsedNode.unrecognizedFlag}"`);
  }
  if (parsedNode.unsupportedReason !== null) {
    return addProblem(
      state,
      label,
      `unsupported Node invocation (${parsedNode.unsupportedReason})`,
    );
  }
  if (parsedNode.delegatedScript !== null) {
    delegateScript(
      parsedNode.delegatedScript,
      parsedNode.delegatedScriptHadDynamicExpansion,
      directory,
      label,
    );
  }
  for (const specifier of parsedNode.preloadSpecifiers) {
    validatePreloadOrReporter(state, directory, specifier, label);
  }
  for (const localEntry of parsedNode.localEntrypoints) {
    resolveAndVerifyLocalModule(state, directory, localEntry, label, "Node test global setup");
  }
  for (const requiredFile of parsedNode.requiredFrozenFiles) {
    if (!requiredFile || requiredFile.includes("\0")) {
      addProblem(state, label, `references invalid frozen Node file "${requiredFile}"`);
    } else verifyFrozenReference(state, directory, requiredFile, label, "none");
  }
  for (const optionalPath of parsedNode.requiredFrozenPaths) {
    validateOptionalFrozenPath(state, directory, optionalPath, label);
  }
  if (parsedNode.isTestOrBenchMode && parsedNode.testTargets.length === 0) {
    const check = hasCanonicalRegularStat(state.canonicalRoot, directory, "directory");
    if (!check.ok || !isUnderFrozenPrefix(check.relativePath, state.config)) {
      addProblem(state, label, "runs Node test/bench without targets in non-frozen directory");
    }
  }
  for (const target of parsedNode.testTargets) validateTestTarget(state, directory, target, label);
  if (parsedNode.entrypoint !== null) {
    resolveAndVerifyLocalModule(state, directory, parsedNode.entrypoint, label, "Node entrypoint");
  }
  for (const entry of parsedNode.inlineEvaluationEntries) {
    validateInlineEvaluation(state, directory, entry.code, entry.hadDynamicExpansion, label);
  }
}
