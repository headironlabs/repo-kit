import { isAbsolute, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import type { GuardrailLimitsConfig } from "../config.ts";
import { evaluateRatchet } from "./ratchet.ts";
import {
  compareViolations,
  countLines,
  countRustProductionLines,
  findInlineCfgTestSpans,
  findMatchingClose,
  isOffsetInSpans,
  lineNumberAt,
  stripRustCommentsAndStrings,
  type GuardrailViolation,
  type TrackedTextFile,
} from "./scanners.ts";

export const DEFAULT_MAX_FILE_LINES = 500;
export const DEFAULT_MAX_FUNCTION_LINES = 150;

const SOURCE_FILE_PATTERN = /\.(?:rs|ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|sql|css)$/;
const JS_SOURCE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests|__tests__)\/|\.(?:test|spec)\.[^./]+$|_test\.[^./]+$|(?:^|\/)tests\.rs$/;
const GENERATED_FILE_PATTERN = /\.d\.ts$|\.snap$|(?:^|\/)generated\//i;

export interface LimitCheckResult {
  readonly violations: GuardrailViolation[];
  readonly warnings: GuardrailViolation[];
}

export interface LimitCheckOptions {
  readonly repoRoot?: string;
  readonly writeBaseline?: boolean;
  readonly initBaseline?: boolean;
  readonly selfPath?: string;
  readonly selfLineLimit?: number;
}

const TEST_SUITE_ROOT_NAMES = new Set(["describe", "suite"]);
const TEST_SUITE_MODIFIER_NAMES = new Set(["only", "skip", "todo", "concurrent"]);

function isTestSuiteCallExpression(call: ts.CallExpression): boolean {
  let target: ts.Expression = call.expression;
  while (ts.isPropertyAccessExpression(target)) {
    if (!TEST_SUITE_MODIFIER_NAMES.has(target.name.text)) return false;
    target = target.expression;
  }
  return ts.isIdentifier(target) && TEST_SUITE_ROOT_NAMES.has(target.text);
}

function isTestSuiteContainerCallback(node: CheckedFunctionNode): boolean {
  return (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent !== undefined &&
    ts.isCallExpression(node.parent) &&
    node.parent.arguments.includes(node) &&
    isTestSuiteCallExpression(node.parent)
  );
}

export function isTestFilePath(relPath: string): boolean {
  return TEST_FILE_PATTERN.test(relPath);
}

export function isGeneratedFilePath(relPath: string): boolean {
  return GENERATED_FILE_PATTERN.test(relPath);
}

function resolveBaselinePath(
  repoRoot: string | undefined,
  baselineRelPath: string,
): { readonly workspaceRoot: string; readonly ratchetPath: string } {
  if (!repoRoot) {
    throw new Error(`repoRoot is required when ratchet baseline "${baselineRelPath}" is enabled`);
  }
  const resolvedRoot = resolve(repoRoot);
  const resolvedTarget = resolve(resolvedRoot, baselineRelPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(`Ratchet baseline path escapes repoRoot: ${baselineRelPath}`);
  }
  return { workspaceRoot: resolvedRoot, ratchetPath: join(resolvedRoot, baselineRelPath) };
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:m|c)?js$/.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function staticPropertyName(nameNode?: ts.PropertyName): string | null {
  if (!nameNode) return null;
  if (
    ts.isIdentifier(nameNode) ||
    ts.isPrivateIdentifier(nameNode) ||
    ts.isStringLiteralLike(nameNode)
  ) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    let expr = nameNode.expression;
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    return ts.isStringLiteralLike(expr) ? expr.text : null;
  }
  return null;
}

function resolveAnonymousOwnerName(node: ts.FunctionExpression | ts.ArrowFunction): string | null {
  let cursor: ts.Node = node;
  while (cursor.parent) {
    const parent = cursor.parent;
    if (
      (ts.isParenthesizedExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isTypeAssertionExpression(parent) ||
        ts.isSatisfiesExpression(parent) ||
        ts.isNonNullExpression(parent)) &&
      parent.expression === cursor
    ) {
      cursor = parent;
      continue;
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(cursor as ts.Expression)) {
      cursor = parent;
      continue;
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === cursor &&
      ts.isIdentifier(parent.name)
    ) {
      return parent.name.text;
    }
    if (
      (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) &&
      parent.initializer === cursor
    ) {
      return staticPropertyName(parent.name);
    }
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.right === cursor
    ) {
      if (ts.isIdentifier(parent.left)) return parent.left.text;
      if (ts.isPropertyAccessExpression(parent.left)) return parent.left.name.text;
    }
    if (ts.isExportAssignment(parent) && parent.expression === cursor) return "default";
    break;
  }
  return null;
}

type CheckedFunctionNode =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.ClassStaticBlockDeclaration;

function asCheckedFunction(node: ts.Node): CheckedFunctionNode | null {
  if (ts.isClassStaticBlockDeclaration(node)) return node;
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)) &&
    node.body
  ) {
    return node;
  }
  return null;
}

function resolveFunctionName(node: CheckedFunctionNode): string | null {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  if (ts.isClassStaticBlockDeclaration(node)) return "static";
  if (ts.isGetAccessorDeclaration(node)) {
    const name = staticPropertyName(node.name);
    return name === null ? null : `get ${name}`;
  }
  if (ts.isSetAccessorDeclaration(node)) {
    const name = staticPropertyName(node.name);
    return name === null ? null : `set ${name}`;
  }
  if (ts.isFunctionDeclaration(node)) return node.name ? node.name.text : "default";
  if (ts.isMethodDeclaration(node)) return staticPropertyName(node.name);
  if (ts.isFunctionExpression(node) && node.name) return node.name.text;
  return resolveAnonymousOwnerName(node);
}

export function evaluateFileLineLimits(
  files: readonly TrackedTextFile[],
  limits: GuardrailLimitsConfig = { mode: "zero-debt" },
  options: LimitCheckOptions = {},
): LimitCheckResult {
  const maxLines = limits.maxFileLines ?? DEFAULT_MAX_FILE_LINES;
  const warnLines = limits.warnFileLines;
  const includeTests = limits.includeTestsInFileSize ?? true;
  const counts = new Map<string, number>();

  for (const file of files) {
    if (!SOURCE_FILE_PATTERN.test(file.path) || isGeneratedFilePath(file.path)) continue;
    if (!includeTests && isTestFilePath(file.path)) continue;
    const lines =
      !includeTests && file.path.endsWith(".rs")
        ? countRustProductionLines(file.content)
        : countLines(file.content);
    counts.set(file.path, lines);
  }

  if (limits.mode === "ratchet" && limits.fileSizeBaselinePath !== undefined) {
    const resolved = resolveBaselinePath(options.repoRoot, limits.fileSizeBaselinePath);
    const result = evaluateRatchet({
      ratchetPath: resolved.ratchetPath,
      ratchetRelPath: limits.fileSizeBaselinePath,
      workspaceRoot: resolved.workspaceRoot,
      threshold: maxLines,
      lineCounts: counts,
      writeBaseline: options.writeBaseline,
      initBaseline: options.initBaseline,
      selfPath: options.selfPath,
      selfLineLimit: options.selfLineLimit,
      limitRuleName: "file-size-limit",
      allowedExemptReasons: limits.allowedExemptReasons,
    });
    const warnings: GuardrailViolation[] = [];
    if (warnLines !== undefined) {
      for (const [filePath, lines] of counts) {
        if (filePath === options.selfPath || lines <= warnLines || lines > maxLines) continue;
        if (
          Object.hasOwn(result.config.baseline, filePath) ||
          Object.hasOwn(result.config.exempt, filePath)
        ) {
          continue;
        }
        warnings.push({
          file: filePath,
          line: warnLines + 1,
          rule: "file-size-warning",
          message: `${filePath} has ${lines} lines (soft advisory ${warnLines}, max ${maxLines}).`,
        });
      }
      warnings.sort(compareViolations);
    }
    return { violations: result.violations, warnings };
  }

  const violations: GuardrailViolation[] = [];
  const warnings: GuardrailViolation[] = [];
  for (const [filePath, lines] of counts) {
    if (lines > maxLines) {
      violations.push({
        file: filePath,
        line: maxLines + 1,
        rule: "file-size-limit",
        message: `${filePath} has ${lines} lines (max ${maxLines}).`,
      });
    } else if (warnLines !== undefined && lines > warnLines) {
      warnings.push({
        file: filePath,
        line: warnLines + 1,
        rule: "file-size-warning",
        message: `${filePath} has ${lines} lines (soft advisory ${warnLines}, max ${maxLines}).`,
      });
    }
  }
  return {
    violations: violations.sort(compareViolations),
    warnings: warnings.sort(compareViolations),
  };
}

export function checkFileLineLimits(
  files: readonly TrackedTextFile[],
  limits: GuardrailLimitsConfig = { mode: "zero-debt" },
  options: LimitCheckOptions = {},
): GuardrailViolation[] {
  return evaluateFileLineLimits(files, limits, options).violations;
}

function scanRustFunctions(
  file: TrackedTextFile,
  maxLines: number,
  skipTests: boolean,
  warnLines: number | undefined,
  warnings: GuardrailViolation[],
): GuardrailViolation[] {
  const stripped = stripRustCommentsAndStrings(file.content);
  const cfgSpans = skipTests ? findInlineCfgTestSpans(stripped) : [];
  const violations: GuardrailViolation[] = [];
  for (const match of stripped.matchAll(/\bfn\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const startOffset = match.index ?? 0;
    if (skipTests && isOffsetInSpans(startOffset, cfgSpans)) continue;
    let cursor = startOffset + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    let angleDepth = 0;
    while (cursor < stripped.length) {
      const ch = stripped[cursor]!;
      if (ch === "-" && stripped[cursor + 1] === ">") {
        cursor += 2;
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "<") angleDepth += 1;
      else if (ch === ">") angleDepth = Math.max(0, angleDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        if (ch === ";") {
          cursor = -1;
          break;
        }
        if (ch === "{") break;
      }
      cursor += 1;
    }
    if (cursor < 0 || cursor >= stripped.length) continue;
    const endOffset = findMatchingClose(stripped, cursor, "{", "}");
    if (endOffset === -1) continue;
    const startLine = lineNumberAt(stripped, startOffset);
    const endLine = lineNumberAt(stripped, endOffset);
    const span = endLine - startLine + 1;
    if (span > maxLines) {
      violations.push({
        file: file.path,
        line: startLine,
        rule: "function-length-limit",
        message: `${file.path}:${startLine}-${endLine} (${match[1]}) spans ${span} lines (max ${maxLines}).`,
      });
    } else if (warnLines !== undefined && span > warnLines) {
      warnings.push({
        file: file.path,
        line: startLine,
        rule: "function-length-warning",
        message: `${file.path}:${startLine}-${endLine} (${match[1]}) spans ${span} lines (soft advisory ${warnLines}, max ${maxLines}).`,
      });
    }
  }
  return violations;
}

function scanScriptFunctionsForRatchet(
  file: TrackedTextFile,
  maxLines: number,
  warnLines: number | undefined,
  isTestFile: boolean,
  lineCounts: Map<string, number>,
  lineLocations: Map<string, { readonly file: string; readonly line: number }>,
  anonymousViolations: GuardrailViolation[],
  anonymousWarnings: GuardrailViolation[],
): void {
  const sf = ts.createSourceFile(
    file.path,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file.path),
  );
  const scope: string[] = [];
  const keyCounts = new Map<string, number>();
  let checkedDepth = 0;

  const visit = (node: ts.Node): void => {
    const pushedClass = (ts.isClassDeclaration(node) || ts.isClassExpression(node)) && !!node.name;
    if (pushedClass && (ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      scope.push(node.name.text);
    }
    const checked = asCheckedFunction(node);
    const skipContainer = checked !== null && isTestFile && isTestSuiteContainerCallback(checked);
    let pushedFn = false;
    if (checked && checked.body && !skipContainer) {
      // Ratchet mode measures function bodies (not signatures) for baseline parity.
      const startLine = sf.getLineAndCharacterOfPosition(checked.body.getStart(sf)).line;
      const endLine = sf.getLineAndCharacterOfPosition(checked.body.getEnd()).line;
      const lines = endLine - startLine + 1;
      const name = resolveFunctionName(checked);
      const declLine = sf.getLineAndCharacterOfPosition(checked.getStart(sf)).line + 1;
      if (name !== null) {
        scope.push(name);
        pushedFn = true;
        const baseKey = `${file.path}#${scope.join(".")}`;
        const count = (keyCounts.get(baseKey) ?? 0) + 1;
        keyCounts.set(baseKey, count);
        const key = count === 1 ? baseKey : `${baseKey}#${count}`;
        lineCounts.set(key, lines);
        lineLocations.set(key, { file: file.path, line: declLine });
      } else if (checkedDepth === 0 && lines > maxLines) {
        // Only top-level anonymous functions fail unbaselined; nested ones fall inside their enclosing function span.
        anonymousViolations.push({
          file: file.path,
          line: declLine,
          rule: "anonymous-function-length",
          message: `Anonymous function at ${file.path}:${declLine} spans ${lines} lines (limit ${maxLines}); extract a named function.`,
        });
      } else if (checkedDepth === 0 && warnLines !== undefined && lines > warnLines) {
        anonymousWarnings.push({
          file: file.path,
          line: declLine,
          rule: "function-length-warning",
          message: `Anonymous function at ${file.path}:${declLine} spans ${lines} lines (soft advisory ${warnLines}, max ${maxLines}); consider extracting a named function.`,
        });
      }
      checkedDepth += 1;
    }
    ts.forEachChild(node, visit);
    if (checked && checked.body && !skipContainer) checkedDepth -= 1;
    if (pushedFn) scope.pop();
    if (pushedClass) scope.pop();
  };
  visit(sf);
}

function scanZeroDebtScriptFunctions(
  file: TrackedTextFile,
  maxLines: number,
  warnLines: number | undefined,
  isTestFile: boolean,
  violations: GuardrailViolation[],
  warnings: GuardrailViolation[],
): void {
  const sf = ts.createSourceFile(
    file.path,
    file.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file.path),
  );
  const visit = (node: ts.Node): void => {
    const checked = asCheckedFunction(node);
    if (checked && !(isTestFile && isTestSuiteContainerCallback(checked))) {
      const startLine = sf.getLineAndCharacterOfPosition(checked.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(checked.getEnd()).line + 1;
      const span = endLine - startLine + 1;
      if (span > maxLines) {
        violations.push({
          file: file.path,
          line: startLine,
          rule: "function-length-limit",
          message: `${file.path}:${startLine}-${endLine} spans ${span} lines (max ${maxLines}).`,
        });
      } else if (warnLines !== undefined && span > warnLines) {
        warnings.push({
          file: file.path,
          line: startLine,
          rule: "function-length-warning",
          message: `${file.path}:${startLine}-${endLine} spans ${span} lines (soft advisory ${warnLines}, max ${maxLines}).`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function evaluateFunctionLineLimits(
  files: readonly TrackedTextFile[],
  limits: GuardrailLimitsConfig = { mode: "zero-debt" },
  options: LimitCheckOptions = {},
): LimitCheckResult {
  const maxLines = limits.maxFunctionLines ?? DEFAULT_MAX_FUNCTION_LINES;
  const warnLines = limits.warnFunctionLines;
  const includeTests = limits.includeTestsInFileSize ?? true;

  if (limits.mode === "ratchet" && limits.functionLengthBaselinePath !== undefined) {
    const lineCounts = new Map<string, number>();
    const lineLocations = new Map<string, { readonly file: string; readonly line: number }>();
    const anonymousViolations: GuardrailViolation[] = [];
    const anonymousWarnings: GuardrailViolation[] = [];
    for (const file of files) {
      // Ratchet baseline tracks JS/TS functions; Rust uses clippy::too_many_lines via checkClippyThreshold.
      if (!JS_SOURCE_PATTERN.test(file.path) || isGeneratedFilePath(file.path)) continue;
      const isTestFile = isTestFilePath(file.path);
      if (!includeTests && isTestFile) continue;
      scanScriptFunctionsForRatchet(
        file,
        maxLines,
        warnLines,
        isTestFile,
        lineCounts,
        lineLocations,
        anonymousViolations,
        anonymousWarnings,
      );
    }
    const resolved = resolveBaselinePath(options.repoRoot, limits.functionLengthBaselinePath);
    const ratchet = evaluateRatchet({
      ratchetPath: resolved.ratchetPath,
      ratchetRelPath: limits.functionLengthBaselinePath,
      workspaceRoot: resolved.workspaceRoot,
      threshold: maxLines,
      lineCounts,
      writeBaseline: options.writeBaseline,
      initBaseline: options.initBaseline,
      limitRuleName: "function-length-limit",
      allowedExemptReasons: limits.allowedExemptReasons,
    });
    const warnings = [...anonymousWarnings];
    if (warnLines !== undefined) {
      for (const [key, lines] of lineCounts) {
        if (lines <= warnLines || lines > maxLines) continue;
        if (
          Object.hasOwn(ratchet.config.baseline, key) ||
          Object.hasOwn(ratchet.config.exempt, key)
        ) {
          continue;
        }
        const location = lineLocations.get(key) ?? { file: key, line: warnLines + 1 };
        warnings.push({
          file: location.file,
          line: location.line,
          rule: "function-length-warning",
          message: `${key} spans ${lines} lines (soft advisory ${warnLines}, max ${maxLines}).`,
        });
      }
    }
    return {
      violations: [...anonymousViolations, ...ratchet.violations].sort(compareViolations),
      warnings: warnings.sort(compareViolations),
    };
  }

  const violations: GuardrailViolation[] = [];
  const warnings: GuardrailViolation[] = [];
  for (const file of files) {
    if (isGeneratedFilePath(file.path)) continue;
    const isTestFile = isTestFilePath(file.path);
    if (!includeTests && isTestFile) continue;
    if (JS_SOURCE_PATTERN.test(file.path)) {
      scanZeroDebtScriptFunctions(file, maxLines, warnLines, isTestFile, violations, warnings);
    } else if (file.path.endsWith(".rs")) {
      violations.push(...scanRustFunctions(file, maxLines, !includeTests, warnLines, warnings));
    }
  }
  return {
    violations: violations.sort(compareViolations),
    warnings: warnings.sort(compareViolations),
  };
}

export function checkFunctionLineLimits(
  files: readonly TrackedTextFile[],
  limits: GuardrailLimitsConfig = { mode: "zero-debt" },
  options: LimitCheckOptions = {},
): GuardrailViolation[] {
  return evaluateFunctionLineLimits(files, limits, options).violations;
}

export function checkClippyThreshold(
  files: readonly TrackedTextFile[],
  maxFunctionLines = DEFAULT_MAX_FUNCTION_LINES,
): GuardrailViolation[] {
  const hasRust = files.some(
    (file) => file.path.endsWith(".rs") || /(?:^|\/)Cargo\.toml$/.test(file.path),
  );
  if (!hasRust) return [];
  const clippyFile = files.find((file) => file.path === "clippy.toml");
  if (!clippyFile) {
    return [
      {
        file: "clippy.toml",
        line: 1,
        rule: "clippy-threshold",
        message: `Missing clippy.toml setting too-many-lines-threshold <= ${maxFunctionLines}.`,
      },
    ];
  }
  for (const rawLine of clippyFile.content.split(/\r?\n/)) {
    const hashIndex = rawLine.indexOf("#");
    const line = (hashIndex === -1 ? rawLine : rawLine.slice(0, hashIndex)).trim();
    if (!line) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    if (key !== "too-many-lines-threshold") continue;
    const value = line.slice(eqIndex + 1).trim();
    const numeric = /^\+?(?:0|[1-9](?:_?\d)*)$/.test(value)
      ? Number(value.replaceAll("_", ""))
      : Number.NaN;
    if (!Number.isSafeInteger(numeric) || numeric > maxFunctionLines) {
      return [
        {
          file: "clippy.toml",
          line: 1,
          rule: "clippy-threshold",
          message: `clippy.toml must set too-many-lines-threshold <= ${maxFunctionLines}.`,
        },
      ];
    }
    return [];
  }
  return [
    {
      file: "clippy.toml",
      line: 1,
      rule: "clippy-threshold",
      message: `clippy.toml must set too-many-lines-threshold <= ${maxFunctionLines}.`,
    },
  ];
}
