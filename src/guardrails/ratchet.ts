import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  assertExistingAncestorDirectories,
  ensureRegularDirectoryTree,
} from "../deps/fs-guards.ts";
import { assertRegularDirectory, pathEntryExists } from "../deps/install-lock.ts";
import { compareViolations, type GuardrailViolation } from "./scanners.ts";

export const DEFAULT_EXEMPT_REASONS = [
  "data-table",
  "external-protocol",
  "solver-invariant",
] as const;

export interface ExemptEntry {
  readonly lines: number;
  readonly reason: string;
}

export interface RatchetConfig {
  readonly baseline: Record<string, number>;
  readonly exempt: Record<string, ExemptEntry>;
}

export interface RatchetEvaluateOptions {
  readonly ratchetPath: string;
  readonly ratchetRelPath: string;
  readonly workspaceRoot?: string;
  readonly threshold: number;
  readonly lineCounts: ReadonlyMap<string, number>;
  readonly writeBaseline?: boolean;
  readonly initBaseline?: boolean;
  readonly selfPath?: string;
  readonly selfLineLimit?: number;
  readonly limitRuleName?: string;
  readonly allowedExemptReasons?: readonly string[];
}

export interface RatchetEvaluateResult {
  readonly config: RatchetConfig;
  readonly baselineCount: number;
  readonly exemptCount: number;
  readonly baselineUpdated: boolean;
  readonly violations: GuardrailViolation[];
}

const cmpAscii = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const SPECIAL_FILE_OPEN_ERROR_CODES = new Set(["ELOOP", "EMLINK", "EFTYPE", "ENXIO", "EISDIR"]);

function isSpecialFileOpenError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    SPECIAL_FILE_OPEN_ERROR_CODES.has(error.code)
  );
}

function assertValidRatchetKey(key: string, label: string): void {
  if (key.length === 0 || key === "__proto__") {
    throw new Error(`Invalid ratchet key ${JSON.stringify(key)} in ${label}.`);
  }
}

function setOwnEntry<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sortRecord<T>(entries: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(entries).sort(cmpAscii)) {
    setOwnEntry(sorted, key, entries[key]!);
  }
  return sorted;
}

function readRegularUtf8NoFollow(filePath: string, label: string): string {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if (isSpecialFileOpenError(error)) {
      throw new Error(`${label} must be a regular non-symlink file: ${filePath}`, { cause: error });
    }
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${label} must be a regular non-symlink file: ${filePath}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function writeRegularUtf8NoFollow(
  filePath: string,
  content: string,
  label: string,
  exclusive = false,
): void {
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_WRONLY |
        constants.O_CREAT |
        (exclusive ? constants.O_EXCL : 0) |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      0o644,
    );
  } catch (error) {
    if (isSpecialFileOpenError(error)) {
      throw new Error(`${label} must be a regular non-symlink file: ${filePath}`, { cause: error });
    }
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`${label} must be a regular non-symlink file: ${filePath}`);
    }
    ftruncateSync(fd, 0);
    const bytes = Buffer.from(content, "utf8");
    let written = 0;
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written);
    }
  } finally {
    closeSync(fd);
  }
}

export function splitSignalHint(threshold: number): string {
  return `${threshold}-line cap is a split signal: split by responsibility when possible; otherwise record an exempt entry with a reason; never split purely to hit the line count`;
}

export function readRatchetConfig(
  ratchetPath: string,
  ratchetRelPath: string,
  violations: GuardrailViolation[],
  allowedExemptReasons: readonly string[] = DEFAULT_EXEMPT_REASONS,
  workspaceRoot?: string,
): RatchetConfig {
  if (workspaceRoot !== undefined) {
    assertExistingAncestorDirectories(dirname(ratchetPath), workspaceRoot);
  } else {
    assertRegularDirectory(dirname(ratchetPath));
  }
  const allowedSet = new Set(allowedExemptReasons);
  const parsed: unknown = JSON.parse(readRegularUtf8NoFollow(ratchetPath, ratchetRelPath));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${ratchetRelPath} must be a JSON object with "baseline" and "exempt" maps.`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj.baseline || typeof obj.baseline !== "object" || Array.isArray(obj.baseline)) {
    throw new Error(`${ratchetRelPath} must contain a "baseline" object.`);
  }
  if (!obj.exempt || typeof obj.exempt !== "object" || Array.isArray(obj.exempt)) {
    throw new Error(`${ratchetRelPath} must contain an "exempt" object.`);
  }
  const baseline: Record<string, number> = {};
  for (const [key, value] of Object.entries(obj.baseline as Record<string, unknown>)) {
    assertValidRatchetKey(key, ratchetRelPath);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Invalid baseline line limit for ${key} in ${ratchetRelPath}.`);
    }
    setOwnEntry(baseline, key, value);
  }
  const exempt: Record<string, ExemptEntry> = {};
  for (const [key, rawEntry] of Object.entries(obj.exempt as Record<string, unknown>)) {
    assertValidRatchetKey(key, ratchetRelPath);
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error(`Invalid exempt entry for ${key} in ${ratchetRelPath}.`);
    }
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.lines !== "number" || !Number.isSafeInteger(entry.lines) || entry.lines <= 0) {
      throw new Error(`Invalid exempt line limit for ${key} in ${ratchetRelPath}.`);
    }
    const reason = typeof entry.reason === "string" ? entry.reason : "";
    if (!allowedSet.has(reason)) {
      violations.push({
        file: ratchetRelPath,
        line: 1,
        rule: "invalid-exempt-reason",
        message: `${key} has invalid exempt reason ${JSON.stringify(entry.reason ?? null)}; expected one of: ${[...allowedSet].join(", ")}.`,
      });
    }
    setOwnEntry(exempt, key, { lines: entry.lines, reason });
  }
  return { baseline: sortRecord(baseline), exempt: sortRecord(exempt) };
}

export function writeRatchetConfig(
  ratchetPath: string,
  config: RatchetConfig,
  workspaceRoot?: string,
  exclusive = false,
): void {
  for (const key of Object.keys(config.baseline)) {
    assertValidRatchetKey(key, ratchetPath);
  }
  for (const key of Object.keys(config.exempt)) {
    assertValidRatchetKey(key, ratchetPath);
  }
  const parentDir = dirname(ratchetPath);
  if (workspaceRoot !== undefined) {
    ensureRegularDirectoryTree(parentDir, workspaceRoot);
  } else {
    mkdirSync(parentDir, { recursive: true });
    assertRegularDirectory(parentDir);
  }
  const payload = JSON.stringify(
    { baseline: sortRecord(config.baseline), exempt: sortRecord(config.exempt) },
    null,
    2,
  );
  writeRegularUtf8NoFollow(ratchetPath, `${payload}\n`, ratchetPath, exclusive);
}

function tightenEntries<T>(
  entries: Record<string, T>,
  lineCounts: ReadonlyMap<string, number>,
  threshold: number,
  excludedPath: string | undefined,
  mapEntry: (entry: T, current: number) => T,
): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [relPath, entry] of Object.entries(entries)) {
    if (relPath === excludedPath) continue;
    const current = lineCounts.get(relPath);
    if (current !== undefined && current > threshold) {
      setOwnEntry(next, relPath, mapEntry(entry, current));
    }
  }
  return sortRecord(next);
}

function loadOrUpdateRatchetConfig(
  options: RatchetEvaluateOptions,
  violations: GuardrailViolation[],
): { config: RatchetConfig; baselineUpdated: boolean } {
  const {
    ratchetPath,
    ratchetRelPath,
    workspaceRoot,
    threshold,
    lineCounts,
    selfPath,
    allowedExemptReasons,
  } = options;
  if (options.initBaseline && options.writeBaseline) {
    throw new Error("Cannot combine initBaseline and writeBaseline.");
  }
  if (workspaceRoot !== undefined) {
    assertExistingAncestorDirectories(dirname(ratchetPath), workspaceRoot);
  }
  if (options.initBaseline) {
    if (pathEntryExists(ratchetPath)) {
      throw new Error(
        `${ratchetRelPath} already exists; refusing to overwrite existing limits with --init-baseline.`,
      );
    }
    const baseline: Record<string, number> = {};
    for (const [relPath, lines] of lineCounts) {
      assertValidRatchetKey(relPath, ratchetRelPath);
      if (relPath !== selfPath && lines > threshold) {
        setOwnEntry(baseline, relPath, lines);
      }
    }
    const config: RatchetConfig = { baseline: sortRecord(baseline), exempt: {} };
    writeRatchetConfig(ratchetPath, config, workspaceRoot, true);
    return { config, baselineUpdated: true };
  }
  if (!pathEntryExists(ratchetPath)) {
    throw new Error(`Missing ${ratchetRelPath}; run with --init-baseline to generate it.`);
  }
  let config = readRatchetConfig(
    ratchetPath,
    ratchetRelPath,
    violations,
    allowedExemptReasons,
    workspaceRoot,
  );
  let baselineUpdated = false;
  if (options.writeBaseline) {
    config = {
      baseline: tightenEntries(
        config.baseline,
        lineCounts,
        threshold,
        selfPath,
        (recorded, current) => Math.min(recorded, current),
      ),
      exempt: tightenEntries(config.exempt, lineCounts, threshold, selfPath, (entry, current) => ({
        lines: Math.min(entry.lines, current),
        reason: entry.reason,
      })),
    };
    writeRatchetConfig(ratchetPath, config, workspaceRoot);
    baselineUpdated = true;
  }
  return { config, baselineUpdated };
}

export function evaluateRatchet(options: RatchetEvaluateOptions): RatchetEvaluateResult {
  const { ratchetRelPath, threshold, lineCounts, selfPath, selfLineLimit } = options;
  const limitRuleName = options.limitRuleName ?? "file-size-limit";
  const violations: GuardrailViolation[] = [];

  if (selfPath && selfLineLimit !== undefined) {
    const selfLines = lineCounts.get(selfPath);
    if (selfLines !== undefined && selfLines > selfLineLimit) {
      violations.push({
        file: selfPath,
        line: selfLines,
        rule: "self-size-limit",
        message: `${selfPath} has ${selfLines} lines (limit ${selfLineLimit}).`,
      });
    }
  }

  const { config, baselineUpdated } = loadOrUpdateRatchetConfig(options, violations);

  if (
    selfPath &&
    (Object.hasOwn(config.baseline, selfPath) || Object.hasOwn(config.exempt, selfPath))
  ) {
    violations.push({
      file: ratchetRelPath,
      line: 1,
      rule: "self-in-ratchet",
      message: `${selfPath} must not appear in ${ratchetRelPath}.`,
    });
  }

  const hint = splitSignalHint(threshold);
  const checkEntry = (relPath: string, maxLines: number, label: string, regressedRule: string) => {
    const current = lineCounts.get(relPath);
    if (current === undefined) {
      violations.push({
        file: ratchetRelPath,
        line: 1,
        rule: "stale-baseline",
        message: `${relPath} (${label} ${maxLines}) no longer exists; run with --write-baseline to prune.`,
      });
    } else if (current <= threshold) {
      violations.push({
        file: ratchetRelPath,
        line: 1,
        rule: "stale-baseline",
        message: `${relPath} shrunk to ${current} lines (<= ${threshold}); run with --write-baseline to prune.`,
      });
    } else if (current < maxLines) {
      violations.push({
        file: ratchetRelPath,
        line: 1,
        rule: "stale-baseline",
        message: `${relPath} shrunk to ${current} lines (${label} ${maxLines}); run with --write-baseline to tighten.`,
      });
    } else if (current > maxLines) {
      violations.push({
        file: relPath,
        line: maxLines + 1,
        rule: regressedRule,
        message: `${relPath} grew to ${current} lines (${label} ${maxLines}; ${hint}).`,
      });
    }
  };

  for (const [relPath, maxLines] of Object.entries(config.baseline)) {
    if (relPath === selfPath) continue;
    if (Object.hasOwn(config.exempt, relPath)) {
      violations.push({
        file: ratchetRelPath,
        line: 1,
        rule: "duplicate-ratchet-entry",
        message: `${relPath} cannot appear in both baseline and exempt.`,
      });
    }
    checkEntry(relPath, maxLines, "ratchet baseline", "ratchet-regressed");
  }
  for (const [relPath, entry] of Object.entries(config.exempt)) {
    if (relPath !== selfPath) {
      checkEntry(relPath, entry.lines, `exempt limit (${entry.reason})`, "exempt-regressed");
    }
  }
  for (const [relPath, current] of lineCounts) {
    if (
      relPath !== selfPath &&
      !Object.hasOwn(config.baseline, relPath) &&
      !Object.hasOwn(config.exempt, relPath) &&
      current > threshold
    ) {
      violations.push({
        file: relPath,
        line: threshold + 1,
        rule: limitRuleName,
        message: `${relPath} has ${current} lines (${hint}).`,
      });
    }
  }

  violations.sort(compareViolations);
  return {
    config,
    baselineCount: Object.keys(config.baseline).length,
    exemptCount: Object.keys(config.exempt).length,
    baselineUpdated,
    violations,
  };
}
