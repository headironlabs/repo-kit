#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RepoKitConfig } from "../config.ts";
import {
  parseApprovePullRequestArgs,
  resolveGitHubCliToken,
  runApprovePullRequest,
  type ApprovePullRequestOptions,
  type ApprovePullRequestResult,
} from "./approve-pr.ts";
import { toSafeErrorMessage } from "./secret-redaction.ts";
import { readStaticRepoKitConfig } from "./static-config-loader.ts";

export interface ApprovePullRequestCliIo {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

export interface ApprovePullRequestCliDependencies {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly resolveToken?: (environment: Readonly<Record<string, string | undefined>>) => string;
  readonly runApprove?: (
    config: Readonly<RepoKitConfig>,
    options: ApprovePullRequestOptions,
  ) => Promise<ApprovePullRequestResult>;
}

interface ExtractedConfigArguments {
  readonly configPath: string;
  readonly remainingArgs: readonly string[];
}

const DEFAULT_CLI_IO: ApprovePullRequestCliIo = {
  writeStdout: (text) => process.stdout.write(text),
  writeStderr: (text) => process.stderr.write(text),
};
const ASCII_CONTROL_PATTERN = /[\x00-\x1f\x7f]/;
const VALUE_TAKING_FLAGS = new Set([
  "--pr",
  "--correlation-id",
  "--head",
  "--timeout-seconds",
  "--interval-seconds",
]);

function extractConfigFlag(argumentsList: readonly string[]): ExtractedConfigArguments {
  let configPath = "repo-kit.config.ts";
  let seenConfigFlag = false;
  const remainingArgs: string[] = [];
  for (let index = 0; index < argumentsList.length; index += 1) {
    const token = argumentsList[index]!;
    if (token === "--config") {
      if (seenConfigFlag) {
        throw new Error("Duplicate flag: --config");
      }
      seenConfigFlag = true;
      const value = argumentsList[index + 1];
      if (
        value === undefined ||
        value.trim().length === 0 ||
        value.startsWith("--") ||
        ASCII_CONTROL_PATTERN.test(value)
      ) {
        throw new Error("Invalid or missing value for --config");
      }
      configPath = value;
      index += 1;
      continue;
    }
    remainingArgs.push(token);
    if (VALUE_TAKING_FLAGS.has(token) && index + 1 < argumentsList.length) {
      const nextToken = argumentsList[index + 1]!;
      if (!nextToken.startsWith("--")) {
        remainingArgs.push(nextToken);
        index += 1;
      }
    }
  }
  return { configPath, remainingArgs };
}

function resolveWorkspaceRoot(environment: Readonly<Record<string, string | undefined>>): string {
  return (
    environment.REPO_KIT_WORKSPACE_ROOT?.trim() ||
    environment.GITHUB_WORKSPACE?.trim() ||
    process.cwd()
  );
}

function isDirectEntrypoint(entrypointPath: string | undefined, moduleUrl: string): boolean {
  if (entrypointPath === undefined) return false;
  try {
    return moduleUrl === pathToFileURL(realpathSync(resolve(entrypointPath))).href;
  } catch {
    return false;
  }
}

export async function runApprovePullRequestCli(
  argv: readonly string[],
  io: ApprovePullRequestCliIo = DEFAULT_CLI_IO,
  dependencies: ApprovePullRequestCliDependencies = {},
): Promise<number> {
  const environment = dependencies.environment ?? process.env;
  let resolvedToken: string | undefined;
  try {
    const { configPath, remainingArgs } = extractConfigFlag(argv);
    const parsed = parseApprovePullRequestArgs(remainingArgs);
    const workspaceRoot = resolveWorkspaceRoot(environment);
    const config = readStaticRepoKitConfig(workspaceRoot, configPath);
    const resolveToken = dependencies.resolveToken ?? resolveGitHubCliToken;
    resolvedToken = resolveToken(environment);
    const runApprove = dependencies.runApprove ?? runApprovePullRequest;
    const result = await runApprove(config, {
      ...parsed,
      repositoryRoot: workspaceRoot,
      token: resolvedToken,
      environment,
    });
    io.writeStdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const secrets = [resolvedToken, environment.GH_TOKEN, environment.GITHUB_TOKEN];
    const message = toSafeErrorMessage(error, "Approve pull request failed", secrets)
      .replace(/[\r\n]+/g, " ")
      .trim();
    io.writeStderr(`${message}\n`);
    return 1;
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await runApprovePullRequestCli(process.argv.slice(2));
}
