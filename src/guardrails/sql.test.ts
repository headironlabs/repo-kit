import assert from "node:assert/strict";
import test from "node:test";
import { defineRepoKitConfig, type GuardrailSqlConfig } from "../config.ts";
import {
  checkIdentifierNaming,
  checkSqlFile,
  evaluateCoreGuardrails,
  isValidPluralTableName,
  splitSqlStatements,
  stripSqlCommentsAndStrings,
  unquoteSqlIdentifier,
} from "./index.ts";

const DEFAULT_SQL_CONFIG: GuardrailSqlConfig = {
  allowedSchemas: ["identity", "workspace", "scheduling", "billing", "platform"],
  runtimeGrantees: ["acme_app"],
};

test("CREATE TABLE enforces schema qualification, allowed schemas, plural names, and boolean prefixes", () => {
  const clean = [
    "CREATE TABLE scheduling.assignments (id uuid PRIMARY KEY, active boolean NOT NULL);",
    "CREATE TABLE SCHEDULING.ASSIGNMENTS (id uuid PRIMARY KEY);",
    "CREATE TABLE scheduling . assignments (id uuid PRIMARY KEY);",
    "CREATE TABLE scheduling/*comment*/.assignments (id uuid PRIMARY KEY);",
    'CREATE TABLE "scheduling"."periods" (id uuid PRIMARY KEY);',
    "CREATE TABLE identity.people (id uuid PRIMARY KEY);",
    "CREATE TABLE scheduling.criteria (id uuid PRIMARY KEY);",
    "CREATE TABLE Scheduling.Periods (id uuid PRIMARY KEY);",
    "CREATE TABLE scheduling.summaries AS SELECT count(*) FROM scheduling.periods;",
    "CREATE TABLE scheduling.activeitems AS (SELECT id, is_active AS active FROM scheduling.periods);",
    "CREATE TABLE scheduling.archives PARTITION OF scheduling.periods FOR VALUES FROM (1) TO (2);",
  ].join("\n");
  assert.deepEqual(checkSqlFile("migrations/clean.sql", clean, DEFAULT_SQL_CONFIG), []);
  assert.equal(isValidPluralTableName("people"), true);
  assert.equal(isValidPluralTableName("status"), false);
  assert.equal(unquoteSqlIdentifier('"My""Table"'), 'My"Table');
  assert.equal(unquoteSqlIdentifier("Scheduling"), "scheduling");

  const bad = [
    "CREATE TABLE assignments (id uuid);",
    "CREATE TABLE unknown.assignments (id uuid);",
    'CREATE TABLE "scheduling"."Shift_Assignments" (id uuid);',
    'CREATE TABLE "SCHEDULING"."ASSIGNMENTS" (id uuid);',
    'CREATE TABLE scheduling.shift_assignment (id uuid, "col)1" text, is_active boolean);',
    "CREATE TABLE scheduling.assignments$archive (id uuid, has_override boolean, can_edit boolean);",
    "CREATE TABLE scheduling.summaries AS SELECT active AS is_flag FROM scheduling.periods;",
    "CREATE TABLE scheduling.deriveditems (is_derived) AS SELECT active FROM scheduling.periods;",
  ].join("\n");
  const hits = checkSqlFile("migrations/bad.sql", bad, DEFAULT_SQL_CONFIG);
  assert.equal(hits.filter((item) => item.rule === "sql-schema").length, 3);
  assert.equal(hits.filter((item) => item.rule === "sql-table-name").length, 4);
  assert.equal(hits.filter((item) => item.rule === "sql-boolean-prefix").length, 5);
  assert.ok(hits.some((item) => item.line === 5 && item.rule === "sql-boolean-prefix"));
  assert.ok(hits.some((item) => item.line === 7 && item.rule === "sql-boolean-prefix"));
  assert.ok(hits.some((item) => item.line === 8 && item.rule === "sql-boolean-prefix"));
});

test("ALTER TABLE, lock ordering, and direct/default GRANT UPDATE enforce least privilege", () => {
  const clean = [
    "ALTER TABLE scheduling.assignments ADD COLUMN archived boolean NOT NULL DEFAULT false;",
    "ALTER TABLE scheduling.assignments RENAME TO schedules;",
    "ALTER TABLE scheduling.assignments SET SCHEMA workspace;",
    "ALTER TABLE ALL IN TABLESPACE pg_default SET TABLESPACE fast_ssd;",
    "SELECT id FROM scheduling.assignments ORDER BY id LIMIT 10 FOR UPDATE;",
    'SELECT "limit" FROM scheduling.assignments FOR UPDATE;',
    "WITH selected AS (SELECT id FROM scheduling.assignments ORDER BY id LIMIT 10 FOR UPDATE) UPDATE scheduling.assignments SET active = false WHERE id IN (SELECT id FROM selected);",
    "GRANT SELECT, UPDATE (active) ON scheduling.assignments TO acme_app;",
    'GRANT SELECT, UPDATE ("all", "on", "to") ON scheduling.assignments TO acme_app;',
    'GRANT SELECT, UPDATE ("update", active) ON scheduling.assignments TO acme_app;',
    "GRANT ALL ON SCHEMA scheduling TO acme_app;",
    "GRANT ALL (active) ON scheduling.assignments TO acme_app;",
    "GRANT ALL PRIVILEGES (active) ON scheduling.assignments TO acme_app;",
    'GRANT ALL ON SCHEMA "scheduling" TO acme_app;',
    'GRANT ALL ON SEQUENCE "scheduling"."numbers" TO acme_app;',
    "GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA scheduling TO acme_migrator;",
    "GRANT ALL ON ALL SEQUENCES IN SCHEMA scheduling TO acme_app;",
    "GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA scheduling TO acme_app;",
    "GRANT acme_migrator TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL ON SEQUENCES TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL ON FUNCTIONS TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL ON TYPES TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL ON SCHEMAS TO acme_app;",
  ].join("\n");
  assert.deepEqual(checkSqlFile("migrations/clean_ops.sql", clean, DEFAULT_SQL_CONFIG), []);

  const bad = [
    "ALTER TABLE scheduling.assignments ADD COLUMN has_override boolean;",
    "ALTER TABLE scheduling . assignments ADD COLUMN is_flag boolean;",
    "ALTER TABLE scheduling.assignments ADD COLUMN archived boolean, ADD COLUMN can_edit boolean;",
    "ALTER TABLE scheduling.assignments RENAME COLUMN active TO is_active;",
    "ALTER TABLE scheduling.assignments RENAME TO shift_assignment;",
    "ALTER TABLE scheduling.assignments SET SCHEMA public;",
    "ALTER TABLE public.assignments ADD COLUMN archived boolean;",
    "SELECT id FROM scheduling.assignments WHERE id IN (SELECT id FROM scheduling.assignments ORDER BY id) LIMIT 5 FOR UPDATE;",
    "SELECT id FROM scheduling.assignments FETCH FIRST 5 ROWS ONLY FOR UPDATE;",
    'SELECT id AS "order by" FROM scheduling.assignments LIMIT 5 FOR UPDATE;',
    "WITH selected AS (SELECT id FROM scheduling.assignments LIMIT 10 FOR UPDATE) UPDATE scheduling.assignments SET active = false WHERE id IN (SELECT id FROM selected);",
    "GRANT SELECT, UPDATE ON scheduling.assignments TO acme_app;",
    "GRANT UPDATE ON sequences TO acme_app;",
    'GRANT UPDATE ON "schema" TO acme_app;',
    "GRANT SELECT, UPDATE, INSERT ON scheduling.assignments TO acme_app;",
    "GRANT UPDATE ON TABLE scheduling.assignments TO acme_app;",
    "GRANT UPDATE ON scheduling.assignments TO PUBLIC;",
    "GRANT ALL ON scheduling.assignments TO acme_app;",
    "GRANT ALL PRIVILEGES ON scheduling.assignments TO acme_app WITH GRANT OPTION;",
    "GRANT ALL ON ALL TABLES IN SCHEMA scheduling TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT UPDATE ON TABLES TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL ON TABLES TO acme_app;",
    "ALTER DEFAULT PRIVILEGES IN SCHEMA scheduling GRANT ALL PRIVILEGES ON TABLES TO acme_app;",
  ].join("\n");
  const hits = checkSqlFile("migrations/bad_ops.sql", bad, DEFAULT_SQL_CONFIG);
  assert.equal(hits.filter((item) => item.rule === "sql-boolean-prefix").length, 4);
  assert.equal(hits.filter((item) => item.rule === "sql-limit-for-update").length, 4);
  assert.equal(hits.filter((item) => item.rule === "sql-blanket-update-grant").length, 12);
  assert.equal(hits.filter((item) => item.rule === "sql-table-name").length, 1);
  assert.equal(hits.filter((item) => item.rule === "sql-schema").length, 2);
});

test("SQL lexer handles nested comments, backslash strings, double quotes, and dollar quoting", () => {
  const sql = [
    "/* outer /* inner */ still comment GRANT ALL ON scheduling.assignments TO acme_app; */",
    'SELECT 1 AS "create table fake.bad";',
    "SELECT E'escaped\\'; GRANT ALL ON scheduling.assignments TO acme_app; -- ';",
    'CREATE TABLE scheduling."fake--" (id uuid, "semi;col" text);',
    "SELECT $$GRANT ALL ON scheduling.assignments TO acme_app;$$;",
    "SELECT $body$GRANT ALL ON scheduling.assignments TO acme_app;$body$;",
    "SELECT 1 AS β$tag$; GRANT UPDATE ON scheduling.assignments TO acme_app; SELECT 2 AS γ$tag$;",
    "GRANT UPDATE ON scheduling.assignments TO acme_app;",
  ].join("\n");
  const stripped = stripSqlCommentsAndStrings(sql);
  assert.equal(splitSqlStatements(stripped).length, 9);
  const hits = checkSqlFile("migrations/lexer.sql", sql, DEFAULT_SQL_CONFIG);
  assert.deepEqual(
    hits.map((item) => [item.line, item.rule]),
    [
      [4, "sql-table-name"],
      [7, "sql-blanket-update-grant"],
      [8, "sql-blanket-update-grant"],
    ],
  );
});

test("SQL toggles and naming integration work through evaluateCoreGuardrails", () => {
  const banned = ["ad" + "min", "au" + "th", "d" + "b"];
  const sql = [
    `-- ${banned[0]} comment ignored`,
    `/* ${banned[1]} block ignored */`,
    `SELECT '${banned[2]} literal ignored';`,
    `CREATE TABLE scheduling.single_item (id uuid, is_flag boolean, ${banned[0]}_user_id uuid, "${banned[2]}Pool" text);`,
    `GRANT acme_migrator TO acme_app WITH ${banned[0]!.toUpperCase()} OPTION;`,
    `REVOKE ${banned[0]!.toUpperCase()} OPTION FOR acme_migrator FROM acme_app;`,
    `CREATE ROLE acme_operator WITH ${banned[0]!.toUpperCase()} acme_migrator;`,
    `CREATE ROLE ${banned[0]} WITH LOGIN;`,
    "GRANT UPDATE ON scheduling.single_item TO acme_app;",
    "SELECT id FROM scheduling.single_item LIMIT 1 FOR UPDATE;",
  ].join("\n");
  const namingHits = checkIdentifierNaming([{ path: "migrations/001.SQL", content: sql }], {
    bannedTokens: banned,
  });
  assert.equal(namingHits.length, 3);
  assert.deepEqual(
    namingHits.map((item) => [item.line, item.rule]),
    [
      [4, "identifier-abbreviation"],
      [4, "identifier-abbreviation"],
      [8, "identifier-abbreviation"],
    ],
  );

  const keywordHits = checkIdentifierNaming(
    [
      {
        path: "migrations/keys.sql",
        content:
          "CREATE TABLE scheduling.keys (id uuid PRIMARY KEY, owner text DEFAULT CURRENT_USER, user_key text);\n",
      },
    ],
    { bannedTokens: banned, scopedExtraBannedTokens: { "migrations/keys.sql": ["key", "user"] } },
  );
  assert.equal(keywordHits.length, 1);

  const relaxed = defineRepoKitConfig({
    identity: {
      repository: "acme/ledger",
      repositoryId: 1,
      organizationId: 2,
      operatorActorIds: [3],
    },
    guardrails: {
      limits: { mode: "zero-debt" },
      naming: { bannedTokens: banned },
      sql: {
        ...DEFAULT_SQL_CONFIG,
        enforcePluralTableNames: false,
        forbidBooleanColumnPrefixes: false,
        enforceLockOrderBy: false,
      },
    },
  });
  const violations = evaluateCoreGuardrails(
    {
      repoRoot: "/virtual",
      rawFiles: [],
      textFiles: [{ path: "migrations/001.SQL", content: sql }],
    },
    relaxed,
  );
  assert.deepEqual(
    violations.map((item) => item.rule),
    [
      "identifier-abbreviation",
      "identifier-abbreviation",
      "identifier-abbreviation",
      "sql-blanket-update-grant",
    ],
  );
});

test("allowDynamicRuntimeGrants checks executable EXECUTE format GRANT templates and PUBLIC", () => {
  const dynamicConfig: GuardrailSqlConfig = {
    allowedSchemas: ["ledger"],
    allowDynamicRuntimeGrants: true,
  };
  const sql = [
    "SELECT '/*';",
    "SELECT '--';",
    "SELECT 'GRANT UPDATE ON ledger.entries TO %I';",
    "SELECT 'EXECUTE format(''GRANT UPDATE ON ledger.entries TO %I'', runtime_user)';",
    "GRANT UPDATE ON ledger.entries TO PUBLIC;",
    "DO $$",
    "DECLARE runtime_user text := current_setting('app.runtime_user');",
    "BEGIN",
    "  RAISE NOTICE 'EXECUTE format(''GRANT UPDATE ON ledger.entries TO %I'', runtime_user)';",
    "  EXECUTE format('GRANT USAGE ON SCHEMA ledger TO %I', runtime_user);",
    "  EXECUTE format('GRANT SELECT, UPDATE (status) ON ledger.entries TO %I', runtime_user);",
    "  -- EXECUTE format('GRANT UPDATE ON ledger.entries TO %I', runtime_user);",
    "  EXECUTE format('GRANT UPDATE ON ledger.\"entries--archive\" TO %I', runtime_user);",
    "  EXECUTE format(E'GRANT UPDATE ON ledger.entries TO %I', runtime_user);",
    "  EXECUTE format('GRANT ALL ON %I.%I TO %1$I', 'ledger', 'entries', runtime_user);",
    "  EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA ledger TO %I', runtime_user);",
    "  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA ledger GRANT UPDATE ON TABLES TO %I', runtime_user);",
    "  EXECUTE format($tpl$GRANT UPDATE ON ledger.entries TO %s$tpl$, runtime_user);",
    "  EXECUTE 'GRANT UPDATE ' || 'ON ledger.entries TO ' || pg_catalog.quote_ident(runtime_user);",
    "  EXECUTE format('GRANT SELECT, UPDATE (status) ON ledger.entries TO \"%s\"', runtime_user);",
    "  EXECUTE format('GRANT UPDATE ON ledger.entries TO \"%s\"', runtime_user);",
    "  EXECUTE 'GRANT UPDATE ON ledger.entries TO \"' || runtime_user || '\"';",
    "END $$;",
    "DO E'BEGIN\\n  EXECUTE format(E\\'GRANT UPDATE ON ledger.entries TO %I\\', runtime_user);\\nEND;';",
    "CREATE FUNCTION ledger.grant_entries() RETURNS void AS $$",
    "BEGIN",
    "  EXECUTE pg_catalog.format('GRANT UPDATE ON ledger.entries TO %I', current_user);",
    "END $$ LANGUAGE plpgsql;",
  ].join("\n");
  const hits = checkSqlFile("migrations/dynamic.sql", sql, dynamicConfig);
  assert.deepEqual(
    hits.map((item) => [item.line, item.rule]),
    [
      [5, "sql-blanket-update-grant"],
      [13, "sql-blanket-update-grant"],
      [14, "sql-blanket-update-grant"],
      [15, "sql-blanket-update-grant"],
      [17, "sql-blanket-update-grant"],
      [18, "sql-blanket-update-grant"],
      [19, "sql-blanket-update-grant"],
      [21, "sql-blanket-update-grant"],
      [22, "sql-blanket-update-grant"],
      [24, "sql-blanket-update-grant"],
      [27, "sql-blanket-update-grant"],
    ],
  );
  assert.deepEqual(checkSqlFile("migrations/dynamic.sql", sql, { allowedSchemas: ["ledger"] }), []);
});
