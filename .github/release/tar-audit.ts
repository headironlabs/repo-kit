import path from "node:path";
import { gunzipSync } from "node:zlib";

export const MAX_TAR_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const TAR_BLOCK_BYTES = 512;
const TAR_PACKAGE_PREFIX = "package/";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const REQUIRED_STATIC_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.js",
  "dist/index.d.ts",
  "scripts/download-release.sh",
  "scripts/pnpm.sh",
] as const;

export interface TarPackageManifest {
  readonly name: string;
  readonly version: string;
  readonly repository?: unknown;
  readonly exports?: unknown;
  readonly bin?: unknown;
}

interface PaxHeaderData {
  readonly path?: string;
  readonly size?: number;
}

function decodeUtf8Strict(bytes: Buffer, label: string): string {
  try {
    return UTF8_DECODER.decode(bytes);
  } catch {
    throw new Error(`${label} contains invalid UTF-8 bytes`);
  }
}

function readTarString(block: Buffer, offset: number, length: number, label: string): string {
  const slice = block.subarray(offset, offset + length);
  const zeroIndex = slice.indexOf(0);
  const end = zeroIndex === -1 ? slice.length : zeroIndex;
  return decodeUtf8Strict(slice.subarray(0, end), `Tar header ${label}`);
}

function parseTarOctal(block: Buffer, offset: number, length: number, label: string): number {
  const raw = readTarString(block, offset, length, label).trim();
  if (!raw) throw new Error(`Tar header has empty ${label} field`);
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code < 0x30 || code > 0x37) {
      throw new Error(`Tar header has invalid octal ${label} field`);
    }
  }
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Tar header ${label} field is out of range`);
  }
  return value;
}

function verifyTarChecksum(block: Buffer): void {
  const expected = parseTarOctal(block, 148, 8, "checksum");
  let unsignedSum = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : block[index]!;
    unsignedSum += byte;
  }
  if (unsignedSum !== expected) {
    throw new Error("Tar header checksum mismatch");
  }
}

function isZeroBlock(block: Buffer): boolean {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

function parsePositiveDecimalBytes(bytes: Buffer, label: string): number {
  if (bytes.length === 0) throw new Error(`${label} is empty`);
  const first = bytes[0]!;
  if (first < 0x31 || first > 0x39) throw new Error(`${label} must be a positive ASCII integer`);
  let text = "";
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte < 0x30 || byte > 0x39) throw new Error(`${label} contains non-digit byte`);
    text += String.fromCharCode(byte);
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${label} is out of range`);
  return parsed;
}

function parsePaxRecords(payload: Buffer): PaxHeaderData {
  let offset = 0;
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  while (offset < payload.length) {
    const spaceIndex = payload.indexOf(0x20, offset);
    if (spaceIndex === -1) throw new Error("PAX extended header is missing length delimiter");
    const recordLength = parsePositiveDecimalBytes(
      payload.subarray(offset, spaceIndex),
      "PAX record length",
    );
    const recordEnd = offset + recordLength;
    if (recordEnd <= spaceIndex + 1 || recordEnd > payload.length) {
      throw new Error("PAX extended header record is truncated or invalid");
    }
    if (payload[recordEnd - 1] !== 0x0a) {
      throw new Error("PAX extended header record is missing trailing newline");
    }
    const record = payload.subarray(spaceIndex + 1, recordEnd - 1);
    const equalsIndex = record.indexOf(0x3d);
    if (equalsIndex <= 0) throw new Error("PAX extended header record is missing '='");
    const keyBytes = record.subarray(0, equalsIndex);
    const valueBytes = record.subarray(equalsIndex + 1);
    if (keyBytes.includes(0) || valueBytes.includes(0)) {
      throw new Error("PAX extended header contains null byte");
    }
    const key = decodeUtf8Strict(keyBytes, "PAX key");
    const value = decodeUtf8Strict(valueBytes, "PAX value");
    if (key === "linkpath" || key.startsWith("GNU.sparse.")) {
      throw new Error(`PAX extended header contains disallowed key "${key}"`);
    }
    if (key === "path") {
      if (paxPath !== undefined) throw new Error("PAX extended header contains duplicate path");
      paxPath = value;
    } else if (key === "size") {
      if (paxSize !== undefined) throw new Error("PAX extended header contains duplicate size");
      if (!/^(?:0|[1-9][0-9]*)$/.test(value)) {
        throw new Error("PAX extended header has invalid size value");
      }
      const parsedSize = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsedSize)) {
        throw new Error("PAX extended header size is out of range");
      }
      paxSize = parsedSize;
    }
    offset = recordEnd;
  }
  return {
    ...(paxPath !== undefined ? { path: paxPath } : {}),
    ...(paxSize !== undefined ? { size: paxSize } : {}),
  };
}

function parseGnuLongName(payload: Buffer): string {
  const withoutTrailingZero =
    payload.length > 0 && payload[payload.length - 1] === 0
      ? payload.subarray(0, payload.length - 1)
      : payload;
  if (withoutTrailingZero.includes(0)) {
    throw new Error("GNU long name entry contains embedded null byte");
  }
  const name = decodeUtf8Strict(withoutTrailingZero, "GNU long name");
  if (!name) throw new Error("GNU long name entry is empty");
  return name;
}

export function normalizePackageRelativePath(rawPath: string, stripPackagePrefix: boolean): string {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error(`Invalid package path "${rawPath}"`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Absolute package path is not allowed: "${rawPath}"`);
  }
  const trimmed = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
  if (!trimmed) throw new Error(`Empty package path "${rawPath}"`);
  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Unsafe package path segment in "${rawPath}"`);
  }
  if (!stripPackagePrefix) return segments.join("/");
  if (segments[0] !== TAR_PACKAGE_PREFIX.slice(0, -1) || segments.length < 2) {
    throw new Error(`Tar entry must reside under "${TAR_PACKAGE_PREFIX}": "${rawPath}"`);
  }
  return segments.slice(1).join("/");
}

function paddedTarPayloadLength(byteLength: number): number {
  const remainder = byteLength % TAR_BLOCK_BYTES;
  return remainder === 0 ? byteLength : byteLength + (TAR_BLOCK_BYTES - remainder);
}

function readTarPayload(tarBytes: Buffer, startOffset: number, size: number): Buffer {
  const padded = paddedTarPayloadLength(size);
  if (startOffset + padded > tarBytes.length) {
    throw new Error("Tar entry payload is truncated");
  }
  return tarBytes.subarray(startOffset, startOffset + size);
}

function validateDirectoryPath(rawPath: string): void {
  if (!rawPath || rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new Error(`Invalid tar directory path "${rawPath}"`);
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`Absolute tar directory path is not allowed: "${rawPath}"`);
  }
  const withoutDotSlash = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
  const withoutTrailingSlash = withoutDotSlash.endsWith("/")
    ? withoutDotSlash.slice(0, -1)
    : withoutDotSlash;
  if (!withoutTrailingSlash || withoutTrailingSlash === ".") return;
  const segments = withoutTrailingSlash.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Unsafe tar directory segment in "${rawPath}"`);
  }
  if (segments[0] !== "package") {
    throw new Error(`Tar directory must reside under "package/": "${rawPath}"`);
  }
}

function hasUstarMagic(header: Buffer): boolean {
  const magic = header.subarray(257, 263).toString("latin1");
  return magic === "ustar\0" || magic === "ustar ";
}

function verifyEndOfArchiveBlocks(tarBytes: Buffer, firstZeroOffset: number): void {
  const secondZeroOffset = firstZeroOffset + TAR_BLOCK_BYTES;
  if (
    secondZeroOffset + TAR_BLOCK_BYTES > tarBytes.length ||
    !isZeroBlock(tarBytes.subarray(secondZeroOffset, secondZeroOffset + TAR_BLOCK_BYTES))
  ) {
    throw new Error("Tar archive is missing required double zero-block trailer");
  }
  for (
    let tail = secondZeroOffset + TAR_BLOCK_BYTES;
    tail < tarBytes.length;
    tail += TAR_BLOCK_BYTES
  ) {
    if (!isZeroBlock(tarBytes.subarray(tail, tail + TAR_BLOCK_BYTES))) {
      throw new Error("Tar archive contains trailing data after end-of-archive blocks");
    }
  }
}

export function extractTarEntries(tarballBytes: Buffer): string[] {
  const tarBytes = gunzipSync(tarballBytes, { maxOutputLength: MAX_TAR_DECOMPRESSED_BYTES });
  if (tarBytes.length < TAR_BLOCK_BYTES * 2 || tarBytes.length % TAR_BLOCK_BYTES !== 0) {
    throw new Error("Decompressed tarball is empty or not block-aligned");
  }
  const entries: string[] = [];
  const seenLower = new Set<string>();
  let offset = 0;
  let pendingPax: PaxHeaderData | null = null;
  let pendingGnuLongName: string | null = null;

  while (offset < tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) {
      if (pendingPax !== null || pendingGnuLongName !== null) {
        throw new Error("Tar archive ended with dangling extended header");
      }
      verifyEndOfArchiveBlocks(tarBytes, offset);
      return entries;
    }
    verifyTarChecksum(header);
    const headerName = readTarString(header, 0, 100, "name");
    const headerPrefix = hasUstarMagic(header) ? readTarString(header, 345, 155, "prefix") : "";
    const headerSize = parseTarOctal(header, 124, 12, "size");
    const typeFlag = String.fromCharCode(header[156]!);
    const payloadOffset = offset + TAR_BLOCK_BYTES;

    if (typeFlag === "x") {
      if (pendingPax !== null || pendingGnuLongName !== null) {
        throw new Error("Unexpected consecutive or combined extended headers");
      }
      pendingPax = parsePaxRecords(readTarPayload(tarBytes, payloadOffset, headerSize));
      offset = payloadOffset + paddedTarPayloadLength(headerSize);
      continue;
    }
    if (typeFlag === "L") {
      if (pendingPax !== null || pendingGnuLongName !== null) {
        throw new Error("Unexpected consecutive or combined extended headers");
      }
      pendingGnuLongName = parseGnuLongName(readTarPayload(tarBytes, payloadOffset, headerSize));
      offset = payloadOffset + paddedTarPayloadLength(headerSize);
      continue;
    }
    if (pendingPax?.size !== undefined && headerSize !== 0 && headerSize !== pendingPax.size) {
      throw new Error("Tar header size conflicts with PAX size");
    }
    const effectiveSize = pendingPax?.size ?? headerSize;
    const rawPath =
      pendingPax?.path ??
      pendingGnuLongName ??
      (headerPrefix ? `${headerPrefix}/${headerName}` : headerName);
    pendingPax = null;
    pendingGnuLongName = null;

    if (typeFlag === "5") {
      if (effectiveSize !== 0) throw new Error("Tar directory entry must have zero size");
      validateDirectoryPath(rawPath);
      offset = payloadOffset;
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(`Tar archive contains disallowed entry type "${typeFlag}" for "${rawPath}"`);
    }
    readTarPayload(tarBytes, payloadOffset, effectiveSize);
    const normalized = normalizePackageRelativePath(rawPath, true);
    const lowerKey = normalized.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Tar archive contains duplicate entry "${normalized}"`);
    }
    seenLower.add(lowerKey);
    entries.push(normalized);
    offset = payloadOffset + paddedTarPayloadLength(effectiveSize);
  }
  throw new Error("Tar archive ended without required zero-block trailer");
}

function collectExportTargets(value: unknown, targets: Set<string>): void {
  if (typeof value === "string") {
    if (!value.includes("*")) targets.add(normalizePackageRelativePath(value, false));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, targets);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const entry of Object.values(value)) {
    collectExportTargets(entry, targets);
  }
}

export function collectRequiredPackagePaths(manifest: TarPackageManifest): string[] {
  const required = new Set<string>(REQUIRED_STATIC_FILES);
  if (manifest.exports !== undefined) collectExportTargets(manifest.exports, required);
  if (typeof manifest.bin === "string") {
    required.add(normalizePackageRelativePath(manifest.bin, false));
  } else if (manifest.bin !== null && typeof manifest.bin === "object") {
    for (const target of Object.values(manifest.bin)) {
      if (typeof target === "string") {
        required.add(normalizePackageRelativePath(target, false));
      }
    }
  }
  return [...required].sort();
}

export function isForbiddenPackagePath(normalizedPath: string): boolean {
  if (
    normalizedPath.startsWith("src/") ||
    normalizedPath.startsWith(".github/") ||
    normalizedPath.startsWith(".git/") ||
    normalizedPath.startsWith("node_modules/")
  ) {
    return true;
  }
  if (normalizedPath === "repo-kit.config.ts") return true;
  if (
    normalizedPath.endsWith(".test.js") ||
    normalizedPath.endsWith(".test.d.ts") ||
    normalizedPath.endsWith(".test.ts") ||
    normalizedPath.endsWith(".pem") ||
    normalizedPath.endsWith(".key")
  ) {
    return true;
  }
  const baseName = path.posix.basename(normalizedPath);
  return baseName.startsWith(".env") || baseName === ".npmrc";
}

export function auditPackageContents(
  packJsonPaths: readonly string[],
  tarballBytes: Buffer,
  manifest: TarPackageManifest,
): string[] {
  if (packJsonPaths.length === 0) throw new Error("npm pack reported zero files");
  const reportedSet = new Set<string>();
  for (const rawPath of packJsonPaths) {
    const normalized = normalizePackageRelativePath(rawPath, false);
    if (reportedSet.has(normalized)) {
      throw new Error(`npm pack JSON contains duplicate file "${normalized}"`);
    }
    if (isForbiddenPackagePath(normalized)) {
      throw new Error(`Forbidden file present in npm pack output: "${normalized}"`);
    }
    reportedSet.add(normalized);
  }
  const tarEntries = extractTarEntries(tarballBytes);
  const tarSet = new Set<string>();
  for (const entry of tarEntries) {
    if (isForbiddenPackagePath(entry)) {
      throw new Error(`Forbidden file present in tarball: "${entry}"`);
    }
    tarSet.add(entry);
  }
  if (tarSet.size !== reportedSet.size || [...tarSet].some((item) => !reportedSet.has(item))) {
    throw new Error("Tarball entries do not match npm pack JSON file list");
  }
  for (const requiredPath of collectRequiredPackagePaths(manifest)) {
    if (!tarSet.has(requiredPath)) {
      throw new Error(`Required release file missing from tarball: "${requiredPath}"`);
    }
  }
  return [...tarSet].sort();
}
