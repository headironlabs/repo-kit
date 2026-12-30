import { posix } from "node:path";
import { isDangerousWorkflowEnvironmentKey } from "./executor-environment.ts";

export interface ParsedCommandSegment {
  readonly words: readonly string[];
  readonly pipedIn: boolean;
  readonly hasStdinInput: boolean;
}

export const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const EXPORT_DECLARATION_COMMANDS = new Set(["export", "declare", "typeset", "readonly"]);

const DISALLOWED_LEADING_COMMANDS = new Set(
  "cd,pushd,popd,source,eval,.,{,},!,then,do,else,elif,builtin,time,nice,nohup,timeout,stdbuf,setsid,python,python2,python3,perl,ruby,php,lua,deno,bun,npx,pnpx,corepack,xargs".split(
    ",",
  ),
);
const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const SAFE_ENV_BOOLEAN_FLAGS = new Set(["-i", "--ignore-environment", "-0", "--null"]);
const SAFE_ENV_VALUE_FLAGS = new Set(["-u", "--unset"]);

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
    if (ch === "#" && !hasWord) {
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

export function checkInlineEnvAssignment(word: string, label: string, problems: string[]): boolean {
  const key = word.slice(0, word.indexOf("="));
  if (!isDangerousWorkflowEnvironmentKey(key)) return true;
  problems.push(`${label} sets dangerous environment variable "${key}"`);
  return false;
}

export function unwrapCommandWords(
  words: readonly string[],
  label: string,
  problems: string[],
): readonly string[] | null {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (ENV_ASSIGNMENT_PATTERN.test(word)) {
      if (!checkInlineEnvAssignment(word, label, problems)) return null;
      index += 1;
      continue;
    }
    if (word.includes("$")) {
      problems.push(`${label} uses dynamic command name "${word}"`);
      return null;
    }
    const base = posix.basename(word).toLowerCase();
    if (DISALLOWED_LEADING_COMMANDS.has(base)) {
      problems.push(`${label} uses disallowed command "${word}"`);
      return null;
    }
    if (base !== "env" && base !== "command" && base !== "exec") {
      if (base === "find" && words.slice(index + 1).some((arg) => FIND_EXEC_FLAGS.has(arg))) {
        problems.push(`${label} uses disallowed find execution flag`);
        return null;
      }
      return words.slice(index);
    }
    index += 1;
    if (base === "env") {
      while (index < words.length) {
        const flag = words[index]!;
        if (flag === "--") {
          index += 1;
          break;
        }
        if (ENV_ASSIGNMENT_PATTERN.test(flag)) {
          if (!checkInlineEnvAssignment(flag, label, problems)) return null;
          index += 1;
        } else if (SAFE_ENV_BOOLEAN_FLAGS.has(flag) || flag.startsWith("--unset=")) {
          index += 1;
        } else if (SAFE_ENV_VALUE_FLAGS.has(flag)) {
          if (!words[index + 1]) {
            problems.push(`${label} env flag "${flag}" requires an operand`);
            return null;
          }
          index += 2;
        } else if (flag.startsWith("-")) {
          problems.push(`${label} uses disallowed env flag "${flag}"`);
          return null;
        } else {
          break;
        }
      }
      if (index >= words.length) {
        problems.push(`${label} env invocation is missing a command`);
        return null;
      }
    } else if (words[index] === "--") {
      index += 1;
    } else if (words[index]?.startsWith("-")) {
      problems.push(`${label} uses disallowed ${base} flag "${words[index]}"`);
      return null;
    }
  }
  return null;
}
