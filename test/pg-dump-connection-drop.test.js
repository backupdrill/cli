// 主 dump 导到一半连接被断(Supavisor/网络中途掐断,pg_dump 报 "SSL connection has been closed unexpectedly"):
// pg_dump 带上 TCP keepalive;断线这一类失败能被认出来,用来整份重导。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import {
  DROPPED_CONNECTION_RETRY_DELAYS_MS, connectionDropped, pgDumpConnection, runBackup, withTcpKeepalives,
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
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: server closed the connection unexpectedly")), true);
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: could not receive data from server: Connection timed out")), true);
  assert.equal(connectionDropped(new Error('pg_dump exited with code 1: FATAL: password authentication failed for user "postgres"')), false);
  assert.equal(connectionDropped(new Error("pg_dump exited with code 1: permission denied for table secrets")), false);
  assert.equal(connectionDropped(new Error("too many connections")), false);
  // 上传一侧的连接被重置不是源库断线
  assert.equal(connectionDropped(new Error("read ECONNRESET: Connection reset by peer")), false);
});

/**
 * 主 dump 的前 drops 次只写出一小段就报断线退出,之后交给真的 pg_dump;auth.dump 不受影响。
 * slowDrop:断线前先等一会儿,让并行的 Auth 导出做完
 */
function droppingPgDump(t, { drops, message = "SSL connection has been closed unexpectedly", slowDrop = false }) {
  const dir = mkdtempSync(join(tmpdir(), "bd-drop-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "");
  const wrapper = join(dir, "pg_dump");
  writeFileSync(
    wrapper,
    `#!/bin/sh
case "$*" in
  *--schema=*)
    echo main >> "${calls}"
    if [ "$(grep -c main "${calls}")" -le ${drops} ]; then
      printf 'PGDMP-partial'
      ${slowDrop ? "sleep 2" : ""}
      echo 'pg_dump: error: Dumping the contents of table "big" failed: PQgetCopyData() failed.' >&2
      echo 'pg_dump: detail: Error message from server: ${message}' >&2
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
  return { mainDumps: () => readFileSync(calls, "utf8").split("\n").filter(Boolean).length };
}

/** 只写的内存存储。uploads 记每次主 dump 上传的结局;holdAuth:auth.dump 收完了正文,但一直不确认写完 */
function memoryStore({ holdAuth = false } = {}) {
  const files = new Map();
  const uploads = [];
  const collect = async (name, body) => {
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    if (holdAuth && name === "auth.dump") await new Promise(() => {});
    files.set(name, Buffer.concat(chunks));
  };
  return {
    files,
    uploads,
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
          return { done, abort: async () => {} };
        },
        uploadAuthDump: (body) => ({ done: collect("auth.dump", body), abort: async () => {} }),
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
    const manifest = await runBackup(config, { store: mem.store });
    assert.equal(bin.mainDumps(), 2);
    assert.deepEqual(mem.uploads.map((u) => u.outcome), ["failed", "completed"]);
    wholeDump(manifest, mem);
  });

  await t.test("a third drop gives up, and no dump is left behind", async (t) => {
    const bin = droppingPgDump(t, { drops: 99 });
    const mem = memoryStore();
    await assert.rejects(runBackup(config, { store: mem.store }), /SSL connection has been closed unexpectedly/);
    assert.equal(bin.mainDumps(), 3);
    assert.equal(mem.files.has("dump.pgcustom"), false);
  });

  await t.test("any other failure isn't retried", async (t) => {
    const bin = droppingPgDump(t, { drops: 99, message: "ERROR: permission denied for table big" });
    await assert.rejects(runBackup(config, { store: memoryStore().store }), /permission denied/);
    assert.equal(bin.mainDumps(), 1);
  });

  await t.test("with Auth: both archives are redone and Auth is included", async (t) => {
    const bin = droppingPgDump(t, { drops: 1, slowDrop: true });
    const mem = memoryStore();
    const manifest = await runBackup({ ...config, auth: "default" }, { store: mem.store });
    assert.equal(bin.mainDumps(), 2);
    wholeDump(manifest, mem);
    assert.equal(manifest.auth.status, "included", JSON.stringify(manifest.auth));
    assert.equal(mem.files.get("auth.dump").length, manifest.auth.dump.bytes);
  });

  await t.test("with Auth still being confirmed by the destination: the database is redone, Auth is reported as failed", async (t) => {
    droppingPgDump(t, { drops: 1, slowDrop: true });
    const mem = memoryStore({ holdAuth: true });
    const manifest = await runBackup({ ...config, auth: "default" }, { store: mem.store });
    wholeDump(manifest, mem);
    assert.equal(manifest.auth.status, "failed");
    assert.match(manifest.auth.reason, /upload was confirmed/);
  });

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
