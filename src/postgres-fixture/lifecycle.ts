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
let exitHandlerInstalled = false;
let signalHandlersInstalled = false;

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
    uninstallSignalHandlers();
    if (process.listenerCount(signal) === 0) {
      uninstallExitHandler();
      process.kill(process.pid, signal);
      return;
    }
    if (activeFixtures.size === 0) uninstallExitHandler();
    process.exitCode = exitCode;
  };
}

const handleSigint = makeSignalHandler("SIGINT", 130);
const handleSigterm = makeSignalHandler("SIGTERM", 143);

function installProcessHandlers(): void {
  if (!exitHandlerInstalled) {
    exitHandlerInstalled = true;
    process.on("exit", handleExit);
  }
  if (!signalHandlersInstalled) {
    signalHandlersInstalled = true;
    process.on("SIGINT", handleSigint);
    process.on("SIGTERM", handleSigterm);
  }
}

function uninstallExitHandler(): void {
  if (!exitHandlerInstalled) return;
  exitHandlerInstalled = false;
  process.off("exit", handleExit);
}

function uninstallSignalHandlers(): void {
  if (!signalHandlersInstalled) return;
  signalHandlersInstalled = false;
  process.off("SIGINT", handleSigint);
  process.off("SIGTERM", handleSigterm);
}

function registerFixtureCleanup(cleanup: () => void): () => void {
  activeFixtures.add(cleanup);
  installProcessHandlers();
  return () => {
    activeFixtures.delete(cleanup);
    if (activeFixtures.size === 0) {
      uninstallExitHandler();
      uninstallSignalHandlers();
    }
  };
}

function readTrailingLog(logPath: string, secret: string): string {
  let fileDescriptor: number;
  try {
    fileDescriptor = openSync(
      logPath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const stat = fstatSync(fileDescriptor);
    if (!stat.isFile()) return "";
    const length = Math.min(stat.size, STARTUP_LOG_LIMIT_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fileDescriptor, buffer, 0, length, Math.max(0, stat.size - length));
    return redactSecret(buffer.subarray(0, bytesRead).toString("utf8"), secret).trim();
  } finally {
    closeSync(fileDescriptor);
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

function runPostgresCommand(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync(executable, args, {
    env: environment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
  if (result.error) throw result.error;
  return result;
}

function stopClusterSync(
  binaries: PostgresBinaries,
  dataDir: string,
  environment: NodeJS.ProcessEnv,
  stopTimeoutSeconds: number,
): void {
  const assertNotUntrusted = (state: ReturnType<typeof readPostmasterPidState>) => {
    if (state.kind === "untrusted") throw new Error(`Untrusted postmaster.pid in ${dataDir}`);
    return state;
  };
  const before = assertNotUntrusted(readPostmasterPidState(dataDir));
  if (before.kind === "absent" || !isProcessAlive(before.pid)) return;
  const runStop = (mode: "fast" | "immediate", seconds: number) =>
    runPostgresCommand(
      binaries.executables.pg_ctl,
      ["-D", dataDir, "-m", mode, "-w", "-t", String(seconds), "stop"],
      environment,
      (seconds + 5) * 1000,
    );
  if (runStop("fast", stopTimeoutSeconds).status === 0) return;
  const afterFast = assertNotUntrusted(readPostmasterPidState(dataDir));
  if (afterFast.kind === "absent" || !isProcessAlive(afterFast.pid)) return;
  runStop("immediate", 5);
  const afterImmediate = assertNotUntrusted(readPostmasterPidState(dataDir));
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
  readonly baseEnvironment: NodeJS.ProcessEnv;
}

function initializeCluster(context: AttemptContext): void {
  const passwordFile = join(context.rootDir, ".init-password");
  writeFileSync(passwordFile, `${context.password}\n`, { flag: "wx", mode: 0o600 });
  try {
    const result = runPostgresCommand(
      context.binaries.executables.initdb,
      buildInitdbArgs(context.dataDir, passwordFile, context.superuserName),
      context.baseEnvironment,
      60_000,
    );
    if (result.status !== 0) {
      const detail = redactSecret(`${result.stdout}\n${result.stderr}`, context.password).trim();
      throw new Error(`initdb failed (exit ${result.status}): ${detail}`);
    }
  } finally {
    rmSync(passwordFile, { force: true });
  }
  chmodSync(context.dataDir, 0o700);
  appendFileSync(
    join(context.dataDir, "postgresql.conf"),
    `\n${buildPostgresConf({ mode: context.mode, port: context.port, socketDir: context.socketDir, maxConnections: context.maxConnections })}`,
    "utf8",
  );
  const hostBasedAccessPath = join(context.dataDir, "pg_hba.conf");
  writeFileSync(hostBasedAccessPath, buildPgHbaConf(context.mode), { mode: 0o600 });
  chmodSync(hostBasedAccessPath, 0o600);
  writeFileSync(context.logPath, "", { flag: "wx", mode: 0o600 });
}

function buildQueryRunner(
  context: AttemptContext,
  host: string,
  isStopped: () => boolean,
): (sql: string, targetDatabase?: string) => string {
  return (sql: string, targetDatabase = context.databaseName): string => {
    if (isStopped()) throw new Error("PostgreSQL fixture has already been stopped");
    if (sql.includes("\0")) throw new Error("PostgreSQL query must not contain NUL bytes");
    validateIdentifier(targetDatabase, "database name");
    const queryEnvironment = buildSanitizedEnvironment(
      context.binaries,
      context.rootDir,
      context.tempDir,
      { PGPASSWORD: context.password },
      context.ownerMarker,
    );
    const result = runPostgresCommand(
      context.binaries.executables.psql,
      [
        ...["-X", "-w", "-v", "ON_ERROR_STOP=1", "-At", "-h", host],
        ...["-p", String(context.port), "-U", context.superuserName],
        ...["-d", targetDatabase, "-c", sql],
      ],
      queryEnvironment,
      15_000,
    );
    if (result.status !== 0) {
      const detail = redactSecret(`${result.stdout}\n${result.stderr}`, context.password).trim();
      throw new Error(`psql query failed (exit ${result.status}): ${detail}`);
    }
    return result.stdout.replace(/\r?\n$/, "");
  };
}

function runStartAttempt(context: AttemptContext): {
  readonly fixture?: PostgresFixture;
  readonly error?: Error;
  readonly retryable: boolean;
} {
  let stopped = false;
  let unregister = () => {};
  const teardown = (): void => {
    if (stopped) return;
    stopClusterSync(
      context.binaries,
      context.dataDir,
      context.baseEnvironment,
      context.stopTimeoutSeconds,
    );
    rmSync(context.rootDir, { recursive: true, force: true });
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
    mkdirSync(context.socketDir, { mode: 0o700 });
    mkdirSync(context.tempDir, { mode: 0o700 });
    chmodSync(context.socketDir, 0o700);
    chmodSync(context.tempDir, 0o700);
    validateSocketPathLength(context.socketDir, context.port);
    const owner: OwnerRecord = {
      marker: context.ownerMarker,
      pid: process.pid,
      createdAtMs: Date.now(),
      mode: context.mode,
      port: context.port,
      dataDir: context.dataDir,
      socketDir: context.socketDir,
    };
    writeFileSync(join(context.rootDir, FIXTURE_OWNER_FILE), JSON.stringify(owner), {
      flag: "wx",
      mode: 0o600,
    });
    initializeCluster(context);
    const timeout = String(context.startTimeoutSeconds);
    const startArgs = ["-D", context.dataDir, "-l", context.logPath, "-w", "-t", timeout, "start"];
    const started = runPostgresCommand(
      context.binaries.executables.pg_ctl,
      startArgs,
      context.baseEnvironment,
      (context.startTimeoutSeconds + 10) * 1000,
    );
    if (started.status !== 0) {
      const combined = [
        redactSecret(started.stderr, context.password).trim(),
        readTrailingLog(context.logPath, context.password),
      ]
        .filter(Boolean)
        .join("\n");
      const retryable = context.mode === "loopback" && PORT_CONFLICT_PATTERN.test(combined);
      rollback();
      return {
        retryable,
        error: new Error(
          `pg_ctl start failed (exit ${started.status}, mode=${context.mode}, port=${context.port}): ${combined}`,
        ),
      };
    }
    const postmasterState = readPostmasterPidState(context.dataDir);
    if (postmasterState.kind !== "pid" || !isProcessAlive(postmasterState.pid)) {
      throw new Error(`PostgreSQL postmaster did not report a live PID in ${context.dataDir}`);
    }
    const host = context.mode === "loopback" ? "127.0.0.1" : context.socketDir;
    const query = buildQueryRunner(context, host, () => stopped);
    if (context.databaseName !== "postgres") {
      query(`CREATE DATABASE "${context.databaseName}";`, "postgres");
    }
    unregister();
    unregister = registerFixtureCleanup(teardown);
    const connection: PostgresConnection = {
      mode: context.mode,
      host,
      port: context.port,
      superuserName: context.superuserName,
      databaseName: context.databaseName,
      password: context.password,
      socketDir: context.socketDir,
    };
    return {
      retryable: false,
      fixture: {
        rootDir: context.rootDir,
        dataDir: context.dataDir,
        socketDir: context.socketDir,
        logPath: context.logPath,
        version: context.binaries.version,
        connection,
        postmasterPid: postmasterState.pid,
        query,
        stop: teardown,
        [Symbol.dispose]: teardown,
      },
    };
  } catch (error) {
    rollback();
    const message =
      error instanceof Error ? redactSecret(error.message, context.password) : String(error);
    return { retryable: false, error: new Error(message, { cause: error }) };
  }
}

function assertIntegerRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer in ${min}..${max}, got ${value}`);
  }
  return value;
}

export async function startPostgresFixture(
  options: PostgresFixtureOptions = {},
): Promise<PostgresFixture> {
  const userId = process.getuid?.();
  if (userId === undefined) throw new Error("PostgreSQL test fixture requires POSIX uid");
  if (userId === 0) throw new Error("PostgreSQL test fixture must not run as root");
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
  const maxConnections = assertIntegerRange(
    options.maxConnections ?? DEFAULT_MAX_CONNECTIONS,
    10,
    200,
    "maxConnections",
  );
  const startTimeoutSeconds = assertIntegerRange(
    options.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS,
    1,
    300,
    "startTimeoutSeconds",
  );
  const stopTimeoutSeconds = assertIntegerRange(
    options.stopTimeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS,
    1,
    300,
    "stopTimeoutSeconds",
  );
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
    const startAttemptOutcome = runStartAttempt({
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
      baseEnvironment: buildSanitizedEnvironment(binaries, rootDir, tempDir, {}, ownerMarker),
    });
    if (startAttemptOutcome.fixture) return startAttemptOutcome.fixture;
    lastError = startAttemptOutcome.error ?? new Error("Failed to start PostgreSQL fixture");
    if (!startAttemptOutcome.retryable) break;
  }
  throw lastError ?? new Error("Failed to start PostgreSQL fixture");
}
