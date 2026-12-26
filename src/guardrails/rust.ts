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
  return /(?:^|\/)tests\/.+\.rs$/.test(filePath) || /(?:^|\/)tests\.rs$/.test(filePath);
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

function checkRustSourceLayoutDirectives(
  file: TrackedTextFile,
  stripped: string,
  violations: GuardrailViolation[],
): void {
  const attrs = scanRustAttributes(stripped);
  const cfgSpans = findInlineCfgTestSpans(stripped);
  for (const attr of attrs) {
    if (/^path\s*=/.test(attr.body)) {
      violations.push({
        file: file.path,
        line: lineNumberAt(stripped, attr.start),
        rule: "rust-module-layout",
        message: "Forbids #[path = ...] module override.",
      });
    }
    if (/^cfg\s*\(\s*test\s*\)$/.test(attr.body)) {
      let cursor = attr.end;
      while (cursor < stripped.length) {
        while (cursor < stripped.length && /\s/.test(stripped[cursor]!)) cursor += 1;
        if (stripped[cursor] === "#") {
          const nested = attrs.find((candidate) => candidate.start === cursor);
          if (nested) {
            cursor = nested.end;
            continue;
          }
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
      let allowArgs: string | null = null;
      if (attr.body.startsWith("allow(") && attr.body.endsWith(")")) {
        allowArgs = attr.body.slice("allow(".length, -1);
      } else if (attr.body.startsWith("cfg_attr(") && attr.body.endsWith(")")) {
        const inner = attr.body.slice("cfg_attr(".length, -1);
        const commaIndex = inner.indexOf(",");
        if (commaIndex !== -1) {
          const predicate = inner.slice(0, commaIndex).trim();
          const rest = inner.slice(commaIndex + 1).trim();
          if (predicate !== "test" && rest.includes("allow(")) {
            allowArgs = rest;
          }
        }
      }
      if (allowArgs !== null && /\bclippy::too_many_lines\b/.test(allowArgs)) {
        violations.push({
          file: file.path,
          line: lineNumberAt(stripped, attr.start),
          rule: "rust-allow-too-many-lines",
          message: "Forbids production #[allow(clippy::too_many_lines)].",
        });
      }
    }
  }
  return violations.sort(compareViolations);
}
