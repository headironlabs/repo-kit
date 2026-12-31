import path from "node:path";
import { readRegularFileBytesNoFollow } from "../fs-security.ts";
import {
  hasCanonicalRegularStat,
  isInsideCanonicalRoot,
  toPosixRelative,
} from "./executor-resolver.ts";
import { verifyCanonicalFrozenFile } from "./executor-validator.ts";
import type { CommandEntrypointContext } from "./executor-command-words.ts";

export interface QuotedHeredocDelimiter {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

export function parseQuotedHeredocDelimiter(
  command: string,
  operatorIndex: number,
): { readonly spec: QuotedHeredocDelimiter; readonly endIndex: number } | null {
  if (command[operatorIndex] !== "<" || command[operatorIndex + 1] !== "<") return null;
  if (command[operatorIndex + 2] === "<") return null;
  let cursor = operatorIndex + 2;
  const stripTabs = command[cursor] === "-";
  if (stripTabs) cursor += 1;
  while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;
  let delimiter = "";
  let quoted = false;
  let quoteMode: "none" | "single" | "double" = "none";
  while (cursor < command.length) {
    const character = command[cursor]!;
    if (quoteMode === "none" && /[\s;&|<>()]/.test(character)) break;
    if (character === "\\" && quoteMode !== "single") {
      if (quoteMode === "none") quoted = true;
      delimiter += command[cursor + 1] ?? "";
      cursor += cursor + 1 < command.length ? 2 : 1;
    } else if (quoteMode === "none" && (character === "'" || character === '"')) {
      quoted = true;
      quoteMode = character === "'" ? "single" : "double";
      cursor += 1;
    } else if (
      (quoteMode === "single" && character === "'") ||
      (quoteMode === "double" && character === '"')
    ) {
      quoteMode = "none";
      cursor += 1;
    } else {
      delimiter += character;
      cursor += 1;
    }
  }
  if (!delimiter || !quoted || quoteMode !== "none") return null;
  return { spec: { delimiter, stripTabs }, endIndex: cursor - 1 };
}

export function skipLiteralHeredocLines(
  command: string,
  startIndex: number,
  pendingHeredocs: QuotedHeredocDelimiter[],
  label: string,
  problems: string[],
): number {
  let cursor = startIndex;
  while (pendingHeredocs.length > 0) {
    const active = pendingHeredocs.shift()!;
    let closed = false;
    while (cursor < command.length) {
      const newlineIndex = command.indexOf("\n", cursor);
      const lineEnd = newlineIndex === -1 ? command.length : newlineIndex;
      const rawLine = command.slice(cursor, lineEnd).replace(/\r$/, "");
      const candidate = active.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      cursor = newlineIndex === -1 ? command.length : newlineIndex + 1;
      if (candidate === active.delimiter) {
        closed = true;
        break;
      }
    }
    if (!closed) {
      problems.push(`${label} contains unclosed heredoc "${active.delimiter}"`);
    }
  }
  return cursor - 1;
}

export interface HeredocLineState {
  readonly pending: QuotedHeredocDelimiter[];
  hasUnquotedOnLine: boolean;
}

export function createHeredocLineState(): HeredocLineState {
  return { pending: [], hasUnquotedOnLine: false };
}

export function consumeHeredocOperator(
  command: string,
  operatorIndex: number,
  state: HeredocLineState,
): number {
  const parsed = !state.hasUnquotedOnLine
    ? parseQuotedHeredocDelimiter(command, operatorIndex)
    : null;
  if (parsed) {
    state.pending.push(parsed.spec);
    return parsed.endIndex;
  }
  state.hasUnquotedOnLine = true;
  return operatorIndex + 1;
}

export function finishHeredocLine(
  command: string,
  newlineIndex: number,
  state: HeredocLineState,
  label: string,
  problems: string[],
): number {
  state.hasUnquotedOnLine = false;
  return state.pending.length > 0
    ? skipLiteralHeredocLines(command, newlineIndex + 1, state.pending, label, problems)
    : newlineIndex;
}

const FD_DUPLICATION_PATTERN = /^(?:\d+|-)$/;

export function skipRedirectionTarget(
  command: string,
  startIndex: number,
  label: string,
  problems: string[],
  mode: "stdin" | "output" | "output-dup" = "stdin",
): number {
  let cursor = startIndex;
  while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;
  let quote: "none" | "single" | "double" = "none";
  let escaped = false;
  let sawSubstitution = false;
  let sawBackslash = false;
  let target = "";
  while (cursor < command.length) {
    const character = command[cursor]!;
    if (escaped) {
      target += character;
      escaped = false;
    } else if (quote === "single") {
      if (character === "'") quote = "none";
      else target += character;
    } else if (quote === "double") {
      if (character === "\\") {
        sawBackslash = true;
        escaped = true;
      } else if (character === '"') {
        quote = "none";
      } else {
        if (character === "`" || (character === "$" && command[cursor + 1] === "(")) {
          sawSubstitution = true;
        }
        target += character;
      }
    } else if (character === "\\") {
      sawBackslash = true;
      escaped = true;
    } else if (character === "'") {
      quote = "single";
    } else if (character === '"') {
      quote = "double";
    } else if (character === "`" || (character === "$" && command[cursor + 1] === "(")) {
      sawSubstitution = true;
      break;
    } else if (" \t\r\n;&|(){}<>".includes(character)) {
      break;
    } else {
      target += character;
    }
    cursor += 1;
  }
  if (sawSubstitution) {
    problems.push(`${label} uses disallowed command substitution in redirection target`);
  }
  if (quote !== "none") {
    problems.push(`${label} contains unclosed quote in redirection target`);
  }
  if (mode !== "stdin" && !sawSubstitution && quote === "none") {
    const isNullSink = !sawBackslash && target === "/dev/null";
    const isFdDup = mode === "output-dup" && !sawBackslash && FD_DUPLICATION_PATTERN.test(target);
    if (!isNullSink && !isFdDup) {
      problems.push(`${label} uses disallowed output redirection target "${target}"`);
    }
  }
  return cursor - 1;
}

const MAX_SHELL_SCRIPT_DEPTH = 16;
const MAX_SHELL_SCRIPT_BYTES = 256 * 1024;

export function scanFrozenShellScript(
  targetToken: string,
  label: string,
  workingDirectory: string,
  context: CommandEntrypointContext,
  resolveToken: (
    rawToken: string,
    dir: string,
    root: string,
  ) => { readonly ok: true; readonly resolvedPath: string } | { readonly ok: false },
  scanBody: (
    body: string,
    bodyLabel: string,
    bodyWorkingDirectory: string,
    bodyContext: CommandEntrypointContext,
  ) => void,
): void {
  const resolved = resolveToken(targetToken, workingDirectory, context.canonicalRoot);
  if (!resolved.ok || !isInsideCanonicalRoot(context.canonicalRoot, resolved.resolvedPath)) return;
  const relativePath = toPosixRelative(context.canonicalRoot, resolved.resolvedPath);
  if (!relativePath || relativePath.startsWith("../") || path.isAbsolute(relativePath)) return;
  let canonicalFilePath: string | null = null;
  if (context.freezeConfig) {
    canonicalFilePath = verifyCanonicalFrozenFile(
      context.canonicalRoot,
      context.canonicalRoot,
      relativePath,
      label,
      context.freezeConfig,
      context.problems,
    );
  } else {
    const check = hasCanonicalRegularStat(context.canonicalRoot, resolved.resolvedPath, "file");
    if (check.ok) canonicalFilePath = resolved.resolvedPath;
  }
  if (!canonicalFilePath) return;
  const visitedShellFiles = context.visitedShellFiles ?? new Set<string>();
  if (visitedShellFiles.has(relativePath)) return;
  const depth = context.shellDepth ?? 0;
  if (depth >= MAX_SHELL_SCRIPT_DEPTH) {
    context.problems.push(`${label} exceeds maximum shell script recursion depth`);
    return;
  }
  let rawBytes: Buffer;
  try {
    rawBytes = readRegularFileBytesNoFollow(canonicalFilePath, {
      maxBytes: MAX_SHELL_SCRIPT_BYTES,
      disallowHardLinks: true,
      label: relativePath,
    });
  } catch (error) {
    context.problems.push(
      `${label} shell script "${relativePath}" cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return;
  }
  if (rawBytes.includes(0)) {
    context.problems.push(`${label} shell script "${relativePath}" contains binary NUL byte`);
    return;
  }
  visitedShellFiles.add(relativePath);
  scanBody(rawBytes.toString("utf8"), `shell script "${relativePath}"`, workingDirectory, {
    ...context,
    visitedShellFiles,
    shellDepth: depth + 1,
  });
}
