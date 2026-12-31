import path from "node:path";

export type QuoteMode = "none" | "single" | "ansiSingle" | "double";

const DIRECTORY_CHANGE_COMMANDS = new Set(["cd", "pushd", "popd", "source", "eval", "."]);
const SELF_DIRECTORY_COMMANDS = new Set(["cd", "pushd"]);
const DIR_WRAPPER_COMMANDS = new Set(["builtin", "command", "exec", "env"]);
const SAFE_ENV_FLAGS = new Set(["-i", "--ignore-environment", "-0", "--null"]);
const SAFE_ENV_VALUE_FLAGS = new Set(["-u", "--unset"]);
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function advanceQuoteState(
  rawText: string,
  index: number,
  state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean },
): void {
  const character = rawText[index]!;
  if (state.inComment) {
    if (character === "\n") state.inComment = false;
  } else if (state.escaped) {
    state.escaped = false;
  } else if (state.quoteMode === "single") {
    if (character === "'") state.quoteMode = "none";
  } else if (state.quoteMode === "ansiSingle") {
    if (character === "\\") state.escaped = true;
    else if (character === "'") state.quoteMode = "none";
  } else if (state.quoteMode === "double") {
    if (character === "\\") state.escaped = true;
    else if (character === '"') state.quoteMode = "none";
  } else if (character === "\\") {
    state.escaped = true;
  } else if (character === "'") {
    state.quoteMode = "single";
  } else if (character === '"') {
    state.quoteMode = "double";
  } else if (character === "#" && (index === 0 || /[\s;&|()]/.test(rawText[index - 1]!))) {
    state.inComment = true;
  }
}

function splitQuotedWords(segment: string): string[] {
  const normalized = segment.replace(/\$\{?IFS\}?/g, " ");
  const words: string[] = [];
  let current = "";
  const state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (!state.escaped && state.quoteMode === "none" && /\s/.test(ch)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    if (!state.escaped && state.quoteMode === "none" && ch === "$" && normalized[i + 1] === "'") {
      current += "$'";
      state.quoteMode = "ansiSingle";
      i += 1;
      continue;
    }
    current += ch;
    advanceQuoteState(normalized, i, state);
  }
  if (current) words.push(current);
  return words;
}

function hasDisallowedDirectorySegment(segment: string, isMarkerSegment: boolean): boolean {
  const words = splitQuotedWords(segment);
  const endsWithWhitespace = /\s$/.test(segment);
  const isMarkerOperand = (commandIndex: number): boolean =>
    (commandIndex === words.length - 1 && endsWithWhitespace) ||
    (commandIndex + 1 === words.length - 1 &&
      !endsWithWhitespace &&
      !words[commandIndex + 1]!.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', ""));
  let index = 0;
  while (index < words.length) {
    const rawWord = words[index]!;
    const word = rawWord.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
    if (!word || ENV_ASSIGNMENT_PATTERN.test(word)) {
      index += 1;
      continue;
    }
    if (rawWord.includes("$'")) return true;
    const base = path.posix.basename(word).toLowerCase();
    if (DIRECTORY_CHANGE_COMMANDS.has(base)) {
      if (!isMarkerSegment || !SELF_DIRECTORY_COMMANDS.has(base)) return true;
      let targetFlagIndex = index;
      while (targetFlagIndex + 1 < words.length) {
        const rawFlagWord = words[targetFlagIndex + 1]!;
        if (rawFlagWord.includes("$'")) return true;
        const flag = rawFlagWord.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
        if (flag === "--") {
          targetFlagIndex += 1;
          break;
        }
        if (base === "cd" && /^-[LP]+$/.test(flag)) {
          targetFlagIndex += 1;
          continue;
        }
        if (flag.startsWith("-")) return true;
        break;
      }
      return !isMarkerOperand(targetFlagIndex);
    }
    if (!DIR_WRAPPER_COMMANDS.has(base)) return false;
    index += 1;
    if (base === "env") {
      while (index < words.length) {
        const flag = words[index]!.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
        if (flag === "--") {
          index += 1;
          break;
        }
        if (ENV_ASSIGNMENT_PATTERN.test(flag) || SAFE_ENV_FLAGS.has(flag)) {
          index += 1;
        } else if (SAFE_ENV_VALUE_FLAGS.has(flag)) {
          index += 2;
        } else if (flag.startsWith("--unset=")) {
          index += 1;
        } else if (flag === "-C" || flag === "--chdir") {
          return !(isMarkerSegment && isMarkerOperand(index));
        } else if (flag.startsWith("--chdir=")) {
          const hasPrefix = Boolean(flag.slice("--chdir=".length));
          return !(
            isMarkerSegment &&
            index === words.length - 1 &&
            !endsWithWhitespace &&
            !hasPrefix
          );
        } else if (flag.startsWith("-")) {
          return true;
        } else {
          break;
        }
      }
    } else {
      while (index < words.length) {
        const flag = words[index]!.replaceAll("\\", "").replaceAll("'", "").replaceAll('"', "");
        if (!flag.startsWith("-")) break;
        index += 1;
        if (flag === "--") break;
        if (base === "command" && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(flag)) {
          return false;
        }
      }
    }
  }
  return false;
}

function splitDirectoryCheckSegments(prefix: string): {
  readonly priorSegments: string[];
  readonly currentSegment: string;
} {
  const priorSegments: string[] = [];
  const quoteFrames: Array<{
    readonly kind: "paren" | "backtick";
    readonly outerQuote: QuoteMode;
  }> = [];
  let current = "";
  const state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  const flush = (): void => {
    if (current.trim()) priorSegments.push(current);
    current = "";
  };
  for (let i = 0; i < prefix.length; i += 1) {
    const ch = prefix[i]!;
    if (state.inComment) {
      if (ch === "\n") state.inComment = false;
      continue;
    }
    if (!state.escaped && (state.quoteMode === "double" || state.quoteMode === "none")) {
      if (ch === "$" && prefix[i + 1] === "(") {
        flush();
        quoteFrames.push({ kind: "paren", outerQuote: state.quoteMode });
        state.quoteMode = "none";
        i += 1;
        continue;
      }
      if (ch === "`") {
        flush();
        if (quoteFrames.at(-1)?.kind === "backtick") {
          state.quoteMode = quoteFrames.pop()!.outerQuote;
        } else {
          quoteFrames.push({ kind: "backtick", outerQuote: state.quoteMode });
          state.quoteMode = "none";
        }
        continue;
      }
    }
    if (!state.escaped && state.quoteMode === "none") {
      if (ch === "#" && (!current || /\s$/.test(current))) {
        flush();
        state.inComment = true;
        continue;
      }
      if (ch === "(") {
        flush();
        quoteFrames.push({ kind: "paren", outerQuote: "none" });
        continue;
      }
      if (ch === ")") {
        flush();
        if (quoteFrames.at(-1)?.kind === "paren") {
          state.quoteMode = quoteFrames.pop()!.outerQuote;
        }
        continue;
      }
      if (";\n&|{".includes(ch)) {
        flush();
        continue;
      }
      if (ch === "$" && prefix[i + 1] === "'") {
        current += "$'";
        state.quoteMode = "ansiSingle";
        i += 1;
        continue;
      }
    }
    current += ch;
    advanceQuoteState(prefix, i, state);
  }
  return { priorSegments, currentSegment: current };
}

function findLastNonCommentMarkerIndex(markedText: string, marker: string): number {
  let lastIndex = -1;
  const state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  for (let i = 0; i < markedText.length; i += 1) {
    const ch = markedText[i]!;
    if (state.inComment) {
      if (ch === "\n") state.inComment = false;
      continue;
    }
    if (!state.escaped && state.quoteMode === "none" && ch === "#") {
      const prev = markedText[i - 1];
      if (prev === undefined || /[\s;&|()]/.test(prev)) {
        state.inComment = true;
        continue;
      }
    }
    if (markedText.startsWith(marker, i)) {
      lastIndex = i;
      i += marker.length - 1;
      continue;
    }
    if (!state.escaped && state.quoteMode === "none" && ch === "$" && markedText[i + 1] === "'") {
      state.quoteMode = "ansiSingle";
      i += 1;
      continue;
    }
    advanceQuoteState(markedText, i, state);
  }
  return lastIndex;
}

export function hasDirectoryChangeBeforeActionPath(
  markedText: string,
  marker: string,
  label: string,
  problems: string[],
): boolean {
  const lastMarkerIndex = findLastNonCommentMarkerIndex(markedText, marker);
  if (lastMarkerIndex === -1) return false;
  const prefix = markedText.slice(0, lastMarkerIndex);
  const { priorSegments, currentSegment } = splitDirectoryCheckSegments(prefix);
  for (const segment of priorSegments) {
    if (hasDisallowedDirectorySegment(segment, false)) {
      problems.push(`${label} must not reference github.action_path after changing directory`);
      return true;
    }
  }
  if (currentSegment.trim() && hasDisallowedDirectorySegment(currentSegment, true)) {
    problems.push(`${label} must not reference github.action_path after changing directory`);
    return true;
  }
  return false;
}
