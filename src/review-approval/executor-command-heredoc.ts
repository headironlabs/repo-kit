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
