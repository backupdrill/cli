// 备份范围(BACKUPDRILL_SCHEMAS / --schema)每一项都是 pg_dump 的 --schema 模式:不加引号的名字折成小写,
// * 和 ? 是通配,双引号里按字面,$ 按字面。manifest 的 schema 和表清单、授权记录必须和 pg_dump 实际导出的一致。
// 2.12.1 之前它们直接拿用户写的字符串去比 schema 名字:写 "APP_*"、"Sales" 这类时 pg_dump 导出了表,
// manifest 却一张表、一条授权都没记。
// 另外:能备份的最老服务端是 PostgreSQL 12(读授权要 prokind,查 Auth 表要 attgenerated),
// 更老的库要在动手之前就说清楚,而不是备到一半报 "column does not exist"。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { runBackup } from "../dist/backup.js";
import { runEstimate } from "../dist/estimate.js";
import { readableMemoryStore, sql, startPostgres } from "./auth-fixtures.js";

const x = promisify(execFile);
const realPgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
const pgRestore = process.env.BACKUPDRILL_PG_RESTORE || "pg_restore";

async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}
const canRun =
  (await available("docker", ["version"])) && (await available(realPgDump, ["--version"])) && (await available(pgRestore, ["--version"]));
const canRunPsql = canRun && (await available("psql", ["--version"]));

async function withEnv(vars, fn) {
  const previous = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("schemaPatternRegex follows pg_dump's patternToSQLRegex", async () => {
  const { schemaPatternRegex } = await import("../dist/schema-patterns.js");
  const cases = [
    ["public", "^(public)$"],
    ["Public", "^(public)$"], // 不加引号折小写
    ['"Sales"', "^(Sales)$"], // 引号里原样
    ["APP_*", "^(app_.*)$"],
    ["app_?ne", "^(app_.ne)$"],
    ["a$b", "^(a\\$b)$"], // $ 永远按字面
    ['"a$b"', "^(a\\$b)$"],
    ['"x.y"', "^(x\\.y)$"], // 引号里的正则字符转义
    ['"a*"', "^(a\\*)$"],
    ['"we""ird"', '^(we"ird)$'], // 引号里的 "" 是一个双引号
    ["(sales|a$b)", "^((sales|a\\$b))$"], // 引号外的正则字符原样传
    ["[s]ales", "^([s]ales)$"],
    ["x[]", "^(x\\[])$"], // 紧跟 ] 的 [ 转义
    ['My"Mixed"Case', "^(myMixedcase)$"],
  ];
  for (const [pattern, regex] of cases) assert.equal(schemaPatternRegex(pattern), regex, pattern);
  // 引号外的点是 pg_dump 的"数据库名.schema",不支持,说清楚
  assert.throws(() => schemaPatternRegex("postgres.public"), /database\.schema/);
});

test("schema names from the database are shown safely in RECOVERY.md and on the terminal", async () => {
  const { schemaNamesText } = await import("../dist/schema-patterns.js");
  const { renderRecoveryDoc } = await import("../dist/recovery-doc.js");
  // 2.12.1 起 manifest 里的名字取自源库:建 schema 的人能在名字里放反引号、换行、控制字符
  const hostile = "x`y\n## Injected heading\n- [click](https://evil.example)\u001b[2J";
  const manifest = {
    schemaVersion: 2,
    toolVersion: "2.12.1",
    createdAt: "2026-12-05T00:00:00Z",
    projectName: "p",
    database: {
      serverVersion: "17.2", pgDumpVersion: "pg_dump (PostgreSQL) 17.11",
      schemas: ["public", hostile, "Sales"], tableCount: 1, estimatedRowTotal: 1, tables: [], extensions: [],
    },
    dump: { key: "k/dump.pgcustom", bytes: 1, sha256: "a" },
    storage: null,
  };
  const doc = renderRecoveryDoc(manifest, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  // 授权 SQL 里也有取自源库的名字,包它的代码块不能被名字里的反引号提前关掉
  const breaker = "x\n```\n# Closed the fence";
  const fenced = renderRecoveryDoc(
    {
      ...manifest,
      database: { ...manifest.database, schemas: ["public", breaker], grants: [{ kind: "schema", schema: breaker, privileges: { anon: ["USAGE"] } }] },
    },
    { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" }
  );
  const lines = fenced.split("\n");
  const open = lines.findIndex((line) => line === "do $grants$") - 1;
  assert.match(lines[open], /^`{3,}sql$/);
  const fence = lines[open].slice(0, -"sql".length);
  const close = lines.findIndex((line, i) => i > open && line === fence);
  assert.ok(open >= 0 && close > open);
  assert.ok(fence.length > 3, "the fence is longer than the name's backtick run");
  const nameLines = lines.flatMap((line, i) => (line.startsWith("# Closed the fence") ? [i] : []));
  assert.ok(nameLines.length > 0);
  assert.ok(nameLines.every((i) => i > open && i < close), "the name's lines stay inside the SQL block");
  const schemaLines = doc.split("\n").filter((line) => line.includes("- schemas:"));
  assert.equal(schemaLines.length, 1);
  assert.equal(schemaLines[0], "  - schemas: public, `` x`y\\u000a## Injected heading\\u000a- [click](https://evil.example)\\u001b[2J ``, ` Sales ` — 1 tables, ~1 rows at backup time");
  assert.doesNotMatch(doc, /^## Injected/m);
  assert.doesNotMatch(doc, /^- \[click\]/m);
  assert.doesNotMatch(doc, /\u001b/);
  // 普通名字原样,其余加引号、转义,一行里说完
  const text = schemaNamesText(["public", hostile, "Sales"]);
  assert.equal(text, 'public, "x`y\\n## Injected heading\\n- [click](https://evil.example)\\u001b[2J", "Sales"');
  assert.doesNotMatch(text, /[\u0000-\u001f]/);
});

/** pg_restore --list 里的表(不含 TABLE DATA 行),"schema.table" 的集合 */
async function tablesInArchive(file) {
  const { stdout } = await x(pgRestore, ["--list", file]);
  return stdout
    .split("\n")
    .map((line) => line.match(/^\d+; \d+ \d+ TABLE (\S+) (\S+) \S+$/))
    .filter(Boolean)
    .map((m) => `${m[1]}.${m[2]}`)
    .sort();
}

function countingStore() {
  const mem = readableMemoryStore();
  let created = 0;
  return {
    mem,
    created: () => created,
    store: {
      ...mem.store,
      createSnapshot: async (...args) => {
        created++;
        return mem.store.createSnapshot(...args);
      },
    },
  };
}

test(
  "schema patterns: the manifest's schemas, tables and grants are exactly what pg_dump dumps",
  { skip: canRun ? false : "requires Docker + pg_dump + pg_restore", timeout: 180_000 },
  async (t) => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-schema-patterns-"));
    try {
      const port = await startPostgres(ids);
      const url = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(
        url,
        `create role anon nologin; create role authenticated nologin; create role service_role nologin;
         create schema app_one; create table app_one.t1 (x int); grant select on app_one.t1 to anon;
         create schema app_two; create table app_two.t2 (x int);
         create schema sales; create table sales.lower_t (x int); grant select on sales.lower_t to anon;
         create schema "Sales"; create table "Sales".upper_t (x int); grant select on "Sales".upper_t to anon;
         create schema "a$b"; create table "a$b".dollar_t (x int); grant select on "a$b".dollar_t to anon;
         create schema "x.y"; create table "x.y".dot_t (x int); grant insert on "x.y".dot_t to authenticated;
         create schema "we""ird"; create table "we""ird".quote_t (x int);
         create table public.p (x int); grant select on public.p to anon;`
      );

      // pg_dump 拿用户写的原样模式时导出哪些表
      const pgDumpTables = async (patterns) => {
        const file = join(work, "direct.dump");
        await x(realPgDump, [url, "--format=custom", "--no-owner", "--no-privileges", ...patterns.map((p) => `--schema=${p}`), "-f", file]);
        return tablesInArchive(file);
      };

      const cases = [
        { patterns: ["APP_*"], schemas: ["app_one", "app_two"] },
        { patterns: ["Sales"], schemas: ["sales"] },
        { patterns: ['"Sales"'], schemas: ["Sales"] },
        { patterns: ["a$b"], schemas: ["a$b"] },
        { patterns: ['"x.y"'], schemas: ["x.y"] },
        { patterns: ['"we""ird"'], schemas: ['we"ird'] },
        { patterns: ["app_?ne", "(sales|a$b)"], schemas: ["app_one", "a$b", "sales"] },
        { patterns: ["[s]ales", "Public"], schemas: ["sales", "public"] },
        { patterns: ["public", "nothing_here_*"], schemas: ["public"] }, // 没匹配上的模式和 pg_dump 一样忽略
      ];
      for (const { patterns, schemas } of cases) {
        await t.test(JSON.stringify(patterns), async () => {
          const { mem, store } = countingStore();
          const manifest = await runBackup(
            { projectName: "patterns", databaseUrl: url, schemas: patterns },
            { store }
          );
          assert.deepEqual(manifest.database.schemas, schemas);

          const expected = await pgDumpTables(patterns);
          assert.ok(expected.length > 0);
          const recorded = manifest.database.tables.map((tbl) => `${tbl.schema}.${tbl.name}`).sort();
          assert.deepEqual(recorded, expected, "manifest tables = what pg_dump dumps for these patterns");
          assert.equal(manifest.database.tableCount, expected.length);

          const backedUp = join(work, "backup.dump");
          writeFileSync(backedUp, mem.files.get("dump.pgcustom"));
          assert.deepEqual(await tablesInArchive(backedUp), expected, "the backup's own dump has the same tables");

          // 每张表都有授权记录(没有授权也记),源库给出去的那几条一条不少
          const tableGrants = manifest.database.grants.filter((g) => g.kind === "table");
          assert.deepEqual(tableGrants.map((g) => `${g.schema}.${g.name}`).sort(), expected);
          const granted = (schema, name, role) =>
            tableGrants.find((g) => g.schema === schema && g.name === name)?.privileges?.[role] ?? [];
          for (const [schema, name, role, privilege] of [
            ["app_one", "t1", "anon", "SELECT"],
            ["sales", "lower_t", "anon", "SELECT"],
            ["Sales", "upper_t", "anon", "SELECT"],
            ["a$b", "dollar_t", "anon", "SELECT"],
            ["x.y", "dot_t", "authenticated", "INSERT"],
            ["public", "p", "anon", "SELECT"],
          ]) {
            if (schemas.includes(schema)) assert.ok(granted(schema, name, role).includes(privilege), `${schema}.${name}`);
          }
          const schemaEntries = manifest.database.grants.filter((g) => g.kind === "schema").map((g) => g.schema).sort();
          assert.deepEqual(schemaEntries, [...schemas].sort());
        });
      }

      await t.test("no schema matches: stops before writing anything, with the reason", async () => {
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "none", databaseUrl: url, schemas: ["SALEZ", "nope_*"] }, { store }),
          /No schema matches "SALEZ", "nope_\*"\. Check the patterns/
        );
        assert.equal(created(), 0);
      });

      await t.test("a pattern PostgreSQL can't parse: stops before writing anything, naming the entry", async () => {
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "broken", databaseUrl: url, schemas: ["public", "(app"] }, { store }),
          /The schema entry "\(app" isn't a valid pattern/
        );
        assert.equal(created(), 0);
      });

      await t.test("a wildcard that reaches PostgreSQL's own schemas: refused before anything is written", async () => {
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "system", databaseUrl: url, schemas: ["public", "information_*"] }, { store }),
          /Your schema patterns match PostgreSQL system schemas \(information_schema\)/
        );
        assert.equal(created(), 0);
      });

      await t.test("a schema renamed while pg_dump runs: the backup fails instead of writing a manifest that doesn't match", {
        skip: canRunPsql ? false : "requires psql",
      }, async () => {
        // pg_dump 启动前一刻把 app_two 改名:解析在它之前,pg_dump 看到的是改名之后的
        const wrapper = join(work, "pg_dump_rename");
        writeFileSync(
          wrapper,
          `#!/bin/sh\ncase "$*" in *--schema=*) psql "${url}" -q -c "alter schema app_two rename to app_three" >/dev/null ;; esac\nexec "${realPgDump}" "$@"\n`
        );
        chmodSync(wrapper, 0o755);
        const { mem, store } = countingStore();
        try {
          await assert.rejects(
            withEnv({ BACKUPDRILL_PG_DUMP: wrapper }, () =>
              runBackup({ projectName: "renamed", databaseUrl: url, schemas: ["APP_*"] }, { store })
            ),
            /The schemas matching your patterns changed while the backup ran \(before: app_one, app_two; after: app_one, app_three\)/
          );
          assert.equal(mem.manifest(), undefined, "no manifest written");
        } finally {
          await sql(
            url,
            "do $$ begin if exists (select 1 from pg_namespace where nspname = 'app_three') then alter schema app_three rename to app_two; end if; end $$"
          );
        }
      });

      await t.test("a schema renamed away and back while pg_dump runs: the dump's table list catches it", {
        skip: canRunPsql ? false : "requires psql",
      }, async () => {
        // 改名发生在解析之后、pg_dump 取快照之前,pg_dump 跑完再改回来:前后两次解析一样,归档里却没有 app_two
        const wrapper = join(work, "pg_dump_away_and_back");
        writeFileSync(
          wrapper,
          `#!/bin/sh\ncase "$*" in *--schema=*) psql "${url}" -q -c "alter schema app_two rename to zz_two" >/dev/null ;; esac\n` +
            `"${realPgDump}" "$@"\nstatus=$?\n` +
            `case "$*" in *--schema=*) psql "${url}" -q -c "alter schema zz_two rename to app_two" >/dev/null ;; esac\nexit $status\n`
        );
        chmodSync(wrapper, 0o755);
        const { mem, store } = countingStore();
        await assert.rejects(
          withEnv({ BACKUPDRILL_PG_DUMP: wrapper, BACKUPDRILL_PG_RESTORE: pgRestore }, () =>
            runBackup({ projectName: "away-and-back", databaseUrl: url, schemas: ["APP_*"] }, { store })
          ),
          /The dump's table list doesn't match the backup manifest \(missing: "app_two\.t2"\)\. Tables or schemas probably changed while the backup ran/
        );
        assert.equal(mem.manifest(), undefined, "no manifest written");
      });

      await t.test("a table that belongs to an extension isn't dumped by pg_dump and doesn't fail the check", async () => {
        await sql(url, "create extension if not exists citext; create schema extmember; create table extmember.owned (x int); alter extension citext add table extmember.owned; create table extmember.mine (x int);");
        const { store } = countingStore();
        const manifest = await runBackup({ projectName: "ext", databaseUrl: url, schemas: ["extmember"] }, { store });
        assert.deepEqual(manifest.database.tables.map((tbl) => tbl.name).sort(), ["mine", "owned"]);
      });

      await t.test("grant SQL in RECOVERY.md keeps a backslash in a schema name literal, whatever standard_conforming_strings is", async () => {
        const { recoveryGrantsSql } = await import("../dist/grants.js");
        const name = "a\\b'c\\n";
        const grantsSql = recoveryGrantsSql({ schemas: [name], grants: [] });
        const literal = grantsSql.match(/array\[(.*?)\]::text\[\]/)[1];
        for (const setting of ["on", "off"]) {
          const client = new pg.Client({ connectionString: url });
          await client.connect();
          try {
            await client.query(`set standard_conforming_strings = ${setting}`);
            const { rows } = await client.query(`select (${literal})::text as v`);
            assert.equal(rows[0].v, name, setting);
          } finally {
            await client.end();
          }
        }
      });

      await t.test("a non-ASCII pattern on a LATIN1 database: refused before anything is written", async () => {
        await sql(url, "create database latin1db encoding 'LATIN1' lc_collate 'C' lc_ctype 'C' template template0");
        const latinUrl = `postgresql://postgres:pw@127.0.0.1:${port}/latin1db`;
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "latin1db", databaseUrl: latinUrl, schemas: ["public", "café_*"] }, { store }),
          /pg_dump could read the schema pattern\(s\) "café_\*" as LATIN1 \(the database's default encoding\) instead of UTF-8.*set PGCLIENTENCODING=UTF8\./
        );
        assert.equal(created(), 0);
      });

      await t.test("a non-ASCII pattern with a non-UTF-8 PGCLIENTENCODING: refused before anything is written", async () => {
        const { created, store } = countingStore();
        await assert.rejects(
          withEnv({ PGCLIENTENCODING: "LATIN1" }, () =>
            runBackup({ projectName: "latin1", databaseUrl: url, schemas: ["public", "café_*"] }, { store })
          ),
          /pg_dump could read the schema pattern\(s\) "café_\*" as LATIN1 \(PGCLIENTENCODING\) instead of UTF-8/
        );
        assert.equal(created(), 0);
        // ASCII 模式不受客户端编码影响,照常备份
        const ok = countingStore();
        const manifest = await withEnv({ PGCLIENTENCODING: "LATIN1" }, () =>
          runBackup({ projectName: "latin1-ascii", databaseUrl: url, schemas: ["public"] }, { store: ok.store })
        );
        assert.deepEqual(manifest.database.schemas, ["public"]);
      });

      await t.test("a non-ASCII pattern with client_encoding in the connection string: refused by backup and estimate", async () => {
        const latinUrl = `${url}?client_encoding=LATIN1`;
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "url-latin1", databaseUrl: latinUrl, schemas: ["public", "café_*"] }, { store }),
          /pg_dump could read the schema pattern\(s\) "café_\*" as LATIN1 \(client_encoding in the connection string\) instead of UTF-8.*set client_encoding=UTF8 in the connection string/
        );
        assert.equal(created(), 0);
        await assert.rejects(
          runEstimate({ databaseUrl: latinUrl, schemas: ["public", "café_*"] }, { planLabel: "Pro", includedGb: 250, pricePerGb: 0.09 }),
          /pg_dump could read the schema pattern\(s\) "café_\*" as LATIN1 \(client_encoding in the connection string\)/
        );
        // 连接串里明说 UTF-8 时照常
        const ok = countingStore();
        const manifest = await runBackup(
          { projectName: "url-utf8", databaseUrl: `${url}?client_encoding=UTF8`, schemas: ["public", "café_*"] },
          { store: ok.store }
        ).catch((error) => error);
        assert.doesNotMatch(String(manifest?.message ?? ""), /could read the schema pattern/);
      });

      await t.test("a schema renamed within the wildcard and back while pg_dump runs: the dump's table list catches it", {
        skip: canRunPsql ? false : "requires psql",
      }, async () => {
        // app_two → app_twee 仍落在 APP_* 里:两次解析一样、表的 OID 也都在归档里,只有归档里的 schema 名字不同
        const wrapper = join(work, "pg_dump_rename_within");
        writeFileSync(
          wrapper,
          `#!/bin/sh\ncase "$*" in *--schema=*) psql "${url}" -q -c "alter schema app_two rename to app_twee" >/dev/null ;; esac\n` +
            `"${realPgDump}" "$@"\nstatus=$?\n` +
            `case "$*" in *--schema=*) psql "${url}" -q -c "alter schema app_twee rename to app_two" >/dev/null ;; esac\nexit $status\n`
        );
        chmodSync(wrapper, 0o755);
        const { mem, store } = countingStore();
        await assert.rejects(
          withEnv({ BACKUPDRILL_PG_DUMP: wrapper, BACKUPDRILL_PG_RESTORE: pgRestore }, () =>
            runBackup({ projectName: "within", databaseUrl: url, schemas: ["APP_*"] }, { store })
          ),
          /The dump's table list doesn't match the backup manifest \(under a different name in the dump: "app_two\.t2"\)/
        );
        assert.equal(mem.manifest(), undefined, "no manifest written");
      });

      await t.test("database.schema form: refused up front instead of guessing", async () => {
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "dotted", databaseUrl: url, schemas: ["postgres.public"] }, { store }),
          /database\.schema/
        );
        assert.equal(created(), 0);
      });
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
      rmSync(work, { recursive: true, force: true });
    }
  }
);

test(
  "a server older than PostgreSQL 12 is refused before anything is written, with a clear reason",
  { skip: canRun ? false : "requires Docker + pg_dump + pg_restore", timeout: 120_000 },
  async () => {
    const ids = [];
    try {
      const port = await startPostgres(ids, "postgres:10-alpine");
      const url = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(url, "create table public.t (x int); insert into public.t values (1);");
      for (const auth of [undefined, "on"]) {
        const { created, store } = countingStore();
        await assert.rejects(
          runBackup({ projectName: "old", databaseUrl: url, schemas: ["public"], auth }, { store }),
          (error) => {
            assert.match(error.message, /This database runs PostgreSQL 10\.\d+.*BackupDrill backs up PostgreSQL 12 or newer/);
            assert.doesNotMatch(error.message, /does not exist/);
            return true;
          }
        );
        assert.equal(created(), 0, "no snapshot started");
      }
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
    }
  }
);

test(
  "restore of a quoted schema: the empty-target check and the grant replay use the resolved name",
  { skip: canRun ? false : "requires Docker + pg_dump + pg_restore", timeout: 240_000 },
  async () => {
    const ids = [];
    try {
      const [sourcePort, targetPort] = await Promise.all([startPostgres(ids), startPostgres(ids)]);
      const sourceUrl = `postgresql://postgres:pw@127.0.0.1:${sourcePort}/postgres`;
      const targetUrl = `postgresql://postgres:pw@localhost:${targetPort}/postgres`;
      const roles = "create role anon nologin; create role authenticated nologin; create role service_role nologin;";
      await sql(
        sourceUrl,
        `${roles}
         create schema "Sales"; create table "Sales".orders (id int primary key, total int);
         insert into "Sales".orders values (1, 10), (2, 20);
         grant usage on schema "Sales" to anon; grant select on "Sales".orders to anon;`
      );
      await sql(targetUrl, roles);
      const { mem, store } = countingStore();
      const manifest = await runBackup({ projectName: "sales", databaseUrl: sourceUrl, schemas: ['"Sales"'] }, { store });
      assert.deepEqual(manifest.database.schemas, ["Sales"]);

      const { runRestore } = await import("../dist/restore.js");
      const config = { databaseUrl: sourceUrl, projectName: "sales", schemas: ['"Sales"'], storage: { bucket: "unused" } };
      const restore = () => runRestore(config, { store: mem.store, targetDatabaseUrl: targetUrl, confirmTarget: "localhost" });

      // 目标的 "Sales" 里已经有东西:按解析出的真实名字查,拦下来
      await sql(targetUrl, `create schema "Sales"; create table "Sales".leftover (x int);`);
      await assert.rejects(restore(), /target schema\(s\) "Sales" contain 1 existing object\(s\)/);
      await sql(targetUrl, `drop schema "Sales" cascade`);

      const done = await restore();
      assert.equal(done.restoredToDatabase, true);
      const rows = await sql(targetUrl, `select count(*)::int as n from "Sales".orders`);
      assert.equal(rows.rows[0].n, 2);
      const granted = await sql(
        targetUrl,
        `select has_schema_privilege('anon', 'Sales', 'USAGE') as usage,
                has_table_privilege('anon', '"Sales".orders', 'SELECT') as can_select,
                has_table_privilege('authenticated', '"Sales".orders', 'SELECT') as other_role`
      );
      assert.deepEqual(granted.rows[0], { usage: true, can_select: true, other_role: false });
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
    }
  }
);
