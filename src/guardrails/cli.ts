#!/usr/bin/env node
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRepoKitConfig } from "../config-loader.ts";
import { runCoreGuardrails } from "./runner.ts";
import { formatViolations } from "./scanners.ts";

export interface CliIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

interface ParsedCliArguments {
  readonly workspaceRoot: string;
  readonly configPath: string;
  readonly writeBaseline: boolean;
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
    } else {
      throw new Error(`Unknown or unexpected argument: ${String(token)}`);
    }
  }
  return { workspaceRoot, configPath, writeBaseline };
}

export async function runGuardrailsCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_CLI_IO,
): Promise<number> {
  try {
    const parsed = parseCliArguments(argv);
    const config = await loadRepoKitConfig(parsed.workspaceRoot, parsed.configPath);
    const violations = runCoreGuardrails({
      repoRoot: parsed.workspaceRoot,
      config,
      writeBaseline: parsed.writeBaseline,
    });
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

const entrypointPath = process.argv[1];
if (
  entrypointPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(entrypointPath)).href
) {
  process.exitCode = await runGuardrailsCli(process.argv.slice(2));
}
