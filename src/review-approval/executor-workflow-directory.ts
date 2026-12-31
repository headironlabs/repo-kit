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
        } else if (flag.startsWith("--unset=") || /^-[i0]+$/.test(flag)) {
          index += 1;
        } else if (/^-[i0]*u$/.test(flag)) {
          index += 2;
        } else if (/^-[i0]*u.+$/.test(flag)) {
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

interface HeredocDelimiter {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
}

function parseHeredocDelimiter(
  text: string,
  operatorIndex: number,
): { readonly spec: HeredocDelimiter; readonly endIndex: number } | null {
  if (text[operatorIndex] !== "<" || text[operatorIndex + 1] !== "<") return null;
  if (text[operatorIndex + 2] === "<") return null;
  let cursor = operatorIndex + 2;
  const stripTabs = text[cursor] === "-";
  if (stripTabs) cursor += 1;
  while (text[cursor] === " " || text[cursor] === "\t") cursor += 1;
  let delimiter = "";
  let quoted = false;
  let quoteMode: "none" | "single" | "double" = "none";
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (quoteMode === "none" && /[\s;&|<>()]/.test(ch)) break;
    if (ch === "\\" && quoteMode !== "single") {
      if (quoteMode === "none") quoted = true;
      delimiter += text[cursor + 1] ?? "";
      cursor += cursor + 1 < text.length ? 2 : 1;
    } else if (quoteMode === "none" && (ch === "'" || ch === '"')) {
      quoted = true;
      quoteMode = ch === "'" ? "single" : "double";
      cursor += 1;
    } else if ((quoteMode === "single" && ch === "'") || (quoteMode === "double" && ch === '"')) {
      quoteMode = "none";
      cursor += 1;
    } else {
      delimiter += ch;
      cursor += 1;
    }
  }
  return delimiter ? { spec: { delimiter, stripTabs, quoted }, endIndex: cursor - 1 } : null;
}

function skipHeredocLines(
  text: string,
  startIndex: number,
  pendingHeredocs: HeredocDelimiter[],
  onUnquotedLine?: (line: string) => void,
): number {
  let cursor = startIndex;
  while (pendingHeredocs.length > 0 && cursor < text.length) {
    const active = pendingHeredocs.shift()!;
    while (cursor < text.length) {
      const newlineIndex = text.indexOf("\n", cursor);
      const lineEnd = newlineIndex === -1 ? text.length : newlineIndex;
      const rawLine = text.slice(cursor, lineEnd).replace(/\r$/, "");
      const candidate = active.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
      cursor = newlineIndex === -1 ? text.length : newlineIndex + 1;
      if (candidate === active.delimiter) break;
      if (!active.quoted && onUnquotedLine) onUnquotedLine(rawLine);
    }
  }
  return cursor - 1;
}

function extractCommandSubstitutions(line: string): string[] {
  const bodies: string[] = [];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "$" && line[i + 1] === "(") {
      let depth = 1;
      const start = i + 2;
      let j = start;
      const innerState: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
        quoteMode: "none",
        escaped: false,
        inComment: false,
      };
      while (j < line.length && depth > 0) {
        if (!innerState.escaped && innerState.quoteMode === "none") {
          if (line[j] === "(") depth += 1;
          else if (line[j] === ")") depth -= 1;
        }
        if (depth > 0) advanceQuoteState(line, j, innerState);
        j += 1;
      }
      if (depth === 0) {
        bodies.push(line.slice(start, j - 1));
        i = j - 1;
      }
    } else if (ch === "`") {
      let j = i + 1;
      while (j < line.length && line[j] !== "`") {
        if (line[j] === "\\") j += 1;
        j += 1;
      }
      if (j < line.length) {
        bodies.push(line.slice(i + 1, j));
        i = j;
      }
    }
  }
  return bodies;
}

function splitDirectoryCheckSegments(prefix: string): {
  readonly priorSegments: string[];
  readonly currentSegment: string;
} {
  const priorSegments: string[] = [];
  const pendingHeredocs: HeredocDelimiter[] = [];
  const quoteFrames: Array<{
    readonly kind: "paren" | "backtick";
    readonly outerQuote: QuoteMode;
    readonly outerCurrent: string | null;
    readonly outerParameterDepth: number;
  }> = [];
  let current = "";
  let parameterExpansionDepth = 0;
  const state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  const flush = (): void => {
    if (current.trim()) priorSegments.push(current);
    current = "";
  };
  const pushFrame = (kind: "paren" | "backtick", outerCurrent: string | null): void => {
    quoteFrames.push({
      kind,
      outerQuote: state.quoteMode,
      outerCurrent,
      outerParameterDepth: parameterExpansionDepth,
    });
    parameterExpansionDepth = 0;
    state.quoteMode = "none";
  };
  const popFrame = (): void => {
    const frame = quoteFrames.pop()!;
    state.quoteMode = frame.outerQuote;
    parameterExpansionDepth = frame.outerParameterDepth;
    current = frame.outerCurrent === null ? "" : `${frame.outerCurrent}_`;
  };
  const scanUnquotedLine = (line: string): void => {
    for (const substitution of extractCommandSubstitutions(line)) {
      const nested = splitDirectoryCheckSegments(substitution);
      priorSegments.push(...nested.priorSegments);
      if (nested.currentSegment.trim()) priorSegments.push(nested.currentSegment);
    }
  };
  for (let i = 0; i < prefix.length; i += 1) {
    const ch = prefix[i]!;
    if (state.inComment) {
      if (ch === "\n") {
        state.inComment = false;
        if (pendingHeredocs.length > 0) {
          i = skipHeredocLines(prefix, i + 1, pendingHeredocs, scanUnquotedLine);
        }
      }
      continue;
    }
    if (!state.escaped && (state.quoteMode === "double" || state.quoteMode === "none")) {
      if (ch === "$" && prefix[i + 1] === "(") {
        pushFrame("paren", current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === "`") {
        if (quoteFrames.at(-1)?.kind === "backtick") {
          flush();
          popFrame();
        } else {
          pushFrame("backtick", current);
          current = "";
        }
        continue;
      }
    }
    if (!state.escaped && state.quoteMode === "none") {
      if (ch === "$" && prefix[i + 1] === "{") {
        parameterExpansionDepth += 1;
        current += "${";
        i += 1;
        continue;
      }
      if (ch === "}" && parameterExpansionDepth > 0) {
        parameterExpansionDepth -= 1;
        current += ch;
        continue;
      }
      if (ch === "#" && (!current || /\s$/.test(current))) {
        flush();
        state.inComment = true;
        continue;
      }
      if (ch === "<" && prefix[i + 1] === "<") {
        const parsed = parseHeredocDelimiter(prefix, i);
        if (parsed) {
          pendingHeredocs.push(parsed.spec);
          i = parsed.endIndex;
          continue;
        }
      }
      if (ch === "(") {
        flush();
        pushFrame("paren", null);
        continue;
      }
      if (ch === ")") {
        flush();
        if (quoteFrames.at(-1)?.kind === "paren") popFrame();
        continue;
      }
      if (ch === "\n") {
        flush();
        if (pendingHeredocs.length > 0) {
          i = skipHeredocLines(prefix, i + 1, pendingHeredocs, scanUnquotedLine);
        }
        continue;
      }
      if (";&|".includes(ch) || (ch === "{" && parameterExpansionDepth === 0)) {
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
  const pendingHeredocs: HeredocDelimiter[] = [];
  const state: { quoteMode: QuoteMode; escaped: boolean; inComment: boolean } = {
    quoteMode: "none",
    escaped: false,
    inComment: false,
  };
  for (let i = 0; i < markedText.length; i += 1) {
    const ch = markedText[i]!;
    if (state.inComment) {
      if (ch === "\n") {
        state.inComment = false;
        if (pendingHeredocs.length > 0) {
          i = skipHeredocLines(markedText, i + 1, pendingHeredocs);
        }
      }
      continue;
    }
    if (!state.escaped && state.quoteMode === "none") {
      if (ch === "#") {
        const prev = markedText[i - 1];
        if (prev === undefined || /[\s;&|()]/.test(prev)) {
          state.inComment = true;
          continue;
        }
      }
      if (ch === "<" && markedText[i + 1] === "<") {
        const parsed = parseHeredocDelimiter(markedText, i);
        if (parsed) {
          pendingHeredocs.push(parsed.spec);
          i = parsed.endIndex;
          continue;
        }
      }
      if (ch === "\n" && pendingHeredocs.length > 0) {
        i = skipHeredocLines(markedText, i + 1, pendingHeredocs);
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
