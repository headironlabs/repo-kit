#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import type { RepoKitConfig } from "../config.ts";
import { loadRepoKitConfig } from "../config-loader.ts";
import { checkForbiddenRepoTerms, type TrackedRawFile } from "./naming.ts";
import { collectTrackedRepositoryFiles, evaluateCoreGuardrails } from "./runner.ts";
import { compareViolations, formatViolations } from "./scanners.ts";

export interface CliIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

interface ParsedCliArguments {
  readonly workspaceRoot: string;
  readonly configPath: string;
  readonly writeBaseline: boolean;
  readonly initBaseline: boolean;
}

const DEFAULT_CLI_IO: CliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
};

function formatSingleLineError(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  return rawMessage.replace(/[\r\n]+/g, " ").trim() || "Unknown error";
}

function readRequiredFlagValue(
  argumentsList: readonly string[],
  index: number,
  flagName: string,
): string {
  const value = argumentsList[index + 1];
  if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return value;
}

function parseCliArguments(argumentsList: readonly string[]): ParsedCliArguments {
  let workspaceRoot = process.cwd();
  let configPath = "repo-kit.config.ts";
  let writeBaseline = false;
  let initBaseline = false;
  const seenFlags = new Set<string>();
  for (let index = 0; index < argumentsList.length; index += 1) {
    const token = argumentsList[index];
    if (token === "--workspace-root" || token === "--config") {
      if (seenFlags.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seenFlags.add(token);
      const value = readRequiredFlagValue(argumentsList, index, token);
      if (token === "--workspace-root") workspaceRoot = value;
      else configPath = value;
      index += 1;
    } else if (token === "--write-baseline") {
      if (seenFlags.has(token)) throw new Error("Duplicate flag: --write-baseline");
      seenFlags.add(token);
      writeBaseline = true;
    } else if (token === "--init-baseline") {
      if (seenFlags.has(token)) throw new Error("Duplicate flag: --init-baseline");
      seenFlags.add(token);
      initBaseline = true;
    } else {
      throw new Error(`Unknown or unexpected argument: ${String(token)}`);
    }
  }
  if (initBaseline && writeBaseline) {
    throw new Error("Cannot combine --init-baseline and --write-baseline.");
  }
  return { workspaceRoot, configPath, writeBaseline, initBaseline };
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function resolveExportedConfigObject(
  sourceFile: ts.SourceFile,
): ts.ObjectLiteralExpression | undefined {
  const constantsByName = new Map<string, ts.Expression>();
  let defaultExpression: ts.Expression | undefined;
  for (const statement of sourceFile.statements) {
    if (
      ts.isVariableStatement(statement) &&
      (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
    ) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
          constantsByName.set(declaration.name.text, declaration.initializer);
        }
      }
    } else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      defaultExpression = statement.expression;
    }
  }
  if (defaultExpression === undefined) return undefined;
  const visited = new Set<string>();
  let current = unwrapExpression(defaultExpression);
  while (ts.isIdentifier(current) && !visited.has(current.text)) {
    visited.add(current.text);
    const next = constantsByName.get(current.text);
    if (next === undefined) break;
    current = unwrapExpression(next);
  }
  if (
    ts.isCallExpression(current) &&
    ts.isIdentifier(current.expression) &&
    current.expression.text === "defineRepoKitConfig" &&
    current.arguments.length === 1 &&
    current.arguments[0] !== undefined
  ) {
    current = unwrapExpression(current.arguments[0]);
  }
  return ts.isObjectLiteralExpression(current) ? current : undefined;
}

function findObjectProperty(
  objectLiteral: ts.ObjectLiteralExpression,
  propertyName: string,
): ts.Expression | undefined {
  for (const property of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const { name } = property;
    const matches =
      (ts.isIdentifier(name) && name.text === propertyName) ||
      (ts.isStringLiteral(name) && name.text === propertyName);
    if (matches) return unwrapExpression(property.initializer);
  }
  return undefined;
}

function maskConfigForbiddenTerms(
  rawFiles: readonly TrackedRawFile[],
  configPath: string,
  forbiddenTerms: readonly string[],
): readonly TrackedRawFile[] {
  const normalizedTerms = new Set(
    forbiddenTerms.map((term) => term.toLowerCase()).filter((term) => term.length > 0),
  );
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return rawFiles.map((file) => {
    if (file.path !== configPath || file.raw.includes(0)) return file;
    let sourceText: string;
    try {
      sourceText = decoder.decode(file.raw);
    } catch {
      return file;
    }
    const sourceFile = ts.createSourceFile(configPath, sourceText, ts.ScriptTarget.Latest, true);
    const rootObject = resolveExportedConfigObject(sourceFile);
    const guardrailsExpr =
      rootObject !== undefined ? findObjectProperty(rootObject, "guardrails") : undefined;
    const namingExpr =
      guardrailsExpr !== undefined && ts.isObjectLiteralExpression(guardrailsExpr)
        ? findObjectProperty(guardrailsExpr, "naming")
        : undefined;
    const termsExpr =
      namingExpr !== undefined && ts.isObjectLiteralExpression(namingExpr)
        ? findObjectProperty(namingExpr, "forbiddenRepoTerms")
        : undefined;
    if (termsExpr === undefined || !ts.isArrayLiteralExpression(termsExpr)) return file;
    const spans: Array<{ readonly start: number; readonly end: number }> = [];
    for (const element of termsExpr.elements) {
      const unwrapped = unwrapExpression(element);
      if (
        (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) &&
        normalizedTerms.has(unwrapped.text.toLowerCase())
      ) {
        spans.push({ start: unwrapped.getStart(sourceFile), end: unwrapped.getEnd() });
      }
    }
    if (spans.length === 0) return file;
    let masked = sourceText;
    for (const span of spans.sort((left, right) => right.start - left.start)) {
      const blanked = masked.slice(span.start, span.end).replace(/[^\r\n]/g, " ");
      masked = `${masked.slice(0, span.start)}${blanked}${masked.slice(span.end)}`;
    }
    return { path: file.path, raw: Buffer.from(masked, "utf8") };
  });
}

function isDirectEntrypoint(entrypointPath: string | undefined, moduleUrl: string): boolean {
  if (entrypointPath === undefined) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(resolve(entrypointPath))).href;
  } catch {
    return false;
  }
}

export async function runGuardrailsCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_CLI_IO,
): Promise<number> {
  try {
    const parsed = parseCliArguments(argv);
    const config = await loadRepoKitConfig(parsed.workspaceRoot, parsed.configPath);
    const files = collectTrackedRepositoryFiles(parsed.workspaceRoot);
    const forbiddenTerms = config.guardrails.naming?.forbiddenRepoTerms ?? [];
    const scanConfig: Readonly<RepoKitConfig> =
      forbiddenTerms.length > 0 && config.guardrails.naming !== undefined
        ? {
            ...config,
            guardrails: {
              ...config.guardrails,
              naming: { ...config.guardrails.naming, forbiddenRepoTerms: [] },
            },
          }
        : config;
    const violations = evaluateCoreGuardrails(files, scanConfig, {
      repoRoot: files.repoRoot,
      writeBaseline: parsed.writeBaseline,
      initBaseline: parsed.initBaseline,
    });
    if (forbiddenTerms.length > 0) {
      const maskedFiles = maskConfigForbiddenTerms(
        files.rawFiles,
        parsed.configPath,
        forbiddenTerms,
      );
      violations.push(...checkForbiddenRepoTerms(maskedFiles, forbiddenTerms));
      violations.sort(compareViolations);
    }
    if (violations.length === 0) {
      io.writeStdout("Guardrails passed with 0 violations.\n");
      return 0;
    }
    for (const line of formatViolations(violations)) io.writeStdout(`${line}\n`);
    io.writeStderr(`Guardrails failed with ${violations.length} violation(s).\n`);
    return 1;
  } catch (error) {
    io.writeStderr(`${formatSingleLineError(error)}\n`);
    return 2;
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runGuardrailsCli(process.argv.slice(2));
}
