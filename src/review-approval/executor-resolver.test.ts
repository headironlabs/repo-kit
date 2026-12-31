import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecutorFreezeConfig } from "../config.ts";
import {
  collectRegularDirectoryFiles,
  extractBarePackageName,
  hasCanonicalRegularStat,
  isInsideCanonicalRoot,
  resolveAllLocalCandidates,
  toPosixRelative,
  verifyCanonicalFrozenDirectory,
  verifyCanonicalFrozenFile,
  verifyCanonicalRegularFile,
  verifyCanonicalRoot,
} from "./executor-resolver.ts";

const FREEZE_CONFIG: ExecutorFreezeConfig = {
  mode: "directory-lock",
  exactFiles: ["pnpm-lock.yaml"],
  prefixes: [".github/", "tools/"],
  allowedBareImports: ["yaml"],
  frozenPackageJsonScripts: ["check:preflight"],
};

function withTempRepository(callback: (canonicalRoot: string) => void): void {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "repo-kit-resolver-"));
  const canonicalRoot = realpathSync(temporaryDirectory);
  try {
    callback(canonicalRoot);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function writeTextFile(canonicalRoot: string, relativePath: string, content = ""): string {
  const fullPath = path.join(canonicalRoot, relativePath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  return fullPath;
}

describe("canonical root and entry verification", () => {
  it("accepts ..helpers inside root and rejects parent escapes", () => {
    withTempRepository((root) => {
      assert.equal(isInsideCanonicalRoot(root, root), true);
      assert.equal(isInsideCanonicalRoot(root, path.join(root, "..helpers", "check.ts")), true);
      assert.equal(isInsideCanonicalRoot(root, path.dirname(root)), false);
      assert.equal(isInsideCanonicalRoot(root, path.resolve(root, "../outside.ts")), false);
      assert.equal(toPosixRelative(root, path.join(root, "tools", "helper.ts")), "tools/helper.ts");
    });
  });

  it("verifies canonical roots, regular files, frozen files, and directories", () => {
    withTempRepository((root) => {
      const frozen = writeTextFile(root, "tools/run.ts", "export const value = 1;\n");
      const source = writeTextFile(root, "src/app.ts", "export const source = 2;\n");
      const rootLink = path.join(path.dirname(root), `link-${path.basename(root)}`);
      symlinkSync(root, rootLink);
      try {
        const problems: string[] = [];
        assert.equal(verifyCanonicalRoot(root, problems), true);
        assert.equal(verifyCanonicalRoot(frozen, problems), false);
        assert.equal(verifyCanonicalRoot(rootLink, problems), false);
        assert.equal(verifyCanonicalRoot(path.join(root, "missing"), problems), false);
        assert.equal(
          verifyCanonicalRegularFile(root, root, "src/app.ts", "check", problems),
          source,
        );
        assert.equal(
          verifyCanonicalFrozenFile(root, root, "tools/run.ts", "frozen", FREEZE_CONFIG, problems),
          frozen,
        );
        assert.equal(
          verifyCanonicalFrozenFile(root, root, "src/app.ts", "source", FREEZE_CONFIG, problems),
          null,
        );
        assert.equal(
          verifyCanonicalFrozenDirectory(root, root, "tools", "dir", problems),
          path.join(root, "tools"),
        );
        assert.equal(
          verifyCanonicalFrozenDirectory(root, root, "tools/run.ts", "file-as-dir", problems),
          null,
        );
        assert.ok(problems.some((item) => item.includes("non-frozen file")));
        assert.equal(hasCanonicalRegularStat(root, root, "file").ok, false);
        assert.equal(
          hasCanonicalRegularStat(root, path.join(root, "tools/missing.ts"), "file").ok,
          false,
        );
      } finally {
        rmSync(rootLink, { force: true });
      }
    });
  });
});

describe("symlinks and deterministic directory traversal", () => {
  it("rejects dangling and parent symlinks and non-regular FIFO entries", () => {
    withTempRepository((root) => {
      writeTextFile(root, "tools/z-last.ts", "export const last = 1;\n");
      writeTextFile(root, "tools/real/a-first.ts", "export const first = 2;\n");
      const toolsDir = path.join(root, "tools");
      symlinkSync(path.join(toolsDir, "missing.ts"), path.join(toolsDir, "dangling.ts"));
      symlinkSync(path.join(toolsDir, "real"), path.join(toolsDir, "parent-link"));
      const fifoPath = path.join(toolsDir, "pipe-entry");
      const createdFifo = spawnSync("mkfifo", [fifoPath]).status === 0;

      const problems: string[] = [];
      const files = collectRegularDirectoryFiles(root, toolsDir, problems).map((entry) =>
        toPosixRelative(root, entry),
      );
      assert.deepEqual(files, ["tools/real/a-first.ts", "tools/z-last.ts"]);
      assert.ok(problems.some((item) => item.includes('symlink: "tools/dangling.ts"')));
      assert.ok(problems.some((item) => item.includes('symlink: "tools/parent-link"')));
      if (createdFifo) {
        assert.ok(problems.some((item) => item.includes('non-regular entry: "tools/pipe-entry"')));
      }
      assert.deepEqual(
        hasCanonicalRegularStat(root, path.join(toolsDir, "parent-link/a-first.ts"), "file"),
        { ok: false, reason: "traverses a symbolic link" },
      );
      const hardlinkSource = writeTextFile(root, "tools/original.ts", "export const item = 3;\n");
      const hardlinkCopy = path.join(toolsDir, "hardlink.ts");
      linkSync(hardlinkSource, hardlinkCopy);
      assert.deepEqual(hasCanonicalRegularStat(root, hardlinkSource, "file"), {
        ok: false,
        reason: "hardlinked file",
      });
      assert.deepEqual(hasCanonicalRegularStat(root, hardlinkCopy, "file"), {
        ok: false,
        reason: "hardlinked file",
      });
      rmSync(hardlinkCopy);
      const missingProblems: string[] = [];
      assert.deepEqual(
        collectRegularDirectoryFiles(root, path.join(toolsDir, "absent"), missingProblems),
        [],
      );
      assert.ok(missingProblems[0]?.includes("cannot be read"));
    });
  });

  it("extracts valid bare and scoped package names only", () => {
    assert.equal(extractBarePackageName("yaml"), "yaml");
    assert.equal(extractBarePackageName("yaml/parse"), "yaml");
    assert.equal(extractBarePackageName("@scope/name/subpath"), "@scope/name");
    for (const invalid of ["@scope", "node:fs", "/abs/path", "yaml/../other", "yaml?query=1"]) {
      assert.equal(extractBarePackageName(invalid), null);
    }
  });
});

describe("local specifier and extension probing", () => {
  it("rewrites JS extensions and probes index.json, index.node, and directory-only imports", () => {
    withTempRepository((root) => {
      const entry = writeTextFile(root, "tools/entry.ts");
      writeTextFile(root, "tools/view.tsx", "export const view = 1;\n");
      writeTextFile(root, "tools/types.d.ts", "export type Identifier = string;\n");
      writeTextFile(root, "tools/module-file.mts", "export const item = 1;\n");
      writeTextFile(root, "tools/common-file.cts", "module.exports = 1;\n");
      writeTextFile(root, "tools/json-dir/index.json", '{"ok":true}\n');
      writeTextFile(root, "tools/node-dir/index.node", "binary");
      writeTextFile(root, "tools/script-only.ts", "export const scriptOnly = 1;\n");
      writeTextFile(root, "tools/script-types.d.ts", "export type ScriptType = string;\n");
      writeTextFile(root, "tools/target-dir.ts", "export const shadowed = 1;\n");
      mkdirSync(path.join(root, "tools/target-dir/nested"), { recursive: true });
      symlinkSync(path.join(root, "tools/json-dir"), path.join(root, "tools/link-dir"));

      const problems: string[] = [];
      const resolve = (specifier: string) =>
        resolveAllLocalCandidates(
          root,
          entry,
          "tools/entry.ts",
          specifier,
          FREEZE_CONFIG,
          problems,
        ).existing.map((candidate) => toPosixRelative(root, candidate));

      assert.deepEqual(resolve("./view.js"), ["tools/view.tsx"]);
      assert.deepEqual(resolve("./script-only.jsx"), ["tools/script-only.ts"]);
      assert.deepEqual(resolve("./script-types.jsx"), ["tools/script-types.d.ts"]);
      assert.deepEqual(resolve("./types.js"), ["tools/types.d.ts"]);
      assert.deepEqual(resolve("./module-file.mjs"), ["tools/module-file.mts"]);
      assert.deepEqual(resolve("./common-file.cjs"), ["tools/common-file.cts"]);
      assert.deepEqual(resolve("./json-dir"), ["tools/json-dir/index.json"]);
      assert.deepEqual(resolve("./node-dir"), ["tools/node-dir/index.node"]);
      assert.deepEqual(resolve("./target-dir/"), []);
      assert.deepEqual(resolve("./target-dir/."), []);
      assert.deepEqual(resolve("./target-dir/nested/.."), []);
      assert.deepEqual(resolve("."), []);
      assert.deepEqual(resolve(".."), []);
      assert.ok(resolve("./link-dir/").includes("tools/link-dir"));
      assert.deepEqual(problems, []);
    });
  });

  it("maps .ts/.mts/.cts specifiers to declarations only when imported from declaration files", () => {
    withTempRepository((root) => {
      const declarationEntry = writeTextFile(root, "tools/bundle.d.ts");
      const runtimeEntry = writeTextFile(root, "tools/bundle.ts");
      writeTextFile(root, "tools/catalog.d.ts", "export interface Entry { name: string; }\n");
      writeTextFile(root, "tools/module-entry.d.mts", "export type Item = string;\n");
      writeTextFile(root, "tools/common-entry.d.cts", "export type Value = number;\n");

      const problems: string[] = [];
      const fromDeclaration = (specifier: string) =>
        resolveAllLocalCandidates(
          root,
          declarationEntry,
          "tools/bundle.d.ts",
          specifier,
          FREEZE_CONFIG,
          problems,
        ).existing.map((candidate) => toPosixRelative(root, candidate));
      const fromRuntime = (specifier: string) =>
        resolveAllLocalCandidates(
          root,
          runtimeEntry,
          "tools/bundle.ts",
          specifier,
          FREEZE_CONFIG,
          problems,
        ).existing.map((candidate) => toPosixRelative(root, candidate));

      assert.deepEqual(fromDeclaration("./catalog.ts"), ["tools/catalog.d.ts"]);
      assert.deepEqual(fromDeclaration("./module-entry.mts"), ["tools/module-entry.d.mts"]);
      assert.deepEqual(fromDeclaration("./common-entry.cts"), ["tools/common-entry.d.cts"]);
      assert.deepEqual(fromDeclaration("./missing.ts"), []);
      assert.deepEqual(fromRuntime("./catalog.ts"), []);
      assert.deepEqual(problems, []);
    });
  });
});

describe("strict directory package.json resolution", () => {
  it("resolves main, module, types, and typings while ignoring subpath exports", () => {
    withTempRepository((root) => {
      const entry = writeTextFile(root, "tools/entry.cjs");
      writeTextFile(root, "tools/helper/main-entry.cjs", "module.exports = 1;\n");
      writeTextFile(root, "tools/helper/module-entry.mjs", "export const value = 1;\n");
      writeTextFile(root, "tools/helper/types-entry.d.ts", "export type First = 1;\n");
      writeTextFile(root, "tools/helper/typings-entry.d.ts", "export type Second = 2;\n");
      writeTextFile(
        root,
        "tools/helper/package.json",
        JSON.stringify({
          main: "main-entry",
          module: "module-entry.mjs",
          types: "types-entry.d.ts",
          typings: "typings-entry.d.ts",
          exports: { "./*": "./*.cjs" },
        }),
      );
      const problems: string[] = [];
      const result = resolveAllLocalCandidates(
        root,
        entry,
        "tools/entry.cjs",
        "./helper/",
        FREEZE_CONFIG,
        problems,
      );
      assert.deepEqual(problems, []);
      assert.equal(result.unresolvedPackageMain, false);
      const found = result.existing.map((candidate) => toPosixRelative(root, candidate));
      for (const expected of [
        "tools/helper/package.json",
        "tools/helper/main-entry.cjs",
        "tools/helper/module-entry.mjs",
        "tools/helper/types-entry.d.ts",
        "tools/helper/typings-entry.d.ts",
      ]) {
        assert.ok(found.includes(expected));
      }
    });
  });

  it("rejects duplicate keys, dormant non-frozen targets, escapes, and non-regular manifests", () => {
    withTempRepository((root) => {
      const entry = writeTextFile(root, "tools/entry.cjs");
      writeTextFile(root, "tools/duplicate/package.json", '{"main":"a.js","main":"b.js"}');
      writeTextFile(root, "tools/dormant/package.json", '{"main":"../../src/missing.cjs"}');
      writeTextFile(root, "tools/escape/package.json", '{"main":"../../../outside.cjs"}');
      writeTextFile(root, "tools/invalid-field/package.json", '{"module":42}');
      const frozenManifest = writeTextFile(
        root,
        "tools/missing-frozen/package.json",
        '{"main":"missing.cjs"}',
      );
      mkdirSync(path.join(root, "tools/symlink-manifest"), { recursive: true });
      symlinkSync(frozenManifest, path.join(root, "tools/symlink-manifest/package.json"));
      mkdirSync(path.join(root, "tools/directory-manifest/package.json"), { recursive: true });

      const problems: string[] = [];
      const run = (specifier: string) =>
        resolveAllLocalCandidates(
          root,
          entry,
          "tools/entry.cjs",
          specifier,
          FREEZE_CONFIG,
          problems,
        );

      for (const name of ["duplicate", "dormant", "escape", "invalid-field"]) {
        assert.equal(run(`./${name}`).unresolvedPackageMain, false);
      }
      assert.equal(run("./missing-frozen").unresolvedPackageMain, true);
      for (const name of ["symlink-manifest", "directory-manifest"]) {
        const result = run(`./${name}`);
        assert.equal(result.unresolvedPackageMain, false);
        assert.ok(result.existing.some((item) => item.endsWith(`${name}/package.json`)));
      }
      assert.ok(problems.some((item) => item.includes('duplicate JSON key "main"')));
      assert.ok(problems.some((item) => item.includes('non-frozen path "src/missing.cjs"')));
      assert.ok(problems.some((item) => item.includes("escapes repository root")));
      assert.ok(problems.some((item) => item.includes('invalid "module" entrypoint')));
    });
  });

  it("reports absent shadow candidates, exactMatch, and absent substitution shadows", () => {
    withTempRepository((root) => {
      const entry = writeTextFile(root, "tools/entry.cjs");
      const declEntry = writeTextFile(root, "tools/types.d.ts");
      writeTextFile(root, "tools/helper/index.cjs", "module.exports = 1;\n");
      writeTextFile(root, "tools/exact.ts", "export const exact = 1;\n");
      writeTextFile(root, "tools/existing.js", "export const existing = 1;\n");

      const problems: string[] = [];
      const nonExact = resolveAllLocalCandidates(
        root,
        entry,
        "tools/entry.cjs",
        "./helper",
        FREEZE_CONFIG,
        problems,
      );
      assert.deepEqual(problems, []);
      assert.equal(nonExact.exactMatch, false);
      const absentRel = nonExact.absent.map((item) => toPosixRelative(root, item));
      assert.ok(absentRel.includes("tools/helper.js"));
      assert.ok(absentRel.includes("tools/helper.cjs"));
      assert.ok(absentRel.includes("tools/helper/package.json"));

      const exact = resolveAllLocalCandidates(
        root,
        entry,
        "tools/entry.cjs",
        "./exact.ts",
        FREEZE_CONFIG,
        problems,
      );
      assert.equal(exact.exactMatch, true);
      assert.deepEqual(exact.absentSubstitutionShadows, []);

      const existingJs = resolveAllLocalCandidates(
        root,
        entry,
        "tools/entry.cjs",
        "./existing.js",
        FREEZE_CONFIG,
        problems,
      );
      assert.equal(existingJs.exactMatch, true);
      assert.deepEqual(
        existingJs.absentSubstitutionShadows.map((item) => toPosixRelative(root, item)).sort(),
        ["tools/existing.d.ts", "tools/existing.ts", "tools/existing.tsx"],
      );

      const decl = resolveAllLocalCandidates(
        root,
        declEntry,
        "tools/types.d.ts",
        "./exact.ts",
        FREEZE_CONFIG,
        problems,
      );
      assert.equal(decl.exactMatch, true);
      assert.deepEqual(
        decl.absentSubstitutionShadows.map((item) => toPosixRelative(root, item)),
        ["tools/exact.d.ts"],
      );

      writeTextFile(root, "tools/exact.d.ts", "export const exact: number;\n");
      const declExact = resolveAllLocalCandidates(
        root,
        declEntry,
        "tools/types.d.ts",
        "./exact.d.ts",
        FREEZE_CONFIG,
        problems,
      );
      assert.equal(declExact.exactMatch, true);
      assert.deepEqual(declExact.absentSubstitutionShadows, []);
    });
  });
});
