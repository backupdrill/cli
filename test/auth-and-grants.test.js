// 不跑主 dump、只出 auth.dump 和授权(backupAuthAndGrants,大库增量的每日增量点用):
// 在调用方的快照里读,产物和同一刻全量里的 auth.dump、Auth 段、database.grants 一样;
// 调用方的快照用不了时改用自己的快照照常做;Auth 关着、主库带着 auth 时不写 auth.dump。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { backupAuthAndGrants, runBackup } from "../dist/lib.js";
import { SETUP, readableMemoryStore, sql, startPostgres } from "./auth-fixtures.js";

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
const canRun = (await available("docker", ["version"])) && (await available(realPgDump, ["--version"]));

function usePgDumpWrapper(t, script) {
  const dir = mkdtempSync(join(tmpdir(), "bd-auth-only-"));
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
}

/** 收进内存的 auth.dump 目标;uploads 记着上传开始了几次 */
function authTarget(key = "example/demo/point/auth.dump") {
  const target = { key, uploads: 0, body: null };
  target.upload = (body) => {
    target.uploads++;
    return {
      done: (async () => {
        const chunks = [];
        for await (const chunk of body) chunks.push(chunk);
        target.body = Buffer.concat(chunks);
      })(),
      abort: async () => {},
    };
  };
  return target;
}

/** 归档里的数据行(pg_restore --data-only 的输出;归档头里的时间、\restrict 的随机串每次不同,比数据不比字节) */
async function archiveData(buffer) {
  const dir = mkdtempSync(join(tmpdir(), "bd-auth-only-data-"));
  try {
    const file = join(dir, "auth.dump");
    writeFileSync(file, buffer);
    const { stdout } = await x(pgRestore, ["--data-only", "-f", "-", file], { maxBuffer: 64 * 1024 * 1024 });
    return String(stdout).split("\n").filter((line) => !line.startsWith("--") && !/^SET |^SELECT pg_catalog|^\\(un)?restrict /.test(line)).join("\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const withoutDump = ({ dump, ...rest }) => rest;

test("Auth users and grants without the main dump", { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 }, async (t) => {
  const ids = [];
  try {
    const port = await startPostgres(ids);
    const url = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
    await sql(url, SETUP);
    await sql(url, `create role anon nologin; create role service_role nologin;
      create table public.items (id int primary key, v text);
      grant select on public.items to anon; grant select, insert on public.profiles to authenticated;`);

    const holdSnapshot = async () => {
      const coordinator = new pg.Client({ connectionString: url });
      await coordinator.connect();
      await coordinator.query("begin isolation level repeatable read read only");
      const { rows: [{ id }] } = await coordinator.query("select pg_export_snapshot() as id");
      return { id, close: async () => { await coordinator.query("rollback").catch(() => {}); await coordinator.end(); } };
    };

    await t.test("under the caller's snapshot: the same auth.dump, Auth section and grants as a full backup at that moment", async () => {
      const held = await holdSnapshot();
      try {
        // 快照之后的变化(新用户、新授权)都不能进这一刻的备份
        await sql(url, `insert into auth.users (id, email) values ('55555555-5555-5555-5555-555555555555', 'late@example.test');
          grant insert on public.items to anon;`);
        const mem = readableMemoryStore();
        const full = await runBackup(
          { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
          { store: mem.store, incremental: { snapshotId: held.id } },
        );
        assert.equal(full.auth.status, "included", JSON.stringify(full.auth));

        const target = authTarget();
        const events = [];
        const result = await backupAuthAndGrants({
          databaseUrl: url, schemas: ["public"], auth: "default", authDump: target, snapshotId: held.id,
          onSnapshotReleasable: () => events.push("releasable"),
        });
        assert.equal(result.snapshot, "caller");
        assert.deepEqual(events, ["releasable"]);
        assert.equal(target.uploads, 1);
        // Auth 段除了文件本身(键、大小、校验和)和全量一模一样;文件按上传的字节记
        assert.deepEqual(withoutDump(result.auth), withoutDump(full.auth));
        assert.deepEqual(result.auth.dump, {
          key: target.key, format: "custom", bytes: target.body.length, sha256: createHash("sha256").update(target.body).digest("hex"),
        });
        assert.deepEqual(result.auth.rows, { users: 4, identities: 4 });
        // 归档里的数据和全量的 auth.dump 逐行一样(待处理 token 同样抹掉了),快照之后注册的用户不在里面
        const data = await archiveData(target.body);
        assert.equal(data, await archiveData(mem.files.get("auth.dump")));
        assert.ok(data.includes("pw@example.test"));
        assert.ok(!data.includes("late@example.test"));
        assert.ok(!data.includes("pending-reset"));
        // 授权和全量的 database.grants 一样:快照之后加的 INSERT 不记
        assert.deepEqual(result.grants, full.database.grants);
        const items = result.grants.find((g) => g.kind === "table" && g.schema === "public" && g.name === "items");
        assert.deepEqual(items.privileges, { anon: ["SELECT"] });
      } finally {
        await held.close();
        await sql(url, `revoke insert on public.items from anon; delete from public.profiles where id = '55555555-5555-5555-5555-555555555555';
          delete from auth.users where id = '55555555-5555-5555-5555-555555555555';`);
      }
    });

    await t.test("a grant revoked after the snapshot is not recorded (the live read after the snapshot also has to have it)", async () => {
      const held = await holdSnapshot();
      try {
        await sql(url, "revoke select on public.items from anon");
        const result = await backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "off", snapshotId: held.id });
        const items = result.grants.find((g) => g.kind === "table" && g.schema === "public" && g.name === "items");
        assert.ok(!items?.privileges.anon, JSON.stringify(items));
      } finally {
        await held.close();
        await sql(url, "grant select on public.items to anon");
      }
    });

    await t.test("a grant revoked while the caller's export is still reading is not recorded (the last live read waits for it)", async () => {
      const held = await holdSnapshot();
      try {
        let exportDone;
        const sourceReadDone = new Promise((resolve) => (exportDone = resolve));
        const run = backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "off", snapshotId: held.id, sourceReadDone });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await sql(url, "revoke select on public.items from anon");
        exportDone();
        const result = await run;
        const items = result.grants.find((g) => g.kind === "table" && g.schema === "public" && g.name === "items");
        assert.ok(!items?.privileges.anon, JSON.stringify(items));
      } finally {
        await held.close();
        await sql(url, "grant select on public.items to anon");
      }
    });

    await t.test("the caller's export fails (early or late): the same failure comes back, nothing is left unhandled", async () => {
      const held = await holdSnapshot();
      try {
        // 交进来时已经失败了(比 Auth 和授权读完早得多)
        const early = Promise.reject(new Error("export failed early"));
        await assert.rejects(
          backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "off", snapshotId: held.id, sourceReadDone: early }),
          /export failed early/,
        );
        // 已叫停、参数不对时也一样:导出的失败不会变成没人接的拒绝
        await assert.rejects(backupAuthAndGrants({
          databaseUrl: url, schemas: ["public"], auth: "default", snapshotId: held.id, signal: AbortSignal.abort(),
          sourceReadDone: Promise.reject(new Error("export failed too")),
        }), /stopped by the caller/);
        let fail;
        const late = new Promise((_, reject) => (fail = reject));
        const run = backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", authDump: authTarget(), snapshotId: held.id, sourceReadDone: late });
        setTimeout(() => fail(new Error("export failed late")), 300);
        await assert.rejects(run, /export failed late/);
      } finally {
        await held.close();
      }
    });

    await t.test("a snapshot that cannot be imported: the caller hears 'releasable' once, Auth comes from the engine's own snapshot", async () => {
      const target = authTarget();
      const events = [];
      const result = await backupAuthAndGrants({
        databaseUrl: url, schemas: ["public"], auth: "default", authDump: target, snapshotId: "00000003-0000000F-1",
        onSnapshotReleasable: () => events.push("releasable"),
      });
      assert.equal(result.snapshot, "own");
      assert.deepEqual(events, ["releasable"]);
      assert.equal(result.auth.status, "included", JSON.stringify(result.auth));
      assert.equal(result.auth.dump.sha256, createHash("sha256").update(target.body).digest("hex"));
      assert.ok((await archiveData(target.body)).includes("pw@example.test"));
      assert.ok(result.grants.length > 0);
    });

    await t.test("the Auth pg_dump fails before its first byte under the caller's snapshot: redone with the engine's own snapshot", async (t) => {
      const held = await holdSnapshot();
      try {
        // 只有导入调用方快照的那次 Auth 导出失败(像经连接池时导入不了那样)
        usePgDumpWrapper(t, `case "$*" in *--snapshot=${held.id}*) echo "pg_dump: error: invalid snapshot identifier" >&2; exit 1;; esac
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
        // 快照之后才开的权限:换快照重做 Auth 时,调用方快照里读到的授权仍参与交集,这条不记
        await sql(url, "grant update on public.items to anon");
        const target = authTarget();
        const events = [];
        const result = await backupAuthAndGrants({
          databaseUrl: url, schemas: ["public"], auth: "default", authDump: target, snapshotId: held.id,
          onSnapshotReleasable: () => events.push("releasable"),
        });
        assert.equal(result.snapshot, "own");
        assert.deepEqual(events, ["releasable"]);
        assert.equal(target.uploads, 2, "the failed attempt and the redo write the same key");
        assert.equal(result.auth.status, "included", JSON.stringify(result.auth));
        assert.equal(result.auth.dump.bytes, target.body.length);
        const items = result.grants.find((g) => g.kind === "table" && g.schema === "public" && g.name === "items");
        assert.deepEqual(items.privileges, { anon: ["SELECT"] });
      } finally {
        await held.close();
        await sql(url, "revoke update on public.items from anon");
      }
    });

    await t.test("an Auth table rewritten after the snapshot (TRUNCATE): not taken as the snapshot's Auth, redone with the engine's own snapshot", async () => {
      const held = await holdSnapshot();
      try {
        // TRUNCATE 不按快照可见性走:导入老快照的 pg_dump 会读到清空后的表
        await sql(url, "truncate auth.identities");
        const target = authTarget();
        const result = await backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", authDump: target, snapshotId: held.id });
        assert.equal(result.snapshot, "own");
        assert.equal(target.uploads, 2);
        // 自己的快照是清空之后的:行数和归档都是那一刻的
        assert.deepEqual(result.auth.rows, { users: 4, identities: 0 });
        assert.equal(result.auth.dump.sha256, createHash("sha256").update(target.body).digest("hex"));
      } finally {
        await held.close();
        await sql(url, `insert into auth.identities (user_id, provider, provider_id) values
          ('11111111-1111-1111-1111-111111111111', 'email', '11111111-1111-1111-1111-111111111111'),
          ('22222222-2222-2222-2222-222222222222', 'google', '1000001'),
          ('22222222-2222-2222-2222-222222222222', 'github', '2000002'),
          ('33333333-3333-3333-3333-333333333333', 'email', '33333333-3333-3333-3333-333333333333');`);
      }
    });

    await t.test("stopped while the pg_dump version probe or the last grant read hangs: returns promptly", async (t) => {
      // pg_dump --version 卡住
      usePgDumpWrapper(t, `case "$1" in --version) sleep 60;; esac
exec "$BACKUPDRILL_TEST_REAL_PG_DUMP" "$@"
`);
      const probe = new AbortController();
      const started = Date.now();
      setTimeout(() => probe.abort(), 1000);
      await assert.rejects(
        backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", authDump: authTarget(), signal: probe.signal }),
      );
      assert.ok(Date.now() - started < 10_000, "the version probe is stopped with the run");

      // 最后那次实时授权读卡在系统目录的锁上(快照里那次已读完、调用方听到可以放快照之后才上锁)
      const held = await holdSnapshot();
      const locker = new pg.Client({ connectionString: url });
      await locker.connect();
      const { rows: [{ pid: lockerPid }] } = await locker.query("select pg_backend_pid() as pid");
      let locked;
      try {
        const grantRead = new AbortController();
        const run = backupAuthAndGrants({
          databaseUrl: url, schemas: ["public"], auth: "off", snapshotId: held.id, signal: grantRead.signal,
          onSnapshotReleasable: () => {
            locked = locker.query("begin").then(() => locker.query("lock table pg_catalog.pg_class in access exclusive mode"));
          },
        });
        // 确认最后那次授权读真的卡在锁上了才叫停(不是叫停了别的步骤)
        const watcher = new pg.Client({ connectionString: url });
        await watcher.connect();
        try {
          for (let i = 0; ; i++) {
            const { rows } = await watcher.query(
              "select 1 from pg_locks where not granted and relation = 'pg_catalog.pg_class'::regclass and pid <> $1", [lockerPid],
            );
            if (rows.length > 0) break;
            assert.ok(i < 100, "the grant read never blocked on the lock");
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        } finally {
          await watcher.end();
        }
        grantRead.abort();
        const begun = Date.now();
        await assert.rejects(run, /stopped by the caller/);
        assert.ok(Date.now() - begun < 10_000, "the grant read is stopped with the run");
      } finally {
        await locked?.catch(() => {});
        await locker.query("rollback").catch(() => {});
        await locker.end();
        await held.close();
      }
    });

    await t.test("Auth off (or not given): only grants, no auth.dump and no Auth section", async () => {
      const held = await holdSnapshot();
      try {
        const target = authTarget();
        const events = [];
        const result = await backupAuthAndGrants({
          databaseUrl: url, schemas: ["public"], auth: "off", authDump: target, snapshotId: held.id,
          onSnapshotReleasable: () => events.push("releasable"),
        });
        assert.equal(result.auth, undefined);
        assert.equal(target.uploads, 0);
        assert.deepEqual(events, ["releasable"]);
        // 没给 Auth 设置:和 runBackup 一样按关着
        const unset = await backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], authDump: target });
        assert.equal(unset.auth, undefined);
        assert.equal(target.uploads, 0);
        assert.ok(result.grants.some((g) => g.schema === "public" && g.name === "items"));
      } finally {
        await held.close();
      }
    });

    await t.test("the backup scope includes auth: skipped like a full backup, no auth.dump", async () => {
      const target = authTarget();
      const result = await backupAuthAndGrants({ databaseUrl: url, schemas: ["public", "auth"], auth: "default", authDump: target });
      assert.deepEqual(result.auth, { status: "skipped", reason: "schemas_include_auth" });
      assert.equal(target.uploads, 0);
    });

    await t.test("a destination that can't hold auth.dump and a role that can't read every row: the same conclusions as a full backup", async () => {
      const noTarget = await backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "on" });
      assert.deepEqual(noTarget.auth, { status: "failed", reason: "unsupported_destination" });
      const norls = `postgresql://reader_norls:r@127.0.0.1:${port}/postgres`;
      const target = authTarget();
      const skipped = await backupAuthAndGrants({ databaseUrl: norls, schemas: ["public"], auth: "default", authDump: target });
      assert.deepEqual(skipped.auth, { status: "skipped", reason: "no_permission" });
      assert.equal(target.uploads, 0);
    });

    await t.test("a malformed snapshot ID, an empty destination key and a stopped run are refused", async () => {
      await assert.rejects(backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", snapshotId: "" }), /snapshot ID/);
      await assert.rejects(backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", authDump: authTarget("") }), /destination key/);
      await assert.rejects(backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "yes", authDump: authTarget() }), /unknown Auth backup setting/);
      await assert.rejects(
        backupAuthAndGrants({ databaseUrl: url, schemas: ["public"], auth: "default", authDump: authTarget(), signal: AbortSignal.abort() }),
        /stopped by the caller/,
      );
    });
  } finally {
    for (const id of ids) await x("docker", ["rm", "-f", id]).catch(() => {});
  }
});
