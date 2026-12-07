// 增量备份给引擎的钩子(runBackup 的 incremental 选项):主 dump 导入调用方持有的快照、
// 字节流副本与上传的逐字节相同;快照导入失败时回退成普通导出并如实报告;不传钩子时与之前完全一样。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import pg from "pg";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { AUTH_TIMEOUTS, runBackup } from "../dist/backup.js";
import { log } from "../dist/log.js";
import { SETUP, readableMemoryStore, sql, startPostgres } from "./auth-fixtures.js";

const x = promisify(execFile);
const realPgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}
const canRun = (await available("docker", ["version"])) && (await available(realPgDump, ["--version"]));

function usePgDumpWrapper(t, prefix, script) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wrapper = join(dir, "pg_dump");
  writeFileSync(wrapper, `#!/bin/sh\n${script}`, { mode: 0o700 });
  for (const [key, value] of Object.entries({ BACKUPDRILL_PG_DUMP: wrapper, BACKUPDRILL_TEST_REAL_PG_DUMP: realPgDump })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  return dir;
}

function memoryStore() {
  const files = new Map();
  const collect = (name) => (body) => ({
    done: (async () => {
      const chunks = [];
      for await (const chunk of body) chunks.push(chunk);
      files.set(name, Buffer.concat(chunks));
    })(),
    abort: async () => {},
  });
  return {
    files,
    store: {
      createSnapshot: async () => ({
        dumpKey: "example/demo/snap/dump.pgcustom",
        storageFiles: null,
        describe: (file) => file,
        uploadDump: collect("dump.pgcustom"),
        writeRecoveryDoc: async () => {},
        writeManifest: async () => {},
      }),
      openSnapshot: async () => {
        throw new Error("write-only test store");
      },
    },
  };
}

/** dump 的目录清单(pg_restore -l),用来核某个对象在不在 dump 里 */
async function restoredListOf(dump) {
  const dir = mkdtempSync(join(tmpdir(), "bd-incr-hooks-"));
  const file = join(dir, "dump.pgcustom");
  writeFileSync(file, dump);
  try {
    return String((await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["-l", file], { maxBuffer: 16 * 1024 * 1024 })).stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("incremental hooks: the dump imports the caller's snapshot and the tap carries the exact bytes",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 180_000 }, async (t) => {
    const ids = [];
    try {
      const port = await startPostgres(ids);
      const url = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(url, "create table public.items (id int primary key, v text); insert into public.items select g, 'v' || g from generate_series(1, 1000) g;");

      await t.test("with a held snapshot: rows inserted after the export are not in the dump", async () => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          await sql(url, "insert into public.items values (1001, 'after the snapshot')");
          const mem = memoryStore();
          class Hooks {
            modes = [];
            events = [];
            constructor(snapshotId) { this.snapshotId = snapshotId; }
            tap(copy) { this.tapped = readAll(copy); }
            onDumpMode(mode) { this.modes.push(mode); }
            onDumpReadEnd() { this.events.push("read end"); }
            onSnapshotReleasable() { this.events.push("releasable"); }
          }
          const incremental = new Hooks(id);
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store: mem.store, incremental },
          );
          const dump = mem.files.get("dump.pgcustom");
          const copy = await incremental.tapped;
          assert.ok(copy.equals(dump), "the tap carries the same bytes as the upload");
          assert.equal(createHash("sha256").update(copy).digest("hex"), manifest.dump.sha256);
          assert.deepEqual(incremental.modes, ["snapshot"]);
          assert.deepEqual(incremental.events, ["read end", "releasable"]);
          const dir = mkdtempSync(join(tmpdir(), "bd-incr-hooks-"));
          const file = join(dir, "dump.pgcustom");
          writeFileSync(file, dump);
          const { stdout } = await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["--data-only", "-f", "-", file], { maxBuffer: 64 * 1024 * 1024 });
          rmSync(dir, { recursive: true, force: true });
          assert.ok(String(stdout).includes("v1000"), "the dump has the rows that existed at the snapshot");
          assert.ok(!String(stdout).includes("after the snapshot"), "the row inserted after the snapshot must not be in the dump");
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("metadata and grants come from the caller's snapshot; a plain fallback re-reads them", async (t) => {
        // authenticated 只为这个用例建,用完删掉(后面 Auth 的用例自己建它)
        await sql(url, "do $$ begin if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if; end $$;" +
          " create role authenticated nologin;");
        t.after(() => sql(url, "revoke all on public.items from authenticated; drop role authenticated;"));
        const config = { projectName: "demo", schemas: ["public"], databaseUrl: url };
        const tableNames = (manifest) => manifest.database.tables.map((table) => table.name);
        const onItems = (manifest, role) => manifest.database.grants.find((g) => g.kind === "table" && g.name === "items")?.privileges[role];
        const anonOnItems = (manifest) => onItems(manifest, "anon");
        const restoredList = async (dump) => {
          const dir = mkdtempSync(join(tmpdir(), "bd-incr-hooks-"));
          const file = join(dir, "dump.pgcustom");
          writeFileSync(file, dump);
          try {
            return String((await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["-l", file], { maxBuffer: 16 * 1024 * 1024 })).stdout);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        };
        const holdSnapshot = async () => {
          const coordinator = new pg.Client({ connectionString: url });
          await coordinator.connect();
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          return { id, release: async () => { await coordinator.query("rollback").catch(() => {}); await coordinator.end(); } };
        };
        const afterSnapshot = "create table public.after_snapshot (id int primary key); grant select on public.items to anon;";
        const cleanUp = "drop table if exists public.after_snapshot; revoke select on public.items from anon;";

        // 导入了快照:快照之后才建的表、才加的授权,manifest 不记(dump 里也没有),两边是同一刻
        let held = await holdSnapshot();
        try {
          await sql(url, afterSnapshot);
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup(config, { store: mem.store, incremental: { snapshotId: held.id, onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["snapshot"]);
          assert.ok(!tableNames(manifest).includes("after_snapshot"), "a table created after the snapshot is not in the manifest");
          assert.ok(!(await restoredList(mem.files.get("dump.pgcustom"))).includes("after_snapshot"), "nor in the dump");
          assert.equal(anonOnItems(manifest), undefined, "a grant added after the snapshot is not recorded");
        } finally {
          await held.release();
          await sql(url, cleanUp);
        }

        // 快照之后、dump 结束之前收回的权限:授权不完全按 MVCC 读,快照里还看得见它;快照、转储前、转储后三次都有才记,
        // 收回的不能进 manifest(恢复时会多开放)
        await sql(url, "grant select on public.items to anon; grant select on public.items to authenticated;");
        held = await holdSnapshot();
        try {
          await sql(url, "revoke select on public.items from anon;");
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup(config, { store: mem.store, incremental: { snapshotId: held.id, onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["snapshot"]);
          assert.equal(anonOnItems(manifest), undefined, "a privilege revoked after the snapshot is not recorded");
          assert.deepEqual(onItems(manifest, "authenticated"), ["SELECT"], "a privilege held in all three reads is recorded");
        } finally {
          await held.release();
          await sql(url, cleanUp + " revoke select on public.items from authenticated;");
        }

        // 快照之后才建、也匹配备份范围的 schema:这一份是快照那一刻的(dump 和 manifest 都没有它),备份照常完成
        await sql(url, "create schema app_a; create table app_a.t (id int primary key);");
        held = await holdSnapshot();
        try {
          await sql(url, "create schema app_b; create table app_b.t (id int primary key);");
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup({ ...config, schemas: ["public", "app_*"] },
            { store: mem.store, incremental: { snapshotId: held.id, onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["snapshot"]);
          assert.ok(!manifest.database.tables.some((table) => table.schema === "app_b"));
          assert.ok(!(await restoredList(mem.files.get("dump.pgcustom"))).includes("app_b"));
        } finally {
          await held.release();
          await sql(url, "drop schema if exists app_a cascade; drop schema if exists app_b cascade;");
        }

        // 主 dump 导入快照失败、退回普通 dump:元数据和授权在普通 dump 开始前重读,和这份 dump 对得上
        usePgDumpWrapper(t, "bd-incr-nosnap-", `for a in "$@"; do case "$a" in --snapshot=*) echo "pg_dump: error: could not import snapshot" >&2; exit 1;; esac; done
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        held = await holdSnapshot();
        try {
          await sql(url, afterSnapshot);
          const mem = memoryStore();
          const modes = [];
          const taps = [];
          let readEnds = 0;
          const manifest = await runBackup(config, { store: mem.store, incremental: {
            snapshotId: held.id, onDumpMode: (mode) => modes.push(mode), onDumpReadEnd: () => { readEnds++; },
            tap: (copy) => taps.push(readAll(copy).catch((error) => error)),
          } });
          assert.deepEqual(modes, ["plain"]);
          // 每次尝试各通知一次:导入快照失败的那次、普通重导的那次;失败那次的副本带错结束,重导那份和上传的逐字节相同
          assert.equal(readEnds, 2);
          const results = await Promise.all(taps);
          assert.equal(results.length, 2);
          assert.ok(results[0] instanceof Error, "the failed attempt's copy ends with an error");
          assert.ok(results[1].equals(mem.files.get("dump.pgcustom")));
          assert.equal(createHash("sha256").update(results[1]).digest("hex"), manifest.dump.sha256);
          assert.ok(tableNames(manifest).includes("after_snapshot"), "the plain dump has the new table, so the manifest lists it");
          assert.ok((await restoredList(mem.files.get("dump.pgcustom"))).includes("after_snapshot"));
          assert.deepEqual(anonOnItems(manifest), ["SELECT"], "the grant held across the plain dump is recorded");
        } finally {
          await held.release();
          await sql(url, cleanUp);
        }
      });

      await t.test("a plain fallback re-decides Auth from the re-read metadata", async (t) => {
        // 备份范围含 auth:主 dump 自己带着 Auth。快照之后删了 auth.identities、主 dump 又退回普通方式,
        // 普通 dump 里就没有这张表了,Auth 的结论要按重读的元数据改
        await sql(url, "create schema auth; create table auth.users (id uuid primary key); create table auth.identities (id uuid primary key);");
        usePgDumpWrapper(t, "bd-incr-authfallback-", `for a in "$@"; do case "$a" in --snapshot=*) echo "pg_dump: error: could not import snapshot" >&2; exit 1;; esac; done
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          await sql(url, "drop table auth.identities;");
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public", "auth"], databaseUrl: url, auth: "on" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode) } },
          );
          assert.deepEqual(modes, ["plain"]);
          assert.deepEqual(manifest.auth, { status: "failed", reason: "no_auth_schema" });
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
        // 反过来:快照时 auth 里只有一张表(结论是"没备上"),之后补上第二张、退回普通 dump,两张都在 dump 里了
        const second = new pg.Client({ connectionString: url });
        await second.connect();
        try {
          await second.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await second.query("select pg_export_snapshot() as id");
          await sql(url, "create table auth.identities (id uuid primary key);");
          const mem = memoryStore();
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public", "auth"], databaseUrl: url, auth: "on" },
            { store: mem.store, incremental: { snapshotId: id } },
          );
          assert.deepEqual(manifest.auth, { status: "skipped", reason: "schemas_include_auth" });
        } finally {
          await second.query("rollback").catch(() => {});
          await second.end();
          await sql(url, "drop schema if exists auth cascade;");
        }
      });

      await t.test("a plain retry after a full connection pool re-reads metadata before every attempt", async (t) => {
        // 导入快照的 dump 失败、退回普通 dump;第一次普通重导撞上"连接满了",两次尝试之间有人删了 auth.identities。
        // 第二次成功的那份里没有这张表,manifest 和 Auth 结论要按第二次之前重读的元数据来
        await sql(url, "create schema auth; create table auth.users (id uuid primary key); create table auth.identities (id uuid primary key);");
        const marker = join(mkdtempSync(join(tmpdir(), "bd-incr-retry-")), "first-plain-attempt");
        t.after(() => rmSync(dirname(marker), { recursive: true, force: true }));
        process.env.BACKUPDRILL_TEST_DB_URL = url;
        process.env.BACKUPDRILL_TEST_MARKER = marker;
        t.after(() => { delete process.env.BACKUPDRILL_TEST_DB_URL; delete process.env.BACKUPDRILL_TEST_MARKER; });
        usePgDumpWrapper(t, "bd-incr-retry-", `for a in "$@"; do case "$a" in --version) exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@";; --snapshot=*) echo "pg_dump: error: could not import snapshot" >&2; exit 1;; esac; done
if [ ! -e "$BACKUPDRILL_TEST_MARKER" ]; then
  touch "$BACKUPDRILL_TEST_MARKER"
  psql "$BACKUPDRILL_TEST_DB_URL" -qc "drop table auth.identities" >/dev/null
  echo "pg_dump: error: connection failed: FATAL: sorry, too many connections for role" >&2
  exit 1
fi
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public", "auth"], databaseUrl: url, auth: "on" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode) } },
          );
          assert.deepEqual(modes, ["plain"]);
          assert.ok(!manifest.database.tables.some((table) => table.schema === "auth" && table.name === "identities"));
          assert.deepEqual(manifest.auth, { status: "failed", reason: "no_auth_schema" });
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
          await sql(url, "drop schema if exists auth cascade;");
        }
      });

      await t.test("the last matching schema renamed after the dump: the backup is as of the snapshot and completes", async () => {
        // pg_dump 在快照里导完之后、转储后的复核之前,唯一匹配的 schema 改了名:复核一个都匹配不上,
        // 但 dump 和 manifest 都是快照那一刻的,备份照常完成(普通路径照旧失败)
        await sql(url, "create schema solo_a; create table solo_a.t (id int primary key);");
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          const mem = memoryStore();
          const createSnapshot = mem.store.createSnapshot;
          mem.store.createSnapshot = async (name) => {
            const writer = await createSnapshot(name);
            const uploadDump = writer.uploadDump;
            writer.uploadDump = (body, size) => {
              const upload = uploadDump(body, size);
              return { ...upload, done: upload.done.then(() => sql(url, "alter schema solo_a rename to other_b;")) };
            };
            return writer;
          };
          const modes = [];
          const manifest = await runBackup({ projectName: "demo", schemas: ["solo_*"], databaseUrl: url },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["snapshot"]);
          assert.ok(manifest.database.tables.some((table) => table.schema === "solo_a"), "the snapshot's schema is in the manifest");
          assert.ok((await restoredListOf(mem.files.get("dump.pgcustom"))).includes("solo_a"));
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
          await sql(url, "drop schema if exists solo_a cascade; drop schema if exists other_b cascade;");
        }
      });

      await t.test("a one-time connection or BEGIN failure while reading under the snapshot falls back to the usual backup", async (t) => {
        // 钩子路径多开的那条读元数据的连接一时连不上、BEGIN 失败:客户这次的全量照常按普通方式完成,不跟着失败
        for (const failing of ["connect", "begin"]) {
          const coordinator = new pg.Client({ connectionString: url });
          await coordinator.connect();
          try {
            await coordinator.query("begin isolation level repeatable read read only");
            const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
            let failed = false;
            const realConnect = pg.Client.prototype.connect;
            const realQuery = pg.Client.prototype.query;
            const connectMock = t.mock.method(pg.Client.prototype, "connect", function (...args) {
              if (failing === "connect" && !failed) {
                failed = true;
                return Promise.reject(new Error("Connection terminated unexpectedly"));
              }
              return realConnect.apply(this, args);
            });
            const queryMock = t.mock.method(pg.Client.prototype, "query", function (...args) {
              if (failing === "begin" && !failed && typeof args[0] === "string" && args[0].startsWith("begin isolation level repeatable read")) {
                failed = true;
                return Promise.reject(new Error("Connection terminated unexpectedly"));
              }
              return realQuery.apply(this, args);
            });
            const mem = memoryStore();
            const modes = [];
            try {
              const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
                { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode) } });
              assert.ok(failed, `the ${failing} failure was injected`);
              assert.deepEqual(modes, ["plain"], failing);
              assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
            } finally {
              connectMock.mock.restore();
              queryMock.mock.restore();
            }
          } finally {
            await coordinator.query("rollback").catch(() => {});
            await coordinator.end();
          }
        }
      });

      await t.test("a role at its connection limit: the caller is told at once, lets go, and the usual backup gets through on a retry", async (t) => {
        // 调用方(像 worker 的协调连接)占着角色唯一的连接名额:引擎读快照那条连不上(53300),马上报 plain 并说快照可以放了;
        // 调用方像 worker 那样收到"可以放快照"才放,而且放得慢一点:普通路径第一次连接也撞上 53300,稍等再试才成
        await sql(url, "create role limited login password 'pw' connection limit 1; grant usage on schema public to limited; grant select on all tables in schema public to limited;");
        t.after(() => sql(url, "drop owned by limited; drop role limited;"));
        const limitedUrl = url.replace("postgres:pw@", "limited:pw@");
        const coordinator = new pg.Client({ connectionString: limitedUrl });
        await coordinator.connect();
        let released;
        const release = () => (released ??= (async () => {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        })());
        const realConnect = pg.Client.prototype.connect;
        let refused = 0;
        let releasable = false;
        const connectMock = t.mock.method(pg.Client.prototype, "connect", async function (...args) {
          try {
            return await realConnect.apply(this, args);
          } catch (error) {
            if (error?.code === "53300") {
              refused++;
              // 像 worker 那样等"可以放快照"才放,而且等到普通路径第一次连接确实被拒之后才放:重试一定被测到
              if (releasable) void release();
            }
            throw error;
          }
        });
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: limitedUrl }, { store: mem.store, incremental: {
            snapshotId: id,
            onDumpMode: (mode) => modes.push(mode),
            onSnapshotReleasable: () => { releasable = true; },
          } });
          assert.deepEqual(modes, ["plain"]);
          assert.ok(refused >= 2, `the snapshot read and the first usual connect were both refused (${refused})`);
          assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
          assert.ok(manifest.database.tables.some((table) => table.name === "items"));
        } finally {
          connectMock.mock.restore();
          await release();
        }
      });

      await t.test("on the usual path a full pool is retried as one group: Supavisor's limit error, and a rename during the wait", async (t) => {
        const realConnect = pg.Client.prototype.connect;
        const supavisorFull = () => Object.assign(new Error("Max client connections reached"), { code: "XX000" });
        // 不经过下面的替身直接连库(改表名用)
        const realQueryOn = async (target, text) => {
          const client = new pg.Client({ connectionString: target });
          await realConnect.call(client);
          try {
            await client.query(text);
          } finally {
            await client.end();
          }
        };
        for (const scenario of ["supavisor", "rename"]) {
          const coordinator = new pg.Client({ connectionString: url });
          await coordinator.connect();
          let calls = 0;
          const connectMock = t.mock.method(pg.Client.prototype, "connect", async function (...args) {
            calls++;
            // 第 1 次是读快照的那条:连接池满了,快照用不了
            if (calls === 1) throw supavisorFull();
            // supavisor:普通路径第一次连库也撞上池满,稍等再试
            if (scenario === "supavisor" && calls === 2) throw supavisorFull();
            // rename:读完表清单、读授权那次池满;等待期间有人把表改了名,重试要把表清单和授权一起重读
            if (scenario === "rename" && calls === 3) {
              await realQueryOn(url, "alter table public.items rename to items_renamed;");
              throw supavisorFull();
            }
            return realConnect.apply(this, args);
          });
          try {
            await coordinator.query("begin isolation level repeatable read read only");
            const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
            const mem = memoryStore();
            const modes = [];
            const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
              { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode) } });
            assert.deepEqual(modes, ["plain"], scenario);
            const names = manifest.database.tables.map((table) => table.name);
            if (scenario === "rename") {
              assert.ok(names.includes("items_renamed") && !names.includes("items"), `the table list was re-read with the grants: ${names}`);
              assert.ok((await restoredListOf(mem.files.get("dump.pgcustom"))).includes("items_renamed"));
            } else {
              assert.ok(names.includes("items"));
            }
          } finally {
            connectMock.mock.restore();
            await coordinator.query("rollback").catch(() => {});
            await coordinator.end();
            if (scenario === "rename") await sql(url, "alter table if exists public.items_renamed rename to items;");
          }
        }
      });

      await t.test("Session pooler limit errors are retried too, from the driver and from pg_dump", async (t) => {
        const realConnect = pg.Client.prototype.connect;
        for (const text of [
          "EMAXCONNSESSION: max clients reached in session mode",
          "MaxClientsInSessionMode: max clients reached",
          // 连多个地址时,名额满的那句可能在第二行
          "connection to server at \"10.0.0.1\", port 5432 failed: timeout\nconnection to server at \"10.0.0.2\", port 5432 failed: FATAL: (EMAXCONNSESSION) max clients reached",
        ]) {
          let calls = 0;
          const connectMock = t.mock.method(pg.Client.prototype, "connect", async function (...args) {
            calls++;
            // 读快照那条和普通路径第一次连库都撞上 Session pooler 的名额满
            if (calls <= 2) throw Object.assign(new Error(text), { code: "XX000" });
            return realConnect.apply(this, args);
          });
          try {
            const mem = memoryStore();
            const modes = [];
            const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
              { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpMode: (mode) => modes.push(mode) } });
            assert.deepEqual(modes, ["plain"], text);
            assert.ok(calls >= 3, text);
            assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
          } finally {
            connectMock.mock.restore();
          }
        }
      });

      await t.test("a ruled-out snapshot: pg_dump hits the pool limit, a table is renamed while it waits, and the retry re-reads the table list", async (t) => {
        const marker = join(mkdtempSync(join(tmpdir(), "bd-incr-ruledout-")), "first-plain-attempt");
        t.after(() => rmSync(dirname(marker), { recursive: true, force: true }));
        process.env.BACKUPDRILL_TEST_DB_URL = url;
        process.env.BACKUPDRILL_TEST_MARKER = marker;
        t.after(() => { delete process.env.BACKUPDRILL_TEST_DB_URL; delete process.env.BACKUPDRILL_TEST_MARKER; });
        // 第一次普通 pg_dump:等待前有人把表改了名,pg_dump 报 Session pooler 的名额满(只有文字);第二次照常导
        usePgDumpWrapper(t, "bd-incr-ruledout-", `for a in "$@"; do case "$a" in --version) exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@";; esac; done
if [ ! -e "$BACKUPDRILL_TEST_MARKER" ]; then
  touch "$BACKUPDRILL_TEST_MARKER"
  psql "$BACKUPDRILL_TEST_DB_URL" -qc "alter table public.items rename to items_renamed; grant select on public.items_renamed to anon" >/dev/null
  echo "pg_dump: error: connection to server failed: FATAL: (EMAXCONNSESSION) max clients reached in session mode" >&2
  exit 1
fi
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        await sql(url, "do $$ begin if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if; end $$;");
        try {
          const mem = memoryStore();
          const modes = [];
          // 快照号对不上任何快照:一开始就用不了,整次走普通方式
          const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["plain"]);
          const names = manifest.database.tables.map((table) => table.name);
          assert.ok(names.includes("items_renamed") && !names.includes("items"), `the table list was re-read before the retry: ${names}`);
          assert.ok((await restoredListOf(mem.files.get("dump.pgcustom"))).includes("items_renamed"));
          // 授权也重读了:等待期间加的授权在成功那次的前后都在,要记下
          const renamed = manifest.database.grants.find((g) => g.kind === "table" && g.name === "items_renamed");
          assert.deepEqual(renamed?.privileges.anon, ["SELECT"]);
        } finally {
          await sql(url, "revoke all on public.items_renamed from anon; alter table if exists public.items_renamed rename to items;").catch(() => {});
        }
      });

      await t.test("a ruled-out snapshot: Auth is re-decided on every retry, also when auth leaves the scope again", async (t) => {
        // 备份范围 public + a*:一开始没有 auth;第一次普通 pg_dump 失败前建了 auth(两张表),第二次失败前又删了,
        // 第三次成功的那份里没有 auth,Auth 结论要回到"没备上",不能留着第二次重读时的"主 dump 带着 Auth"
        await sql(url, "create schema app_x; create table app_x.t (id int primary key);");
        const dir = mkdtempSync(join(tmpdir(), "bd-incr-authflip-"));
        t.after(() => rmSync(dir, { recursive: true, force: true }));
        process.env.BACKUPDRILL_TEST_DB_URL = url;
        process.env.BACKUPDRILL_TEST_DIR = dir;
        t.after(() => { delete process.env.BACKUPDRILL_TEST_DB_URL; delete process.env.BACKUPDRILL_TEST_DIR; });
        usePgDumpWrapper(t, "bd-incr-authflip-", `for a in "$@"; do case "$a" in --version) exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@";; esac; done
if [ ! -e "$BACKUPDRILL_TEST_DIR/one" ]; then
  touch "$BACKUPDRILL_TEST_DIR/one"
  psql "$BACKUPDRILL_TEST_DB_URL" -qc "create schema auth; create table auth.users (id uuid primary key); create table auth.identities (id uuid primary key)" >/dev/null
  echo "pg_dump: error: FATAL: sorry, too many clients already" >&2
  exit 1
fi
if [ ! -e "$BACKUPDRILL_TEST_DIR/two" ]; then
  touch "$BACKUPDRILL_TEST_DIR/two"
  psql "$BACKUPDRILL_TEST_DB_URL" -qc "drop schema auth cascade" >/dev/null
  echo "pg_dump: error: FATAL: sorry, too many clients already" >&2
  exit 1
fi
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        try {
          const mem = memoryStore();
          const modes = [];
          const manifest = await runBackup({ projectName: "demo", schemas: ["public", "a*"], databaseUrl: url, auth: "on" },
            { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpMode: (mode) => modes.push(mode) } });
          assert.deepEqual(modes, ["plain"]);
          assert.ok(!manifest.database.schemas.includes("auth"));
          // 最后那份 dump 里没有 auth:结论回到另备 auth.dump 那条路的判断(2.16.3 起快照用不了时走引擎自己的快照,
          // 这里的目标放不了 auth.dump),不能留着第二次重读时的"主 dump 带着 Auth"
          assert.deepEqual(manifest.auth, { status: "failed", reason: "unsupported_destination" });
        } finally {
          await sql(url, "drop schema if exists auth cascade; drop schema if exists app_x cascade;");
        }
      });

      await t.test("when the snapshot is ruled out up front, the caller hears 'releasable' once and 'read end' once", async () => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        await coordinator.query("begin isolation level repeatable read read only");
        const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
        await coordinator.query("rollback");
        await coordinator.end();
        const events = [];
        const mem = memoryStore();
        await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url }, { store: mem.store, incremental: {
          snapshotId: id,
          onDumpMode: (mode) => events.push(`mode ${mode}`),
          onSnapshotReleasable: () => events.push("releasable"),
          onDumpReadEnd: () => events.push("read end"),
        } });
        assert.deepEqual(events, ["mode plain", "releasable", "read end"]);
      });

      await t.test("a snapshot that cannot be imported at all: the whole backup runs the usual way and says plain", async () => {
        // 调用方已经放掉了快照:元数据读不到快照,主 dump 也不导入它
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        await coordinator.query("begin isolation level repeatable read read only");
        const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
        await coordinator.query("rollback");
        await coordinator.end();
        await sql(url, "create table public.after_release (id int primary key);");
        try {
          const mem = memoryStore();
          const modes = [];
          const events = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (mode) => modes.push(mode), onDumpReadEnd: () => events.push("read end") } },
          );
          assert.deepEqual(modes, ["plain"]);
          assert.deepEqual(events, ["read end"]);
          assert.ok(manifest.database.tables.some((table) => table.name === "after_release"));
        } finally {
          await sql(url, "drop table if exists public.after_release;");
        }
      });

      await t.test("a throwing hook getter warns once and the backup still completes", async (t) => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          const warn = t.mock.method(log, "warn", () => {});
          for (const hook of ["tap", "onDumpMode", "onDumpReadEnd", "onSnapshotReleasable"]) {
            const mem = memoryStore();
            const manifest = await runBackup(
              { projectName: "demo", schemas: ["public"], databaseUrl: url },
              { store: mem.store, incremental: { snapshotId: id, get [hook]() { throw new Error(`${hook} getter broke`); } } },
            );
            assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
            assert.equal(warn.mock.callCount(), 1, hook);
            assert.match(warn.mock.calls[0].arguments[0], new RegExp(`${hook} getter broke`));
            warn.mock.resetCalls();
          }
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("a snapshot that cannot be imported falls back to a plain dump and says so", async () => {
        const mem = memoryStore();
        const modes = [];
        const taps = [];
        let readEnds = 0;
        const manifest = await runBackup(
          { projectName: "demo", schemas: ["public"], databaseUrl: url },
          { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", tap: (copy) => taps.push(readAll(copy).catch((e) => e)),
            onDumpMode: (m) => modes.push(m), onDumpReadEnd: () => { readEnds++; } } },
        );
        assert.deepEqual(modes, ["plain"]);
        // 快照在读元数据时就导入不了:主 dump 不再先试一次导入,直接按普通方式导,只有这一次尝试
        // (导入快照的 dump 失败后重导的那条路,见"a plain fallback re-reads them")
        assert.equal(readEnds, 1);
        assert.ok(mem.files.get("dump.pgcustom").length > 0);
        const results = await Promise.all(taps);
        assert.equal(results.length, 1);
        assert.ok(results[0].equals(mem.files.get("dump.pgcustom")));
        assert.equal(createHash("sha256").update(results[0]).digest("hex"), manifest.dump.sha256);
      });

      await t.test("a tap or mode callback that fails never fails the backup", async () => {
        for (const incremental of [
          { snapshotId: "00000003-0000000F-1", tap: () => { throw new Error("tap broke"); }, onDumpMode: () => { throw new Error("mode broke"); } },
          { snapshotId: "00000003-0000000F-1", tap: async () => { throw new Error("async tap broke"); },
            onDumpMode: async () => { throw new Error("async mode broke"); } },
        ]) {
          const mem = memoryStore();
          const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url }, { store: mem.store, incremental });
          assert.ok(mem.files.get("dump.pgcustom").length > 0);
          assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
        }
      });

      await t.test("without hooks the backup is unchanged", async () => {
        const mem = memoryStore();
        const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url }, { store: mem.store });
        assert.ok(mem.files.get("dump.pgcustom").length > 0);
        assert.equal(manifest.dump.format, "custom");
      });

      await t.test("onDumpReadEnd fires when pg_dump exits, even while its output pipe stays open", async (t) => {
        // 包一层 pg_dump:真的 pg_dump 退出后留一个后台进程拿着标准输出 2 秒(管道还没关)
        usePgDumpWrapper(t, "bd-incr-readend-", `case "$*" in *--snapshot=*) ;; *) exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@";; esac
"$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
status=$?
(sleep 2) &
exit $status
`);
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          let readEndAt;
          let outputClosedAt;
          const store = memoryStore().store;
          const upload = store.createSnapshot;
          store.createSnapshot = async (name) => {
            const writer = await upload(name);
            const uploadDump = writer.uploadDump;
            writer.uploadDump = (body, size) => {
              body.once("end", () => { outputClosedAt = Date.now(); });
              return uploadDump(body, size);
            };
            return writer;
          };
          await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store, incremental: { snapshotId: id, onDumpReadEnd: () => { readEndAt = Date.now(); } } });
          assert.ok(readEndAt !== undefined && outputClosedAt !== undefined);
          assert.ok(outputClosedAt - readEndAt >= 1000, `read end ${outputClosedAt - readEndAt} ms before the pipe closed`);
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("onDumpReadEnd fires when pg_dump exits, before the upload finishes", async () => {
        // 上传卡着(还没读完 dump 流就不结束)时,pg_dump 一退出就要通知:调用方据此不再拖着读源库和快照
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          let readEnded;
          const readEnd = new Promise((resolve) => { readEnded = resolve; });
          const events = [];
          const files = new Map();
          const store = {
            createSnapshot: async () => ({
              dumpKey: "example/demo/snap/dump.pgcustom",
              storageFiles: null,
              describe: (file) => file,
              uploadDump: (body) => ({
                done: (async () => {
                  const chunks = [];
                  for await (const chunk of body) chunks.push(chunk);
                  // dump 的字节都收到了,但上传要等 pg_dump 退出的通知到了才算完
                  await readEnd;
                  events.push("upload done");
                  files.set("dump.pgcustom", Buffer.concat(chunks));
                })(),
                abort: async () => {},
              }),
              writeRecoveryDoc: async () => {},
              writeManifest: async () => {},
            }),
            openSnapshot: async () => { throw new Error("write-only test store"); },
          };
          const counts = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store, incremental: { snapshotId: id, onDumpReadEnd: () => { events.push("read end"); counts.push(1); readEnded(); } } },
          );
          assert.deepEqual(events, ["read end", "upload done"]);
          assert.equal(counts.length, 1);
          assert.equal(createHash("sha256").update(files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
        // 回调出错不影响备份,连转不成字符串的错误对象也一样
        for (const broken of [() => { throw new Error("read end broke"); }, async () => { throw Object.create(null); }]) {
          const mem = memoryStore();
          const manifest = await runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpReadEnd: broken } });
          assert.ok(mem.files.get("dump.pgcustom").length > 0);
          assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
        }
      });

      await t.test("with Auth on: the Auth dump imports the same caller snapshot", async (t) => {
        await sql(url, SETUP);
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          // 快照之后注册的用户不在 Auth 备份里
          await sql(url, "insert into auth.users (id, email) values ('55555555-5555-5555-5555-555555555555', 'late@example.test')");
          const mem = readableMemoryStore();
          const modes = [];
          let markAuthBuffered;
          const authBuffered = new Promise((resolve) => { markAuthBuffered = resolve; });
          let finishAuthUpload;
          const authUploadAllowed = new Promise((resolve) => { finishAuthUpload = resolve; });
          const writer = await mem.store.createSnapshot();
          mem.store.createSnapshot = async () => writer;
          writer.uploadAuthDump = (body) => ({
            done: (async () => {
              const dump = await readAll(body);
              markAuthBuffered();
              // Auth 已经读完源库,持有快照的事务不该因为上传还没完成而继续开着
              await authUploadAllowed;
              mem.files.set("auth.dump", dump);
            })(),
            abort: async () => {},
          });
          // Auth 的 pg_dump 等测试放行才起步:主 dump 读完的通知要先到(不等 Auth),
          // "可以放掉快照"的通知要等 Auth 导入快照之后才到;收到它就放掉快照,Auth 照样备上
          const wrapDir = usePgDumpWrapper(t, "bd-incr-auth-late-$`-", `gate="$(dirname "$0")/go"
case "$*" in *--table=auth.*) while [ ! -e "$gate" ]; do sleep 0.05; done;; esac
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
          const gate = join(wrapDir, "go");
          const events = [];
          let markReleased;
          const released = new Promise((resolve) => { markReleased = resolve; });
          const backup = runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m),
              onDumpReadEnd: () => {
                events.push("read end");
                // 主 dump 读完时 Auth 还没起步:这时还不能放快照;放行 Auth
                writeFileSync(gate, "");
              },
              onSnapshotReleasable: () => {
                events.push("releasable");
                markReleased(coordinator.query("rollback"));
              } } },
          );
          let deadline;
          try {
            await Promise.race([
              Promise.all([authBuffered, released]),
              backup.then(() => assert.fail("the backup finished while the Auth upload was blocked")),
              new Promise((_, reject) => {
                deadline = setTimeout(() => reject(new Error("the snapshot wasn't released while the Auth upload was blocked")), 30_000);
              }),
            ]);
            assert.deepEqual(events, ["read end", "releasable"]);
            assert.ok(!mem.files.has("auth.dump"));
          } finally {
            clearTimeout(deadline);
            // 断言失败也放行两边,让备份收尾后再关数据库连接
            finishAuthUpload();
            writeFileSync(gate, "");
            await backup.catch(() => {});
          }
          const manifest = await backup;
          assert.deepEqual(events, ["read end", "releasable"]);
          assert.deepEqual(modes, ["snapshot"]);
          assert.equal(manifest.auth.status, "included", JSON.stringify(manifest.auth));
          assert.deepEqual(manifest.auth.rows, { users: 4, identities: 4 });
          // 看归档本身:快照之后注册的用户不在里面
          const dir = mkdtempSync(join(tmpdir(), "bd-incr-auth-"));
          let stdout;
          try {
            const file = join(dir, "auth.dump");
            writeFileSync(file, mem.files.get("auth.dump"));
            ({ stdout } = await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["--data-only", "-f", "-", file], { maxBuffer: 64 * 1024 * 1024 }));
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
          assert.ok(String(stdout).includes("pw@example.test"), "the Auth archive has the users from the snapshot");
          assert.ok(!String(stdout).includes("late@example.test"), "a user registered after the snapshot must not be in the Auth archive");
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      // 2.16.3 起:钩子路径上调用方的快照用不了时,另备 auth.dump 的项目改用引擎自己的快照,客户这天的备份照样带 Auth
      const authArchiveText = async (mem) => {
        const dir = mkdtempSync(join(tmpdir(), "bd-incr-auth-own-"));
        try {
          const file = join(dir, "auth.dump");
          writeFileSync(file, mem.files.get("auth.dump"));
          const { stdout } = await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["--data-only", "-f", "-", file], { maxBuffer: 64 * 1024 * 1024 });
          return String(stdout);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      const assertAuthIncluded = (manifest, mem) => {
        assert.equal(manifest.auth.status, "included", JSON.stringify(manifest.auth));
        assert.ok(manifest.auth.rows.users >= 4, JSON.stringify(manifest.auth.rows));
        assert.ok(mem.files.get("auth.dump")?.length > 0, "auth.dump is in the snapshot");
        assert.equal(createHash("sha256").update(mem.files.get("auth.dump")).digest("hex"), manifest.auth.dump.sha256);
        assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
      };

      await t.test("with Auth on: a snapshot that cannot be imported falls back to the engine's own snapshot, Auth included", async () => {
        const mem = readableMemoryStore();
        const modes = [];
        const events = [];
        const manifest = await runBackup(
          { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
          { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpMode: (m) => modes.push(m),
            onDumpReadEnd: () => events.push("read end"), onSnapshotReleasable: () => events.push("releasable") } },
        );
        // 调用方只听到一次 plain(之后不再说 snapshot)、一次"可以放快照"(在任何 pg_dump 之前),读完照常报
        assert.deepEqual(modes, ["plain"]);
        assert.deepEqual(events, ["releasable", "read end"]);
        assertAuthIncluded(manifest, mem);
        assert.ok((await authArchiveText(mem)).includes("pw@example.test"));
      });

      await t.test("with Auth on: connections full while reading under the snapshot, the backup still has Auth", async (t) => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        const realConnect = pg.Client.prototype.connect;
        let refused = 0;
        // 引擎在调用方快照里读元数据的那条连接撞上名额满(53300);之后的连接照常
        const connectMock = t.mock.method(pg.Client.prototype, "connect", async function (...args) {
          if (refused === 0) {
            refused++;
            throw Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
          }
          return realConnect.apply(this, args);
        });
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          const mem = readableMemoryStore();
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m),
              onSnapshotReleasable: () => void coordinator.query("rollback").catch(() => {}) } },
          );
          assert.equal(refused, 1);
          assert.deepEqual(modes, ["plain"]);
          assertAuthIncluded(manifest, mem);
        } finally {
          connectMock.mock.restore();
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("with Auth on: metadata reads the snapshot but the Auth export can't import it; the whole backup moves to the engine's own snapshot", async (t) => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        const realQuery = pg.Client.prototype.query;
        let imports = 0;
        // 第一次导入调用方快照(读元数据)照常;第二次(Auth 导出前的统计)导入失败,像经连接池时那样
        const queryMock = t.mock.method(pg.Client.prototype, "query", function (...args) {
          const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
          if (typeof text === "string" && /^set transaction snapshot/i.test(text) && ++imports === 2) {
            return Promise.reject(new Error("invalid snapshot identifier"));
          }
          return realQuery.apply(this, args);
        });
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          // 调用方快照之后注册的用户:改用引擎自己的快照后,它就在 Auth 归档里(这份备份和调用方的快照无关了)
          await sql(url, "insert into auth.users (id, email) values ('66666666-6666-6666-6666-666666666666', 'after-export@example.test')");
          const mem = readableMemoryStore();
          const modes = [];
          const events = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m),
              onDumpReadEnd: () => events.push("read end"), onSnapshotReleasable: () => events.push("releasable") } },
          );
          assert.ok(imports >= 3, `metadata, the failed Auth import, then the engine's own snapshot (${imports})`);
          assert.deepEqual(modes, ["plain"]);
          assert.deepEqual(events, ["releasable", "read end"]);
          assertAuthIncluded(manifest, mem);
          assert.ok((await authArchiveText(mem)).includes("after-export@example.test"), "the backup is from the engine's own snapshot");
        } finally {
          queryMock.mock.restore();
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
          await sql(url, "delete from public.profiles where id = '66666666-6666-6666-6666-666666666666'; delete from auth.users where id = '66666666-6666-6666-6666-666666666666'").catch(() => {});
        }
      });

      await t.test("with Auth on: auth enters the backup scope between the snapshot and the re-read; the conclusion follows the re-read", async (t) => {
        // 调用方快照里 auth 还叫 zz_auth(不在 public + a* 里),之后改回 auth:重读元数据时 auth 进了范围,
        // 主 dump 自己带着 Auth,不另备 auth.dump。重读发生在 Auth 结论初始化之前会直接抛错(审查第 1 轮)
        await sql(url, "alter schema auth rename to zz_auth");
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        const realQuery = pg.Client.prototype.query;
        let imports = 0;
        const queryMock = t.mock.method(pg.Client.prototype, "query", function (...args) {
          const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
          if (typeof text === "string" && /^set transaction snapshot/i.test(text) && ++imports === 2) {
            return Promise.reject(new Error("invalid snapshot identifier"));
          }
          return realQuery.apply(this, args);
        });
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          await sql(url, "alter schema zz_auth rename to auth");
          const mem = readableMemoryStore();
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public", "a*"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m) } },
          );
          assert.deepEqual(modes, ["plain"]);
          assert.ok(manifest.database.schemas.includes("auth"), manifest.database.schemas.join(","));
          assert.deepEqual(manifest.auth, { status: "skipped", reason: "schemas_include_auth" });
          assert.ok(!mem.files.has("auth.dump"));
        } finally {
          queryMock.mock.restore();
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
          await sql(url, "do $r$ begin if to_regnamespace('zz_auth') is not null then alter schema zz_auth rename to auth; end if; end $r$").catch(() => {});
        }
      });

      // 主 dump 在调用方快照里起不来、要改用自己的快照重做 Auth:第一次的 Auth 上传和第二次写同一个键,
      // 第二次要等第一次完全收尾;等不到就不重做 Auth(审查第 1 轮)
      const failFirstMainDump = (t, prefix) => usePgDumpWrapper(t, prefix, `failed="$(dirname "$0")/failed"
for arg do
  if [ "$arg" = "--schema=public" ] && [ ! -e "$failed" ]; then
    : > "$failed" || exit 2
    echo "test dump failed before writing" >&2
    exit 1
  fi
done
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
      const exportSnapshot = async () => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        await coordinator.query("begin isolation level repeatable read read only");
        const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
        return { coordinator, id };
      };

      await t.test("with Auth on: the redo of the Auth export waits until the first Auth upload has fully settled", async (t) => {
        failFirstMainDump(t, "bd-incr-auth-settle-");
        const { coordinator, id } = await exportSnapshot();
        try {
          const mem = readableMemoryStore();
          const writer = await mem.store.createSnapshot();
          mem.store.createSnapshot = async () => writer;
          const original = writer.uploadAuthDump.bind(writer);
          const order = [];
          let calls = 0;
          writer.uploadAuthDump = (body) => {
            const call = ++calls;
            order.push(`start ${call}`);
            const upload = original(body);
            if (call !== 1) return upload;
            // 第一次的上传叫停之后还要过一会儿才收尾(像在途的请求)
            return {
              done: upload.done.finally(async () => {
                await new Promise((resolve) => setTimeout(resolve, 500));
                order.push("first settled");
              }),
              abort: () => upload.abort(),
            };
          };
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m) } },
          );
          assert.deepEqual(order, ["start 1", "first settled", "start 2"]);
          assert.deepEqual(modes, ["plain"]);
          assertAuthIncluded(manifest, mem);
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("with Auth on: if the first Auth upload never settles, Auth isn't redone and the backup completes without it", async (t) => {
        failFirstMainDump(t, "bd-incr-auth-stuck-");
        const previous = AUTH_TIMEOUTS.retrySettleMs;
        AUTH_TIMEOUTS.retrySettleMs = 300;
        t.after(() => { AUTH_TIMEOUTS.retrySettleMs = previous; });
        const { coordinator, id } = await exportSnapshot();
        try {
          const mem = readableMemoryStore();
          const writer = await mem.store.createSnapshot();
          mem.store.createSnapshot = async () => writer;
          const original = writer.uploadAuthDump.bind(writer);
          let calls = 0;
          writer.uploadAuthDump = (body) => {
            calls++;
            const upload = original(body);
            if (calls !== 1) return upload;
            upload.done.catch(() => {});
            // 第一次的上传叫停了也一直不收尾
            return { done: new Promise(() => {}), abort: () => upload.abort() };
          };
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m) } },
          );
          assert.equal(calls, 1, "no second Auth export into the same key");
          assert.deepEqual(modes, ["plain"]);
          assert.deepEqual(manifest.auth, { status: "skipped", reason: "snapshot_unavailable" });
          assert.equal(createHash("sha256").update(mem.files.get("dump.pgcustom")).digest("hex"), manifest.dump.sha256);
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });

      await t.test("with Auth on: another failure before the first main dump byte moves to the engine's own snapshot, Auth included", async (t) => {
        const coordinator = new pg.Client({ connectionString: url });
        await coordinator.connect();
        try {
          await coordinator.query("begin isolation level repeatable read read only");
          const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
          // 只让第一次主 dump 在启动时失败:快照本身有效,第二次应走普通导出
          usePgDumpWrapper(t, "bd-incr-auth-fallback-", `failed="$(dirname "$0")/failed"
for arg do
  if [ "$arg" = "--schema=public" ] && [ ! -e "$failed" ]; then
    : > "$failed" || exit 2
    echo "test dump failed before writing" >&2
    exit 1
  fi
done
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
          const mem = readableMemoryStore();
          const writer = await mem.store.createSnapshot();
          mem.store.createSnapshot = async () => writer;
          const authUpload = t.mock.method(writer, "uploadAuthDump");
          const modes = [];
          const events = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
            { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m),
              onDumpReadEnd: () => events.push("read end"), onSnapshotReleasable: () => events.push("releasable") } },
          );
          // 失败那次和改用引擎自己快照的那次各传一份 Auth;最后算数的是第二份
          assert.equal(authUpload.mock.callCount(), 2);
          assertAuthIncluded(manifest, mem);
          assert.deepEqual(modes, ["plain"]);
          // 失败那次:读完、可以放快照;改用自己的快照之前再说一次可以放(失败可能发生在 pg_dump 起来之前);
          // 之后那次只报读完
          assert.deepEqual(events.filter((e) => e === "read end").length, 2, events.join(","));
          assert.ok(events.filter((e) => e === "releasable").length >= 1, events.join(","));
          assert.equal(events.at(-1), "read end", events.join(","));
        } finally {
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
        }
      });
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", id]).catch(() => {});
    }
  });

test("a tap that falls behind is cut off on its own; the dump keeps flowing", async () => {
  const { feedTap, TAP_BUFFER_LIMIT } = await import("../dist/backup.js");
  const copy = () => new Readable({ read() {} });
  const tap = copy();
  const failed = new Promise((resolve) => tap.on("error", resolve));
  const chunk = Buffer.alloc(1024 * 1024);
  for (let written = 0; written <= TAP_BUFFER_LIMIT + 2 * chunk.length; written += chunk.length) feedTap(tap, chunk);
  assert.match((await failed).message, /fell more than \d+ bytes behind/);
  assert.ok(tap.destroyed);
  feedTap(tap, chunk); // 断开之后再喂也不抛错

  // 积压正好等于上限时不断开,多 1 字节就断开:每个字节只算一次
  const exact = copy();
  exact.on("error", () => {});
  feedTap(exact, Buffer.alloc(TAP_BUFFER_LIMIT));
  assert.ok(!exact.destroyed);
  feedTap(exact, Buffer.alloc(1));
  assert.ok(exact.destroyed);

  // 最后一块就越界时也要断开:放进去之后再算积压,不等下一块
  const last = copy();
  last.on("error", () => {});
  feedTap(last, Buffer.alloc(TAP_BUFFER_LIMIT + 1));
  assert.ok(last.destroyed);

  // 读走的部分不算积压
  const drained = copy();
  drained.on("error", () => {});
  feedTap(drained, Buffer.alloc(TAP_BUFFER_LIMIT));
  drained.read(TAP_BUFFER_LIMIT);
  feedTap(drained, Buffer.alloc(1024));
  assert.ok(!drained.destroyed);
});

test("the tap gets its own bytes, and a malformed snapshot ID is refused before any work", async () => {
  const { feedTap } = await import("../dist/backup.js");
  const tap = new Readable({ read() {} });
  const chunk = Buffer.from("dump bytes");
  feedTap(tap, chunk);
  tap.read().fill(0); // 消费者就地改了它读到的缓冲区
  assert.equal(chunk.toString(), "dump bytes", "the uploaded bytes are not the tap's");
  for (const snapshotId of ["", "not a snapshot", "00000003-0000000F-1; drop"]) {
    await assert.rejects(
      runBackup({ projectName: "demo", schemas: ["public"], databaseUrl: "postgresql://u:p@127.0.0.1:1/db" }, { incremental: { snapshotId } }),
      /exported snapshot ID/,
    );
  }
});

test("the library exports the archive tool guard the worker's shadow day uses before reading a dump", async () => {
  const { guardArchiveTool } = await import("../dist/lib.js");
  assert.equal(typeof guardArchiveTool, "function");
  await assert.rejects(guardArchiveTool("pg_restore", "/nonexistent/pg_restore"), /couldn't read the version/);
});

test("pgDumpConnection refuses URLs that would point pg_dump somewhere else", async () => {
  const { pgDumpConnection } = await import("../dist/lib.js");
  assert.throws(() => pgDumpConnection("postgresql://u:p@db.example.com:5432/postgres?hostaddr=10.0.0.1"));
  assert.throws(() => pgDumpConnection("postgresql://u:p@db.example.com:5432/postgres?service=other"));
  const ok = pgDumpConnection("postgresql://u:secret@db.example.com:5432/postgres");
  assert.ok(!ok.args.join(" ").includes("secret"), "the password never reaches argv");
});
