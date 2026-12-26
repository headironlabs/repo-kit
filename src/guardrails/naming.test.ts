import assert from "node:assert/strict";
import test from "node:test";
import { checkForbiddenRepoTerms, checkIdentifierNaming, tokenizeIdentifier } from "./index.ts";

test("tokenizeIdentifier preserves OAuth and splits camelCase, acronyms, and digits", () => {
  assert.deepEqual(tokenizeIdentifier("OAuthClient"), ["oauth", "client"]);
  assert.deepEqual(tokenizeIdentifier("XMLOAuthClient"), ["xml", "oauth", "client"]);
  assert.deepEqual(tokenizeIdentifier("myOAuthToken"), ["my", "oauth", "token"]);
  assert.deepEqual(tokenizeIdentifier("OAuth2"), ["oauth", "2"]);
  assert.deepEqual(tokenizeIdentifier("XMLHttpRequest"), ["xml", "http", "request"]);
  assert.deepEqual(tokenizeIdentifier("db2Pool"), ["db", "2", "pool"]);
  assert.deepEqual(tokenizeIdentifier("my_service_id"), ["my", "service", "id"]);
});

test("checkIdentifierNaming enforces TS AST, Rust, package.json, scoped tokens, and allowlists", () => {
  const banned = ["ad" + "min", "au" + "th", "d" + "b"];
  const tsSource = [
    `import { ${banned[0]}Client as managementClient, ${banned[2]} } from "./ext";`,
    `const { ${banned[1]}Token: sessionToken } = externalPayload;`,
    `const bad = 1;`,
    `const ${banned[2]}Pool = bad;`,
    `const el = <div style={{ backgroundColor: "white" }} />;`,
    `void managementClient; void ${banned[2]}; void sessionToken; void ${banned[2]}Pool; void el;`,
  ].join("\n");
  const pkgJson = [
    "{",
    '  "name": "@acme/ok",',
    '  "scripts": {',
    `    "check:${banned[0]}": "echo"`,
    "  }",
    "}",
  ].join("\n");
  const violations = checkIdentifierNaming(
    [
      { path: "src/app.tsx", content: tsSource },
      { path: "src/lib.rs", content: `// ${banned[0]}\npub fn open_${banned[2]}() {}\n` },
      { path: "package.json", content: pkgJson },
      { path: "src/scoped/mod.ts", content: "export const legacyTemp = 1;\n" },
      { path: "src/allowed/mod.ts", content: `export const ${banned[0]}Legacy = 1;\n` },
    ],
    {
      bannedTokens: banned,
      scopedExtraBannedTokens: { "src/scoped": ["legacy"] },
      allowlist: [{ pathPrefix: "src/allowed", identifier: `${banned[0]}Legacy`, reason: "test" }],
    },
  );
  assert.equal(violations.length, 5);
  assert.ok(violations.some((item) => item.file === "src/app.tsx" && item.line === 1));
  assert.ok(violations.some((item) => item.file === "src/app.tsx" && item.line === 4));
  assert.ok(violations.some((item) => item.file === "src/lib.rs" && item.line === 2));
  assert.ok(violations.some((item) => item.file === "package.json" && item.line === 4));
  assert.ok(violations.some((item) => item.file === "src/scoped/mod.ts"));
});

test("checkForbiddenRepoTerms skips binary files and reports text matches", () => {
  const forbidden = "acme-forbidden-token";
  const violations = checkForbiddenRepoTerms(
    [
      { path: "bin.dat", raw: Buffer.from(`ok\0${forbidden}`) },
      { path: "notes.txt", raw: Buffer.from(`line1\n${forbidden.toUpperCase()}\n`) },
    ],
    [forbidden],
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.file, "notes.txt");
  assert.equal(violations[0]?.line, 2);
});
