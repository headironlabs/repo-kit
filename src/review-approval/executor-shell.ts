import path from "node:path";

export interface ShellToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
  readonly hadDynamicExpansion: boolean;
}
export type ShellOperator = ";" | "&&" | "||" | "|" | "\n";
export type ShellEvent =
  | { readonly kind: "segment"; readonly tokens: ShellToken[]; readonly stdinRedirect: boolean }
  | { readonly kind: "operator"; readonly operator: ShellOperator }
  | { readonly kind: "subshellEnter" }
  | { readonly kind: "subshellExit" }
  | { readonly kind: "syntaxError"; readonly message: string };
export interface EnvironmentAssignment {
  readonly name: string;
  readonly value: string;
  readonly hadDynamicExpansion: boolean;
}
export interface ShellScriptInvocation {
  readonly shellName: string;
  readonly inlineCommand: string | null;
  readonly inlineCommandHadDynamicExpansion: boolean;
  readonly scriptFile: string | null;
  readonly scriptArguments: string[];
}
export interface UnwrappedCommandSegment {
  readonly tokens: ShellToken[];
  readonly environmentAssignments: EnvironmentAssignment[];
  readonly workingDirectoryOverride: string | null;
  readonly isInertLookup: boolean;
  readonly shellInvocation: ShellScriptInvocation | null;
  readonly unsupportedReason: string | null;
}

const ASSIGNMENT_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const REDIRECTION_PATTERN = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||<>|>&|<&|>|<)/;
const DYNAMIC_DOLLAR_PATTERN = /[A-Za-z_0-9{@*#?$!-]/;
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash"]);
const SHELL_LONG_FLAGS = new Set(
  "--posix --norc --noprofile --login --restricted --noediting --verbose".split(" "),
);

export const baseNameOf = (value: string): string => value.slice(value.lastIndexOf("/") + 1);
export const splitFlag = (value: string): [string, number] => {
  const equalsIndex = value.indexOf("=");
  return [equalsIndex === -1 ? value : value.slice(0, equalsIndex), equalsIndex];
};

export function readFlagValue(
  tokens: readonly ShellToken[],
  index: number,
  flag: string,
): { value: string | undefined; dynamic: boolean; nextIndex: number } {
  const token = tokens[index]!;
  if (token.value.startsWith(`${flag}=`)) {
    return {
      value: token.value.slice(flag.length + 1),
      dynamic: token.hadDynamicExpansion,
      nextIndex: index,
    };
  }
  const next = tokens[index + 1];
  return {
    value: next?.value,
    dynamic: next?.hadDynamicExpansion ?? false,
    nextIndex: next ? index + 1 : index,
  };
}

interface ExpansionResult {
  readonly raw: string;
  readonly inner: string | null;
  readonly endIndex: number;
  readonly error: string | null;
}

const expansionError = (error: string, endIndex = 0): ExpansionResult => ({
  raw: "",
  inner: null,
  endIndex,
  error,
});

function scanBacktick(source: string, start: number, doubleQuoted: boolean): ExpansionResult {
  let inner = "";
  const escapable = doubleQuoted ? '$`\\"' : "$`\\";
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\") {
      const next = source[index + 1];
      if (next === undefined) return expansionError("Unclosed backtick substitution", start);
      inner += escapable.includes(next) ? next : `\\${next}`;
      index += 1;
    } else if (character === "`") {
      return { raw: source.slice(start, index + 1), inner, endIndex: index, error: null };
    } else inner += character;
  }
  return expansionError("Unclosed backtick substitution", start);
}

function scanArithmetic(source: string, start: number): ExpansionResult {
  let depth = 2;
  for (let index = start + 3; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\" && index + 1 < source.length) index += 1;
    else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 1 && source[index + 1] === ")") {
        return {
          raw: source.slice(start, index + 2),
          inner: null,
          endIndex: index + 1,
          error: null,
        };
      }
      if (depth === 0) break;
    }
  }
  return expansionError("Unclosed or unbalanced arithmetic expansion", start);
}

function scanExpansion(
  source: string,
  start: number,
  doubleQuoted: boolean,
): ExpansionResult | null {
  if (source[start] === "`") return scanBacktick(source, start, doubleQuoted);
  if (source[start] !== "$" || source[start + 1] !== "(") return null;
  if (source[start + 2] === "(") return scanArithmetic(source, start);
  let depth = 1;
  let quote: "'" | '"' | null = null;
  for (let index = start + 2; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      continue;
    }
    if (character === "\\" && index + 1 < source.length) index += 1;
    else if (character === quote) quote = null;
    else if (
      quote === null &&
      character === "#" &&
      (index === start + 2 || " \t\n;&|()".includes(source[index - 1]!))
    ) {
      while (index < source.length && source[index] !== "\n") index += 1;
    } else if (quote === null && character === "$" && source[index + 1] === "'") {
      return expansionError("ANSI-C quoting ($'...') is not supported", start);
    } else if (quote === null && (character === "'" || character === '"')) quote = character;
    else if (character === "`" || (character === "$" && source[index + 1] === "(")) {
      const nested = scanExpansion(source, index, quote === '"');
      if (!nested || nested.error) return expansionError("Unclosed command substitution", start);
      index = nested.endIndex;
    } else if (quote === null && character === "(") depth += 1;
    else if (quote === null && character === ")" && --depth === 0) {
      return {
        raw: source.slice(start, index + 1),
        inner: source.slice(start + 2, index),
        endIndex: index,
        error: null,
      };
    }
  }
  return expansionError("Unclosed command substitution", start);
}

function scanWord(source: string, start: number) {
  let value = "";
  let quoted: "none" | "single" | "double" = "none";
  let hadDynamicExpansion = false;
  let quote: "'" | '"' | null = null;
  const subshells: ShellEvent[][] = [];
  const fail = (error: string) => ({
    value,
    quoted,
    hadDynamicExpansion,
    nextIndex: source.length,
    subshells,
    error,
  });
  let index = start;
  while (index < source.length) {
    const character = source[index]!;
    if (quote === "'") {
      if (character === "'") quote = null;
      else value += character;
    } else if (quote === null && character === "$" && source[index + 1] === "'") {
      return fail("ANSI-C quoting ($'...') is not supported");
    } else if (quote === null && (character === "'" || character === '"')) {
      quote = character;
      if (character === '"' || quoted === "none") quoted = character === '"' ? "double" : "single";
    } else if (character === "\\") {
      const next = source[index + 1];
      if (next === undefined) return fail("Trailing lone backslash");
      if (next !== "\n") value += quote === '"' && !'"\\`$'.includes(next) ? `\\${next}` : next;
      index += 1;
    } else {
      const expansion = scanExpansion(source, index, quote === '"');
      if (expansion) {
        if (expansion.error) return fail(expansion.error);
        value += expansion.raw;
        hadDynamicExpansion = true;
        if (expansion.inner !== null) subshells.push(tokenizeShellEvents(expansion.inner));
        index = expansion.endIndex;
      } else if (quote === '"' && character === '"') quote = null;
      else if (quote === null && " \t\n;&|()<>".includes(character)) break;
      else {
        if (character === "$" && DYNAMIC_DOLLAR_PATTERN.test(source[index + 1] ?? ""))
          hadDynamicExpansion = true;
        value += character;
      }
    }
    index += 1;
  }
  if (quote !== null) return fail(`Unclosed ${quote === "'" ? "single" : "double"}-quoted string`);
  return {
    value,
    quoted,
    hadDynamicExpansion,
    nextIndex: index,
    subshells,
    error: null as string | null,
  };
}

export function tokenizeShellEvents(command: string): ShellEvent[] {
  const source = command.replace(/\r\n?/g, "\n");
  const events: ShellEvent[] = [];
  let tokens: ShellToken[] = [];
  let stdinRedirect = false;
  let pendingSubshells: ShellEvent[][] = [];
  const pendingHeredocs: Array<readonly [string, boolean]> = [];
  let parenthesisDepth = 0;
  const flushSegment = (): void => {
    if (tokens.length > 0 || stdinRedirect) {
      events.push({ kind: "segment", tokens, stdinRedirect });
      tokens = [];
      stdinRedirect = false;
    }
    for (const inner of pendingSubshells)
      events.push({ kind: "subshellEnter" }, ...inner, { kind: "subshellExit" });
    pendingSubshells = [];
  };
  const fail = (message: string): ShellEvent[] => (
    events.push({ kind: "syntaxError", message }),
    events
  );
  for (let index = 0; index < source.length;) {
    const character = source[index]!;
    if (character === " " || character === "\t") index += 1;
    else if (character === "\\" && source[index + 1] === "\n") index += 2;
    else if (character === "#") while (index < source.length && source[index] !== "\n") index += 1;
    else if (character === "\n") {
      flushSegment();
      events.push({ kind: "operator", operator: "\n" });
      index += 1;
      for (const [delimiter, stripTabs] of pendingHeredocs.splice(0)) {
        let closed = false;
        while (index < source.length) {
          const lineEnd = source.indexOf("\n", index);
          const rawLine = source.slice(index, lineEnd === -1 ? source.length : lineEnd);
          index = lineEnd === -1 ? source.length : lineEnd + 1;
          if ((stripTabs ? rawLine.replace(/^\t+/, "") : rawLine) === delimiter) {
            closed = true;
            break;
          }
        }
        if (!closed) return fail(`Unterminated heredoc delimiter "${delimiter}"`);
      }
    } else if ((character === "<" || character === ">") && source[index + 1] === "(") {
      return fail("Process substitution is not supported");
    } else if (REDIRECTION_PATTERN.test(source.slice(index, index + 4))) {
      const operator = REDIRECTION_PATTERN.exec(source.slice(index, index + 4))![0];
      if (operator.startsWith("<")) stdinRedirect = true;
      index += operator.length;
      while (source[index] === " " || source[index] === "\t") index += 1;
      const target = scanWord(source, index);
      if (target.error) return fail(target.error);
      if (target.nextIndex === index) return fail("Missing redirection target");
      if (operator === "<<" || operator === "<<-")
        pendingHeredocs.push([target.value, operator === "<<-"]);
      pendingSubshells.push(...target.subshells);
      index = target.nextIndex;
    } else if (source.startsWith("&&", index) || source.startsWith("||", index)) {
      flushSegment();
      events.push({ kind: "operator", operator: source.slice(index, index + 2) as ShellOperator });
      index += 2;
    } else if (";|&".includes(character)) {
      flushSegment();
      events.push({
        kind: "operator",
        operator: character === "&" ? ";" : (character as ShellOperator),
      });
      index += 1;
    } else if (character === "(") {
      flushSegment();
      parenthesisDepth += 1;
      events.push({ kind: "subshellEnter" });
      index += 1;
    } else if (character === ")") {
      if (parenthesisDepth-- === 0) return fail("Unbalanced closing parenthesis");
      flushSegment();
      events.push({ kind: "subshellExit" });
      index += 1;
    } else {
      const word = scanWord(source, index);
      if (word.error) return fail(word.error);
      index = word.nextIndex;
      const isPrefix =
        word.quoted === "none" &&
        !word.hadDynamicExpansion &&
        /^[0-9]+$/.test(word.value) &&
        (source[index] === ">" || source[index] === "<") &&
        source[index + 1] !== "(";
      if (isPrefix) continue;
      tokens.push({
        value: word.value,
        quoted: word.quoted,
        hadDynamicExpansion: word.hadDynamicExpansion,
      });
      pendingSubshells.push(...word.subshells);
    }
  }
  flushSegment();
  if (parenthesisDepth > 0) return fail("Unclosed subshell parenthesis");
  if (pendingHeredocs.length > 0)
    return fail(`Unterminated heredoc delimiter "${pendingHeredocs[0]![0]}"`);
  return events;
}

function pushAssignment(assignments: EnvironmentAssignment[], token: ShellToken): boolean {
  const match = ASSIGNMENT_PATTERN.exec(token.value);
  if (!match) return false;
  assignments.push({
    name: match[1]!,
    value: match[2]!,
    hadDynamicExpansion: token.hadDynamicExpansion,
  });
  return true;
}

function unwrapShell(tokens: readonly ShellToken[]) {
  const shellName = baseNameOf(tokens[0]!.value);
  let hasInlineFlag = false;
  let index = 1;
  while (index < tokens.length) {
    const value = tokens[index]!.value;
    if (value === "--") {
      index += 1;
      break;
    }
    if (value === "-o" || value === "+o" || value === "-O" || value === "+O") {
      index += tokens[index + 1] ? 2 : 1;
    } else if (SHELL_LONG_FLAGS.has(value) || /^\+[A-Za-z]+$/.test(value)) index += 1;
    else if (/^-[A-Za-z]+$/.test(value)) {
      if (value.includes("c")) hasInlineFlag = true;
      index += (value.includes("o") || value.includes("O")) && tokens[index + 1] ? 2 : 1;
    } else break;
  }
  const remaining = tokens.slice(index);
  const first = remaining[0];
  const scriptArguments = remaining.slice(1).map((token) => token.value);
  const baseInvocation: ShellScriptInvocation = {
    shellName,
    inlineCommand: null,
    inlineCommandHadDynamicExpansion: false,
    scriptFile: null,
    scriptArguments,
  };
  if (hasInlineFlag) {
    return {
      tokens: [] as ShellToken[],
      shellInvocation: {
        ...baseInvocation,
        inlineCommand: first?.value ?? null,
        inlineCommandHadDynamicExpansion: first?.hadDynamicExpansion ?? false,
      },
      unsupportedReason: first ? null : `Missing inline command after ${shellName} -c`,
    };
  }
  const isPnpm = first !== undefined && path.posix.basename(first.value) === "pnpm.sh";
  return {
    tokens: isPnpm ? remaining : first ? [...tokens] : [],
    shellInvocation: { ...baseInvocation, scriptFile: first?.value ?? null },
    unsupportedReason: null,
  };
}

export function unwrapCommandSegment(tokens: readonly ShellToken[]): UnwrappedCommandSegment {
  const environmentAssignments: EnvironmentAssignment[] = [];
  let workingDirectoryOverride: string | null = null;
  const finish = (
    remaining: ShellToken[],
    extra?: Partial<UnwrappedCommandSegment>,
  ): UnwrappedCommandSegment => ({
    tokens: remaining,
    environmentAssignments,
    workingDirectoryOverride,
    isInertLookup: false,
    shellInvocation: null,
    unsupportedReason: null,
    ...extra,
  });
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (pushAssignment(environmentAssignments, token)) {
      index += 1;
      continue;
    }
    const name = baseNameOf(token.value);
    if (name === "export" || name === "declare") {
      let cursor = index + 1;
      let exportsVariables = name === "export";
      while (cursor < tokens.length && tokens[cursor]!.value.startsWith("-")) {
        const flag = tokens[cursor++]!.value;
        if (flag === "--") break;
        if (name === "declare" && /^-[A-Za-z]*x[A-Za-z]*$/.test(flag)) exportsVariables = true;
      }
      if (exportsVariables)
        for (; cursor < tokens.length; cursor += 1)
          pushAssignment(environmentAssignments, tokens[cursor]!);
      return finish([]);
    }
    if (name === "env") {
      index += 1;
      while (index < tokens.length) {
        const current = tokens[index]!;
        const [flag] = splitFlag(current.value);
        if (current.value === "--") {
          index += 1;
          break;
        }
        if (current.value === "-i" || current.value === "--ignore-environment") index += 1;
        else if (
          flag === "-S" ||
          flag === "--split-string" ||
          /^-[A-Za-z]*S[A-Za-z]*$/.test(current.value)
        )
          return finish([], { unsupportedReason: "env -S/--split-string is not supported" });
        else if (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir") {
          const parsed = readFlagValue(tokens, index, flag);
          if (parsed.value === undefined)
            return finish([], { unsupportedReason: `Missing value for env option "${flag}"` });
          if (flag === "-C" || flag === "--chdir") workingDirectoryOverride = parsed.value;
          index = parsed.nextIndex + 1;
        } else if (current.value.startsWith("-"))
          return finish([], { unsupportedReason: `Unsupported env option "${current.value}"` });
        else if (pushAssignment(environmentAssignments, current)) index += 1;
        else break;
      }
    } else if (name === "command" || name === "time" || name === "exec") {
      index += 1;
      while (index < tokens.length && tokens[index]!.value.startsWith("-")) {
        const flag = tokens[index++]!.value;
        if (flag === "--") break;
        if (name === "command" && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(flag)) {
          return finish([], { isInertLookup: true });
        }
        if (name === "exec" && /^-[A-Za-z]*a$/.test(flag) && tokens[index]) index += 1;
      }
    } else break;
  }
  const remaining = tokens.slice(index);
  if (remaining.length > 0 && SHELL_EXECUTABLES.has(baseNameOf(remaining[0]!.value))) {
    const shell = unwrapShell(remaining);
    return finish(shell.tokens, shell);
  }
  return finish(remaining);
}
