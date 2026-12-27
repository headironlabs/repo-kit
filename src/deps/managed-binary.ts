import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveHostRelease,
  resolveToolSpec,
  type ManagedToolName,
  type ManagedToolSpec,
  type ReleaseSpec,
} from "./catalog.ts";
import {
  appendGithubPath,
  assertExistingAncestorDirectories,
  assertOutsideForbiddenDirs,
  assertRegularNonSymlinkFile,
  ensureRegularDirectoryTree,
  findExtractedBinary,
  selectUniqueTarBinaryEntry,
  streamRegularFileSha256,
  verifyFileSha256,
} from "./fs-guards.ts";
import { assertRegularDirectory, pathEntryExists, withInstallLock } from "./install-lock.ts";

export {
  appendGithubPath,
  assertExistingAncestorDirectories,
  assertOutsideForbiddenDirs,
  assertRegularDirectory,
  assertRegularNonSymlinkFile,
  ensureRegularDirectoryTree,
  findExtractedBinary,
  selectUniqueTarBinaryEntry,
  verifyFileSha256,
  withInstallLock,
};

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type CliCommand = "setup" | "verify" | "exec";
export type ParsedCliArgs = {
  readonly tool: ManagedToolName;
  readonly command: CliCommand;
  readonly execArgs: readonly string[];
  readonly installDir?: string;
  readonly prebakedRoot?: string;
  readonly workspaceRoot?: string;
};

export function packageRoot(): string {
  return PACKAGE_ROOT;
}

export function defaultWorkspaceRoot(explicit?: string): string {
  const raw = explicit ?? process.env.REPO_KIT_WORKSPACE_ROOT;
  return raw && raw.trim().length > 0 ? resolve(raw.trim()) : process.cwd();
}

export function defaultInstallDir(
  spec: ManagedToolSpec,
  workspaceRoot = defaultWorkspaceRoot(),
): string {
  return join(workspaceRoot, ".cache", "repo-kit-tools", spec.name, spec.version);
}

export function verifyToolBinary(
  spec: ManagedToolSpec,
  binaryPath: string,
  expectedSha: string,
): string {
  assertRegularNonSymlinkFile(binaryPath);
  assertRegularDirectory(dirname(binaryPath));
  verifyFileSha256(binaryPath, expectedSha, `${spec.name} ${spec.version} binary`);
  const result = spawnSync(binaryPath, [...spec.versionArgs], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  const output = result.stdout.trim();
  if (result.status !== 0 || !spec.matchVersion(output, spec.version)) {
    const detail = output || result.stderr.trim() || `exit ${result.status}`;
    throw new Error(`Expected ${spec.name} ${spec.version}, got ${JSON.stringify(detail)}`);
  }
  return output;
}

export function installFromArchive(
  spec: ManagedToolSpec,
  archivePath: string,
  expectedArchiveSha256: string,
  expectedBinarySha256: string,
  installDir: string,
  workspaceRoot = defaultWorkspaceRoot(),
): string {
  assertOutsideForbiddenDirs(installDir, workspaceRoot, spec.name);
  verifyFileSha256(archivePath, expectedArchiveSha256, `${spec.name} ${spec.version} archive`);
  ensureRegularDirectoryTree(installDir, workspaceRoot);

  const stageDir = mkdtempSync(join(installDir, `.stage-${spec.name}-`));
  chmodSync(stageDir, 0o700);
  try {
    const entry = selectUniqueTarBinaryEntry(archivePath, spec.binaryName);
    const extract = spawnSync(
      "tar",
      [
        "--extract",
        "--gzip",
        "--no-same-owner",
        "--file",
        archivePath,
        "--directory",
        stageDir,
        "--",
        entry,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    if (extract.error) throw extract.error;
    if (extract.status !== 0)
      throw new Error(`Failed to extract ${spec.name}: ${extract.stderr.trim()}`);

    const extracted = findExtractedBinary(stageDir, spec.binaryName);
    chmodSync(extracted, 0o755);
    verifyToolBinary(spec, extracted, expectedBinarySha256);

    const stagedBinary = join(installDir, `.${spec.binaryName}.${randomUUID()}.tmp`);
    const finalBinary = join(installDir, spec.binaryName);
    try {
      copyFileSync(extracted, stagedBinary, constants.COPYFILE_EXCL);
      chmodSync(stagedBinary, 0o755);
      verifyToolBinary(spec, stagedBinary, expectedBinarySha256);
      renameSync(stagedBinary, finalBinary);
    } catch (error) {
      rmSync(stagedBinary, { force: true });
      throw error;
    }
    verifyToolBinary(spec, finalBinary, expectedBinarySha256);
    return finalBinary;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

export function installFromRawBinary(
  spec: ManagedToolSpec,
  sourcePath: string,
  expectedSha256: string,
  expectedBinarySha256: string,
  installDir: string,
  workspaceRoot = defaultWorkspaceRoot(),
): string {
  assertOutsideForbiddenDirs(installDir, workspaceRoot, spec.name);
  if (expectedSha256.toLowerCase() !== expectedBinarySha256.toLowerCase()) {
    throw new Error(
      `Raw binary release for ${spec.name} ${spec.version} requires matching archive and binary SHA-256 digests`,
    );
  }
  assertRegularNonSymlinkFile(sourcePath);
  ensureRegularDirectoryTree(installDir, workspaceRoot);

  const stagedBinary = join(installDir, `.${spec.binaryName}.${randomUUID()}.tmp`);
  const finalBinary = join(installDir, spec.binaryName);
  try {
    streamRegularFileSha256(
      sourcePath,
      expectedSha256,
      `${spec.name} ${spec.version} binary`,
      stagedBinary,
    );
    chmodSync(stagedBinary, 0o755);
    verifyToolBinary(spec, stagedBinary, expectedBinarySha256);
    renameSync(stagedBinary, finalBinary);
  } catch (error) {
    rmSync(stagedBinary, { force: true });
    throw error;
  }
  verifyToolBinary(spec, finalBinary, expectedBinarySha256);
  return finalBinary;
}

function resolvePrebakedRoot(explicit?: string): string | undefined {
  const raw = explicit !== undefined ? explicit : process.env.REPO_KIT_PREBAKED_TOOLS_ROOT;
  const trimmed = raw?.trim();
  return trimmed && isAbsolute(trimmed) ? trimmed : undefined;
}

export function tryCopyVerifiedPrebakedBinary(
  spec: ManagedToolSpec,
  release: ReleaseSpec,
  installDir: string,
  workspaceRoot = defaultWorkspaceRoot(),
  prebakedRoot = resolvePrebakedRoot(),
): string | undefined {
  if (!prebakedRoot) return undefined;
  const candidate = join(prebakedRoot, spec.name, spec.version, spec.binaryName);
  if (!pathEntryExists(candidate)) return undefined;
  let stagedBinary: string | undefined;
  try {
    assertOutsideForbiddenDirs(installDir, workspaceRoot, spec.name);
    assertRegularDirectory(dirname(candidate));
    assertRegularNonSymlinkFile(candidate);
    ensureRegularDirectoryTree(installDir, workspaceRoot);
    stagedBinary = join(installDir, `.${spec.binaryName}.${randomUUID()}.tmp`);
    const finalBinary = join(installDir, spec.binaryName);
    streamRegularFileSha256(
      candidate,
      release.binarySha256,
      `${spec.name} ${spec.version} prebaked`,
      stagedBinary,
    );
    chmodSync(stagedBinary, 0o755);
    verifyToolBinary(spec, stagedBinary, release.binarySha256);
    renameSync(stagedBinary, finalBinary);
    stagedBinary = undefined;
    verifyToolBinary(spec, finalBinary, release.binarySha256);
    return finalBinary;
  } catch {
    if (stagedBinary !== undefined) rmSync(stagedBinary, { force: true });
    return undefined;
  }
}

export function ensureTool(
  spec: ManagedToolSpec,
  options: {
    installDir?: string;
    workspaceRoot?: string;
    appendPath?: boolean;
    prebakedRoot?: string;
  } = {},
): string {
  const workspaceRoot = defaultWorkspaceRoot(options.workspaceRoot);
  const installDir = options.installDir ?? defaultInstallDir(spec, workspaceRoot);
  assertOutsideForbiddenDirs(installDir, workspaceRoot, spec.name);
  assertExistingAncestorDirectories(installDir, workspaceRoot);

  const release = resolveHostRelease(spec);
  const binaryPath = join(installDir, spec.binaryName);
  const tryVerified = (): string | undefined => {
    if (!pathEntryExists(binaryPath)) return undefined;
    try {
      verifyToolBinary(spec, binaryPath, release.binarySha256);
      return binaryPath;
    } catch {
      return undefined;
    }
  };

  const existing = tryVerified();
  if (existing !== undefined) {
    if (options.appendPath) appendGithubPath(installDir);
    return existing;
  }

  ensureRegularDirectoryTree(dirname(installDir), workspaceRoot);
  const prebakedRoot = resolvePrebakedRoot(options.prebakedRoot);
  const installed = withInstallLock(`${installDir}.lock`, () => {
    assertExistingAncestorDirectories(installDir, workspaceRoot);
    const cached = tryVerified();
    if (cached !== undefined) return cached;
    const prebaked = tryCopyVerifiedPrebakedBinary(
      spec,
      release,
      installDir,
      workspaceRoot,
      prebakedRoot,
    );
    if (prebaked !== undefined) return prebaked;

    const archiveFormat = spec.archiveFormat ?? "tar.gz";
    const scratch = mkdtempSync(join(dirname(installDir), `.download-${spec.name}-`));
    chmodSync(scratch, 0o700);
    try {
      const downloadName =
        archiveFormat === "raw"
          ? `${spec.name}-${spec.version}`
          : `${spec.name}-${spec.version}.tar.gz`;
      const downloadPath = join(scratch, downloadName);
      const script = join(PACKAGE_ROOT, "scripts", "download-release.sh");
      const download = spawnSync("bash", [script, release.url, downloadPath, "120"], {
        encoding: "utf8",
        timeout: 130_000,
      });
      if (download.error) throw download.error;
      if (download.status !== 0) {
        throw new Error(
          `Failed to download ${spec.name}: ${download.stderr.trim() || `exit ${download.status}`}`,
        );
      }
      if (archiveFormat === "raw") {
        return installFromRawBinary(
          spec,
          downloadPath,
          release.sha256,
          release.binarySha256,
          installDir,
          workspaceRoot,
        );
      }
      return installFromArchive(
        spec,
        downloadPath,
        release.sha256,
        release.binarySha256,
        installDir,
        workspaceRoot,
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  if (options.appendPath) appendGithubPath(installDir);
  return installed;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const [toolName, command] = argv;
  if (!toolName || !command) {
    throw new Error(
      "Usage: repo-kit-dep <tool> <setup|verify|exec> [--install-dir DIR] [--prebaked-root DIR] [--workspace-root DIR] [-- args...]",
    );
  }
  const spec = resolveToolSpec(toolName);
  if (command !== "setup" && command !== "verify" && command !== "exec") {
    throw new Error(`Unknown command "${command}". Expected setup, verify, or exec.`);
  }
  const rest = argv.slice(2);
  let installDir: string | undefined;
  let prebakedRoot: string | undefined;
  let workspaceRoot: string | undefined;
  let execStart = 0;
  while (execStart < rest.length) {
    const token = rest[execStart];
    if (token === "--") {
      execStart += 1;
      break;
    }
    if (token === "--install-dir" || token === "--prebaked-root" || token === "--workspace-root") {
      const next = rest[execStart + 1];
      if (!next || next === "--" || next.trim() === "")
        throw new Error(`${token} requires a path argument`);
      if (token === "--install-dir") installDir = resolve(next);
      else if (token === "--prebaked-root") prebakedRoot = resolve(next);
      else workspaceRoot = resolve(next);
      execStart += 2;
      continue;
    }
    if (command === "exec") break;
    throw new Error(`Unexpected argument "${token}" for command "${command}"`);
  }
  return {
    tool: spec.name,
    command,
    execArgs: command === "exec" ? rest.slice(execStart) : [],
    installDir,
    prebakedRoot,
    workspaceRoot,
  };
}

export function runManagedToolCli(argv: readonly string[]): number {
  const parsed = parseCliArgs(argv);
  const spec = resolveToolSpec(parsed.tool);
  const workspaceRoot = defaultWorkspaceRoot(parsed.workspaceRoot);
  const installDir = parsed.installDir ?? defaultInstallDir(spec, workspaceRoot);
  if (parsed.command === "setup") {
    const binaryPath = ensureTool(spec, {
      installDir,
      workspaceRoot,
      prebakedRoot: parsed.prebakedRoot,
      appendPath: true,
    });
    process.stdout.write(`${binaryPath}\n`);
    return 0;
  }
  if (parsed.command === "verify") {
    const output = verifyToolBinary(
      spec,
      join(installDir, spec.binaryName),
      resolveHostRelease(spec).binarySha256,
    );
    process.stdout.write(`${output}\n`);
    return 0;
  }
  const binaryPath = ensureTool(spec, {
    installDir,
    workspaceRoot,
    prebakedRoot: parsed.prebakedRoot,
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: process.env.PATH
      ? `${dirname(binaryPath)}${delimiter}${process.env.PATH}`
      : dirname(binaryPath),
  };
  const run = spawnSync(binaryPath, [...parsed.execArgs], { stdio: "inherit", env });
  if (run.error) throw run.error;
  if (run.status !== null) return run.status;
  if (run.signal !== null) return 128 + (osConstants.signals[run.signal] ?? 1);
  return 1;
}
