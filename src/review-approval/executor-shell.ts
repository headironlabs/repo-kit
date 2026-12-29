import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  assertExistingAncestorDirectories,
  assertOutsideForbiddenDirs,
  defaultInstallDir,
  defaultWorkspaceRoot,
  ensureTool,
  pathEntryExists,
  resolveHostRelease,
  resolveToolSpec,
  verifyToolBinary,
} from "../deps/index.ts";
import {
  ARITHMETIC_WORD_FLAGS,
  ASSIGNMENT_WORD_FLAGS,
  PLAIN_WORD_FLAGS,
  asString,
  bareToken,
  collectNodes,
  isRecord,
  literalValue,
  recordSyntaxError,
  sanitizeErrorMessage,
  walkWordParts,
  type ShellEvent,
  type ShellOperator,
  type ShellToken,
  type SyntaxNode,
  type TokenizeShellOptions,
  type WalkContext,
  type WordAccumulator,
  type WordFlags,
  type WordWalkCallbacks,
} from "./executor-shell-words.ts";

export type { ShellEvent, ShellOperator, ShellToken, TokenizeShellOptions };
export const CONTROL_FLOW_PREFIX_KEYWORDS = new Set(
  "!,if,then,elif,else,while,until,do,{".split(","),
);
export const isBareToken = (token: ShellToken): boolean =>
  token.quoted === "none" &&
  !token.hadDynamicExpansion &&
  !token.hadEscape &&
  !token.hasBareAssignmentPrefix;

const STDIN_OPERATORS = new Set(["<", "<>", "<&", "<<<", "<<", "<<-"]);
const binaryCache = new Map<string, string>();
const MAX_NESTED_DEPTH = 16;

function resolveShfmtBinary(options?: TokenizeShellOptions): {
  readonly path: string;
  readonly cacheKey: string | null;
} {
  if (options?.shfmtBinaryPath) return { path: options.shfmtBinaryPath, cacheKey: null };
  const specification = resolveToolSpec("shfmt");
  const workspaceRoot = defaultWorkspaceRoot(options?.workspaceRoot);
  const installDirectory = resolve(
    options?.installDirectory ?? defaultInstallDir(specification, workspaceRoot),
  );
  assertOutsideForbiddenDirs(installDirectory, workspaceRoot, specification.name);
  assertExistingAncestorDirectories(installDirectory, workspaceRoot);
  const cachedPath = binaryCache.get(installDirectory);
  if (cachedPath) {
    if (pathEntryExists(cachedPath)) {
      verifyToolBinary(specification, cachedPath, resolveHostRelease(specification).binarySha256);
      return { path: cachedPath, cacheKey: installDirectory };
    }
    binaryCache.delete(installDirectory);
  }
  const binaryPath = ensureTool(specification, { installDir: installDirectory, workspaceRoot });
  binaryCache.set(installDirectory, binaryPath);
  return { path: binaryPath, cacheKey: installDirectory };
}

function parseWithShfmt(source: string, binaryPath: string): SyntaxNode | string {
  try {
    const stdout = execFileSync(binaryPath, ["-ln", "bash", "-tojson"], {
      input: source,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) && parsed.Type === "File"
      ? parsed
      : "shfmt returned an unexpected AST root";
  } catch (error: unknown) {
    const record = isRecord(error) ? error : {};
    const stderr =
      typeof record.stderr === "string"
        ? record.stderr
        : Buffer.isBuffer(record.stderr)
          ? record.stderr.toString("utf8")
          : "";
    return sanitizeErrorMessage(
      stderr || asString(record.message) || "",
      "shfmt failed to parse shell source",
    );
  }
}

function parseEmbeddedFragment(
  fragment: string,
  allowProcessSubstitution: boolean,
  context: WalkContext,
): void {
  if (context.depth >= MAX_NESTED_DEPTH)
    return recordSyntaxError(context, "Exceeded maximum nested shell parsing depth");
  let delimiter = "__REPO_KIT_EMBED__";
  while (!allowProcessSubstitution && fragment.includes(delimiter)) delimiter += "X";
  const wrappedSource = allowProcessSubstitution
    ? `: ${fragment}\n`
    : `cat <<${delimiter}\n${fragment}\n${delimiter}\n`;
  const parsedRoot = parseWithShfmt(wrappedSource, context.binaryPath);
  if (typeof parsedRoot === "string") return recordSyntaxError(context, parsedRoot);
  const nestedContext: WalkContext = { ...context, depth: context.depth + 1 };
  const firstStatement = collectNodes(parsedRoot.Stmts)[0];
  const targetWords = allowProcessSubstitution
    ? firstStatement && isRecord(firstStatement.Cmd)
      ? collectNodes(firstStatement.Cmd.Args).slice(1)
      : []
    : [collectNodes(firstStatement?.Redirs)[0]?.Hdoc].filter(isRecord);
  for (const word of targetWords)
    walkWordParts(collectNodes(word.Parts), nestedContext, PLAIN_WORD_FLAGS, callbacks);
}

const isStdinRedirect = (redirection: SyntaxNode): boolean => {
  const fileDescriptor = literalValue(redirection.N);
  return fileDescriptor !== undefined
    ? /^0+$/.test(fileDescriptor)
    : STDIN_OPERATORS.has(asString(redirection.Op) ?? "");
};

function walkSubshellStatements(statements: readonly SyntaxNode[], context: WalkContext): void {
  context.events.push({ kind: "subshellEnter" });
  walkStatementList(statements, context);
  context.events.push({ kind: "subshellExit" });
}

function walkExpression(
  expression: SyntaxNode,
  context: WalkContext,
  kind: "Arithm" | "Test",
): void {
  const expressionType = asString(expression.Type);
  if (expressionType === "Word") {
    return walkWordParts(
      collectNodes(expression.Parts),
      context,
      kind === "Arithm" ? ARITHMETIC_WORD_FLAGS : PLAIN_WORD_FLAGS,
      callbacks,
    );
  }
  if (
    expressionType === `Binary${kind}` ||
    expressionType === `Unary${kind}` ||
    expressionType === `Paren${kind}`
  ) {
    if (isRecord(expression.X)) walkExpression(expression.X, context, kind);
    if (expressionType === `Binary${kind}` && isRecord(expression.Y))
      walkExpression(expression.Y, context, kind);
    return;
  }
  recordSyntaxError(
    context,
    `Unsupported shfmt ${kind.toLowerCase()} node type: ${expressionType ?? "unknown"}`,
  );
}

const callbacks: WordWalkCallbacks = {
  parseEmbedded: parseEmbeddedFragment,
  walkSubshell: walkSubshellStatements,
  walkExpression,
};

function readWord(
  word: SyntaxNode,
  context: WalkContext,
  deferredEvents: ShellEvent[],
  flags: WordFlags = PLAIN_WORD_FLAGS,
): ShellToken {
  const parts = collectNodes(word.Parts);
  const singlePartType = parts.length === 1 ? parts[0]?.Type : undefined;
  const quoted =
    singlePartType === "SglQuoted" ? "single" : singlePartType === "DblQuoted" ? "double" : "none";
  const accumulator: WordAccumulator = {
    value: "",
    pathSafeValue: "",
    hadDynamicExpansion: false,
    hadNonGlobDynamicExpansion: false,
    hasNonPathDynamicExpansion: false,
    hadEscape:
      parts.length > 1 &&
      parts.some((part) => part.Type === "SglQuoted" || part.Type === "DblQuoted"),
  };
  walkWordParts(parts, { ...context, events: deferredEvents }, flags, callbacks, accumulator);
  const isLiteralBracket =
    parts.length === 1 && singlePartType === "Lit" && accumulator.value === "[";
  return {
    value: accumulator.value,
    quoted,
    hadDynamicExpansion: isLiteralBracket ? false : accumulator.hadDynamicExpansion,
    ...(!isLiteralBracket && accumulator.hadNonGlobDynamicExpansion
      ? { hadNonGlobDynamicExpansion: true }
      : {}),
    ...(!isLiteralBracket && accumulator.hasNonPathDynamicExpansion
      ? { hasNonPathDynamicExpansion: true }
      : {}),
    ...(accumulator.pathSafeValue !== accumulator.value
      ? { pathSafeValue: accumulator.pathSafeValue }
      : {}),
    ...(accumulator.hadEscape ? { hadEscape: true } : {}),
  };
}

function readAssignment(
  assignment: SyntaxNode,
  context: WalkContext,
  deferredEvents: ShellEvent[],
): ShellToken {
  const nestedContext: WalkContext = { ...context, events: deferredEvents };
  if (isRecord(assignment.Index)) walkExpression(assignment.Index, nestedContext, "Arithm");
  const name = literalValue(assignment.Name);
  if (!name)
    return isRecord(assignment.Value)
      ? readWord(assignment.Value, context, deferredEvents)
      : bareToken("");
  if (assignment.Naked === true) return bareToken(name);
  const operator = assignment.Append === true ? "+=" : "=";
  const readValue = (node: unknown): ShellToken =>
    isRecord(node) ? readWord(node, context, deferredEvents, ASSIGNMENT_WORD_FLAGS) : bareToken("");
  if (isRecord(assignment.Array)) {
    let hadDynamicExpansion = false;
    let hadNonGlobDynamicExpansion = false;
    for (const element of collectNodes(assignment.Array.Elems)) {
      if (isRecord(element.Index)) walkExpression(element.Index, nestedContext, "Arithm");
      const elementValue = readValue(element.Value);
      if (elementValue.hadDynamicExpansion) hadDynamicExpansion = true;
      if (elementValue.hadNonGlobDynamicExpansion) hadNonGlobDynamicExpansion = true;
    }
    return {
      value: `${name}${operator}(...)`,
      quoted: "none",
      hadDynamicExpansion,
      ...(hadNonGlobDynamicExpansion ? { hadNonGlobDynamicExpansion: true } : {}),
      hasBareAssignmentPrefix: true,
    };
  }
  const valueToken = readValue(assignment.Value);
  return {
    value: `${name}${operator}${valueToken.value}`,
    quoted: "none",
    hadDynamicExpansion: valueToken.hadDynamicExpansion,
    ...(valueToken.hadNonGlobDynamicExpansion ? { hadNonGlobDynamicExpansion: true } : {}),
    ...(valueToken.hasNonPathDynamicExpansion ? { hasNonPathDynamicExpansion: true } : {}),
    ...(valueToken.pathSafeValue !== undefined
      ? { pathSafeValue: `${name}${operator}${valueToken.pathSafeValue}` }
      : {}),
    hasBareAssignmentPrefix: true,
  };
}

function collectPipelineStages(statement: SyntaxNode, stages: SyntaxNode[]): void {
  const command = isRecord(statement.Cmd) ? statement.Cmd : undefined;
  const flatten =
    command?.Type === "BinaryCmd" &&
    (command.Op === "|" || command.Op === "|&") &&
    collectNodes(statement.Redirs).length === 0 &&
    statement.Negated !== true &&
    statement.Background !== true;
  if (flatten) {
    if (isRecord(command.X)) collectPipelineStages(command.X, stages);
    if (isRecord(command.Y)) collectPipelineStages(command.Y, stages);
  } else stages.push(statement);
}

function walkBinaryCommand(command: SyntaxNode, context: WalkContext): void {
  const operator = asString(command.Op);
  if (operator === "&&" || operator === "||") {
    if (isRecord(command.X)) walkStatement(command.X, context);
    context.events.push({ kind: "operator", operator });
    if (isRecord(command.Y)) walkStatement(command.Y, context);
    return;
  }
  if (operator !== "|" && operator !== "|&")
    return recordSyntaxError(
      context,
      `Unsupported shfmt binary operator: ${operator ?? "unknown"}`,
    );
  const stages: SyntaxNode[] = [];
  if (isRecord(command.X)) collectPipelineStages(command.X, stages);
  if (isRecord(command.Y)) collectPipelineStages(command.Y, stages);
  stages.forEach((stage, index) => {
    if (index > 0) context.events.push({ kind: "operator", operator: "|" });
    walkSubshellStatements([stage], context);
  });
}

function walkBranchStatements(statements: readonly SyntaxNode[], context: WalkContext): void {
  context.events.push({ kind: "branchEnter" });
  walkStatementList(statements, context);
  context.events.push({ kind: "branchExit" });
}

function walkIfClause(node: SyntaxNode, context: WalkContext): void {
  const conditions = collectNodes(node.Cond);
  if (conditions.length > 0) {
    walkBranchStatements(conditions, context);
    context.events.push({ kind: "operator", operator: ";" });
  }
  walkBranchStatements(collectNodes(node.Then), context);
  if (isRecord(node.Else)) {
    context.events.push({ kind: "operator", operator: ";" });
    walkIfClause(node.Else, context);
  }
}

function walkPlainWord(word: unknown, context: WalkContext): void {
  if (isRecord(word)) walkWordParts(collectNodes(word.Parts), context, PLAIN_WORD_FLAGS, callbacks);
}

function walkCompoundCommand(command: SyntaxNode, commandType: string, context: WalkContext): void {
  if (commandType === "Subshell")
    return walkSubshellStatements(collectNodes(command.Stmts), context);
  if (commandType === "Block") return walkBranchStatements(collectNodes(command.Stmts), context);
  if (commandType === "BinaryCmd") return walkBinaryCommand(command, context);
  if (commandType === "IfClause") return walkIfClause(command, context);
  if (commandType === "WhileClause") {
    walkBranchStatements(collectNodes(command.Cond), context);
    context.events.push({ kind: "operator", operator: ";" });
    return walkBranchStatements(collectNodes(command.Do), context);
  }
  if (commandType === "ForClause") {
    const loop = isRecord(command.Loop) ? command.Loop : undefined;
    const loopType = loop ? asString(loop.Type) : undefined;
    if (loopType === "WordIter")
      collectNodes(loop!.Items).forEach((word) => walkPlainWord(word, context));
    else if (loopType === "CStyleLoop")
      [loop!.Init, loop!.Cond, loop!.Post].forEach(
        (expression) => isRecord(expression) && walkExpression(expression, context, "Arithm"),
      );
    else if (loop)
      recordSyntaxError(context, `Unsupported shfmt loop type: ${loopType ?? "unknown"}`);
    return walkBranchStatements(collectNodes(command.Do), context);
  }
  if (commandType === "CaseClause") {
    walkPlainWord(command.Word, context);
    for (const item of collectNodes(command.Items)) {
      collectNodes(item.Patterns).forEach((pattern) => walkPlainWord(pattern, context));
      walkBranchStatements(collectNodes(item.Stmts), context);
    }
    return;
  }
  if (commandType === "TestClause" || commandType === "ArithmCmd") {
    if (isRecord(command.X))
      walkExpression(command.X, context, commandType === "TestClause" ? "Test" : "Arithm");
  } else if (commandType === "LetClause")
    collectNodes(command.Exprs).forEach((expression) =>
      walkExpression(expression, context, "Arithm"),
    );
  else if (commandType === "TimeClause")
    isRecord(command.Stmt) && walkStatement(command.Stmt, context);
  else if (commandType === "CoprocClause") {
    walkPlainWord(command.Name, context);
    if (isRecord(command.Stmt)) walkSubshellStatements([command.Stmt], context);
  } else if (commandType === "FuncDecl") {
    context.events.push(
      {
        kind: "segment",
        tokens: [bareToken("function"), bareToken(literalValue(command.Name) ?? "")],
        stdinRedirect: false,
      },
      { kind: "operator", operator: ";" },
    );
    if (isRecord(command.Body)) walkStatement(command.Body, context);
  } else recordSyntaxError(context, `Unsupported shfmt command type: ${commandType}`);
}

function walkStatement(statement: SyntaxNode, context: WalkContext): void {
  const redirections = collectNodes(statement.Redirs);
  const stdinRedirect = redirections.some(isStdinRedirect);
  const command = isRecord(statement.Cmd) ? statement.Cmd : undefined;
  if (statement.Background === true) context.events.push({ kind: "subshellEnter" });
  const commandType = command ? (asString(command.Type) ?? "unknown") : "";
  if (commandType === "CallExpr" || commandType === "DeclClause") {
    const isDeclaration = commandType === "DeclClause";
    const tokens: ShellToken[] = statement.Negated === true ? [bareToken("!")] : [];
    const deferredEvents: ShellEvent[] = [];
    const variant = literalValue(command!.Variant);
    if (isDeclaration) {
      if (variant) tokens.push(bareToken(variant));
    } else
      collectNodes(command!.Assigns).forEach((assignment) =>
        tokens.push(readAssignment(assignment, context, deferredEvents)),
      );
    collectNodes(command!.Args).forEach((commandArgument) =>
      tokens.push(
        isDeclaration
          ? readAssignment(commandArgument, context, deferredEvents)
          : readWord(commandArgument, context, deferredEvents),
      ),
    );
    if (isDeclaration || tokens.length > 0 || stdinRedirect)
      context.events.push({ kind: "segment", tokens, stdinRedirect });
    for (const deferredEvent of deferredEvents) context.events.push(deferredEvent);
  } else {
    if (command && statement.Negated === true)
      context.events.push({ kind: "segment", tokens: [bareToken("!")], stdinRedirect: false });
    if (command) walkCompoundCommand(command, commandType, context);
    if (stdinRedirect) context.events.push({ kind: "segment", tokens: [], stdinRedirect: true });
  }
  redirections.forEach((redirection) => {
    const operator = asString(redirection.Op) ?? "";
    if (isRecord(redirection.Word)) {
      const nestedEvents: ShellEvent[] = [];
      const target = readWord(redirection.Word, context, nestedEvents);
      context.events.push({ kind: "redirect", operator, target });
      for (const nestedEvent of nestedEvents) context.events.push(nestedEvent);
    }
    walkPlainWord(redirection.Hdoc, context);
  });
  if (statement.Background === true) context.events.push({ kind: "subshellExit" });
}

function walkStatementList(statements: readonly SyntaxNode[], context: WalkContext): void {
  statements.forEach((statement, index) => {
    if (index > 0) context.events.push({ kind: "operator", operator: ";" });
    walkStatement(statement, context);
  });
}

export function tokenizeShellEvents(source: string, options?: TokenizeShellOptions): ShellEvent[] {
  let resolvedBinary: { readonly path: string; readonly cacheKey: string | null };
  try {
    resolvedBinary = resolveShfmtBinary(options);
  } catch (error: unknown) {
    return [
      {
        kind: "syntaxError",
        message: sanitizeErrorMessage(
          error instanceof Error ? error.message : String(error),
          "Unable to locate shfmt binary",
        ),
      },
    ];
  }
  const parsedRoot = parseWithShfmt(source, resolvedBinary.path);
  if (typeof parsedRoot === "string") {
    if (resolvedBinary.cacheKey) binaryCache.delete(resolvedBinary.cacheKey);
    return [{ kind: "syntaxError", message: parsedRoot }];
  }
  const context: WalkContext = { events: [], binaryPath: resolvedBinary.path, depth: 0 };
  walkStatementList(collectNodes(parsedRoot.Stmts), context);
  return context.events;
}
