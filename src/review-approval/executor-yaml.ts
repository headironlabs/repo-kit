import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";

const MAX_YAML_DEPTH = 64;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const FORBIDDEN_YAML_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const hasUnsupportedAnchor = (node: unknown): boolean =>
  node !== null &&
  typeof node === "object" &&
  "anchor" in node &&
  typeof node.anchor === "string" &&
  node.anchor.length > 0;

const hasUnsupportedTag = (node: unknown): boolean =>
  node !== null &&
  typeof node === "object" &&
  "tag" in node &&
  typeof node.tag === "string" &&
  node.tag.length > 0;

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const stripUtf8Bom = (content: string): string =>
  content.startsWith("\uFEFF") ? content.slice(1) : content;

export function parseStrictYamlObject(
  label: string,
  rawContent: string,
): Record<string, unknown> | string {
  const document = parseDocument(stripUtf8Bom(rawContent), { uniqueKeys: true, merge: false });
  if (document.errors.length > 0) {
    return `${label} is not valid YAML: ${document.errors[0]!.message}`;
  }
  if (document.warnings.length > 0) {
    return `${label} produced YAML warning: ${document.warnings[0]!.message}`;
  }
  if (!document.contents) return `${label} must be a YAML object`;
  const stack: Array<{ readonly node: unknown; readonly depth: number }> = [
    { node: document.contents, depth: 0 },
  ];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (!node || typeof node !== "object") continue;
    if (depth > MAX_YAML_DEPTH) return `${label} exceeds maximum YAML nesting depth`;
    if (isAlias(node)) return `${label} uses unsupported YAML alias`;
    if (hasUnsupportedAnchor(node)) return `${label} uses unsupported YAML anchor`;
    if (hasUnsupportedTag(node)) return `${label} uses unsupported YAML tag`;
    if (isMap(node)) {
      const seenKeys = new Set<string>();
      for (const pair of node.items) {
        if (!isPair(pair) || !isScalar(pair.key)) {
          return `${label} YAML map keys must be scalars`;
        }
        if (hasUnsupportedAnchor(pair.key)) return `${label} uses unsupported YAML anchor`;
        if (hasUnsupportedTag(pair.key)) return `${label} uses unsupported YAML tag`;
        const key = String(pair.key.value);
        if (CONTROL_CHAR_PATTERN.test(key)) {
          return `${label} contains control characters in YAML key`;
        }
        if (key === "<<") return `${label} uses forbidden YAML merge key "<<"`;
        if (FORBIDDEN_YAML_KEYS.has(key)) {
          return `${label} uses forbidden YAML key "${key}"`;
        }
        if (seenKeys.has(key)) return `${label} contains duplicate YAML key "${key}"`;
        seenKeys.add(key);
        stack.push({ node: pair.value, depth: depth + 1 });
      }
    } else if (isSeq(node)) {
      for (const item of node.items) stack.push({ node: item, depth: depth + 1 });
    }
  }
  const parsed = document.toJS({ maxAliasCount: 0 });
  return isPlainRecord(parsed) ? parsed : `${label} must be a YAML object`;
}
