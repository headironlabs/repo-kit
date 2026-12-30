import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  auditPackageContents,
  collectRequiredPackagePaths,
  extractTarEntries,
  isForbiddenPackagePath,
  normalizePackageRelativePath,
  type TarPackageManifest,
} from "./tar-audit.ts";

interface TarEntrySpec {
  readonly name: string;
  readonly prefix?: string;
  readonly typeFlag?: string;
  readonly content?: Buffer;
  readonly overrideSize?: number;
  readonly corruptChecksum?: boolean;
  readonly magic?: string;
  readonly trailingZeroBlocks?: number;
}

function buildTarHeader(spec: TarEntrySpec): Buffer {
  const header = Buffer.alloc(512);
  const content = spec.content ?? Buffer.alloc(0);
  const size = spec.overrideSize ?? content.length;
  header.write(spec.name, 0, Math.min(100, Buffer.byteLength(spec.name)), "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = (spec.typeFlag ?? "0").charCodeAt(0);
  header.write(spec.magic ?? "ustar\0", 257, 6, "latin1");
  header.write("00", 263, 2, "ascii");
  if (spec.prefix) {
    header.write(spec.prefix, 345, Math.min(155, Buffer.byteLength(spec.prefix)), "utf8");
  }
  let checksum = 0;
  for (let index = 0; index < 512; index += 1) checksum += header[index]!;
  if (spec.corruptChecksum) checksum += 1;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function padBlock(content: Buffer): Buffer {
  const remainder = content.length % 512;
  return remainder === 0 ? content : Buffer.concat([content, Buffer.alloc(512 - remainder)]);
}

function buildTarball(
  entries: readonly TarEntrySpec[],
  options?: { readonly trailingBytes?: Buffer; readonly zeroBlocks?: number },
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(buildTarHeader(entry));
    if (entry.content && entry.content.length > 0) chunks.push(padBlock(entry.content));
  }
  chunks.push(Buffer.alloc((options?.zeroBlocks ?? 2) * 512));
  if (options?.trailingBytes) chunks.push(options.trailingBytes);
  return gzipSync(Buffer.concat(chunks));
}

function buildPaxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  let length = body.length + String(body.length).length;
  while (String(length).length + body.length !== length) {
    length = String(length).length + body.length;
  }
  return Buffer.concat([Buffer.from(String(length), "ascii"), body]);
}

const SAMPLE_MANIFEST: TarPackageManifest = {
  name: "@acme/ledger",
  version: "1.2.3",
  exports: {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    "./helper": { types: "./dist/helper.d.ts", import: "./dist/helper.js" },
  },
  bin: {
    "ledger-cli": "./dist/cli.js",
  },
};

const REQUIRED_PATHS = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/helper.js",
  "dist/helper.d.ts",
  "dist/cli.js",
  "scripts/download-release.sh",
  "scripts/pnpm.sh",
];

describe("tar-audit valid archives and export discovery", () => {
  it("audits valid tarball with ustar prefix, PAX path, and GNU long name", () => {
    const paxPath = "package/dist/nested/helper-long-pax-entry.js";
    const gnuPath = "package/dist/nested/helper-long-gnu-entry.js";
    const tarball = buildTarball([
      ...REQUIRED_PATHS.map((entry) => ({
        name: entry,
        prefix: "package",
        content: Buffer.from("ok", "utf8"),
      })),
      { name: "./package/dist/", typeFlag: "5" },
      { name: "PaxHeader/item", typeFlag: "x", content: buildPaxRecord("path", paxPath) },
      { name: "truncated", content: Buffer.from("pax", "utf8") },
      { name: "././@LongLink", typeFlag: "L", content: Buffer.from(`${gnuPath}\0`, "utf8") },
      { name: "truncated", content: Buffer.from("gnu", "utf8") },
    ]);
    const expected = [
      ...REQUIRED_PATHS,
      "dist/nested/helper-long-pax-entry.js",
      "dist/nested/helper-long-gnu-entry.js",
    ].sort();
    assert.deepEqual(auditPackageContents(expected, tarball, SAMPLE_MANIFEST), expected);
  });

  it("supports PAX size override when header size is zero", () => {
    const payload = Buffer.from("hello-pax-size", "utf8");
    const pax = Buffer.concat([
      buildPaxRecord("path", "package/dist/index.js"),
      buildPaxRecord("size", String(payload.length)),
    ]);
    const tarball = buildTarball([
      { name: "PaxHeader/item", typeFlag: "x", content: pax },
      { name: "ignored", content: payload, overrideSize: 0 },
    ]);
    assert.deepEqual(extractTarEntries(tarball), ["dist/index.js"]);
  });

  it("collects string subpath, condition, and array export targets", () => {
    const required = collectRequiredPackagePaths({
      name: "@acme/ledger",
      version: "1.0.0",
      exports: {
        "./sub": "./dist/sub.js",
        "./cond": { default: "./dist/def.js" },
        "./arr": ["./dist/arr.js", null],
        "./wild/*": "./dist/*.js",
      },
    });
    assert.ok(required.includes("dist/sub.js"));
    assert.ok(required.includes("dist/def.js"));
    assert.ok(required.includes("dist/arr.js"));
  });
});

describe("tar-audit rejection rules", () => {
  it("rejects disallowed entry types, checksum mismatch, truncation, and trailers", () => {
    for (const typeFlag of ["1", "2", "3", "4", "6", "g"]) {
      const tarball = buildTarball([{ name: "package/evil", typeFlag }]);
      assert.throws(() => extractTarEntries(tarball), /disallowed entry type/);
    }
    const badChecksum = buildTarball([{ name: "package/a.js", corruptChecksum: true }]);
    assert.throws(() => extractTarEntries(badChecksum), /checksum mismatch/);

    const truncated = gzipSync(
      Buffer.concat([
        buildTarHeader({ name: "package/a.js", overrideSize: 1024 }),
        Buffer.alloc(512),
      ]),
    );
    assert.throws(() => extractTarEntries(truncated), /truncated/);

    const trailing = buildTarball([{ name: "package/a.js", content: Buffer.from("ok", "utf8") }], {
      trailingBytes: Buffer.concat([Buffer.from("garbage"), Buffer.alloc(505)]),
    });
    assert.throws(() => extractTarEntries(trailing), /trailing data/);

    const singleZero = buildTarball(
      [{ name: "package/a.js", content: Buffer.from("ok", "utf8") }],
      {
        zeroBlocks: 1,
      },
    );
    assert.throws(() => extractTarEntries(singleZero), /double zero-block/);
  });

  it("rejects invalid PAX, combined headers, bad UTF-8, and root directory", () => {
    const highBitPax = buildTarball([
      {
        name: "PaxHeader/a",
        typeFlag: "x",
        content: Buffer.from([0xb2, 0xb1, 0x20, 0x70, 0x3d, 0x61, 0x0a]),
      },
      { name: "package/a.js" },
    ]);
    assert.throws(() => extractTarEntries(highBitPax), /non-digit|positive ASCII/);

    const duplicatePaxPath = buildTarball([
      {
        name: "PaxHeader/a",
        typeFlag: "x",
        content: Buffer.concat([
          buildPaxRecord("path", "package/a.js"),
          buildPaxRecord("path", "package/b.js"),
        ]),
      },
      { name: "ignored" },
    ]);
    assert.throws(() => extractTarEntries(duplicatePaxPath), /duplicate path/);

    const disallowedPaxKey = buildTarball([
      { name: "PaxHeader/a", typeFlag: "x", content: buildPaxRecord("linkpath", "/etc/passwd") },
      { name: "package/a.js" },
    ]);
    assert.throws(() => extractTarEntries(disallowedPaxKey), /disallowed key/);

    const combinedHeaders = buildTarball([
      { name: "PaxHeader/a", typeFlag: "x", content: buildPaxRecord("mtime", "1") },
      { name: "././@LongLink", typeFlag: "L", content: Buffer.from("package/gnu.js\0", "utf8") },
      { name: "ignored" },
    ]);
    assert.throws(() => extractTarEntries(combinedHeaders), /combined extended headers/);

    const conflictingSize = buildTarball([
      { name: "PaxHeader/a", typeFlag: "x", content: buildPaxRecord("size", "4") },
      { name: "package/a.js", content: Buffer.from("12345678", "utf8") },
    ]);
    assert.throws(() => extractTarEntries(conflictingSize), /conflicts with PAX size/);

    const invalidUtf8 = buildTarball([
      { name: "././@LongLink", typeFlag: "L", content: Buffer.from([0xff, 0x00]) },
      { name: "ignored" },
    ]);
    assert.throws(() => extractTarEntries(invalidUtf8), /invalid UTF-8/);

    const rootDir = buildTarball([{ name: "/", typeFlag: "5" }]);
    assert.throws(() => extractTarEntries(rootDir), /Absolute tar directory/);
  });
});

describe("tar-audit path and content guards", () => {
  it("rejects traversal, case-colliding duplicates, dangling headers, and forbidden files", () => {
    for (const badPath of [
      "package/../escape.js",
      "/etc/passwd",
      "package\\win.js",
      "other/a.js",
    ]) {
      assert.throws(() => normalizePackageRelativePath(badPath, true));
    }
    const duplicate = buildTarball([
      { name: "package/a.js", content: Buffer.from("1", "utf8") },
      { name: "package/A.js", content: Buffer.from("2", "utf8") },
    ]);
    assert.throws(() => extractTarEntries(duplicate), /duplicate entry/);

    const dangling = buildTarball([
      { name: "PaxHeader/only", typeFlag: "x", content: buildPaxRecord("path", "package/a.js") },
    ]);
    assert.throws(() => extractTarEntries(dangling), /dangling extended header/);

    for (const forbidden of [
      "src/index.ts",
      ".github/workflows/release.yml",
      "repo-kit.config.ts",
      "dist/index.test.js",
      "dist/index.test.d.ts",
      "src/x.test.ts",
      ".env",
      "dist/.env.local",
      ".npmrc",
      "keys/server.pem",
      "keys/private.key",
      ".git/config",
      "node_modules/pkg/index.js",
    ]) {
      assert.equal(isForbiddenPackagePath(forbidden), true, forbidden);
    }

    const withForbidden = buildTarball(
      [...REQUIRED_PATHS, "dist/index.test.js"].map((name) => ({
        name,
        prefix: "package",
        content: Buffer.from("ok", "utf8"),
      })),
    );
    assert.throws(
      () =>
        auditPackageContents(
          [...REQUIRED_PATHS, "dist/index.test.js"],
          withForbidden,
          SAMPLE_MANIFEST,
        ),
      /Forbidden file/,
    );

    const missingBin = REQUIRED_PATHS.filter((entry) => entry !== "dist/cli.js");
    const missingBinTar = buildTarball(
      missingBin.map((name) => ({ name, prefix: "package", content: Buffer.from("ok", "utf8") })),
    );
    assert.throws(
      () => auditPackageContents(missingBin, missingBinTar, SAMPLE_MANIFEST),
      /Required release file missing.*dist\/cli\.js/,
    );

    const fullTar = buildTarball(
      REQUIRED_PATHS.map((name) => ({
        name,
        prefix: "package",
        content: Buffer.from("ok", "utf8"),
      })),
    );
    assert.throws(
      () => auditPackageContents([...REQUIRED_PATHS, "extra.js"], fullTar, SAMPLE_MANIFEST),
      /do not match npm pack JSON/,
    );
  });
});
