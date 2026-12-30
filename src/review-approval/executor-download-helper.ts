import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";
import { readRegularTextNoFollow, type CommandValidationState } from "./executor-node-commands.ts";
import { tokenizeShellEvents, type ShellToken } from "./executor-shell.ts";

const ASSIGNMENT_PREFIX_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const DOWNLOAD_ALLOWED_COMMANDS = new Set(
  "echo,exit,umask,set,trap,rm,mktemp,ln,printf,sleep,curl,node".split(","),
);
const DOWNLOAD_SAFE_TRAPS = new Set(['rm -rf -- "$scratch"|EXIT', "exit 130|INT", "exit 143|TERM"]);
const DOWNLOAD_NODE_LINK_LINE =
  'node --input-type=module -e \'import { linkSync } from "node:fs"; linkSync(process.argv[1], process.argv[2]);\' -- "$scratch/body" "$output"';
const DOWNLOAD_FORBIDDEN_CURL_FLAGS = new Set([
  "--config",
  "-K",
  "--upload-file",
  "-T",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "-d",
  "--form",
  "-F",
  "--resolve",
  "--connect-to",
  "--proxy",
  "-x",
  "--output-dir",
  "-O",
  "--remote-name",
]);
const DOWNLOAD_REQUIRED_CURL_PAIRS = [
  ["--disable"],
  ["--proto", "=https"],
  ["--proto-redir", "=https"],
  ["--retry", "0"],
] as const;

const addProblem = (problems: string[], label: string, detail: string): void => {
  problems.push(`${label} ${detail}`);
};

function validateCurlInvocation(
  args: readonly ShellToken[],
  label: string,
  problems: string[],
): boolean {
  const values = args.map((token) => token.value);
  for (const token of args) {
    if (!token.value.startsWith("-")) continue;
    if (token.hadDynamicExpansion) {
      addProblem(problems, label, 'download helper uses dynamic "curl" flag');
      return false;
    }
    const flagName = token.value.split("=", 1)[0]!;
    if (DOWNLOAD_FORBIDDEN_CURL_FLAGS.has(flagName)) {
      addProblem(problems, label, `download helper uses forbidden "curl" flag "${flagName}"`);
      return false;
    }
  }
  for (const pair of DOWNLOAD_REQUIRED_CURL_PAIRS) {
    const found =
      pair.length === 1
        ? values.includes(pair[0])
        : values.some((value, index) => value === pair[0] && values[index + 1] === pair[1]);
    if (!found) {
      addProblem(problems, label, `download helper missing required "curl" flag "${pair[0]}"`);
      return false;
    }
  }
  return true;
}

export function validateDownloadHelperFile(
  verifiedPath: string,
  relativePath: string,
  state: CommandValidationState,
  label: string,
): boolean {
  const content = readRegularTextNoFollow(verifiedPath);
  if (content === null || content.includes("\r")) {
    addProblem(state.problems, label, `cannot safely read download helper "${relativePath}"`);
    return false;
  }
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (line.startsWith("#!") || !line.startsWith("#")));
  if (
    lines[0] !== "#!/usr/bin/env bash" ||
    lines[1] !== "set -euo pipefail" ||
    lines[2] !== "umask 077" ||
    !lines.includes("if [[ $# -lt 2 || $# -gt 3 || $1 != https://* ]]; then") ||
    lines.some((line) => line.includes("`") || line.includes(">(") || line.includes("<("))
  ) {
    addProblem(state.problems, label, `download helper "${relativePath}" deviates from contract`);
    return false;
  }
  let nodeCalls = 0;
  for (const event of tokenizeShellEvents(content)) {
    if (event.kind === "syntaxError") return false;
    if (event.kind !== "segment" || event.tokens.length === 0) continue;
    let index = 0;
    while (index < event.tokens.length) {
      const token = event.tokens[index]!;
      const match = ASSIGNMENT_PREFIX_PATTERN.exec(token.value);
      if (!match || !token.hasBareAssignmentPrefix) break;
      if (isDangerousWorkflowEnvironmentKey(match[1]!)) {
        addProblem(
          state.problems,
          label,
          `download helper assigns dangerous variable "${match[1]!}"`,
        );
        return false;
      }
      index += 1;
    }
    if (index >= event.tokens.length) continue;
    const head = event.tokens[index]!;
    const args = event.tokens.slice(index + 1);
    if (head.hadDynamicExpansion || !DOWNLOAD_ALLOWED_COMMANDS.has(head.value)) {
      addProblem(state.problems, label, `download helper uses disallowed command "${head.value}"`);
      return false;
    }
    if (head.value === "curl" && !validateCurlInvocation(args, label, state.problems)) {
      return false;
    }
    if (
      head.value === "trap" &&
      !DOWNLOAD_SAFE_TRAPS.has(args.map((token) => token.value).join("|"))
    ) {
      addProblem(state.problems, label, 'download helper uses unsupported "trap"');
      return false;
    }
    if (head.value === "rm" && (args[0]?.value !== "-f" || args[1]?.value !== "--")) {
      addProblem(state.problems, label, 'download helper uses unsupported "rm" flags');
      return false;
    }
    if (head.value === "node") nodeCalls += 1;
  }
  const exactNodeLines = lines.filter((line) => line === DOWNLOAD_NODE_LINK_LINE).length;
  if (nodeCalls !== exactNodeLines) {
    addProblem(state.problems, label, 'download helper uses unsupported "node" invocation');
    return false;
  }
  return true;
}
