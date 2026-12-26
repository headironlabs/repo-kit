export const MAX_SCHEMA_EVALUATIONS = 2_048;
export const MAX_FILE_SCHEMA_EVALUATIONS = 65_536;
export const MAX_ROUTE_LENGTH = 512;
export const MAX_ROUTE_SEGMENTS = 64;
export const MAX_METHOD_NAME_LENGTH = 64;
export const MAX_PARAM_NAME_LENGTH = 256;
export const MAX_REF_LENGTH = 512;
export const MAX_FILE_OPERATIONS = 2_048;
export const MAX_OPERATION_PARAMETERS = 128;
export const MAX_FILE_VIOLATIONS = 256;
export const MAX_OPENAPI_SPEC_FILES = 64;
export const MAX_TOTAL_OPENAPI_VIOLATIONS = 1_024;
export const MAX_FILE_WORK = 262_144;
export const MAX_TOTAL_OPENAPI_WORK = 1_048_576;
export const MAX_GLOB_PATTERN_LENGTH = 256;
export const MAX_GLOB_EXPANSIONS = 32;
export const MAX_GLOB_CANDIDATE_LENGTH = 1_024;

export class OpenApiBudgetError extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(message);
    this.line = line;
  }
}

export function exceedBudget(line: number, kind: string, limit: number): never {
  throw new OpenApiBudgetError(line, `OpenAPI ${kind} budget exceeded (${limit}).`);
}

export interface OpenApiWorkTracker {
  fileWork: number;
  readonly totalWork?: { count: number };
}

export interface OwnKeysOptions {
  readonly skipExtensions?: boolean;
  readonly cap?: number;
  readonly capKind?: string;
}

export function strUnits(value: string): number {
  return 1 + (value.length >>> 6);
}

export function chargeWork(tracker: OpenApiWorkTracker, line: number, units = 1): void {
  tracker.fileWork += units;
  if (tracker.fileWork > MAX_FILE_WORK) exceedBudget(line, "work", MAX_FILE_WORK);
  if (tracker.totalWork !== undefined) {
    tracker.totalWork.count += units;
    if (tracker.totalWork.count > MAX_TOTAL_OPENAPI_WORK) {
      exceedBudget(line, "aggregate work", MAX_TOTAL_OPENAPI_WORK);
    }
  }
}

export function ownKeys(
  tracker: OpenApiWorkTracker,
  line: number,
  record: Record<string, unknown>,
  options?: OwnKeysOptions,
): string[] {
  const skipExtensions = options?.skipExtensions ?? false;
  const cap = options?.cap;
  const capKind = options?.capKind ?? "key";
  const keys: string[] = [];
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    chargeWork(tracker, line, strUnits(key));
    if (skipExtensions && key.startsWith("x-")) continue;
    if (cap !== undefined && keys.length >= cap) exceedBudget(line, capKind, cap);
    keys.push(key);
  }
  return keys;
}

export function hasOwnEntry(tracker: OpenApiWorkTracker, line: number, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const key in value as Record<string, unknown>) {
    if (Object.hasOwn(value, key)) {
      chargeWork(tracker, line, 1);
      return true;
    }
  }
  return false;
}

function expandBraces(pattern: string): string[] {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
    throw new TypeError(`Invalid OpenAPI glob pattern (length > ${MAX_GLOB_PATTERN_LENGTH}).`);
  }
  let expanded = [pattern];
  while (true) {
    let changed = false;
    const next: string[] = [];
    for (const current of expanded) {
      let cursor = 0;
      let expandedCurrent = false;
      while (cursor < current.length) {
        const open = current.indexOf("{", cursor);
        if (open === -1) break;
        const close = current.indexOf("}", open + 1);
        if (close === -1) {
          throw new TypeError(`Invalid OpenAPI glob pattern (unbalanced braces): "${pattern}".`);
        }
        const inner = current.slice(open + 1, close);
        if (inner.includes("{")) {
          throw new TypeError(`Invalid OpenAPI glob pattern (nested braces): "${pattern}".`);
        }
        if (!inner.includes(",")) {
          cursor = close + 1;
          continue;
        }
        const prefix = current.slice(0, open);
        const suffix = current.slice(close + 1);
        for (const alt of inner.split(",")) {
          if (next.length >= MAX_GLOB_EXPANSIONS) {
            throw new TypeError(
              `Invalid OpenAPI glob pattern (exceeds ${MAX_GLOB_EXPANSIONS} expansions): "${pattern}".`,
            );
          }
          next.push(`${prefix}${alt}${suffix}`);
        }
        expandedCurrent = true;
        changed = true;
        break;
      }
      if (!expandedCurrent) next.push(current);
    }
    expanded = next;
    if (!changed) return expanded;
  }
}

function collapseStars(segment: string): string {
  return segment.replace(/\*+/g, "*");
}

function matchGlobSegment(text: string, pattern: string): boolean {
  if (text.startsWith(".") && !pattern.startsWith(".")) return false;
  let ti = 0;
  let pi = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (ti < text.length) {
    const pch = pattern[pi];
    if (pi < pattern.length && (pch === "?" || pch === text[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < pattern.length && pch === "*") {
      starIndex = pi;
      matchIndex = ti;
      pi += 1;
    } else if (starIndex !== -1) {
      pi = starIndex + 1;
      matchIndex += 1;
      ti = matchIndex;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}

function matchGlobSegments(textSegs: readonly string[], patSegs: readonly string[]): boolean {
  let ti = 0;
  let pi = 0;
  let starIndex = -1;
  let matchIndex = 0;
  while (ti < textSegs.length) {
    const pat = patSegs[pi];
    if (pi < patSegs.length && pat === "**") {
      starIndex = pi;
      matchIndex = ti;
      pi += 1;
    } else if (pi < patSegs.length && matchGlobSegment(textSegs[ti]!, pat!)) {
      ti += 1;
      pi += 1;
    } else if (starIndex !== -1) {
      if (textSegs[matchIndex]!.startsWith(".")) return false;
      pi = starIndex + 1;
      matchIndex += 1;
      ti = matchIndex;
    } else {
      return false;
    }
  }
  return pi === patSegs.length;
}

function normalizePatternSegments(rawPattern: string): string[] {
  const out: string[] = [];
  for (const part of rawPattern.split("/")) {
    const normalized = part === "**" ? "**" : collapseStars(part);
    if (normalized === "**" && out[out.length - 1] === "**") continue;
    out.push(normalized);
  }
  return out;
}

export function compilePosixGlobs(patterns: readonly string[]): (candidate: string) => boolean {
  const compiled: string[][] = [];
  for (const pattern of patterns) {
    for (const expanded of expandBraces(pattern)) {
      compiled.push(normalizePatternSegments(expanded));
    }
  }
  if (compiled.length === 0) return () => false;
  return (candidate: string): boolean => {
    if (candidate.length > MAX_GLOB_CANDIDATE_LENGTH) return false;
    const textSegs = candidate.split("/");
    for (const patSegs of compiled) {
      if (matchGlobSegments(textSegs, patSegs)) return true;
    }
    return false;
  };
}
