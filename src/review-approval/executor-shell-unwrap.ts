import { CONTROL_FLOW_PREFIX_KEYWORDS, isBareToken, type ShellToken } from "./executor-shell.ts";

export interface EnvironmentAssignment {
  readonly name: string;
  readonly value: string;
  readonly hadDynamicExpansion: boolean;
  readonly hasNonPathDynamicExpansion?: boolean;
  readonly pathSafeValue?: string;
  readonly isAppend: boolean;
}

export type ShellScriptInvocation =
  | { readonly kind: "inline"; readonly command: string; readonly hadDynamicExpansion: boolean }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly arguments: readonly string[];
      readonly hadDynamicExpansion: boolean;
    };

export interface UnwrappedCommandSegment {
  readonly assignments: readonly EnvironmentAssignment[];
  readonly tokens: readonly ShellToken[];
  readonly consumedExecutableTokens: readonly ShellToken[];
  readonly shellInvocation: ShellScriptInvocation | null;
  readonly inertLookup: boolean;
  readonly externalExecution: boolean;
  readonly unsupportedReason: string | null;
}

type OffsetOutcome = { readonly nextIndex: number } | { readonly error: string };
type CommandOutcome = OffsetOutcome & { readonly inertLookup?: boolean };

const ASSIGNMENT_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(\+?=)([\s\S]*)$/;
const ENVIRONMENT_ASSIGNMENT_PATTERN = /^([^=]+)=([\s\S]*)$/;
const EXPORT_FLAG_PATTERN = /^-[fnp]+$/;
const READONLY_FLAG_PATTERN = /^-[aAfp]+$/;
const DECLARE_FLAG_PATTERN = /^[-+][aAfFgilnrtuxp]+$/;
const BARE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?$/;
const INERT_CLOSING_KEYWORDS = new Set(["fi", "done", "}", "esac", "[["]);
const DECLARATION_BUILTINS = new Set(["export", "declare", "typeset", "local", "readonly"]);
const BUILTIN_NAMES = new Set([
  ...DECLARATION_BUILTINS,
  "builtin",
  "command",
  "exec",
  "eval",
  "source",
]);
const SHELL_EXECUTABLES = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
const UNSUPPORTED_EXTERNAL_WRAPPERS = new Set(
  "nice,nohup,timeout,stdbuf,setsid,sudo,doas,chrt,ionice,taskset,flock,watch,xargs,strace,ltrace".split(
    ",",
  ),
);
const SHELL_ALLOWED_LONG_FLAGS = new Set(["--posix", "--norc", "--noprofile"]);
const SHELL_SHORT_OPTIONS = "euoxlpf";
const SHADOWABLE_COMMANDS = new Set([
  ...DECLARATION_BUILTINS,
  "builtin",
  ..."node,npm,pnpm,yarn,bun,npx,pnpx,bunx,env,command,exec,time,cd,pushd,popd,sh,bash,zsh,dash,ash,ksh,source,.,eval,pnpm.sh".split(
    ",",
  ),
]);

const buildResult = (
  assignments: readonly EnvironmentAssignment[],
  tokens: readonly ShellToken[],
  overrides: Partial<Omit<UnwrappedCommandSegment, "assignments" | "tokens">> = {},
): UnwrappedCommandSegment => ({
  assignments,
  tokens,
  consumedExecutableTokens: overrides.consumedExecutableTokens ?? [],
  shellInvocation: overrides.shellInvocation ?? null,
  inertLookup: overrides.inertLookup ?? false,
  externalExecution: overrides.externalExecution ?? false,
  unsupportedReason: overrides.unsupportedReason ?? null,
});
export function baseNameOf(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}
export function splitFlag(value: string): {
  readonly name: string;
  readonly inlineValue: string | null;
} {
  const equalsIndex = value.indexOf("=");
  return equalsIndex > 0
    ? { name: value.slice(0, equalsIndex), inlineValue: value.slice(equalsIndex + 1) }
    : { name: value, inlineValue: null };
}

export function readFlagValue(
  tokens: readonly ShellToken[],
  index: number,
  flagName: string,
): { readonly token: ShellToken; readonly nextIndex: number } | { readonly error: string } {
  const current = tokens[index];
  if (!current) return { error: `Missing flag token for "${flagName}"` };
  if (current.value === flagName) {
    return tokens[index + 1]
      ? { token: tokens[index + 1]!, nextIndex: index + 2 }
      : { error: `Missing value for flag "${flagName}"` };
  }
  const offset = current.value.startsWith(`${flagName}=`)
    ? flagName.length + 1
    : flagName.length === 2 && flagName.startsWith("-") && current.value.startsWith(flagName)
      ? 2
      : 0;
  return offset > 0 && current.value.length >= offset
    ? { token: { ...current, value: current.value.slice(offset) }, nextIndex: index + 1 }
    : { error: `Token "${current.value}" does not match flag "${flagName}"` };
}

function parseAssignment(
  token: ShellToken,
  mode: "bare" | "declaration" | "environment",
): EnvironmentAssignment | null {
  if (mode === "bare" && (token.hasBareAssignmentPrefix !== true || token.quoted !== "none")) {
    return null;
  }
  const pattern = mode === "environment" ? ENVIRONMENT_ASSIGNMENT_PATTERN : ASSIGNMENT_PATTERN;
  const match = pattern.exec(token.value);
  if (!match) return null;
  const isAppend = mode !== "environment" && match[2] === "+=";
  const value = mode !== "environment" ? match[3]! : match[2]!;
  const pathSafeMatch =
    token.pathSafeValue !== undefined ? pattern.exec(token.pathSafeValue) : null;
  const pathSafeValue = pathSafeMatch
    ? mode !== "environment"
      ? pathSafeMatch[3]!
      : pathSafeMatch[2]!
    : undefined;
  return {
    name: match[1]!,
    value,
    hadDynamicExpansion: token.hadDynamicExpansion || isAppend,
    ...(token.hasNonPathDynamicExpansion ? { hasNonPathDynamicExpansion: true } : {}),
    ...(pathSafeValue !== undefined && pathSafeValue !== value ? { pathSafeValue } : {}),
    isAppend,
  };
}

const isDoubleDash = (token: ShellToken): boolean =>
  token.value === "--" && !token.hadDynamicExpansion;

const matchBuiltinName = (token: ShellToken): string | null =>
  !token.hadDynamicExpansion && !token.value.includes("/") && BUILTIN_NAMES.has(token.value)
    ? token.value
    : null;

function validateFunctionDeclaration(tokens: readonly ShellToken[], start: number): string | null {
  const nameToken = tokens[start + 1];
  if (!nameToken || !nameToken.value) return "Function declaration is missing a name";
  if (nameToken.hadDynamicExpansion) return "Function declaration name uses dynamic expansion";
  if (tokens.length > start + 2) {
    return `Unexpected trailing tokens in function declaration "${nameToken.value}"`;
  }
  const shadowed =
    SHADOWABLE_COMMANDS.has(nameToken.value) ||
    SHADOWABLE_COMMANDS.has(baseNameOf(nameToken.value));
  return shadowed ? `Function declaration shadows executor command "${nameToken.value}"` : null;
}

function validateDeclarationFlag(builtinName: string, value: string): string | null {
  if (builtinName === "export") {
    return EXPORT_FLAG_PATTERN.test(value) ? null : `Unsupported "export" flag "${value}"`;
  }
  if (builtinName === "readonly") {
    return READONLY_FLAG_PATTERN.test(value) ? null : `Unsupported "readonly" flag "${value}"`;
  }
  if (!DECLARE_FLAG_PATTERN.test(value)) return `Unsupported "${builtinName}" flag "${value}"`;
  if (value.includes("n")) return "Declaration nameref attribute is not supported";
  if (/[uli]/.test(value)) return "Value-transforming declaration attribute is not supported";
  return null;
}

function consumeDeclaration(
  builtinName: string,
  tokens: readonly ShellToken[],
  start: number,
  assignments: EnvironmentAssignment[],
): string | null {
  let parsingFlags = true;
  for (let cursor = start + 1; cursor < tokens.length; cursor += 1) {
    const token = tokens[cursor]!;
    const parsedAssignment = parseAssignment(token, "declaration");
    if (parsedAssignment) assignments.push(parsedAssignment);
    else if (parsingFlags && isDoubleDash(token)) parsingFlags = false;
    else if (
      !token.hadDynamicExpansion &&
      parsingFlags &&
      (token.value.startsWith("-") || token.value.startsWith("+"))
    ) {
      const error = validateDeclarationFlag(builtinName, token.value);
      if (error) return error;
    } else if (!token.hadDynamicExpansion && BARE_IDENTIFIER_PATTERN.test(token.value)) continue;
    else return `Unsupported "${builtinName}" argument "${token.value}"`;
  }
  return null;
}

function consumeShortFlags(
  label: string,
  tokens: readonly ShellToken[],
  cursor: number,
  allowedFlags: string,
  valueFlag: string | null,
): CommandOutcome {
  const token = tokens[cursor]!;
  if (token.hadDynamicExpansion)
    return { error: `Unsupported dynamic ${label} flag "${token.value}"` };
  if (label === "time" && token.value !== "-p")
    return { error: `Unsupported time flag "${token.value}"` };
  let inertLookup = false;
  const characters = token.value.slice(1);
  const attachedIndex = valueFlag ? characters.indexOf(valueFlag) : -1;
  const checked = attachedIndex >= 0 ? characters.slice(0, attachedIndex) : characters;
  for (const character of checked) {
    if (label === "command" && (character === "v" || character === "V")) inertLookup = true;
    else if (!allowedFlags.includes(character))
      return { error: `Unsupported ${label} flag "${token.value}"` };
  }
  if (attachedIndex >= 0 && attachedIndex === characters.length - 1) {
    return cursor + 1 >= tokens.length
      ? { error: `Missing value for flag "-${valueFlag}"` }
      : { nextIndex: cursor + 2, inertLookup };
  }
  return { nextIndex: cursor + 1, inertLookup };
}

function consumeEnvironment(
  tokens: readonly ShellToken[],
  start: number,
  assignments: EnvironmentAssignment[],
): OffsetOutcome {
  let cursor = start + 1;
  let parsingFlags = true;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (parsingFlags && isDoubleDash(token)) {
      parsingFlags = false;
      cursor += 1;
    } else if (parsingFlags && token.value === "-" && !token.hadDynamicExpansion) cursor += 1;
    else if (parsingFlags && token.value.startsWith("-")) {
      if (token.hadDynamicExpansion)
        return { error: `Unsupported dynamic env flag "${token.value}"` };
      const { name, inlineValue } = splitFlag(token.value);
      const outcome: OffsetOutcome = name.startsWith("--")
        ? name === "--ignore-environment" && inlineValue === null
          ? { nextIndex: cursor + 1 }
          : name === "--unset"
            ? readFlagValue(tokens, cursor, "--unset")
            : { error: `Unsupported env flag "${token.value}"` }
        : consumeShortFlags("env", tokens, cursor, "i", "u");
      if ("error" in outcome) return outcome;
      cursor = outcome.nextIndex;
    } else if (token.value.startsWith("="))
      return { error: `Unsupported env assignment "${token.value}"` };
    else {
      const parsedAssignment = parseAssignment(token, "environment");
      if (!parsedAssignment) return { nextIndex: cursor };
      parsingFlags = false;
      assignments.push(parsedAssignment);
      cursor += 1;
    }
  }
  return { nextIndex: cursor };
}

function consumeWrapperFlags(
  label: string,
  tokens: readonly ShellToken[],
  start: number,
  allowedFlags: string,
  valueFlag: string | null,
): CommandOutcome {
  let cursor = start + 1;
  let inertLookup = false;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if (isDoubleDash(token)) return { nextIndex: cursor + 1, inertLookup };
    if (!token.value.startsWith("-") || token.value === "-") break;
    const result = consumeShortFlags(label, tokens, cursor, allowedFlags, valueFlag);
    if ("error" in result) return result;
    if (result.inertLookup) inertLookup = true;
    cursor = result.nextIndex;
  }
  return { nextIndex: cursor, inertLookup };
}

function unwrapShell(
  tokens: readonly ShellToken[],
  start: number,
  assignments: readonly EnvironmentAssignment[],
  externalExecution: boolean,
  consumedExecutableTokens: readonly ShellToken[],
): UnwrappedCommandSegment {
  const consumed = [...consumedExecutableTokens, tokens[start]!];
  const fail = (unsupportedReason: string) =>
    buildResult(assignments, tokens.slice(start), {
      consumedExecutableTokens: consumed,
      externalExecution,
      unsupportedReason,
    });
  let cursor = start + 1;
  let readInline = false;
  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    if ((token.value === "--" || token.value === "-") && !token.hadDynamicExpansion) {
      cursor += 1;
      break;
    }
    if (token.value.startsWith("--")) {
      if (token.hadDynamicExpansion || !SHELL_ALLOWED_LONG_FLAGS.has(token.value))
        return fail(`Unsupported shell flag "${token.value}"`);
      cursor += 1;
      continue;
    }
    const lead = token.value[0];
    if ((lead !== "-" && lead !== "+") || token.value.length < 2) break;
    if (token.hadDynamicExpansion) return fail(`Unsupported dynamic shell flag "${token.value}"`);
    let consumeCount = 0;
    for (const character of token.value.slice(1)) {
      if (character === "s" && lead === "-")
        return fail('Unsupported shell flag "-s" reads script from stdin');
      if (character === "c" && lead === "-") readInline = true;
      else if (character === "o" || character === "O") {
        if (cursor + (consumeCount += 1) >= tokens.length)
          return fail(`Missing value for shell flag "${lead}${character}"`);
      } else if (!SHELL_SHORT_OPTIONS.includes(character))
        return fail(`Unsupported shell flag "${token.value}"`);
    }
    cursor += 1 + consumeCount;
  }
  const target = tokens[cursor];
  if (readInline) {
    return target
      ? buildResult(assignments, [], {
          consumedExecutableTokens: consumed,
          externalExecution,
          shellInvocation: {
            kind: "inline",
            command: target.value,
            hadDynamicExpansion: target.hadDynamicExpansion,
          },
        })
      : fail('Shell "-c" flag is missing a command string');
  }
  if (!target) return fail('Shell invocation without "-c" or a script file reads from stdin');
  const argumentTokens = tokens.slice(cursor + 1);
  return buildResult(
    assignments,
    baseNameOf(target.value) === "pnpm.sh" ? [target, ...argumentTokens] : [],
    {
      consumedExecutableTokens: consumed,
      externalExecution,
      shellInvocation: {
        kind: "file",
        path: target.value,
        arguments: argumentTokens.map((token) => token.value),
        hadDynamicExpansion: target.hadDynamicExpansion,
      },
    },
  );
}

export function unwrapCommandSegment(rawTokens: readonly ShellToken[]): UnwrappedCommandSegment {
  const assignments: EnvironmentAssignment[] = [];
  const consumedExecutableTokens: ShellToken[] = [];
  let cursor = 0;
  let externalExecution = false;
  while (
    cursor < rawTokens.length &&
    isBareToken(rawTokens[cursor]!) &&
    CONTROL_FLOW_PREFIX_KEYWORDS.has(rawTokens[cursor]!.value)
  )
    cursor += 1;
  while (cursor < rawTokens.length) {
    const head = rawTokens[cursor]!;
    const fail = (unsupportedReason: string) =>
      buildResult(assignments, rawTokens.slice(cursor), {
        consumedExecutableTokens,
        externalExecution,
        unsupportedReason,
      });
    if (!externalExecution) {
      if (isBareToken(head) && INERT_CLOSING_KEYWORDS.has(head.value))
        return cursor + 1 < rawTokens.length
          ? fail(`Unexpected trailing tokens after shell keyword "${head.value}"`)
          : buildResult(assignments, [], { consumedExecutableTokens });
      if (isBareToken(head) && head.value === "function") {
        const error = validateFunctionDeclaration(rawTokens, cursor);
        return error ? fail(error) : buildResult(assignments, [], { consumedExecutableTokens });
      }
      const parsedAssignment = parseAssignment(head, "bare");
      if (parsedAssignment) {
        assignments.push(parsedAssignment);
        cursor += 1;
        continue;
      }
    }
    const builtinName = externalExecution ? null : matchBuiltinName(head);
    if (builtinName && DECLARATION_BUILTINS.has(builtinName)) {
      const error = consumeDeclaration(builtinName, rawTokens, cursor, assignments);
      return error ? fail(error) : buildResult(assignments, [], { consumedExecutableTokens });
    }
    if (builtinName === "eval") return fail('Unsupported dynamic shell builtin "eval"');
    const baseName = head.hadDynamicExpansion ? "" : baseNameOf(head.value);
    if (externalExecution && baseName === "command") {
      consumedExecutableTokens.push(head);
      return fail('Unsupported external wrapper "command"');
    }
    if (UNSUPPORTED_EXTERNAL_WRAPPERS.has(baseName)) {
      consumedExecutableTokens.push(head);
      return fail(`Unsupported external wrapper "${baseName}"`);
    }
    if (SHELL_EXECUTABLES.has(baseName))
      return unwrapShell(
        rawTokens,
        cursor,
        assignments,
        externalExecution,
        consumedExecutableTokens,
      );
    const isExternalTime = baseName === "time";
    const outcome: CommandOutcome | null =
      builtinName === "builtin"
        ? consumeWrapperFlags("builtin", rawTokens, cursor, "", null)
        : builtinName === "command"
          ? consumeWrapperFlags("command", rawTokens, cursor, "p", null)
          : builtinName === "exec"
            ? consumeWrapperFlags("exec", rawTokens, cursor, "lc", "a")
            : baseName === "env"
              ? consumeEnvironment(rawTokens, cursor, assignments)
              : isExternalTime
                ? consumeWrapperFlags("time", rawTokens, cursor, "p", null)
                : null;
    if (!outcome) break;
    if (baseName === "env" || isExternalTime) consumedExecutableTokens.push(head);
    if ("error" in outcome) return fail(outcome.error);
    if (outcome.inertLookup)
      return buildResult(assignments, [], { consumedExecutableTokens, inertLookup: true });
    if (
      builtinName === "exec" ||
      baseName === "env" ||
      (isExternalTime && head.value.includes("/"))
    )
      externalExecution = true;
    cursor = outcome.nextIndex;
  }
  return buildResult(assignments, rawTokens.slice(cursor), {
    consumedExecutableTokens,
    externalExecution,
  });
}
