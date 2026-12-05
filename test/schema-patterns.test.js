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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBackup } from "../dist/backup.js";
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

test("schemaPatternRegex follows pg_dump's patternToSQLRegex", async () => {
  const { schemaPatternRegex, schemaDumpArg } = await import("../dist/schema-patterns.js");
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
  // 解析出来的名字原样只选中自己
  assert.equal(schemaDumpArg("public"), "public");
  assert.equal(schemaDumpArg("Sales"), '"Sales"');
  assert.equal(schemaDumpArg("a$b"), '"a$b"');
  assert.equal(schemaDumpArg('we"ird'), '"we""ird"');
  assert.equal(schemaDumpArg("x.y"), '"x.y"');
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
          /No schema in this database matches "SALEZ", "nope_\*"/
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
