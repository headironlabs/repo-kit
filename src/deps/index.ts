export {
  TOOLS_CACHE_ROOT_ENV,
  resolveMainWorktreeToolsRoot,
  resolveToolsCacheRoot,
  tryCopyVerifiedMainWorktreeBinary,
  type ResolveToolsCacheRootOptions,
} from "./cache-root.ts";
export {
  MANAGED_TOOLS,
  resolveHostRelease,
  resolveToolSpec,
  type HostTarget,
  type ManagedToolName,
  type ManagedToolSpec,
  type ReleaseSpec,
} from "./catalog.ts";
export { assertRegularDirectory, pathEntryExists, withInstallLock } from "./install-lock.ts";
export {
  appendGithubPath,
  assertExistingAncestorDirectories,
  assertOutsideForbiddenDirs,
  assertRegularNonSymlinkFile,
  defaultInstallDir,
  defaultWorkspaceRoot,
  ensureRegularDirectoryTree,
  ensureTool,
  findExtractedBinary,
  installFromArchive,
  packageRoot,
  parseCliArgs,
  runManagedToolCli,
  selectUniqueTarBinaryEntry,
  tryCopyVerifiedPrebakedBinary,
  verifyFileSha256,
  verifyToolBinary,
  type CliCommand,
  type ParsedCliArgs,
} from "./managed-binary.ts";
