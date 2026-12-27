import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const POSTGRES_MAJOR_VERSION = 18;
export const REQUIRED_POSTGRES_PROGRAMS = ["postgres", "initdb", "pg_ctl", "psql"] as const;
export const DEFAULT_FIXTURE_DIR_PREFIX = "repo-kit-pg-";
export const FIXTURE_OWNER_FILE = ".owner.json";
export const DEFAULT_FIXTURE_OWNER_MARKER = "repo-kit-postgres-fixture";
export const DEFAULT_BIN_DIR_ENV_VAR = "REPO_KIT_POSTGRES_BIN_DIR";
export const DEFAULT_REQUIRE_ENV_VAR = "REPO_KIT_REQUIRE_POSTGRES_FIXTURE";
export const DEFAULT_SOCKET_PORT = 5432;
export const DEFAULT_MAX_CONNECTIONS = 32;
export const DEFAULT_START_TIMEOUT_SECONDS = 20;
export const DEFAULT_STOP_TIMEOUT_SECONDS = 10;
export const DEFAULT_STALE_AGE_MS = 10 * 60 * 1000;
export const MAX_SOCKET_PATH_BYTES = 99;

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const DIR_PREFIX_PATTERN = /^[a-z][a-z0-9-]{1,23}-$/;
const OWNER_MARKER_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const ALLOWED_EXTRA_ENV_KEYS = new Set([
  "PGPASSWORD",
  "PGCLIENTENCODING",
  "PGCONNECT_TIMEOUT",
  "PGSSLMODE",
]);

export type FixtureMode = "socket" | "loopback";
export type PostgresProgram = (typeof REQUIRED_POSTGRES_PROGRAMS)[number];

export interface PostgresBinaries {
  readonly binDir: string;
  readonly libDir: string | null;
  readonly version: string;
  readonly executables: Readonly<Record<PostgresProgram, string>>;
}

export interface ResolvePostgresBinariesOptions {
  readonly binDirEnvVar?: string;
  readonly majorVersion?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PostgresFixtureOptions {
  readonly mode?: FixtureMode;
  readonly binDir?: string;
  readonly binDirEnvVar?: string;
  readonly majorVersion?: number;
  readonly baseDir?: string;
  readonly dirPrefix?: string;
  readonly ownerMarker?: string;
  readonly superuserName?: string;
  readonly databaseName?: string;
  readonly maxConnections?: number;
  readonly startTimeoutSeconds?: number;
  readonly stopTimeoutSeconds?: number;
}

export interface PostgresConnection {
  readonly mode: FixtureMode;
  readonly host: string;
  readonly port: number;
  readonly superuserName: string;
  readonly databaseName: string;
  readonly password: string;
  readonly socketDir: string;
}

export interface PostgresFixture {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly logPath: string;
  readonly version: string;
  readonly connection: PostgresConnection;
  readonly postmasterPid: number;
  query(sql: string, databaseName?: string): string;
  stop(): void;
  [Symbol.dispose](): void;
}

export interface StaleCleanupOptions {
  readonly maxAgeMs?: number;
  readonly dirPrefix?: string;
  readonly ownerMarker?: string;
}

export interface StaleCleanupResult {
  readonly removed: string[];
  readonly skipped: string[];
}

export interface OwnerRecord {
  readonly marker: string;
  readonly pid: number;
  readonly createdAtMs: number;
  readonly mode: FixtureMode;
  readonly port: number;
  readonly dataDir: string;
  readonly socketDir: string;
}

export function validateIdentifier(value: string, label: string): string {
  if (!IDENTIFIER_PATTERN.test(value) || value.length > 63) {
    throw new Error(`Invalid PostgreSQL ${label}: "${value}"`);
  }
  return value;
}

export function validateFixtureDirPrefix(value: string): string {
  if (!DIR_PREFIX_PATTERN.test(value)) {
    throw new Error(`Invalid fixture dirPrefix: "${value}"`);
  }
  return value;
}

export function validateOwnerMarker(value: string): string {
  if (!OWNER_MARKER_PATTERN.test(value)) {
    throw new Error(`Invalid fixture ownerMarker: "${value}"`);
  }
  return value;
}

export function validateMajorVersion(value: number): number {
  if (!Number.isInteger(value) || value < 14 || value > 99) {
    throw new Error(`PostgreSQL majorVersion must be an integer in 14..99, got ${value}`);
  }
  return value;
}

export function escapeConfigString(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`PostgreSQL config ${label} must not contain control characters`);
  }
  return value.replaceAll("\\", "\\\\").replaceAll("'", "''");
}

export function redactSecret(text: string, secret: string): string {
  return secret ? text.replaceAll(secret, "[redacted]") : text;
}

export function validateSocketPathLength(socketDir: string, port = DEFAULT_SOCKET_PORT): void {
  const probe = join(socketDir, `.s.PGSQL.${port}`);
  const bytes = Buffer.byteLength(probe, "utf8");
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Unix socket path "${probe}" is ${bytes} bytes (max ${MAX_SOCKET_PATH_BYTES}); pass a shorter baseDir`,
    );
  }
}

export function parsePostgresVersionOutput(
  program: PostgresProgram,
  output: string,
  majorVersion = POSTGRES_MAJOR_VERSION,
): string {
  const major = validateMajorVersion(majorVersion);
  const trimmed = output.trim();
  const match = new RegExp(
    `^${program} \\(PostgreSQL\\) (${major}(?:\\.\\d+|(?:alpha|beta|rc)\\d+))(?:\\s+\\([^)\\r\\n]+\\))?$`,
  ).exec(trimmed);
  if (!match?.[1]) {
    throw new Error(
      `Expected ${program} from PostgreSQL ${major}.x, got ${JSON.stringify(trimmed)}`,
    );
  }
  return match[1];
}

export function buildSanitizedEnvironment(
  binaries: Pick<PostgresBinaries, "binDir" | "libDir">,
  rootDir: string,
  tempDir: string,
  extra: Readonly<Record<string, string>> = {},
  ownerMarker = DEFAULT_FIXTURE_OWNER_MARKER,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: `${binaries.binDir}:/usr/bin:/bin`,
    HOME: rootDir,
    TMPDIR: tempDir,
    LC_ALL: "C",
    LANG: "C",
    TZ: "UTC",
    PSQLRC: "/dev/null",
    PGPASSFILE: "/dev/null",
    PGAPPNAME: ownerMarker,
  };
  if (binaries.libDir) {
    const libraryKey = process.platform === "darwin" ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
    env[libraryKey] = binaries.libDir;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!ALLOWED_EXTRA_ENV_KEYS.has(key)) {
      throw new Error(`Disallowed PostgreSQL fixture environment variable override: "${key}"`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(
        `PostgreSQL fixture environment variable "${key}" must not contain control characters`,
      );
    }
    env[key] = value;
  }
  return env;
}

export function buildInitdbArgs(
  dataDir: string,
  passwordFile: string,
  superuserName: string,
): string[] {
  validateIdentifier(superuserName, "superuser name");
  return [
    `--pgdata=${dataDir}`,
    `--username=${superuserName}`,
    `--pwfile=${passwordFile}`,
    "--encoding=UTF8",
    "--locale=C",
    "--auth-local=scram-sha-256",
    "--auth-host=scram-sha-256",
    "--no-sync",
    "--no-instructions",
  ];
}

export function buildPostgresConf(params: {
  readonly mode: FixtureMode;
  readonly port: number;
  readonly socketDir: string;
  readonly maxConnections: number;
}): string {
  if (!Number.isInteger(params.port) || params.port < 1 || params.port > 65535) {
    throw new Error(`Invalid PostgreSQL port: ${params.port}`);
  }
  if (
    !Number.isInteger(params.maxConnections) ||
    params.maxConnections < 10 ||
    params.maxConnections > 200
  ) {
    throw new Error(`maxConnections must be an integer in 10..200, got ${params.maxConnections}`);
  }
  const listenAddresses = params.mode === "loopback" ? "127.0.0.1" : "";
  const quotedSocketDir = `"${params.socketDir.replaceAll('"', '""')}"`;
  const socketDir = escapeConfigString(quotedSocketDir, "unix_socket_directories");
  return [
    `listen_addresses = '${listenAddresses}'`,
    `port = ${params.port}`,
    `unix_socket_directories = '${socketDir}'`,
    "unix_socket_permissions = 0700",
    `max_connections = ${params.maxConnections}`,
    "lc_messages = 'C'",
    "timezone = 'UTC'",
    "log_destination = 'stderr'",
    "fsync = off",
    "synchronous_commit = off",
    "full_page_writes = off",
    "",
  ].join("\n");
}

export function buildPgHbaConf(mode: FixtureMode): string {
  const lines = ["local all all scram-sha-256"];
  if (mode === "loopback") {
    lines.push("host all all 127.0.0.1/32 scram-sha-256");
    lines.push("host all all ::/0 reject");
    lines.push("host all all 0.0.0.0/0 reject");
  }
  return `${lines.join("\n")}\n`;
}

function assertSafeDirectoryPath(value: string, label: string): void {
  if (/[\r\n\0]/.test(value) || value.includes(delimiter)) {
    throw new Error(`${label} must not contain control characters or "${delimiter}": "${value}"`);
  }
}

const MAX_LIB_DIR_ENTRIES = 2048;

export function isTrustedPosixOwnershipAndMode(
  stat: { readonly uid: number; readonly mode: number },
  currentUid: number,
  allowStickyRootAncestor = false,
): boolean {
  const trustedOwner = stat.uid === 0 || stat.uid === currentUid;
  if (!trustedOwner) return false;
  if ((stat.mode & 0o022) === 0) return true;
  return allowStickyRootAncestor && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
}

export function assertTrustedDirectoryChain(
  canonicalDir: string,
  currentUid: number,
  label: string,
  allowStickyRootLeaf = false,
): void {
  let cursor = canonicalDir;
  while (true) {
    const info = lstatSync(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${label} chain contains non-directory or symlink: "${cursor}"`);
    }
    const allowStickyRoot = allowStickyRootLeaf || cursor !== canonicalDir;
    if (!isTrustedPosixOwnershipAndMode(info, currentUid, allowStickyRoot)) {
      throw new Error(
        `${label} must be owned by root or current uid without group/world write: "${cursor}"`,
      );
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
}

function assertTrustedLibDir(resolvedLib: string, currentUid: number): void {
  assertTrustedDirectoryChain(resolvedLib, currentUid, "PostgreSQL lib directory");
  const entries = readdirSync(resolvedLib);
  if (entries.length > MAX_LIB_DIR_ENTRIES) {
    throw new Error(
      `PostgreSQL lib directory exceeds entry limit (${MAX_LIB_DIR_ENTRIES}): "${resolvedLib}"`,
    );
  }
  for (const entry of entries) {
    const entryPath = join(resolvedLib, entry);
    const linkInfo = lstatSync(entryPath);
    if (linkInfo.uid !== 0 && linkInfo.uid !== currentUid) {
      throw new Error(`PostgreSQL lib entry must be owned by root or current uid: "${entryPath}"`);
    }
    if (!linkInfo.isSymbolicLink()) {
      if ((linkInfo.mode & 0o022) !== 0) {
        throw new Error(`PostgreSQL lib entry must not be group/world-writable: "${entryPath}"`);
      }
      continue;
    }
    const targetPath = realpathSync(entryPath);
    const targetInfo = statSync(targetPath);
    if (!isTrustedPosixOwnershipAndMode(targetInfo, currentUid, false)) {
      throw new Error(`PostgreSQL lib symlink target is not safely owned/moded: "${targetPath}"`);
    }
    assertTrustedDirectoryChain(dirname(targetPath), currentUid, "PostgreSQL lib target directory");
  }
}

function resolveExecutable(binDir: string, program: PostgresProgram, currentUid: number): string {
  const realPath = realpathSync(join(binDir, program));
  assertTrustedDirectoryChain(dirname(realPath), currentUid, `PostgreSQL ${program} directory`);
  const fileDescriptor = openSync(
    realPath,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const info = fstatSync(fileDescriptor);
    if (!info.isFile() || !isTrustedPosixOwnershipAndMode(info, currentUid, false)) {
      throw new Error(
        `PostgreSQL executable must be a trusted regular file without group/world write: ${realPath}`,
      );
    }
  } finally {
    closeSync(fileDescriptor);
  }
  accessSync(realPath, constants.R_OK | constants.X_OK);
  return realPath;
}

function inspectBinDir(rawBinDir: string, majorVersion: number): PostgresBinaries {
  const currentUid = process.getuid?.();
  if (currentUid === undefined) throw new Error("PostgreSQL binary validation requires POSIX uid");
  assertSafeDirectoryPath(rawBinDir, "PostgreSQL bin directory");
  if (!isAbsolute(rawBinDir)) {
    throw new Error(`PostgreSQL bin directory must be an absolute path: "${rawBinDir}"`);
  }
  const binDir = realpathSync(rawBinDir);
  assertSafeDirectoryPath(binDir, "PostgreSQL bin directory");
  assertTrustedDirectoryChain(binDir, currentUid, "PostgreSQL bin directory");
  const siblingLib = join(dirname(binDir), "lib");
  let libDir: string | null = null;
  if (existsSync(siblingLib) && statSync(siblingLib).isDirectory()) {
    const resolvedLib = realpathSync(siblingLib);
    assertSafeDirectoryPath(resolvedLib, "PostgreSQL lib directory");
    assertTrustedLibDir(resolvedLib, currentUid);
    libDir = resolvedLib;
  }
  const executables = {} as Record<PostgresProgram, string>;
  let detectedVersion: string | null = null;
  const versionEnv = buildSanitizedEnvironment({ binDir, libDir }, tmpdir(), tmpdir());
  for (const program of REQUIRED_POSTGRES_PROGRAMS) {
    const executable = resolveExecutable(binDir, program, currentUid);
    const result = spawnSync(executable, ["--version"], {
      env: versionEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        `Failed to query ${program} --version (exit ${result.status}): ${result.stderr.trim()}`,
      );
    }
    const parsed = parsePostgresVersionOutput(program, result.stdout, majorVersion);
    if (detectedVersion === null) detectedVersion = parsed;
    else if (detectedVersion !== parsed) {
      throw new Error(`Mismatched PostgreSQL versions: ${detectedVersion} vs ${program} ${parsed}`);
    }
    executables[program] = executable;
  }
  return { binDir, libDir, version: detectedVersion!, executables };
}

export function resolvePostgresBinaries(
  explicitBinDir?: string,
  options: ResolvePostgresBinariesOptions = {},
): PostgresBinaries {
  const envVar = options.binDirEnvVar ?? DEFAULT_BIN_DIR_ENV_VAR;
  const majorVersion = validateMajorVersion(options.majorVersion ?? POSTGRES_MAJOR_VERSION);
  const env = options.env ?? process.env;
  const configured = explicitBinDir ?? env[envVar];
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (!trimmed) throw new Error(`${envVar} must not be empty when set`);
    return inspectBinDir(trimmed, majorVersion);
  }
  const resolved = tryResolvePostgresBinaries(undefined, {
    binDirEnvVar: envVar,
    majorVersion,
    env,
  });
  if (!resolved) {
    throw new Error(
      `PostgreSQL ${majorVersion}.x binaries (${REQUIRED_POSTGRES_PROGRAMS.join(", ")}) not found in PATH; set ${envVar}`,
    );
  }
  return resolved;
}

export function tryResolvePostgresBinaries(
  explicitBinDir?: string,
  options: ResolvePostgresBinariesOptions = {},
): PostgresBinaries | null {
  const envVar = options.binDirEnvVar ?? DEFAULT_BIN_DIR_ENV_VAR;
  const majorVersion = validateMajorVersion(options.majorVersion ?? POSTGRES_MAJOR_VERSION);
  const env = options.env ?? process.env;
  const configured = explicitBinDir ?? env[envVar];
  if (configured !== undefined) {
    return resolvePostgresBinaries(configured, { binDirEnvVar: envVar, majorVersion, env });
  }
  const pathEntries = (env.PATH ?? "").split(delimiter);
  for (const entry of pathEntries) {
    if (!entry || !isAbsolute(entry)) continue;
    if (!REQUIRED_POSTGRES_PROGRAMS.every((program) => existsSync(join(entry, program)))) continue;
    try {
      return inspectBinDir(entry, majorVersion);
    } catch {
      continue;
    }
  }
  return null;
}
