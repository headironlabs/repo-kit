import path from "node:path";

export interface ShellToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
  readonly hadDynamicExpansion: boolean;
  readonly hadEscape: boolean;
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
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash"]);
const SHELL_LONG_FLAGS = new Set(["--posix", "--norc", "--noprofile"]);
export const PREFIX_KEYWORDS = new Set([
  "!",
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "{",
]);
const INERT_KEYWORDS = new Set(["[[", "fi", "done", "}", "for", "select"]);
const UNSUPPORTED_KEYWORDS = new Set(["case", "function", "eval"]);

export const isBareToken = (token: ShellToken): boolean =>
  token.quoted === "none" && !token.hadEscape;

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
  let hasStdinFlag = false;
  let index = 1;
  while (index < tokens.length) {
    const value = tokens[index]!.value;
    if (value === "--") {
      index += 1;
      break;
    }
    if (value === "-o" || value === "+o" || value === "-O" || value === "+O") {
      index += tokens[index + 1] ? 2 : 1;
    } else if (SHELL_LONG_FLAGS.has(value) || /^\+[A-Za-z]+$/.test(value)) {
      index += 1;
    } else if (value.startsWith("--")) {
      return {
        tokens: [] as ShellToken[],
        shellInvocation: {
          shellName,
          inlineCommand: null,
          inlineCommandHadDynamicExpansion: false,
          scriptFile: null,
          scriptArguments: [],
        },
        unsupportedReason: `Unsupported shell option "${value}"`,
      };
    } else if (/^-[A-Za-z]+$/.test(value)) {
      if (value.includes("c")) hasInlineFlag = true;
      if (value.includes("s")) hasStdinFlag = true;
      index += (value.includes("o") || value.includes("O")) && tokens[index + 1] ? 2 : 1;
    } else {
      break;
    }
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
  if (hasStdinFlag) {
    return {
      tokens: [] as ShellToken[],
      shellInvocation: baseInvocation,
      unsupportedReason: `Reading commands from stdin via ${shellName} -s is not supported`,
    };
  }
  const isPnpm = first !== undefined && path.posix.basename(first.value) === "pnpm.sh";
  return {
    tokens: isPnpm ? remaining : first ? [...tokens] : [],
    shellInvocation: { ...baseInvocation, scriptFile: first?.value ?? null },
    unsupportedReason: null,
  };
}

function unwrapEnvironmentOptions(
  tokens: readonly ShellToken[],
  startIndex: number,
  assignments: EnvironmentAssignment[],
): {
  nextIndex: number;
  workingDirectoryOverride: string | null;
  unsupportedReason: string | null;
} {
  let index = startIndex;
  let workingDirectoryOverride: string | null = null;
  while (index < tokens.length) {
    const current = tokens[index]!;
    const [flag] = splitFlag(current.value);
    if (current.value === "--") {
      return { nextIndex: index + 1, workingDirectoryOverride, unsupportedReason: null };
    }
    if (current.value === "-i" || current.value === "--ignore-environment") {
      index += 1;
    } else if (
      flag === "-S" ||
      flag === "--split-string" ||
      /^-[A-Za-z]*S[A-Za-z]*$/.test(current.value)
    ) {
      return {
        nextIndex: index,
        workingDirectoryOverride,
        unsupportedReason: "env -S/--split-string is not supported",
      };
    } else if (flag === "-C" || flag === "--chdir" || /^-[A-Za-z]*C/.test(current.value)) {
      return {
        nextIndex: index,
        workingDirectoryOverride,
        unsupportedReason: "env working-directory overrides (-C, --chdir) are not supported",
      };
    } else if (flag === "-u" || flag === "--unset") {
      const parsed = readFlagValue(tokens, index, flag);
      if (parsed.value === undefined) {
        return {
          nextIndex: index,
          workingDirectoryOverride,
          unsupportedReason: `Missing value for env option "${flag}"`,
        };
      }
      index = parsed.nextIndex + 1;
    } else if (current.value.startsWith("-")) {
      return {
        nextIndex: index,
        workingDirectoryOverride,
        unsupportedReason: `Unsupported env option "${current.value}"`,
      };
    } else if (pushAssignment(assignments, current)) {
      index += 1;
    } else {
      break;
    }
  }
  return { nextIndex: index, workingDirectoryOverride, unsupportedReason: null };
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
    if (isBareToken(token) && PREFIX_KEYWORDS.has(token.value)) {
      index += 1;
      continue;
    }
    if (isBareToken(token) && INERT_KEYWORDS.has(token.value)) return finish([]);
    if (isBareToken(token) && UNSUPPORTED_KEYWORDS.has(token.value)) {
      return finish([], { unsupportedReason: `Unsupported shell construct "${token.value}"` });
    }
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
      if (exportsVariables) {
        for (; cursor < tokens.length; cursor += 1)
          pushAssignment(environmentAssignments, tokens[cursor]!);
      }
      return finish([]);
    }
    if (name === "env") {
      const outcome = unwrapEnvironmentOptions(tokens, index + 1, environmentAssignments);
      if (outcome.workingDirectoryOverride !== null) {
        workingDirectoryOverride = outcome.workingDirectoryOverride;
      }
      if (outcome.unsupportedReason) {
        return finish([], { unsupportedReason: outcome.unsupportedReason });
      }
      index = outcome.nextIndex;
    } else if (name === "command" || name === "time" || name === "exec") {
      index += 1;
      while (index < tokens.length && tokens[index]!.value.startsWith("-")) {
        const flag = tokens[index++]!.value;
        if (flag === "--") break;
        if (name === "command" && /^-[A-Za-z]*[vV][A-Za-z]*$/.test(flag)) {
          return finish([], { isInertLookup: true });
        }
        if (name === "time" && flag !== "-p") {
          return finish([], { unsupportedReason: `Unsupported time option "${flag}"` });
        }
        if (name === "exec" && /^-[A-Za-z]*a$/.test(flag) && tokens[index]) index += 1;
      }
    } else {
      break;
    }
  }
  const remaining = tokens.slice(index);
  if (remaining.length > 0 && SHELL_EXECUTABLES.has(baseNameOf(remaining[0]!.value))) {
    const shell = unwrapShell(remaining);
    return finish(shell.tokens, shell);
  }
  return finish(remaining);
}
