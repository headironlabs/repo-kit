export interface TrackedTextFile {
  readonly path: string;
  readonly content: string;
}

export interface GuardrailViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

const cmpAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function compareViolations(left: GuardrailViolation, right: GuardrailViolation): number {
  if (left.file !== right.file) return cmpAscii(left.file, right.file);
  if (left.line !== right.line) return left.line - right.line;
  if (left.rule !== right.rule) return cmpAscii(left.rule, right.rule);
  return cmpAscii(left.message, right.message);
}

export function formatViolations(violations: readonly GuardrailViolation[]): string[] {
  return [...violations]
    .sort(compareViolations)
    .map((entry) => `${entry.file}:${entry.line} [${entry.rule}] ${entry.message}`);
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

export function preserveNewlines(slice: string): string {
  return slice.replace(/[^\n]/g, " ");
}

export function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let index = 0; index < limit; index += 1) {
    if (text[index] === "\n") line += 1;
  }
  return line;
}

export function findMatchingClose(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    if (text[index] === openChar) depth += 1;
    else if (text[index] === closeChar && --depth === 0) return index;
  }
  return -1;
}

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function matchRustRawStringEnd(source: string, index: number): number | null {
  if (isIdentifierChar(source[index - 1])) return null;
  const prefixLength =
    source[index] === "r"
      ? 1
      : (source[index] === "b" || source[index] === "c") && source[index + 1] === "r"
        ? 2
        : 0;
  if (prefixLength === 0) return null;
  let hashes = 0;
  let cursor = index + prefixLength;
  while (source[cursor] === "#") {
    hashes += 1;
    cursor += 1;
  }
  if (source[cursor] !== '"') return null;
  const closing = `"${"#".repeat(hashes)}`;
  const closeIndex = source.indexOf(closing, cursor + 1);
  return closeIndex === -1 ? source.length : closeIndex + closing.length;
}

function matchRustQuotedStringEnd(source: string, index: number): number | null {
  const ch = source[index];
  let start = -1;
  if (ch === '"') {
    start = index + 1;
  } else if (
    (ch === "b" || ch === "c") &&
    source[index + 1] === '"' &&
    !isIdentifierChar(source[index - 1])
  ) {
    start = index + 2;
  } else {
    return null;
  }
  let cursor = start;
  while (cursor < source.length) {
    if (source[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (source[cursor] === '"') return cursor + 1;
    cursor += 1;
  }
  return source.length;
}

function matchRustCharLiteralEnd(source: string, index: number): number | null {
  const ch = source[index];
  const isByteChar =
    ch === "b" && source[index + 1] === "'" && !isIdentifierChar(source[index - 1]);
  if (!isByteChar && ch !== "'") return null;
  const quoteStart = isByteChar ? index + 1 : index;
  const bodyStart = quoteStart + 1;
  if (source[bodyStart] === "\\") {
    const closeIndex = source.indexOf("'", bodyStart + 2);
    if (closeIndex !== -1 && closeIndex - quoteStart <= 12) return closeIndex + 1;
    return null;
  }
  if (bodyStart + 1 < source.length && source[bodyStart] !== "'" && source[bodyStart + 1] === "'") {
    return bodyStart + 2;
  }
  return null;
}

export function stripRustCommentsAndStrings(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const ch = source[index]!;
    const next = source[index + 1];
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      if (end === -1) return out + preserveNewlines(source.slice(index));
      out += preserveNewlines(source.slice(index, end)) + "\n";
      index = end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let cursor = index + 2;
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === "/" && source[cursor + 1] === "*") {
          depth += 1;
          cursor += 2;
        } else if (source[cursor] === "*" && source[cursor + 1] === "/") {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      out += preserveNewlines(source.slice(index, cursor));
      index = cursor;
      continue;
    }
    const rawEnd = matchRustRawStringEnd(source, index);
    if (rawEnd !== null) {
      out += preserveNewlines(source.slice(index, rawEnd));
      index = rawEnd;
      continue;
    }
    const quotedEnd = matchRustQuotedStringEnd(source, index);
    if (quotedEnd !== null) {
      out += preserveNewlines(source.slice(index, quotedEnd));
      index = quotedEnd;
      continue;
    }
    const charEnd = matchRustCharLiteralEnd(source, index);
    if (charEnd !== null) {
      out += preserveNewlines(source.slice(index, charEnd));
      index = charEnd;
      continue;
    }
    out += ch;
    index += 1;
  }
  return out;
}

function findPrecedingAttrGroupStart(stripped: string, attrStart: number): number {
  let cursor = attrStart;
  while (cursor > 0) {
    let wsEnd = cursor;
    while (wsEnd > 0 && /\s/.test(stripped[wsEnd - 1]!)) wsEnd -= 1;
    if (wsEnd === 0 || stripped[wsEnd - 1] !== "]") break;
    let depth = 0;
    let openBracket = -1;
    for (let index = wsEnd - 1; index >= 0; index -= 1) {
      if (stripped[index] === "]") depth += 1;
      else if (stripped[index] === "[" && --depth === 0) {
        openBracket = index;
        break;
      }
    }
    let hashPos = openBracket - 1;
    while (openBracket !== -1 && hashPos >= 0 && /\s/.test(stripped[hashPos]!)) hashPos -= 1;
    if (openBracket === -1 || hashPos < 0 || stripped[hashPos] !== "#") break;
    cursor = hashPos;
  }
  return cursor;
}

export function findInlineCfgTestSpans(stripped: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const cfgPattern =
    /#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|(?:[A-Za-z_][A-Za-z0-9_]*::)*test)\s*\](?:\s*#\s*\[[^\]]*\])*/g;
  for (const match of stripped.matchAll(cfgPattern)) {
    const matchStart = match.index ?? 0;
    const start = findPrecedingAttrGroupStart(stripped, matchStart);
    let cursor = matchStart + match[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    let itemEnd = stripped.length;
    while (cursor < stripped.length) {
      const ch = stripped[cursor]!;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0 && (ch === ";" || ch === "{")) {
        const closeBrace = ch === "{" ? findMatchingClose(stripped, cursor, "{", "}") : cursor;
        itemEnd = closeBrace === -1 ? stripped.length : closeBrace + 1;
        break;
      }
      cursor += 1;
    }
    spans.push({ start, end: itemEnd });
  }
  return spans;
}

export function isOffsetInSpans(
  offset: number,
  spans: readonly { readonly start: number; readonly end: number }[],
): boolean {
  return spans.some((span) => offset >= span.start && offset < span.end);
}

export function countRustProductionLines(content: string): number {
  if (content.length === 0) return 0;
  const stripped = stripRustCommentsAndStrings(content);
  const spans = findInlineCfgTestSpans(stripped);
  if (spans.length === 0) return countLines(content);
  let lineStart = 0;
  let productionLines = 0;
  while (lineStart < content.length) {
    const lfIndex = content.indexOf("\n", lineStart);
    const hasLf = lfIndex !== -1;
    const isCrlf = hasLf && lfIndex > lineStart && content[lfIndex - 1] === "\r";
    const lineEnd = hasLf ? (isCrlf ? lfIndex - 1 : lfIndex) : content.length;
    let firstNonWs = lineStart;
    while (firstNonWs < lineEnd && (content[firstNonWs] === " " || content[firstNonWs] === "\t")) {
      firstNonWs += 1;
    }
    const checkStart = firstNonWs < lineEnd ? firstNonWs : lineStart;
    const fullyInsideTest = spans.some((span) => checkStart >= span.start && lineEnd <= span.end);
    if (!fullyInsideTest) productionLines += 1;
    if (!hasLf) break;
    lineStart = lfIndex + 1;
  }
  return productionLines;
}

function splitTopLevelCommas(tree: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < tree.length; index += 1) {
    if (tree[index] === "{") depth += 1;
    else if (tree[index] === "}") depth = Math.max(0, depth - 1);
    else if (tree[index] === "," && depth === 0) {
      parts.push(tree.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = tree.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function isRawIdentifierPrefix(source: string, hashIndex: number): boolean {
  return (
    hashIndex >= 1 &&
    source[hashIndex] === "#" &&
    source[hashIndex - 1] === "r" &&
    !isIdentifierChar(source[hashIndex - 2])
  );
}

function stripTrailingAlias(rawTree: string): string {
  const trimmed = rawTree.trimEnd();
  let identStart = trimmed.length;
  while (identStart > 0 && isIdentifierChar(trimmed[identStart - 1])) {
    identStart -= 1;
  }
  if (identStart === trimmed.length || /[0-9]/.test(trimmed[identStart]!)) {
    return trimmed.trim();
  }
  const aliasStart =
    identStart >= 2 && isRawIdentifierPrefix(trimmed, identStart - 1) ? identStart - 2 : identStart;
  let wsStart = aliasStart;
  while (wsStart > 0 && /\s/.test(trimmed[wsStart - 1]!)) {
    wsStart -= 1;
  }
  if (wsStart === aliasStart || wsStart < 2 || trimmed.slice(wsStart - 2, wsStart) !== "as") {
    return trimmed.trim();
  }
  const beforeAs = wsStart - 2;
  if (beforeAs > 0 && !/\s/.test(trimmed[beforeAs - 1]!)) {
    return trimmed.trim();
  }
  return trimmed.slice(0, beforeAs).trim();
}

export function expandRustUsePaths(stripped: string): string[] {
  const expanded: string[] = [];
  const expand = (prefix: string, rawTree: string): void => {
    const tree = stripTrailingAlias(rawTree);
    if (!tree) return;
    const normalized = prefix ? tree : tree.replace(/^::/, "");
    const braceStart = normalized.indexOf("{");
    if (braceStart === -1) {
      const clean = normalized.replace(/\s+/g, "");
      if (clean === "self") {
        if (prefix) expanded.push(prefix);
      } else {
        expanded.push(prefix ? `${prefix}::${clean}` : clean);
      }
      return;
    }
    const braceEnd = findMatchingClose(normalized, braceStart, "{", "}");
    if (braceEnd === -1) return;
    const head = normalized.slice(0, braceStart).replace(/\s+/g, "").replace(/::$/, "");
    const nextPrefix = prefix ? (head ? `${prefix}::${head}` : prefix) : head;
    for (const part of splitTopLevelCommas(normalized.slice(braceStart + 1, braceEnd))) {
      expand(nextPrefix, part);
    }
  };
  let cursor = 0;
  while (cursor < stripped.length) {
    const useIndex = stripped.indexOf("use", cursor);
    if (useIndex === -1) break;
    const prev = stripped[useIndex - 1];
    const next = stripped[useIndex + 3];
    const isValidNext =
      next !== undefined &&
      (/\s/.test(next) ||
        (next === ":" && stripped[useIndex + 4] === ":") ||
        next === "{" ||
        next === "*");
    if (
      isIdentifierChar(prev) ||
      prev === ":" ||
      prev === "." ||
      isRawIdentifierPrefix(stripped, useIndex - 1) ||
      !isValidNext
    ) {
      cursor = useIndex + 3;
      continue;
    }
    let bodyStart = useIndex + 3;
    while (bodyStart < stripped.length && /\s/.test(stripped[bodyStart]!)) bodyStart += 1;
    const starter = stripped[bodyStart];
    const isValidStarter =
      starter !== undefined &&
      (/[A-Za-z_]/.test(starter) ||
        starter === "*" ||
        starter === "{" ||
        (starter === ":" && stripped[bodyStart + 1] === ":"));
    if (!isValidStarter) {
      cursor = bodyStart;
      continue;
    }
    const semiIndex = stripped.indexOf(";", bodyStart);
    if (semiIndex === -1) break;
    const statement = stripped.slice(bodyStart, semiIndex).trim();
    if (statement) expand("", statement);
    cursor = semiIndex + 1;
  }
  return expanded;
}
