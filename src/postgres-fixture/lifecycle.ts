import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isProcessAlive, readPostmasterPidState } from "./cleanup.ts";
import {
  buildInitdbArgs,
  buildPgHbaConf,
  buildPostgresConf,
  buildSanitizedEnvironment,
  DEFAULT_BIN_DIR_ENV_VAR,
  DEFAULT_FIXTURE_DIR_PREFIX,
  DEFAULT_FIXTURE_OWNER_MARKER,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_SOCKET_PORT,
  DEFAULT_START_TIMEOUT_SECONDS,
  DEFAULT_STOP_TIMEOUT_SECONDS,
  FIXTURE_OWNER_FILE,
  POSTGRES_MAJOR_VERSION,
  redactSecret,
  resolvePostgresBinaries,
  validateFixtureDirPrefix,
  validateIdentifier,
  validateMajorVersion,
  validateOwnerMarker,
  validateSocketPathLength,
  type FixtureMode,
  type OwnerRecord,
  type PostgresBinaries,
  type PostgresConnection,
  type PostgresFixture,
  type PostgresFixtureOptions,
} from "./config.ts";

const STARTUP_LOG_LIMIT_BYTES = 16 * 1024;
const LOOPBACK_START_ATTEMPTS = 3;
const PORT_CONFLICT_PATTERN =
  /Address already in use|EADDRINUSE|could not bind IPv4 address|Is another postmaster already running/i;

const activeFixtures = new Set<() => void>();
let handlersInstalled = false;

const handleExit = (): void => {
  for (const cleanup of [...activeFixtures]) {
    try {
      cleanup();
    } catch {
      // Best-effort exit teardown.
    }
  }
};

function makeSignalHandler(signal: NodeJS.Signals, exitCode: number): () => void {
  return () => {
    handleExit();
    uninstallProcessHandlers();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    else process.exitCode = exitCode;
  };
}

const handleSigint = makeSignalHandler("SIGINT", 130);
const handleSigterm = makeSignalHandler("SIGTERM", 143);

function installProcessHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", handleExit);
  process.on("SIGINT", handleSigint);
  process.on("SIGTERM", handleSigterm);
}

function uninstallProcessHandlers(): void {
  if (!handlersInstalled) return;
  handlersInstalled = false;
  process.off("exit", handleExit);
  process.off("SIGINT", handleSigint);
  process.off("SIGTERM", handleSigterm);
}

function registerFixtureCleanup(cleanup: () => void): () => void {
  activeFixtures.add(cleanup);
  installProcessHandlers();
  return () => {
    activeFixtures.delete(cleanup);
    if (activeFixtures.size === 0) uninstallProcessHandlers();
  };
}

function readTrailingLog(logPath: string, secret: string): string {
  let fd: number;
  try {
    fd = openSync(
      logPath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "";
    const length = Math.min(stat.size, STARTUP_LOG_LIMIT_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
    return redactSecret(buffer.subarray(0, bytesRead).toString("utf8"), secret).trim();
  } finally {
    closeSync(fd);
  }
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((accept, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((closeError) => {
        if (closeError) return reject(closeError);
        if (!address || typeof address === "string") {
          return reject(new Error("Failed to resolve ephemeral loopback port"));
        }
        accept(address.port);
      });
    });
  });
}

function stopClusterSync(
  binaries: PostgresBinaries,
  dataDir: string,
  env: NodeJS.ProcessEnv,
  stopTimeoutSeconds: number,
): void {
  const before = readPostmasterPidState(dataDir);
  if (before.kind === "untrusted") throw new Error(`Untrusted postmaster.pid in ${dataDir}`);
  if (before.kind === "absent" || !isProcessAlive(before.pid)) return;
  const runStop = (mode: "fast" | "immediate", seconds: number) =>
    spawnSync(
      binaries.executables.pg_ctl,
      ["-D", dataDir, "-m", mode, "-w", "-t", String(seconds), "stop"],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: (seconds + 5) * 1000 },
    );
  if (runStop("fast", stopTimeoutSeconds).status === 0) return;
  const afterFast = readPostmasterPidState(dataDir);
  if (afterFast.kind === "untrusted") throw new Error(`Untrusted postmaster.pid in ${dataDir}`);
  if (afterFast.kind === "absent" || !isProcessAlive(afterFast.pid)) return;
  runStop("immediate", 5);
  const afterImmediate = readPostmasterPidState(dataDir);
  if (afterImmediate.kind === "untrusted") {
    throw new Error(`Untrusted postmaster.pid in ${dataDir}`);
  }
  if (afterImmediate.kind === "pid" && isProcessAlive(afterImmediate.pid)) {
    throw new Error(`PostgreSQL postmaster pid=${afterImmediate.pid} failed to stop in ${dataDir}`);
  }
}

interface AttemptContext {
  readonly mode: FixtureMode;
  readonly binaries: PostgresBinaries;
  readonly ownerMarker: string;
  readonly port: number;
  readonly superuserName: string;
  readonly databaseName: string;
  readonly maxConnections: number;
  readonly startTimeoutSeconds: number;
  readonly stopTimeoutSeconds: number;
  readonly rootDir: string;
  readonly dataDir: string;
  readonly socketDir: string;
  readonly tempDir: string;
  readonly logPath: string;
  readonly password: string;
  readonly baseEnv: NodeJS.ProcessEnv;
}

function initializeCluster(ctx: AttemptContext): void {
  const passwordFile = join(ctx.rootDir, ".init-password");
  writeFileSync(passwordFile, `${ctx.password}\n`, { flag: "wx", mode: 0o600 });
  try {
    const result = spawnSync(
      ctx.binaries.executables.initdb,
      buildInitdbArgs(ctx.dataDir, passwordFile, ctx.superuserName),
      { env: ctx.baseEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = redactSecret(`${result.stdout}\n${result.stderr}`, ctx.password).trim();
      throw new Error(`initdb failed (exit ${result.status}): ${detail}`);
    }
  } finally {
    rmSync(passwordFile, { force: true });
  }
  chmodSync(ctx.dataDir, 0o700);
  appendFileSync(
    join(ctx.dataDir, "postgresql.conf"),
    `\n${buildPostgresConf({ mode: ctx.mode, port: ctx.port, socketDir: ctx.socketDir, maxConnections: ctx.maxConnections })}`,
    "utf8",
  );
  const hbaPath = join(ctx.dataDir, "pg_hba.conf");
  writeFileSync(hbaPath, buildPgHbaConf(ctx.mode), { mode: 0o600 });
  chmodSync(hbaPath, 0o600);
  writeFileSync(ctx.logPath, "", { flag: "wx", mode: 0o600 });
}

function buildQueryRunner(
  ctx: AttemptContext,
  host: string,
  isStopped: () => boolean,
): (sql: string, targetDatabase?: string) => string {
  return (sql: string, targetDatabase = ctx.databaseName): string => {
    if (isStopped()) throw new Error("PostgreSQL fixture has already been stopped");
    if (sql.includes("\0")) throw new Error("PostgreSQL query must not contain NUL bytes");
    validateIdentifier(targetDatabase, "database name");
    const queryEnv = buildSanitizedEnvironment(
      ctx.binaries,
      ctx.rootDir,
      ctx.tempDir,
      { PGPASSWORD: ctx.password },
      ctx.ownerMarker,
    );
    const result = spawnSync(
      ctx.binaries.executables.psql,
      [
        "-X",
        "-w",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-h",
        host,
        "-p",
        String(ctx.port),
        "-U",
        ctx.superuserName,
        "-d",
        targetDatabase,
        "-c",
        sql,
      ],
      { env: queryEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = redactSecret(`${result.stdout}\n${result.stderr}`, ctx.password).trim();
      throw new Error(`psql query failed (exit ${result.status}): ${detail}`);
    }
    return result.stdout.replace(/\r?\n$/, "");
  };
}

function runStartAttempt(ctx: AttemptContext): {
  readonly fixture?: PostgresFixture;
  readonly error?: Error;
  readonly retryable: boolean;
} {
  let stopped = false;
  let unregister = () => {};
  const teardown = (): void => {
    if (stopped) return;
    stopClusterSync(ctx.binaries, ctx.dataDir, ctx.baseEnv, ctx.stopTimeoutSeconds);
    rmSync(ctx.rootDir, { recursive: true, force: true });
    stopped = true;
    unregister();
  };
  const rollback = (): void => {
    try {
      teardown();
    } catch {
      if (stopped) unregister();
    }
  };
  unregister = registerFixtureCleanup(rollback);
  try {
    mkdirSync(ctx.socketDir, { mode: 0o700 });
    mkdirSync(ctx.tempDir, { mode: 0o700 });
    chmodSync(ctx.socketDir, 0o700);
    chmodSync(ctx.tempDir, 0o700);
    validateSocketPathLength(ctx.socketDir, ctx.port);
    const owner: OwnerRecord = {
      marker: ctx.ownerMarker,
      pid: process.pid,
      createdAtMs: Date.now(),
      mode: ctx.mode,
      port: ctx.port,
      dataDir: ctx.dataDir,
      socketDir: ctx.socketDir,
    };
    writeFileSync(join(ctx.rootDir, FIXTURE_OWNER_FILE), JSON.stringify(owner), {
      flag: "wx",
      mode: 0o600,
    });
    initializeCluster(ctx);
    const started = spawnSync(
      ctx.binaries.executables.pg_ctl,
      ["-D", ctx.dataDir, "-l", ctx.logPath, "-w", "-t", String(ctx.startTimeoutSeconds), "start"],
      {
        env: ctx.baseEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: (ctx.startTimeoutSeconds + 10) * 1000,
      },
    );
    if (started.error) throw started.error;
    if (started.status !== 0) {
      const combined = [
        redactSecret(started.stderr, ctx.password).trim(),
        readTrailingLog(ctx.logPath, ctx.password),
      ]
        .filter(Boolean)
        .join("\n");
      const retryable = ctx.mode === "loopback" && PORT_CONFLICT_PATTERN.test(combined);
      rollback();
      return {
        retryable,
        error: new Error(
          `pg_ctl start failed (exit ${started.status}, mode=${ctx.mode}, port=${ctx.port}): ${combined}`,
        ),
      };
    }
    const pmState = readPostmasterPidState(ctx.dataDir);
    if (pmState.kind !== "pid" || !isProcessAlive(pmState.pid)) {
      throw new Error(`PostgreSQL postmaster did not report a live PID in ${ctx.dataDir}`);
    }
    const host = ctx.mode === "loopback" ? "127.0.0.1" : ctx.socketDir;
    const query = buildQueryRunner(ctx, host, () => stopped);
    if (ctx.databaseName !== "postgres") {
      query(`CREATE DATABASE "${ctx.databaseName}";`, "postgres");
    }
    unregister();
    unregister = registerFixtureCleanup(teardown);
    const connection: PostgresConnection = {
      mode: ctx.mode,
      host,
      port: ctx.port,
      superuserName: ctx.superuserName,
      databaseName: ctx.databaseName,
      password: ctx.password,
      socketDir: ctx.socketDir,
    };
    return {
      retryable: false,
      fixture: {
        rootDir: ctx.rootDir,
        dataDir: ctx.dataDir,
        socketDir: ctx.socketDir,
        logPath: ctx.logPath,
        version: ctx.binaries.version,
        connection,
        postmasterPid: pmState.pid,
        query,
        stop: teardown,
        [Symbol.dispose]: teardown,
      },
    };
  } catch (error) {
    rollback();
    const message =
      error instanceof Error ? redactSecret(error.message, ctx.password) : String(error);
    return { retryable: false, error: new Error(message, { cause: error }) };
  }
}

export async function startPostgresFixture(
  options: PostgresFixtureOptions = {},
): Promise<PostgresFixture> {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("PostgreSQL test fixture requires POSIX uid");
  if (uid === 0) throw new Error("PostgreSQL test fixture must not run as root");
  const requestedMode: unknown = options.mode ?? "socket";
  if (requestedMode !== "socket" && requestedMode !== "loopback") {
    throw new Error(`Invalid PostgreSQL fixture mode: "${String(requestedMode)}"`);
  }
  const mode: FixtureMode = requestedMode;
  const dirPrefix = validateFixtureDirPrefix(options.dirPrefix ?? DEFAULT_FIXTURE_DIR_PREFIX);
  const ownerMarker = validateOwnerMarker(options.ownerMarker ?? DEFAULT_FIXTURE_OWNER_MARKER);
  const majorVersion = validateMajorVersion(options.majorVersion ?? POSTGRES_MAJOR_VERSION);
  const binaries = resolvePostgresBinaries(options.binDir, {
    binDirEnvVar: options.binDirEnvVar ?? DEFAULT_BIN_DIR_ENV_VAR,
    majorVersion,
  });
  const superuserName = validateIdentifier(options.superuserName ?? "postgres", "superuser name");
  const databaseName = validateIdentifier(options.databaseName ?? "postgres", "database name");
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const startTimeoutSeconds = options.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS;
  const stopTimeoutSeconds = options.stopTimeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS;
  if (!Number.isInteger(maxConnections) || maxConnections < 10 || maxConnections > 200) {
    throw new Error(`maxConnections must be an integer in 10..200, got ${maxConnections}`);
  }
  if (
    !Number.isInteger(startTimeoutSeconds) ||
    startTimeoutSeconds < 1 ||
    startTimeoutSeconds > 300
  ) {
    throw new Error(`startTimeoutSeconds must be an integer in 1..300, got ${startTimeoutSeconds}`);
  }
  if (!Number.isInteger(stopTimeoutSeconds) || stopTimeoutSeconds < 1 || stopTimeoutSeconds > 300) {
    throw new Error(`stopTimeoutSeconds must be an integer in 1..300, got ${stopTimeoutSeconds}`);
  }
  const baseCandidate = options.baseDir ?? tmpdir();
  if (/[\r\n\0]/.test(baseCandidate) || !isAbsolute(baseCandidate)) {
    throw new Error(`Fixture baseDir must be a safe absolute path: "${baseCandidate}"`);
  }
  const resolvedBase = realpathSync(baseCandidate);
  if (!statSync(resolvedBase).isDirectory()) {
    throw new Error(`Fixture baseDir is not a directory: "${resolvedBase}"`);
  }
  const maxAttempts = mode === "loopback" ? LOOPBACK_START_ATTEMPTS : 1;
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const port = mode === "loopback" ? await allocateLoopbackPort() : DEFAULT_SOCKET_PORT;
    const rootDir = mkdtempSync(join(resolvedBase, dirPrefix));
    chmodSync(rootDir, 0o700);
    const dataDir = join(rootDir, "data");
    const socketDir = join(rootDir, "sock");
    const tempDir = join(rootDir, "tmp");
    const password = randomBytes(32).toString("base64url");
    const outcome = runStartAttempt({
      mode,
      binaries,
      ownerMarker,
      port,
      superuserName,
      databaseName,
      maxConnections,
      startTimeoutSeconds,
      stopTimeoutSeconds,
      rootDir,
      dataDir,
      socketDir,
      tempDir,
      logPath: join(rootDir, "start.log"),
      password,
      baseEnv: buildSanitizedEnvironment(binaries, rootDir, tempDir, {}, ownerMarker),
    });
    if (outcome.fixture) return outcome.fixture;
    lastError = outcome.error ?? new Error("Failed to start PostgreSQL fixture");
    if (!outcome.retryable) break;
  }
  throw lastError ?? new Error("Failed to start PostgreSQL fixture");
}
