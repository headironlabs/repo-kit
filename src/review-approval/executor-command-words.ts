export interface ParsedCommandSegment {
  readonly words: readonly string[];
  readonly pipedIn: boolean;
  readonly hasStdinInput: boolean;
}

export function splitCommandSegments(
  command: string,
  label: string,
  problems: string[],
): ParsedCommandSegment[] {
  const segments: ParsedCommandSegment[] = [];
  let words: string[] = [];
  let current = "";
  let hasWord = false;
  let quote: "none" | "single" | "double" = "none";
  let escaped = false;
  let inComment = false;
  let pipedIn = false;
  let hasStdinInput = false;

  const flushWord = (): void => {
    if (hasWord) {
      words.push(current);
      current = "";
      hasWord = false;
    }
  };
  const flushSegment = (nextPipedIn: boolean): void => {
    flushWord();
    if (words.length > 0 || hasStdinInput) {
      segments.push({ words, pipedIn, hasStdinInput });
    }
    words = [];
    pipedIn = nextPipedIn;
    hasStdinInput = false;
  };

  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (inComment) {
      if (ch === "\n") {
        inComment = false;
        flushSegment(false);
      }
      continue;
    }
    if (escaped) {
      current += ch;
      hasWord = true;
      escaped = false;
      continue;
    }
    if (quote === "single") {
      if (ch === "'") quote = "none";
      else current += ch;
      continue;
    }
    if (quote === "double") {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = "none";
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\") {
      const next = command[index + 1];
      if (next === "\n") {
        index += 1;
        continue;
      }
      escaped = true;
      hasWord = true;
      continue;
    }
    if (ch === "'") {
      quote = "single";
      hasWord = true;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      hasWord = true;
      continue;
    }
    if (ch === "#" && !hasWord && words.length === 0) {
      inComment = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushWord();
      continue;
    }
    if (ch === "\n" || ch === ";" || ch === ")" || ch === "}" || ch === "`") {
      flushSegment(false);
      continue;
    }
    if (ch === "(" || ch === "{") {
      flushSegment(pipedIn);
      continue;
    }
    if (ch === "&") {
      if (command[index + 1] === "&") index += 1;
      flushSegment(false);
      continue;
    }
    if (ch === "|") {
      if (command[index + 1] === "|") {
        index += 1;
        flushSegment(false);
      } else {
        let probe = index + 1;
        while (command[probe] === " " || command[probe] === "\t") probe += 1;
        if (command[probe] === "(" || command[probe] === "{") {
          problems.push(`${label} uses disallowed pipeline into group or subshell`);
        }
        flushSegment(true);
      }
      continue;
    }
    if (ch === "<") {
      hasStdinInput = true;
      if (command[index + 1] === "<") index += 1;
      flushWord();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  if (quote !== "none") {
    problems.push(`${label} contains unclosed quote`);
  }
  flushSegment(false);
  return segments;
}
