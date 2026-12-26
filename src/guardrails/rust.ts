import { posix } from "node:path";
import {
  compareViolations,
  findInlineCfgTestSpans,
  findMatchingClose,
  isOffsetInSpans,
  lineNumberAt,
  stripRustCommentsAndStrings,
  type GuardrailViolation,
  type TrackedTextFile,
} from "./scanners.ts";

const GENERIC_RUST_MODULES = new Set(["utils", "helpers", "common", "misc", "types"]);
const ENTRYPOINT_RUST_MODULES = new Set(["lib", "main", "mod"]);
const VERB_MODULE_PREFIXES = new Set([
  "build",
  "calculate",
  "check",
  "compute",
  "convert",
  "create",
  "delete",
  "deserialize",
  "export",
  "fetch",
  "find",
  "format",
  "get",
  "handle",
  "import",
  "init",
  "list",
  "load",
  "make",
  "parse",
  "process",
  "read",
  "remove",
  "run",
  "save",
  "send",
  "serialize",
  "set",
  "sync",
  "update",
  "validate",
  "verify",
  "write",
]);

const RUST_SRC_PATH_PATTERN = /^(?:(?:packages|crates|apps)\/[^/]+\/)?src\/(.+)\.rs$/;

function isRustTestFile(filePath: string): boolean {
  if (!filePath.endsWith(".rs")) return false;
  const parts = filePath.split("/");
  return parts.at(-1) === "tests.rs" || parts.slice(0, -1).includes("tests");
}

function scanRustAttributes(
  stripped: string,
): Array<{ start: number; end: number; body: string; isInner: boolean }> {
  const attrs: Array<{ start: number; end: number; body: string; isInner: boolean }> = [];
  let cursor = 0;
  while (cursor < stripped.length) {
    const hashIndex = stripped.indexOf("#", cursor);
    if (hashIndex === -1) break;
    let index = hashIndex + 1;
    while (index < stripped.length && /\s/.test(stripped[index]!)) index += 1;
    const isInner = stripped[index] === "!";
    if (isInner) {
      index += 1;
      while (index < stripped.length && /\s/.test(stripped[index]!)) index += 1;
    }
    if (stripped[index] !== "[") {
      cursor = hashIndex + 1;
      continue;
    }
    const closeIndex = findMatchingClose(stripped, index, "[", "]");
    if (closeIndex === -1) break;
    attrs.push({
      start: hashIndex,
      end: closeIndex + 1,
      body: stripped.slice(index + 1, closeIndex).trim(),
      isInner,
    });
    cursor = closeIndex + 1;
  }
  return attrs;
}

function splitTopLevelArgs(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseCfgAttr(body: string): { predicate: string; attrs: string[] } | null {
  const match = /^cfg_attr\s*\(/.exec(body);
  if (!match || !body.endsWith(")")) return null;
  const parts = splitTopLevelArgs(body.slice(match[0].length, -1));
  if (parts.length < 2) return null;
  return { predicate: parts[0]!, attrs: parts.slice(1) };
}

function isTestOnlyCfgPredicate(predicate: string): boolean {
  const trimmed = predicate.trim();
  if (trimmed === "test") return true;
  const allMatch = /^all\s*\(/.exec(trimmed);
  if (allMatch && trimmed.endsWith(")")) {
    const args = splitTopLevelArgs(trimmed.slice(allMatch[0].length, -1));
    return args.some((arg) => isTestOnlyCfgPredicate(arg));
  }
  return false;
}

function checkRustSourceLayoutDirectives(
  file: TrackedTextFile,
  stripped: string,
  violations: GuardrailViolation[],
): void {
  const attrs = scanRustAttributes(stripped);
  const cfgSpans = findInlineCfgTestSpans(stripped);
  for (let index = 0; index < attrs.length; index += 1) {
    const attr = attrs[index]!;
    const cfgAttr = parseCfgAttr(attr.body);
    const hasPath =
      /^path\s*=/.test(attr.body) ||
      (cfgAttr?.attrs.some((item) => /^path\s*=/.test(item)) ?? false);
    if (hasPath) {
      violations.push({
        file: file.path,
        line: lineNumberAt(stripped, attr.start),
        rule: "rust-module-layout",
        message: "Forbids #[path = ...] module override.",
      });
    }
    if (/^cfg\s*\(\s*test\s*\)$/.test(attr.body)) {
      let cursor = attr.end;
      let nextIdx = index + 1;
      while (cursor < stripped.length) {
        while (cursor < stripped.length && /\s/.test(stripped[cursor]!)) cursor += 1;
        if (nextIdx < attrs.length && attrs[nextIdx]!.start === cursor) {
          cursor = attrs[nextIdx]!.end;
          nextIdx += 1;
          continue;
        }
        break;
      }
      const modMatch = /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(
        stripped.slice(cursor, cursor + 160),
      );
      if (modMatch?.[1]) {
        violations.push({
          file: file.path,
          line: lineNumberAt(stripped, attr.start),
          rule: "rust-module-layout",
          message: `Declares out-of-line #[cfg(test)] mod ${modMatch[1]};.`,
        });
      }
    }
  }
  const isTestFile = isRustTestFile(file.path);
  for (const hit of stripped.matchAll(/\binclude\s*!/g)) {
    const offset = hit.index ?? 0;
    if (isTestFile || isOffsetInSpans(offset, cfgSpans)) {
      violations.push({
        file: file.path,
        line: lineNumberAt(stripped, offset),
        rule: "rust-module-layout",
        message: "Forbids include! in test context.",
      });
    }
  }
}

export function checkRustModuleLayout(files: readonly TrackedTextFile[]): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  const srcDirs = new Map<string, string[]>();
  const allSrcPaths = new Set<string>();
  for (const file of files) {
    if (!file.path.endsWith(".rs")) continue;
    const match = RUST_SRC_PATH_PATTERN.exec(file.path);
    if (match?.[1]) {
      allSrcPaths.add(file.path);
      const dir = posix.dirname(file.path);
      const list = srcDirs.get(dir) ?? [];
      list.push(file.path);
      srcDirs.set(dir, list);
      const parts = match[1].split("/");
      for (let index = 0; index < parts.length; index += 1) {
        const name = parts[index]!;
        const isDir = index < parts.length - 1;
        if (!isDir && ENTRYPOINT_RUST_MODULES.has(name)) continue;
        const label = isDir ? `${name}/` : `${name}.rs`;
        if (GENERIC_RUST_MODULES.has(name) || name.endsWith("_types")) {
          violations.push({
            file: file.path,
            line: 1,
            rule: "rust-module-layout",
            message: `Uses generic module name "${label}".`,
          });
        }
        if (name === "tests") {
          violations.push({
            file: file.path,
            line: 1,
            rule: "rust-module-layout",
            message: `Places out-of-line ${label} inside src/.`,
          });
        }
        const underscore = name.indexOf("_");
        if (underscore > 0 && VERB_MODULE_PREFIXES.has(name.slice(0, underscore))) {
          violations.push({
            file: file.path,
            line: 1,
            rule: "rust-module-layout",
            message: `Uses <verb>_<noun> module name "${label}".`,
          });
        } else if (index > 0 && name.includes("_")) {
          violations.push({
            file: file.path,
            line: 1,
            rule: "rust-module-layout",
            message: `Must use a single-word submodule name ("${label}").`,
          });
        }
      }
    }
    checkRustSourceLayoutDirectives(file, stripRustCommentsAndStrings(file.content), violations);
  }
  for (const [dir, dirFiles] of srcDirs) {
    const prefixGroups = new Map<string, string[]>();
    for (const filePath of dirFiles) {
      const stem = posix.basename(filePath, ".rs");
      if (ENTRYPOINT_RUST_MODULES.has(stem)) continue;
      const sidecarPrefix = `${dir}/${stem}/`;
      if ([...allSrcPaths].some((candidate) => candidate.startsWith(sidecarPrefix))) {
        violations.push({
          file: filePath,
          line: 1,
          rule: "rust-module-layout",
          message: `Pairs with sidecar directory ${sidecarPrefix}; use ${stem}/mod.rs.`,
        });
      }
      const underscore = stem.indexOf("_");
      if (underscore > 0) {
        const prefix = stem.slice(0, underscore);
        const group = prefixGroups.get(prefix) ?? [];
        group.push(posix.basename(filePath));
        prefixGroups.set(prefix, group);
      }
    }
    for (const [prefix, siblings] of prefixGroups) {
      if (siblings.length >= 2) {
        violations.push({
          file: dir,
          line: 1,
          rule: "rust-module-layout",
          message: `Flat sibling cluster "${siblings.sort().join(", ")}"; group under ${prefix}/mod.rs.`,
        });
      }
    }
  }
  return violations.sort(compareViolations);
}

export function checkRustTooManyLinesAllow(
  files: readonly TrackedTextFile[],
): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  for (const file of files) {
    if (!file.path.endsWith(".rs") || isRustTestFile(file.path)) continue;
    const stripped = stripRustCommentsAndStrings(file.content);
    const cfgSpans = findInlineCfgTestSpans(stripped);
    for (const attr of scanRustAttributes(stripped)) {
      if (isOffsetInSpans(attr.start, cfgSpans)) continue;
      const cfgAttr = parseCfgAttr(attr.body);
      const candidates = cfgAttr
        ? isTestOnlyCfgPredicate(cfgAttr.predicate)
          ? []
          : cfgAttr.attrs
        : [attr.body];
      for (const candidate of candidates) {
        const allowMatch = /^allow\s*\(/.exec(candidate);
        if (!allowMatch || !candidate.endsWith(")")) continue;
        const allowArgs = candidate.slice(allowMatch[0].length, -1);
        if (/\bclippy::too_many_lines\b/.test(allowArgs)) {
          violations.push({
            file: file.path,
            line: lineNumberAt(stripped, attr.start),
            rule: "rust-allow-too-many-lines",
            message: "Forbids production #[allow(clippy::too_many_lines)].",
          });
          break;
        }
      }
    }
  }
  return violations.sort(compareViolations);
}
