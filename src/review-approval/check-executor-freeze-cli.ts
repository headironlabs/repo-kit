#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadRepoKitConfig } from "../config-loader.ts";
import {
  collectFrozenClosureRoots,
  deriveExecutorFreezePaths,
  toPosixRelative,
} from "./executor-validator.ts";
import { validateExecutorFreeze } from "./executor-workflow.ts";

export interface ExecutorFreezeCliIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

interface ParsedFreezeCliArguments {
  readonly root: string;
  readonly configPath: string;
  readonly printClosure: boolean;
}

const DEFAULT_CLI_IO: ExecutorFreezeCliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
};
const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;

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
  if (
    value === undefined ||
    value.trim().length === 0 ||
    value.startsWith("--") ||
    ASCII_CONTROL_PATTERN.test(value)
  ) {
    throw new Error(`Invalid or missing value for ${flagName}`);
  }
  return value;
}

function parseFreezeCliArguments(argumentsList: readonly string[]): ParsedFreezeCliArguments {
  let root = process.cwd();
  let configPath = "repo-kit.config.ts";
  let printClosure = false;
  const seenFlags = new Set<string>();
  for (let index = 0; index < argumentsList.length; index += 1) {
    const token = argumentsList[index];
    if (token === "--print-closure") {
      if (seenFlags.has(token)) throw new Error(`Duplicate flag: ${token}`);
      seenFlags.add(token);
      printClosure = true;
      continue;
    }
    if (token !== "--root" && token !== "--config") {
      throw new Error(`Unknown or unexpected argument: ${String(token)}`);
    }
    if (seenFlags.has(token)) {
      throw new Error(`Duplicate flag: ${token}`);
    }
    seenFlags.add(token);
    const value = readRequiredFlagValue(argumentsList, index, token);
    if (token === "--root") {
      root = value;
    } else {
      configPath = value;
    }
    index += 1;
  }
  return { root, configPath, printClosure };
}

function isDirectEntrypoint(entrypointPath: string | undefined, moduleUrl: string): boolean {
  if (entrypointPath === undefined) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(resolve(entrypointPath))).href;
  } catch {
    return false;
  }
}

export async function runCheckExecutorFreezeCli(
  argv: readonly string[],
  io: ExecutorFreezeCliIo = DEFAULT_CLI_IO,
): Promise<number> {
  try {
    const parsed = parseFreezeCliArguments(argv);
    const config = await loadRepoKitConfig(parsed.root, parsed.configPath);
    const executorFreeze = config.reviewApproval?.executorFreeze;
    if (executorFreeze === undefined) {
      throw new Error(
        `Config file "${parsed.configPath}" is missing reviewApproval.executorFreeze`,
      );
    }
    const problems = validateExecutorFreeze(parsed.root, executorFreeze);
    if (problems.length === 0) {
      if (parsed.printClosure) {
        const canonicalRoot = realpathSync(parsed.root);
        const seedProblems: string[] = [];
        const roots = collectFrozenClosureRoots(canonicalRoot, executorFreeze, seedProblems);
        if (seedProblems.length > 0) throw new Error(seedProblems.join("; "));
        const seedPaths = roots.map((filePath) => toPosixRelative(canonicalRoot, filePath));
        const closure = deriveExecutorFreezePaths(canonicalRoot, seedPaths);
        io.writeStdout(`${JSON.stringify(closure, null, 2)}\n`);
        return 0;
      }
      io.writeStdout("Executor freeze passed with 0 problems.\n");
      return 0;
    }
    for (const problem of problems) {
      io.writeStdout(`${problem}\n`);
    }
    io.writeStderr(`Executor freeze failed with ${problems.length} problem(s).\n`);
    return 1;
  } catch (error) {
    io.writeStderr(`${formatSingleLineError(error)}\n`);
    return 2;
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runCheckExecutorFreezeCli(process.argv.slice(2));
}
