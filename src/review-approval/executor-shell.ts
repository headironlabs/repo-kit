import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  defaultInstallDir,
  defaultWorkspaceRoot,
  ensureTool,
  resolveToolSpec,
} from "../deps/index.ts";

export interface ShellToken {
  readonly value: string;
  readonly quoted: "none" | "single" | "double";
  readonly hadDynamicExpansion: boolean;
  readonly hadEscape?: boolean;
  readonly hasBareAssignmentPrefix?: boolean;
}

export type ShellOperator = ";" | "&&" | "||" | "|" | "\n";
export type ShellEvent =
  | {
      readonly kind: "segment";
      readonly tokens: readonly ShellToken[];
      readonly stdinRedirect: boolean;
    }
  | { readonly kind: "operator"; readonly operator: ShellOperator }
  | { readonly kind: "subshellEnter" }
  | { readonly kind: "subshellExit" }
  | { readonly kind: "syntaxError"; readonly message: string };
export interface TokenizeShellOptions {
  readonly shfmtBinaryPath?: string;
  readonly installDir?: string;
  readonly workspaceRoot?: string;
}

export const CONTROL_FLOW_PREFIX_KEYWORDS = new Set(
  "!,if,then,elif,else,while,until,do,{".split(","),
);
export const isBareToken = (t: ShellToken): boolean =>
  t.quoted === "none" && !t.hadDynamicExpansion && !t.hadEscape && !t.hasBareAssignmentPrefix;

type AstNode = Record<string, unknown>;
type WalkCtx = {
  readonly events: ShellEvent[];
  readonly binaryPath: string;
  readonly depth: number;
};
type WordFlags = { readonly arith: boolean; readonly dbl: boolean; readonly param: boolean };
type WordAcc = { value: string; dynamic: boolean; escaped: boolean };

const PLAIN: WordFlags = { arith: false, dbl: false, param: false };
const ARITH: WordFlags = { arith: true, dbl: false, param: false };
const STDIN_OPS = new Set(["<", "<>", "<&", "<<<", "<<", "<<-"]);
const EMBED_RE = /\$\(|\$\{|`/;
const PROC_RE = /[<>]\(/;
const BRACE_RE = /\{(?:[^{}]*,[^{}]*|[^{}]*\.\.[^{}]*)\}/;
const DOLLAR_END_RE = /(?:^|[^\\])(?:\\\\)*\$$/;
const ANSI_RE = /\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|.)/g;
const ANSI_MAP: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  e: 27,
  E: 27,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "\\": 92,
  "'": 39,
  '"': 34,
  "?": 63,
};
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
const binCache = new Map<string, string>();
const isObj = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nodes = (v: unknown): AstNode[] => (Array.isArray(v) ? v.filter(isObj) : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const lit = (v: unknown): string | undefined => (isObj(v) ? str(v.Value) : undefined);
const bare = (value: string): ShellToken => ({ value, quoted: "none", hadDynamicExpansion: false });
const pushUtf8 = (dst: number[], s: string): void => {
  dst.push(...enc.encode(s));
};
const sanitize = (raw: string, fallback: string): string => {
  const s = raw
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return !s ? fallback : s.length > 200 ? `${s.slice(0, 200)}...` : s;
};
const err = (ctx: WalkCtx, msg: string): void => {
  ctx.events.push({ kind: "syntaxError", message: sanitize(msg, "Unsupported shell syntax") });
};

function resolveBinary(options?: TokenizeShellOptions): { path: string; key: string | null } {
  if (options?.shfmtBinaryPath) return { path: options.shfmtBinaryPath, key: null };
  const spec = resolveToolSpec("shfmt");
  const workspaceRoot = defaultWorkspaceRoot(options?.workspaceRoot);
  const installDir = resolve(options?.installDir ?? defaultInstallDir(spec, workspaceRoot));
  const hit = binCache.get(installDir);
  if (hit) return { path: hit, key: installDir };
  const path = ensureTool(spec, { installDir, workspaceRoot });
  binCache.set(installDir, path);
  return { path, key: installDir };
}

function parseShfmt(source: string, binaryPath: string): AstNode | string {
  try {
    const out = execFileSync(binaryPath, ["-ln", "bash", "-tojson"], {
      input: source,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const p: unknown = JSON.parse(out);
    return isObj(p) && p.Type === "File" ? p : "shfmt returned an unexpected AST root";
  } catch (e: unknown) {
    const r = isObj(e) ? e : {};
    const stderr =
      typeof r.stderr === "string"
        ? r.stderr
        : Buffer.isBuffer(r.stderr)
          ? r.stderr.toString("utf8")
          : "";
    return sanitize(stderr || str(r.message) || "", "shfmt failed to parse shell source");
  }
}

function decodeAnsiC(raw: string): string {
  const bytes: number[] = [];
  let cursor = 0;
  for (const m of raw.matchAll(ANSI_RE)) {
    const i = m.index ?? 0;
    if (i > cursor) pushUtf8(bytes, raw.slice(cursor, i));
    const esc = m[1]!;
    if (Object.hasOwn(ANSI_MAP, esc)) bytes.push(ANSI_MAP[esc]!);
    else if (esc[0] === "x") bytes.push(Number.parseInt(esc.slice(1), 16));
    else if (esc[0] === "u" || esc[0] === "U") {
      const cp = Number.parseInt(esc.slice(1), 16);
      pushUtf8(bytes, cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD");
    } else if (esc[0]! >= "0" && esc[0]! <= "7") bytes.push(Number.parseInt(esc, 8) & 0xff);
    else if (esc[0] === "c") bytes.push(esc.charCodeAt(1) & 0x1f);
    else pushUtf8(bytes, `\\${esc}`);
    cursor = i + m[0].length;
  }
  if (cursor < raw.length) pushUtf8(bytes, raw.slice(cursor));
  const nulIndex = bytes.indexOf(0);
  return dec.decode(Uint8Array.from(nulIndex >= 0 ? bytes.slice(0, nulIndex) : bytes));
}

function scanLit(raw: string, dbl: boolean, acc: WordAcc): void {
  if (!dbl && !acc.value && /^~(?:$|\/|:)/.test(raw)) acc.dynamic = true;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (ch === "\\" && next && (!dbl || '\\"$`'.includes(next))) {
      acc.value += next;
      acc.escaped = true;
      i += 1;
      continue;
    }
    if (!dbl && "*?[".includes(ch)) acc.dynamic = true;
    acc.value += ch;
  }
  if (!dbl && BRACE_RE.test(raw.replace(/\\./g, ""))) acc.dynamic = true;
}

function parseEmbedded(fragment: string, procSubst: boolean, ctx: WalkCtx): void {
  if (ctx.depth >= 16) return err(ctx, "Exceeded maximum nested shell parsing depth");
  let delim = "__REPO_KIT_EMBED__";
  while (!procSubst && fragment.includes(delim)) delim += "X";
  const ast = parseShfmt(
    procSubst ? `: ${fragment}\n` : `cat <<${delim}\n${fragment}\n${delim}\n`,
    ctx.binaryPath,
  );
  if (typeof ast === "string") return err(ctx, ast);
  const sub: WalkCtx = { ...ctx, depth: ctx.depth + 1 };
  const first = nodes(ast.Stmts)[0];
  if (procSubst) {
    for (const a of first && isObj(first.Cmd) ? nodes(first.Cmd.Args).slice(1) : [])
      walkParts(nodes(a.Parts), sub, PLAIN);
  } else {
    const hdoc = nodes(first?.Redirs)[0]?.Hdoc;
    if (isObj(hdoc)) walkParts(nodes(hdoc.Parts), sub, PLAIN);
  }
}

function continuationSubsts(parts: readonly AstNode[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (parts[i]!.Type !== "Lit" || parts[i + 1]!.Type !== "Lit") continue;
    const next = str(parts[i + 1]!.Value) ?? "";
    if (!DOLLAR_END_RE.test(str(parts[i]!.Value) ?? "") || !/^[({]/.test(next)) continue;
    let merged = `$${next}`;
    for (let j = i + 2; j < parts.length && parts[j]?.Type === "Lit"; j += 1)
      merged += str(parts[j]!.Value) ?? "";
    out.push(merged);
  }
  return out;
}

function walkParts(parts: readonly AstNode[], ctx: WalkCtx, f: WordFlags, acc?: WordAcc): void {
  for (const frag of continuationSubsts(parts)) {
    if (acc) acc.dynamic = true;
    parseEmbedded(frag, false, ctx);
  }
  for (const p of parts) {
    const t = str(p.Type);
    if (t === "Lit") {
      const raw = str(p.Value) ?? "";
      if (acc) scanLit(raw, f.dbl, acc);
      if (f.param && !f.dbl && PROC_RE.test(raw)) parseEmbedded(raw, true, ctx);
    } else if (t === "SglQuoted") {
      const s = p.Dollar === true ? decodeAnsiC(str(p.Value) ?? "") : (str(p.Value) ?? "");
      if (acc) acc.value += s;
      if ((f.arith || (f.dbl && f.param)) && EMBED_RE.test(s)) parseEmbedded(s, false, ctx);
    } else if (t === "DblQuoted") walkParts(nodes(p.Parts), ctx, { ...f, dbl: true }, acc);
    else if (t === "CmdSubst" || t === "ProcSubst") {
      if (acc) acc.dynamic = true;
      walkSubshell(nodes(p.Stmts), ctx);
    } else if (t === "ParamExp") {
      if (acc) acc.dynamic = true;
      const pf: WordFlags = { arith: false, dbl: f.dbl, param: true };
      if (isObj(p.Index)) walkExpr(p.Index, ctx, "Arithm");
      if (isObj(p.Slice)) {
        for (const expr of [p.Slice.Offset, p.Slice.Length]) {
          if (isObj(expr)) walkExpr(expr, ctx, "Arithm");
        }
      }
      const sub = [p.Repl, p.Exp].filter(isObj).flatMap((o) => [o.Orig, o.With, o.Word]);
      for (const w of sub) if (isObj(w)) walkParts(nodes(w.Parts), ctx, pf);
    } else if (t === "ArithmExp") {
      if (acc) acc.dynamic = true;
      if (isObj(p.X)) walkExpr(p.X, ctx, "Arithm");
    } else if (t === "ExtGlob") {
      if (acc) acc.dynamic = true;
      const pat = lit(p.Pattern) ?? "";
      if (EMBED_RE.test(pat)) parseEmbedded(pat, false, ctx);
    } else if (t === "BraceExp") {
      if (acc) acc.dynamic = true;
      for (const el of nodes(p.Elems)) walkParts(nodes(el.Parts), ctx, f);
    } else err(ctx, `Unsupported shfmt word part type: ${t ?? "unknown"}`);
  }
}

function readWord(word: AstNode, ctx: WalkCtx, deferred: ShellEvent[]): ShellToken {
  const parts = nodes(word.Parts);
  const only = parts.length === 1 ? parts[0]?.Type : undefined;
  const quoted = only === "SglQuoted" ? "single" : only === "DblQuoted" ? "double" : "none";
  const acc: WordAcc = {
    value: "",
    dynamic: false,
    escaped:
      parts.length > 1 && parts.some((p) => p.Type === "SglQuoted" || p.Type === "DblQuoted"),
  };
  walkParts(parts, { ...ctx, events: deferred }, PLAIN, acc);
  return {
    value: acc.value,
    quoted,
    hadDynamicExpansion: acc.dynamic,
    ...(acc.escaped ? { hadEscape: true } : {}),
  };
}

function walkExpr(expr: AstNode, ctx: WalkCtx, kind: "Arithm" | "Test"): void {
  const t = str(expr.Type);
  if (t === "Word") return walkParts(nodes(expr.Parts), ctx, kind === "Arithm" ? ARITH : PLAIN);
  if (t === `Binary${kind}` || t === `Unary${kind}` || t === `Paren${kind}`) {
    if (isObj(expr.X)) walkExpr(expr.X, ctx, kind);
    if (t === `Binary${kind}` && isObj(expr.Y)) walkExpr(expr.Y, ctx, kind);
    return;
  }
  err(ctx, `Unsupported shfmt ${kind.toLowerCase()} node type: ${t ?? "unknown"}`);
}

function readAssign(a: AstNode, ctx: WalkCtx, deferred: ShellEvent[]): ShellToken {
  const sub: WalkCtx = { ...ctx, events: deferred };
  if (isObj(a.Index)) walkExpr(a.Index, sub, "Arithm");
  const name = lit(a.Name);
  if (!name) return isObj(a.Value) ? readWord(a.Value, ctx, deferred) : bare("");
  if (a.Naked === true) return bare(name);
  const op = a.Append === true ? "+=" : "=";
  if (isObj(a.Array)) {
    let dynamic = false;
    for (const el of nodes(a.Array.Elems)) {
      if (isObj(el.Index)) walkExpr(el.Index, sub, "Arithm");
      if (isObj(el.Value) && readWord(el.Value, ctx, deferred).hadDynamicExpansion) dynamic = true;
    }
    return {
      value: `${name}${op}(...)`,
      quoted: "none",
      hadDynamicExpansion: dynamic,
      hasBareAssignmentPrefix: true,
    };
  }
  const v = isObj(a.Value) ? readWord(a.Value, ctx, deferred) : bare("");
  return {
    value: `${name}${op}${v.value}`,
    quoted: "none",
    hadDynamicExpansion: v.hadDynamicExpansion,
    hasBareAssignmentPrefix: true,
  };
}

const isStdin = (r: AstNode): boolean =>
  lit(r.N) !== undefined ? /^0+$/.test(lit(r.N)!) : STDIN_OPS.has(str(r.Op) ?? "");
const walkSubshell = (stmts: readonly AstNode[], ctx: WalkCtx): void => {
  ctx.events.push({ kind: "subshellEnter" });
  walkStmtList(stmts, ctx);
  ctx.events.push({ kind: "subshellExit" });
};

function collectPipe(n: AstNode, out: AstNode[]): void {
  const c = isObj(n.Cmd) ? n.Cmd : undefined;
  if (c?.Type === "BinaryCmd" && (c.Op === "|" || c.Op === "|&") && !nodes(n.Redirs).length) {
    if (isObj(c.X)) collectPipe(c.X, out);
    if (isObj(c.Y)) collectPipe(c.Y, out);
  } else out.push(n);
}

function walkBinary(cmd: AstNode, ctx: WalkCtx): void {
  const op = str(cmd.Op);
  if (op === "&&" || op === "||") {
    if (isObj(cmd.X)) walkStmt(cmd.X, ctx);
    ctx.events.push({ kind: "operator", operator: op });
    if (isObj(cmd.Y)) walkStmt(cmd.Y, ctx);
    return;
  }
  if (op !== "|" && op !== "|&")
    return err(ctx, `Unsupported shfmt binary operator: ${op ?? "unknown"}`);
  const stages: AstNode[] = [];
  if (isObj(cmd.X)) collectPipe(cmd.X, stages);
  if (isObj(cmd.Y)) collectPipe(cmd.Y, stages);
  stages.forEach((s, i) => {
    if (i > 0) ctx.events.push({ kind: "operator", operator: "|" });
    walkSubshell([s], ctx);
  });
}

function walkIf(n: AstNode, ctx: WalkCtx): void {
  const cond = nodes(n.Cond);
  if (cond.length) {
    walkStmtList(cond, ctx);
    ctx.events.push({ kind: "operator", operator: ";" });
  }
  walkStmtList(nodes(n.Then), ctx);
  if (isObj(n.Else)) {
    ctx.events.push({ kind: "operator", operator: ";" });
    walkIf(n.Else, ctx);
  }
}

function walkCompound(cmd: AstNode, type: string, ctx: WalkCtx): void {
  if (type === "Subshell") return walkSubshell(nodes(cmd.Stmts), ctx);
  if (type === "Block") return walkStmtList(nodes(cmd.Stmts), ctx);
  if (type === "BinaryCmd") return walkBinary(cmd, ctx);
  if (type === "IfClause") return walkIf(cmd, ctx);
  if (type === "WhileClause") {
    walkStmtList(nodes(cmd.Cond), ctx);
    ctx.events.push({ kind: "operator", operator: ";" });
    return walkStmtList(nodes(cmd.Do), ctx);
  }
  if (type === "ForClause") {
    const loop = isObj(cmd.Loop) ? cmd.Loop : undefined;
    const lt = loop ? str(loop.Type) : undefined;
    if (lt === "WordIter") {
      for (const w of nodes(loop!.Items)) walkParts(nodes(w.Parts), ctx, PLAIN);
    } else if (lt === "CStyleLoop") {
      for (const p of [loop!.Init, loop!.Cond, loop!.Post]) {
        if (isObj(p)) walkExpr(p, ctx, "Arithm");
      }
    } else if (loop) {
      err(ctx, `Unsupported shfmt loop type: ${lt ?? "unknown"}`);
    }
    return walkStmtList(nodes(cmd.Do), ctx);
  }
  if (type === "CaseClause") {
    if (isObj(cmd.Word)) walkParts(nodes(cmd.Word.Parts), ctx, PLAIN);
    for (const item of nodes(cmd.Items)) {
      for (const p of nodes(item.Patterns)) walkParts(nodes(p.Parts), ctx, PLAIN);
      walkStmtList(nodes(item.Stmts), ctx);
    }
    return;
  }
  if (type === "TestClause" || type === "ArithmCmd")
    return isObj(cmd.X)
      ? walkExpr(cmd.X, ctx, type === "TestClause" ? "Test" : "Arithm")
      : undefined;
  if (type === "LetClause") {
    for (const e of nodes(cmd.Exprs)) walkExpr(e, ctx, "Arithm");
    return;
  }
  if (type === "TimeClause") return isObj(cmd.Stmt) ? walkStmt(cmd.Stmt, ctx) : undefined;
  if (type === "CoprocClause") {
    if (isObj(cmd.Name)) walkParts(nodes(cmd.Name.Parts), ctx, PLAIN);
    return isObj(cmd.Stmt) ? walkSubshell([cmd.Stmt], ctx) : undefined;
  }
  if (type === "FuncDecl") {
    ctx.events.push(
      {
        kind: "segment",
        tokens: [bare("function"), bare(lit(cmd.Name) ?? "")],
        stdinRedirect: false,
      },
      { kind: "operator", operator: ";" },
    );
    return isObj(cmd.Body) ? walkStmt(cmd.Body, ctx) : undefined;
  }
  err(ctx, `Unsupported shfmt command type: ${type}`);
}

function walkStmt(stmt: AstNode, ctx: WalkCtx): void {
  const redirs = nodes(stmt.Redirs);
  const stdinRedirect = redirs.some(isStdin);
  const cmd = isObj(stmt.Cmd) ? stmt.Cmd : undefined;
  if (stmt.Background === true) ctx.events.push({ kind: "subshellEnter" });
  const type = cmd ? (str(cmd.Type) ?? "unknown") : "";
  if (type === "CallExpr" || type === "DeclClause") {
    const isDecl = type === "DeclClause";
    const tokens: ShellToken[] = stmt.Negated === true ? [bare("!")] : [];
    const deferred: ShellEvent[] = [];
    if (isDecl && lit(cmd!.Variant)) tokens.push(bare(lit(cmd!.Variant)!));
    else for (const a of nodes(cmd!.Assigns)) tokens.push(readAssign(a, ctx, deferred));
    for (const a of nodes(cmd!.Args))
      tokens.push(isDecl ? readAssign(a, ctx, deferred) : readWord(a, ctx, deferred));
    if (isDecl || tokens.length || stdinRedirect)
      ctx.events.push({ kind: "segment", tokens, stdinRedirect });
    ctx.events.push(...deferred);
  } else {
    if (cmd && stmt.Negated === true)
      ctx.events.push({ kind: "segment", tokens: [bare("!")], stdinRedirect: false });
    if (cmd) walkCompound(cmd, type, ctx);
    if (stdinRedirect) ctx.events.push({ kind: "segment", tokens: [], stdinRedirect: true });
  }
  for (const w of redirs.flatMap((r) => [r.Word, r.Hdoc].filter(isObj)))
    walkParts(nodes(w.Parts), ctx, PLAIN);
  if (stmt.Background === true) ctx.events.push({ kind: "subshellExit" });
}

const walkStmtList = (stmts: readonly AstNode[], ctx: WalkCtx): void => {
  stmts.forEach((s, i) => {
    if (i > 0) ctx.events.push({ kind: "operator", operator: ";" });
    walkStmt(s, ctx);
  });
};

export function tokenizeShellEvents(source: string, options?: TokenizeShellOptions): ShellEvent[] {
  let bin: { path: string; key: string | null };
  try {
    bin = resolveBinary(options);
  } catch (e: unknown) {
    return [
      {
        kind: "syntaxError",
        message: sanitize(
          e instanceof Error ? e.message : String(e),
          "Unable to locate shfmt binary",
        ),
      },
    ];
  }
  const ast = parseShfmt(source, bin.path);
  if (typeof ast === "string") {
    if (bin.key) binCache.delete(bin.key);
    return [{ kind: "syntaxError", message: ast }];
  }
  const ctx: WalkCtx = { events: [], binaryPath: bin.path, depth: 0 };
  walkStmtList(nodes(ast.Stmts), ctx);
  return ctx.events;
}
