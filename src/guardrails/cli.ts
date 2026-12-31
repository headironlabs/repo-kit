#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RepoKitConfig } from "../config.ts";
import { readStaticRepoKitConfigWithSpans, type StaticConfigSourceSpan } from "../config-loader.ts";
import { checkForbiddenRepoTerms, type TrackedRawFile } from "./naming.ts";
import {
  collectTrackedRepositoryFiles,
  evaluateCoreGuardrailsReport,
  matchesAnyScopePrefix,
} from "./runner.ts";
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

function maskConfigForbiddenTerms(
  rawFiles: readonly TrackedRawFile[],
  configPath: string,
  expectedSourceText: string,
  termSpans: readonly StaticConfigSourceSpan[],
): readonly TrackedRawFile[] {
  if (termSpans.length === 0) return rawFiles;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return rawFiles.map((file) => {
    if (file.path !== configPath || file.raw.includes(0)) return file;
    let sourceText: string;
    try {
      sourceText = decoder.decode(file.raw);
    } catch {
      return file;
    }
    if (sourceText !== expectedSourceText) return file;
    let masked = sourceText;
    for (const span of [...termSpans].sort((left, right) => right.start - left.start)) {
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
    const loaded = readStaticRepoKitConfigWithSpans(parsed.workspaceRoot, parsed.configPath);
    const { config } = loaded;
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
    const { violations, warnings } = evaluateCoreGuardrailsReport(files, scanConfig, {
      repoRoot: files.repoRoot,
      writeBaseline: parsed.writeBaseline,
      initBaseline: parsed.initBaseline,
    });
    if (forbiddenTerms.length > 0) {
      const excludePaths = config.guardrails.excludePaths ?? [];
      const termScanFiles =
        excludePaths.length > 0
          ? files.rawFiles.filter((file) => !matchesAnyScopePrefix(file.path, excludePaths))
          : files.rawFiles;
      const maskedFiles = maskConfigForbiddenTerms(
        termScanFiles,
        parsed.configPath,
        loaded.sourceText,
        loaded.forbiddenRepoTermSpans,
      );
      violations.push(...checkForbiddenRepoTerms(maskedFiles, forbiddenTerms));
      violations.sort(compareViolations);
    }
    for (const line of formatViolations(warnings)) io.writeStdout(`[advisory] ${line}\n`);
    if (violations.length === 0) {
      const suffix = warnings.length > 0 ? ` (${warnings.length} advisory warning(s))` : "";
      io.writeStdout(`Guardrails passed with 0 violations${suffix}.\n`);
      return 0;
    }
    for (const line of formatViolations(violations)) io.writeStdout(`${line}\n`);
    const warningSuffix = warnings.length > 0 ? ` and ${warnings.length} advisory warning(s)` : "";
    io.writeStderr(`Guardrails failed with ${violations.length} violation(s)${warningSuffix}.\n`);
    return 1;
  } catch (error) {
    io.writeStderr(`${formatSingleLineError(error)}\n`);
    return 2;
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runGuardrailsCli(process.argv.slice(2));
}
