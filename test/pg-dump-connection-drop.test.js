// 主 dump 导到一半连接被断(Supavisor/网络中途掐断,pg_dump 报 "SSL connection has been closed unexpectedly"):
// pg_dump 带上 TCP keepalive;断线这一类失败能被认出来,用来整份重导。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import {
  DROPPED_CONNECTION_RETRY_DELAYS_MS, connectionDropped, pgDumpConnection, runBackup, sourceUnreachable,
  withTcpKeepalives,
} from "../dist/backup.js";
import { SETUP, sql, startPostgres } from "./auth-fixtures.js";

const x = promisify(execFile);
const realPgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
const works = (cmd, args) => x(cmd, args).then(() => true, () => false);
const canRun = (await works("docker", ["version"])) && (await works(realPgDump, ["--version"]));

test("withTcpKeepalives adds keepalive settings the URL doesn't already have", () => {
  const url = new URL(withTcpKeepalives("postgresql://u@db.example.com:5432/postgres?sslmode=require"));
  assert.equal(url.searchParams.get("sslmode"), "require");
  assert.equal(url.searchParams.get("keepalives"), "1");
  assert.equal(url.searchParams.get("keepalives_idle"), "30");
  assert.equal(url.searchParams.get("keepalives_interval"), "10");
  assert.equal(url.searchParams.get("keepalives_count"), "6");
});

test("withTcpKeepalives keeps the user's own keepalive settings", () => {
  const url = new URL(withTcpKeepalives("postgres://u@db.example.com/postgres?keepalives_idle=5&keepalives=0"));
  assert.equal(url.searchParams.get("keepalives_idle"), "5");
  assert.equal(url.searchParams.get("keepalives"), "0");
  assert.deepEqual(url.searchParams.getAll("keepalives_idle"), ["5"]);
});

test("withTcpKeepalives leaves keyword-style connection strings alone", () => {
  assert.equal(withTcpKeepalives("host=db.example.com dbname=postgres"), "host=db.example.com dbname=postgres");
});

test("withTcpKeepalives doesn't re-encode the other parameters (libpq reads + literally, not as a space)", () => {
  const url = withTcpKeepalives("postgresql://u@db.example.com/postgres?options=-c%20work_mem%3D64MB&sslrootcert=/a%20b/ca.crt");
  assert.ok(url.includes("?options=-c%20work_mem%3D64MB&sslrootcert=/a%20b/ca.crt&keepalives=1&"), url);
});

test("pgDumpConnection passes keepalives to pg_dump and still keeps the password out of argv", () => {
  const { args, env } = pgDumpConnection("postgresql://u:secret@db.example.com:5432/postgres");
  const url = new URL(args[args.indexOf("--dbname") + 1]);
  assert.equal(url.searchParams.get("keepalives_idle"), "30");
  assert.equal(url.password, "");
  assert.ok(!args.join(" ").includes("secret"));
  assert.equal(env.PGPASSWORD, "secret");
});

test("connectionDropped recognizes a connection cut mid-dump, not other failures", () => {
  const dropped =
    'pg_dump exited with code 1: pg_dump: error: Dumping the contents of table "instagram_posts" failed: PQgetCopyData() failed.\n' +
    "pg_dump: detail: Error message from server: SSL connection has been closed unexpectedly";
  assert.equal(connectionDropped(new Error(dropped)), true);
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: pg_dump: error: query failed: server closed the connection unexpectedly")), true);
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: pg_dump: error: could not receive data from server: Connection timed out")), true);
  assert.equal(connectionDropped(new Error('pg_dump exited with code 1: pg_dump: error: connection to server at "db.example.com" (192.0.2.1), port 5432 failed: FATAL:  the database system is starting up')), true);
  assert.equal(connectionDropped(new Error('pg_dump exited with code 1: FATAL: password authentication failed for user "postgres"')), false);
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: permission denied for table secrets")), false);
  assert.equal(connectionDropped(new Error("too many connections")), false);
  for (const detail of ["SSL error: unexpected eof while reading", "SSL SYSCALL error: Connection timed out"]) {
    assert.equal(connectionDropped(new Error(dropped.replace("SSL connection has been closed unexpectedly", detail))), true, detail);
  }
  // 本地内存不够也报 PQgetCopyData() failed;回显的列名里可以有任何字样
  const outOfMemory =
    dropped.replace("SSL connection has been closed unexpectedly", "out of memory") +
    '\npg_dump: detail: Command was: COPY public.t (id, "server closed the connection unexpectedly") TO stdout;';
  assert.equal(connectionDropped(new Error(outOfMemory)), false);
  // 上传一侧的连接被重置不是源库断线
  assert.equal(connectionDropped(new Error("read ECONNRESET: Connection reset by peer")), false);
});

test("sourceUnreachable: a database that is restarting or briefly unreachable, not a query that failed", () => {
  for (const code of ["57P03", "57P01", "08006", "ECONNREFUSED", "ECONNRESET"]) {
    assert.equal(sourceUnreachable(Object.assign(new Error("x"), { code })), true, code);
  }
  assert.equal(sourceUnreachable(new Error("Connection terminated unexpectedly")), true);
  for (const code of ["28P01", "42501", "42P01"]) {
    assert.equal(sourceUnreachable(Object.assign(new Error("x"), { code })), false, code);
  }
});

/**
 * 主 dump 的前 drops 次只写出一小段就报断线退出,之后交给真的 pg_dump;auth.dump 不受影响。
 * slowDrop:断线前先等一会儿,让并行的 Auth 导出做完。
 * failSnapshot:第一次导入共享快照的主 dump 等一会儿后一个字节没写就失败(不算在 drops 里)。
 * poolFull:断线之后的下一次主 dump 一个字节没写就报连接名额满
 */
function droppingPgDump(t, { drops, message = "SSL connection has been closed unexpectedly", slowDrop = false, failSnapshot = false, poolFull = false }) {
  const dir = mkdtempSync(join(tmpdir(), "bd-drop-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const wrapper = join(dir, "pg_dump");
  writeFileSync(
    wrapper,
    `#!/bin/sh
case "$*" in
  *--table=auth.users*) echo auth >> "${calls}" ;;
  *--snapshot=*--schema=*)
    if [ -n "${failSnapshot ? 1 : ""}" ] && ! grep -q snapshot "${calls}"; then echo snapshot >> "${calls}"; sleep 2; echo 'pg_dump: error: invalid snapshot identifier' >&2; exit 1; fi ;;
esac
case "$*" in
  *--schema=*)
    echo main >> "${calls}"
    if [ "$(grep -c main "${calls}")" -le ${drops} ]; then
      printf 'PGDMP-partial'
      ${slowDrop ? "sleep 2" : ""}
      echo 'pg_dump: error: Dumping the contents of table "big" failed: PQgetCopyData() failed.' >&2
      echo 'pg_dump: detail: Error message from server: ${message}' >&2
      exit 1
    fi
    if [ -n "${poolFull ? 1 : ""}" ] && [ "$(grep -c main "${calls}")" -eq ${drops + 1} ]; then
      echo 'pg_dump: error: FATAL: too many connections for role "postgres"' >&2
      exit 1
    fi ;;
esac
exec "${realPgDump}" "$@"
`,
    { mode: 0o700 }
  );
  const previousBin = process.env.BACKUPDRILL_PG_DUMP;
  const previousDelays = [...DROPPED_CONNECTION_RETRY_DELAYS_MS];
  process.env.BACKUPDRILL_PG_DUMP = wrapper;
  DROPPED_CONNECTION_RETRY_DELAYS_MS.splice(0, Infinity, 10, 10);
  t.after(() => {
    if (previousBin === undefined) delete process.env.BACKUPDRILL_PG_DUMP;
    else process.env.BACKUPDRILL_PG_DUMP = previousBin;
    DROPPED_CONNECTION_RETRY_DELAYS_MS.splice(0, Infinity, ...previousDelays);
    rmSync(dir, { recursive: true, force: true });
  });
  const count = (kind) => readFileSync(calls, "utf8").split("\n").filter((line) => line === kind).length;
  return { mainDumps: () => count("main"), authDumps: () => count("auth") };
}

/**
 * 只写的内存存储。uploads 记每次主 dump 上传的结局。第一次的 auth.dump 上传可以注入:
 *  - lateAuthWrite:正文收完了但不确认,直到 land() 才落进来(晚到的写入)
 *  - hangMainAbort:第几次主 dump 的中止永远做不完
 *  - onMainAbort:中止主 dump 上传时先做完它(趁重导之前改源库;没做完不会重导)
 *  - cleanupAfterDone:第一次 auth.dump 一中止就报写完了,清理却要到 land() 才删文件
 *  - slowAuthCleanup:正文一直收不完(只读第一块),中止后的清理直到 land() 才删文件(像 Google Drive);第二次中止立刻返回
 */
function memoryStore({ lateAuthWrite = false, slowAuthCleanup = false, cleanupAfterDone = false, hangMainAbort = 0, onMainAbort } = {}) {
  const files = new Map();
  let authUploads = 0;
  let land;
  const landed = new Promise((resolve) => (land = resolve));
  const uploadAuthDump = (body) => {
    const first = ++authUploads === 1;
    if (first && slowAuthCleanup) {
      let aborts = 0;
      return {
        done: new Promise((_, reject) => body.once("error", reject)),
        abort: async () => {
          if (++aborts > 1) return;
          await landed;
          files.delete("auth.dump");
        },
      };
    }
    if (first && cleanupAfterDone) {
      let finish;
      body.resume();
      return {
        done: new Promise((resolve) => (finish = resolve)),
        abort: async () => {
          finish();
          await landed;
          files.delete("auth.dump");
        },
      };
    }
    const done = (async () => {
      const chunks = [];
      for await (const chunk of body) chunks.push(chunk);
      if (first && lateAuthWrite) await landed;
      files.set("auth.dump", Buffer.concat(chunks));
    })();
    return { done, abort: async () => {} };
  };
  const uploads = [];
  const collect = async (name, body) => {
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    files.set(name, Buffer.concat(chunks));
  };
  return {
    files,
    uploads,
    land: async () => {
      land();
      await new Promise((resolve) => setTimeout(resolve, 50));
    },
    store: {
      createSnapshot: async () => ({
        dumpKey: "example/demo/snap/dump.pgcustom",
        authDumpKey: "example/demo/snap/auth.dump",
        storageFiles: null,
        describe: (file) => file,
        uploadDump: (body) => {
          const upload = { outcome: "pending" };
          uploads.push(upload);
          const done = collect("dump.pgcustom", body).then(
            () => void (upload.outcome = "completed"),
            (error) => {
              upload.outcome = "failed";
              throw error;
            }
          );
          const hangs = uploads.length === hangMainAbort;
          return { done, abort: async () => (hangs ? new Promise(() => {}) : onMainAbort?.()) };
        },
        uploadAuthDump,
        writeRecoveryDoc: async () => {},
        writeManifest: async () => {},
      }),
      openSnapshot: async () => {
        throw new Error("write-only test store");
      },
    },
  };
}

test("a connection dropped mid-dump: the whole dump starts over", { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 }, async (t) => {
  const ids = [];
  t.after(() => Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {}))));
  const port = await startPostgres(ids);
  const databaseUrl = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
  await sql(databaseUrl, SETUP);
  const config = { projectName: "demo", schemas: ["public"], databaseUrl };
  const wholeDump = (manifest, mem) => {
    const dump = mem.files.get("dump.pgcustom");
    assert.equal(dump.length, manifest.dump.bytes);
    assert.ok(!dump.includes("PGDMP-partial"));
  };

  await t.test("without Auth: the cut-off upload never completes, the second one does", async (t) => {
    const bin = droppingPgDump(t, { drops: 1 });
    const mem = memoryStore();
    const manifest = await runBackup(config, { store: mem.store, restartDroppedDump: true });
    assert.equal(bin.mainDumps(), 2);
    assert.deepEqual(mem.uploads.map((u) => u.outcome), ["failed", "completed"]);
    wholeDump(manifest, mem);
  });

  await t.test("library callers that schedule their own retries: one dump, then the original error", async (t) => {
    const bin = droppingPgDump(t, { drops: 1 });
    const mem = memoryStore();
    await assert.rejects(runBackup(config, { store: mem.store }), /SSL connection has been closed unexpectedly/);
    assert.equal(bin.mainDumps(), 1);
    assert.equal(mem.files.has("dump.pgcustom"), false);
  });

  await t.test("a third drop gives up, and no dump is left behind", async (t) => {
    const bin = droppingPgDump(t, { drops: 99 });
    const mem = memoryStore();
    await assert.rejects(runBackup(config, { store: mem.store, restartDroppedDump: true }), /SSL connection has been closed unexpectedly/);
    assert.equal(bin.mainDumps(), 3);
    assert.equal(mem.files.has("dump.pgcustom"), false);
  });

  await t.test("any other failure isn't retried", async (t) => {
    const bin = droppingPgDump(t, { drops: 99, message: "ERROR: permission denied for table big" });
    await assert.rejects(runBackup(config, { store: memoryStore().store, restartDroppedDump: true }), /permission denied/);
    assert.equal(bin.mainDumps(), 1);
  });

  await t.test("with Auth: both archives are redone under a new snapshot", async (t) => {
    const bin = droppingPgDump(t, { drops: 1, slowDrop: true });
    // 第一次断线之后、重导之前多一个用户:新归档和 manifest 都要有,证明 Auth 也重新导出了
    const mem = memoryStore({
      onMainAbort: () => sql(databaseUrl, "insert into auth.users (id, email) values ('55555555-5555-5555-5555-555555555555', 'late@example.test')"),
    });
    const manifest = await runBackup({ ...config, auth: "default" }, { store: mem.store, restartDroppedDump: true });
    assert.equal(bin.mainDumps(), 2);
    assert.equal(bin.authDumps(), 2);
    wholeDump(manifest, mem);
    assert.equal(manifest.auth.status, "included", JSON.stringify(manifest.auth));
    assert.equal(manifest.auth.rows.users, 5);
    assert.equal(createHash("sha256").update(mem.files.get("auth.dump")).digest("hex"), manifest.auth.dump.sha256);
  });

  for (const auth of ["off", "default"]) {
    await t.test(`the interrupted upload never finishes cleaning up (auth ${auth}): no second dump into the same file`, async (t) => {
      const bin = droppingPgDump(t, { drops: 1 });
      const mem = memoryStore({ hangMainAbort: 1 });
      await assert.rejects(runBackup({ ...config, auth }, { store: mem.store, restartDroppedDump: true }), /SSL connection has been closed unexpectedly/);
      assert.equal(bin.mainDumps(), 1);
    });
  }

  await t.test("a retry inside the redo can't skip the cleanup check either", async (t) => {
    droppingPgDump(t, { drops: 1, poolFull: true });
    const mem = memoryStore({ hangMainAbort: 2 });
    await assert.rejects(runBackup(config, { store: mem.store, restartDroppedDump: true }), /cannot safely overwrite .* may still be running/);
    assert.equal(mem.uploads.length, 2);
    assert.equal(mem.files.has("dump.pgcustom"), false);
  });

  // 旧的 auth.dump 上传没了结时再写同一个键,会被它晚到的写入盖掉、或被它晚到的清理删掉:manifest 记的就对不上了
  for (const [name, storeOptions, dumpOptions] of [
    ["its upload still being confirmed", { lateAuthWrite: true }, { slowDrop: true }],
    ["its cancelled upload still cleaning up", { slowAuthCleanup: true }, { slowDrop: true }],
    ["its upload confirmed while its cleanup still runs", { cleanupAfterDone: true }, { slowDrop: true }],
    ["its upload unconfirmed since an earlier fallback", { lateAuthWrite: true }, { failSnapshot: true }],
  ]) {
    await t.test(`with Auth, ${name}: the database is redone, Auth is reported as failed`, async (t) => {
      droppingPgDump(t, { drops: 1, ...dumpOptions });
      const mem = memoryStore(storeOptions);
      const manifest = await runBackup({ ...config, auth: "default" }, { store: mem.store, restartDroppedDump: true });
      await mem.land();
      wholeDump(manifest, mem);
      assert.equal(manifest.auth.status, "failed", JSON.stringify(manifest.auth));
      assert.match(manifest.auth.reason, /cannot safely overwrite .* may still be running/);
    });
  }

  for (const auth of ["off", "default"]) {
    await t.test(`under the caller's snapshot (auth ${auth}): the caller hears plain before the second dump`, async (t) => {
      const bin = droppingPgDump(t, { drops: 1 });
      const mem = memoryStore();
      const events = [];
      let failedTaps = 0;
      const holder = new pg.Client({ connectionString: databaseUrl });
      await holder.connect();
      t.after(() => holder.end());
      await holder.query("begin isolation level repeatable read read only");
      const snapshotId = (await holder.query("select pg_export_snapshot() as id")).rows[0].id;
      const manifest = await runBackup({ ...config, auth }, {
        store: mem.store,
        restartDroppedDump: true,
        incremental: {
          snapshotId,
          tap: (copy) => {
            events.push("tap");
            copy.on("error", () => failedTaps++);
            copy.resume();
          },
          onDumpMode: (mode) => events.push(mode),
        },
      });
      assert.equal(bin.mainDumps(), 2);
      assert.deepEqual(events, ["tap", "plain", "tap"]);
      assert.equal(failedTaps, 1);
      wholeDump(manifest, mem);
      if (auth === "default") assert.equal(manifest.auth.status, "included", JSON.stringify(manifest.auth));
    });
  }
});
