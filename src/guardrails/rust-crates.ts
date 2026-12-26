import { posix } from "node:path";
import type { GuardrailRustConfig } from "../config.ts";
import {
  compareViolations,
  expandRustUsePaths,
  lineNumberAt,
  stripRustCommentsAndStrings,
  type GuardrailViolation,
  type TrackedTextFile,
} from "./scanners.ts";

export const FORBIDDEN_IO_CRATES: ReadonlySet<string> = new Set([
  "actix-web",
  "async-std",
  "axum",
  "chrono",
  "deadpool-postgres",
  "diesel",
  "getrandom",
  "h2",
  "hyper",
  "hyper-rustls",
  "hyper-util",
  "isahc",
  "mio",
  "postgres",
  "postgres-types",
  "rand",
  "redis",
  "refinery",
  "reqwest",
  "rocket",
  "rusqlite",
  "rustix",
  "rustls",
  "sd-notify",
  "smol",
  "socket2",
  "sqlx",
  "surf",
  "time",
  "tokio",
  "tokio-postgres",
  "tokio-postgres-rustls",
  "tokio-rustls",
  "tokio-stream",
  "tokio-util",
  "tonic",
  "tower",
  "tower-http",
  "ureq",
  "uuid",
  "warp",
]);

const FORBIDDEN_LEAF_REFERENCES: readonly RegExp[] = [
  /\b(?:std|core)::fs\b/,
  /\b(?:std|core)::net\b/,
  /\b(?:std|core)::process\b/,
  /\b(?:std|core)::env\b/,
  /\b(?:std|core)::thread\b/,
  /\b(?:std::)?io::(?:stdin|stdout|stderr)\b/,
  /\b(?:print|println|eprint|eprintln|dbg)\s*!/,
  /\bSystemTime::now\b/,
  /\bInstant::now\b/,
];

const FORBIDDEN_LEAF_USE_PATTERNS: readonly RegExp[] = [
  /^(?:std|core)::(?:fs|net|process|env|thread)(?:::|$)/,
  /^std::io::(?:stdin|stdout|stderr)(?:::|$)/,
  /^std::time::(?:SystemTime|Instant)(?:::|$)/,
];

function stripTomlComment(rawLine: string): string {
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < rawLine.length; index += 1) {
    const ch = rawLine[index]!;
    if (ch === "\\" && quote === '"') {
      index += 1;
      continue;
    }
    if (quote === null && (ch === '"' || ch === "'")) quote = ch;
    else if (ch === quote) quote = null;
    else if (ch === "#" && quote === null) return rawLine.slice(0, index).trim();
  }
  return rawLine.trim();
}

function matchTomlKeyString(line: string, key: string): string | null {
  const match = new RegExp(`(?:^|[,{\\s])${key}\\s*=\\s*(?:"([^"]+)"|'([^']+)')`).exec(line);
  return match?.[1] ?? match?.[2] ?? null;
}

function classifyDepSection(
  section: string,
  workspaceMode: boolean,
): { readonly isRuntime: boolean; readonly subdepAlias: string | null } {
  let tail = section;
  if (workspaceMode) {
    if (section === "workspace.dependencies") return { isRuntime: true, subdepAlias: null };
    if (section.startsWith("workspace.dependencies.")) {
      const alias = section.slice("workspace.dependencies.".length);
      return /^[A-Za-z0-9_-]+$/.test(alias)
        ? { isRuntime: true, subdepAlias: alias }
        : { isRuntime: false, subdepAlias: null };
    }
    return { isRuntime: false, subdepAlias: null };
  }
  if (section.startsWith("target.")) {
    const idx = Math.max(
      section.lastIndexOf(".dependencies"),
      section.lastIndexOf(".build-dependencies"),
    );
    if (idx === -1) return { isRuntime: false, subdepAlias: null };
    tail = section.slice(idx + 1);
  }
  if (tail === "dependencies" || tail === "build-dependencies") {
    return { isRuntime: true, subdepAlias: null };
  }
  for (const prefix of ["dependencies.", "build-dependencies."] as const) {
    if (tail.startsWith(prefix)) {
      const alias = tail.slice(prefix.length);
      if (/^[A-Za-z0-9_-]+$/.test(alias)) return { isRuntime: true, subdepAlias: alias };
    }
  }
  return { isRuntime: false, subdepAlias: null };
}

function parseDepTable(
  toml: string,
  workspaceMode: boolean,
  workspaceAliases?: ReadonlyMap<string, string>,
): { readonly name: string | null; readonly aliasMap: Map<string, string> } {
  let section = "";
  let name: string | null = null;
  let activeSubdepAlias: string | null = null;
  let isRuntime = false;
  const resolved = new Map<string, string>();
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine);
    if (!line) continue;
    if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
      section = line.slice(1, -1).trim();
      const classified = classifyDepSection(section, workspaceMode);
      isRuntime = classified.isRuntime;
      activeSubdepAlias = classified.subdepAlias;
      if (activeSubdepAlias && !resolved.has(activeSubdepAlias)) {
        resolved.set(
          activeSubdepAlias,
          workspaceAliases?.get(activeSubdepAlias) ?? activeSubdepAlias,
        );
      }
      continue;
    }
    if (!workspaceMode && section === "package" && name === null) {
      name = matchTomlKeyString(line, "name");
      continue;
    }
    if (activeSubdepAlias) {
      const pkg = matchTomlKeyString(line, "package");
      if (pkg) resolved.set(activeSubdepAlias, pkg);
      else if (/^workspace\s*=\s*true\b/.test(line) && workspaceAliases?.has(activeSubdepAlias)) {
        resolved.set(activeSubdepAlias, workspaceAliases.get(activeSubdepAlias)!);
      }
      continue;
    }
    if (!isRuntime) continue;
    const dottedPkg = /^([A-Za-z0-9_-]+)\.package\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(line);
    if (dottedPkg?.[1] && (dottedPkg[2] || dottedPkg[3])) {
      resolved.set(dottedPkg[1], (dottedPkg[2] ?? dottedPkg[3])!);
      continue;
    }
    const keyMatch = /^([A-Za-z0-9_-]+)(?:\.workspace)?\s*=/.exec(line);
    if (!keyMatch?.[1]) continue;
    const alias = keyMatch[1];
    const inlinePkg = matchTomlKeyString(line, "package");
    const isWorkspaceRef =
      /\.workspace\s*=\s*true\b/.test(line) || /\bworkspace\s*=\s*true\b/.test(line);
    const fallback = isWorkspaceRef ? (workspaceAliases?.get(alias) ?? alias) : alias;
    resolved.set(alias, inlinePkg ?? resolved.get(alias) ?? fallback);
  }
  return { name, aliasMap: resolved };
}

export function parseWorkspaceDependencies(toml: string): Map<string, string> {
  return parseDepTable(toml, true).aliasMap;
}

export function parseCargoPackageAndDeps(
  toml: string,
  workspaceAliases?: ReadonlyMap<string, string>,
): { readonly name: string | null; readonly dependencies: string[] } {
  const parsed = parseDepTable(toml, false, workspaceAliases);
  return { name: parsed.name, dependencies: [...new Set(parsed.aliasMap.values())] };
}

export function parseCargoLockPackages(lockContent: string): string[] {
  const packages: string[] = [];
  let inPackage = false;
  for (const rawLine of lockContent.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine);
    if (!line) continue;
    if (line === "[[package]]") {
      inPackage = true;
      continue;
    }
    if (line.startsWith("[")) {
      inPackage = false;
      continue;
    }
    if (inPackage) {
      const pkgName = matchTomlKeyString(line, "name");
      if (pkgName) {
        packages.push(pkgName);
        inPackage = false;
      }
    }
  }
  return packages;
}

function collectStdCrateAliases(stripped: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const match of stripped.matchAll(
    /\b(?:use|extern\s+crate)\s+(?:::)?(std|core)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/g,
  )) {
    aliases.set(match[2]!, match[1]!);
  }
  return aliases;
}

function findImportLine(stripped: string, usePath: string): number {
  const leaf = usePath.split("::").at(-1) ?? usePath;
  let cursor = 0;
  while (cursor < stripped.length) {
    const useIndex = stripped.indexOf("use", cursor);
    if (useIndex === -1) break;
    const prev = stripped[useIndex - 1];
    if (prev !== undefined && /[A-Za-z0-9_:]/.test(prev)) {
      cursor = useIndex + 3;
      continue;
    }
    const semiIndex = stripped.indexOf(";", useIndex + 3);
    if (semiIndex === -1) break;
    const stmt = stripped.slice(useIndex + 3, semiIndex);
    const leafIdx = stmt.indexOf(leaf);
    if (leafIdx !== -1) {
      return lineNumberAt(stripped, useIndex + 3 + leafIdx);
    }
    cursor = semiIndex + 1;
  }
  return 1;
}

function checkZeroIoLeafSources(
  files: readonly TrackedTextFile[],
  manifestPath: string,
  violations: GuardrailViolation[],
): void {
  const srcPrefix = `${posix.dirname(manifestPath)}/src/`;
  for (const file of files) {
    if (!file.path.startsWith(srcPrefix) || !file.path.endsWith(".rs")) continue;
    const stripped = stripRustCommentsAndStrings(file.content);
    const aliases = collectStdCrateAliases(stripped);
    for (const pattern of FORBIDDEN_LEAF_REFERENCES) {
      const hit = pattern.exec(stripped);
      if (hit) {
        violations.push({
          file: file.path,
          line: lineNumberAt(stripped, hit.index ?? 0),
          rule: "zero-io-leaf",
          message: `References forbidden IO/clock API "${hit[0]}".`,
        });
      }
    }
    for (const [alias, target] of aliases) {
      const aliasHit = new RegExp(
        `\\b${alias}::(?:fs|net|process|env|thread|io::(?:stdin|stdout|stderr)|time::(?:SystemTime|Instant))\\b`,
      ).exec(stripped);
      if (aliasHit) {
        violations.push({
          file: file.path,
          line: lineNumberAt(stripped, aliasHit.index ?? 0),
          rule: "zero-io-leaf",
          message: `References forbidden IO/clock API "${target}::..." via alias "${alias}".`,
        });
      }
    }
    for (const rawUsePath of expandRustUsePaths(stripped)) {
      const firstSeg = rawUsePath.split("::")[0] ?? "";
      const resolvedUsePath = aliases.has(firstSeg)
        ? `${aliases.get(firstSeg)!}${rawUsePath.slice(firstSeg.length)}`
        : rawUsePath;
      if (FORBIDDEN_LEAF_USE_PATTERNS.some((pattern) => pattern.test(resolvedUsePath))) {
        violations.push({
          file: file.path,
          line: findImportLine(stripped, rawUsePath),
          rule: "zero-io-leaf",
          message: `Imports forbidden IO/clock module "${resolvedUsePath}".`,
        });
      }
    }
  }
}

function detectCrateCycles(
  manifests: ReadonlyMap<string, { path: string; dependencies: string[] }>,
  normalizedNames: ReadonlyMap<string, string>,
  violations: GuardrailViolation[],
): void {
  const state = new Map<string, "visiting" | "done">();
  const walk = (crateName: string, trail: string[]): void => {
    const current = state.get(crateName);
    if (current === "done") return;
    if (current === "visiting") {
      violations.push({
        file: manifests.get(crateName)?.path ?? "Cargo.toml",
        line: 1,
        rule: "rust-crate-dag",
        message: `Dependency cycle detected: ${[...trail, crateName].join(" -> ")}.`,
      });
      return;
    }
    state.set(crateName, "visiting");
    for (const dep of manifests.get(crateName)?.dependencies ?? []) {
      const target = normalizedNames.get(dep.replaceAll("_", "-"));
      if (target) walk(target, [...trail, crateName]);
    }
    state.set(crateName, "done");
  };
  for (const crateName of manifests.keys()) walk(crateName, []);
}

export function checkRustCrateGraph(
  files: readonly TrackedTextFile[],
  config: GuardrailRustConfig,
): GuardrailViolation[] {
  const violations: GuardrailViolation[] = [];
  const manifests = new Map<string, { path: string; dependencies: string[] }>();
  const normalizedNames = new Map<string, string>();
  const allowlist = config.crateDependencyAllowlist;
  const rootManifest = files.find((file) => file.path === "Cargo.toml");
  const workspaceAliases = rootManifest
    ? parseWorkspaceDependencies(rootManifest.content)
    : undefined;

  for (const file of files) {
    if (!/^(?:packages|crates|apps)\/[^/]+\/Cargo\.toml$/.test(file.path)) continue;
    const parsed = parseCargoPackageAndDeps(file.content, workspaceAliases);
    if (!parsed.name) {
      violations.push({
        file: file.path,
        line: 1,
        rule: "rust-crate-dag",
        message: "Missing [package].name.",
      });
      continue;
    }
    manifests.set(parsed.name, { path: file.path, dependencies: parsed.dependencies });
    normalizedNames.set(parsed.name.replaceAll("_", "-"), parsed.name);
  }

  const zeroIoSet = new Set(
    (config.zeroIoLeafCrates ?? []).map((item) => item.replaceAll("_", "-")),
  );
  for (const leafName of config.zeroIoLeafCrates ?? []) {
    const normalizedLeaf = leafName.replaceAll("_", "-");
    const actualName = normalizedNames.get(normalizedLeaf);
    if (!actualName) {
      violations.push({
        file: "Cargo.toml",
        line: 1,
        rule: "zero-io-leaf",
        message: `Missing manifest defining zero-IO leaf crate "${leafName}".`,
      });
      continue;
    }
    const entry = manifests.get(actualName)!;
    const allowedDeps = new Set(
      (allowlist?.[actualName] ?? allowlist?.[normalizedLeaf] ?? []).map((dep) =>
        dep.replaceAll("_", "-"),
      ),
    );
    for (const dep of entry.dependencies) {
      const normalizedDep = dep.replaceAll("_", "-");
      if (FORBIDDEN_IO_CRATES.has(normalizedDep)) {
        violations.push({
          file: entry.path,
          line: 1,
          rule: "zero-io-leaf",
          message: `Depends on forbidden IO crate "${dep}".`,
        });
      }
      if (normalizedNames.has(normalizedDep) && !allowedDeps.has(normalizedDep)) {
        violations.push({
          file: entry.path,
          line: 1,
          rule: "zero-io-leaf",
          message: `Leaf crate "${actualName}" must not depend on workspace crate "${dep}".`,
        });
      }
    }
    checkZeroIoLeafSources(files, entry.path, violations);
  }

  if (allowlist) {
    for (const [crateName, entry] of manifests) {
      const normalizedCrate = crateName.replaceAll("_", "-");
      if (zeroIoSet.has(normalizedCrate)) continue;
      if (!Object.hasOwn(allowlist, crateName) && !Object.hasOwn(allowlist, normalizedCrate))
        continue;
      const allowedDeps = new Set(
        (allowlist[crateName] ?? allowlist[normalizedCrate] ?? []).map((dep) =>
          dep.replaceAll("_", "-"),
        ),
      );
      for (const dep of entry.dependencies) {
        if (
          normalizedNames.has(dep.replaceAll("_", "-")) &&
          !allowedDeps.has(dep.replaceAll("_", "-"))
        ) {
          violations.push({
            file: entry.path,
            line: 1,
            rule: "rust-crate-dag",
            message: `Crate "${crateName}" has disallowed workspace dependency "${dep}".`,
          });
        }
      }
    }
  }
  detectCrateCycles(manifests, normalizedNames, violations);

  const forbiddenLock = new Set(
    (config.forbiddenLockPackages ?? []).map((pkg) => pkg.replaceAll("_", "-")),
  );
  if (forbiddenLock.size > 0) {
    for (const file of files) {
      if (file.path !== "Cargo.lock" && !file.path.endsWith("/Cargo.lock")) continue;
      for (const pkg of parseCargoLockPackages(file.content)) {
        if (forbiddenLock.has(pkg.replaceAll("_", "-"))) {
          violations.push({
            file: file.path,
            line: 1,
            rule: "forbidden-lock-package",
            message: `Forbidden package "${pkg}" present in Cargo.lock.`,
          });
        }
      }
    }
  }
  return violations.sort(compareViolations);
}
