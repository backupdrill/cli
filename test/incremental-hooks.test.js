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
import { join } from "node:path";
import { Readable } from "node:stream";
import { runBackup } from "../dist/backup.js";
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
          let tapped;
          const modes = [];
          const manifest = await runBackup(
            { projectName: "demo", schemas: ["public"], databaseUrl: url },
            { store: mem.store, incremental: { snapshotId: id, tap: (copy) => { tapped = readAll(copy); }, onDumpMode: (m) => modes.push(m) } },
          );
          const dump = mem.files.get("dump.pgcustom");
          const copy = await tapped;
          assert.ok(copy.equals(dump), "the tap carries the same bytes as the upload");
          assert.equal(createHash("sha256").update(copy).digest("hex"), manifest.dump.sha256);
          assert.deepEqual(modes, ["snapshot"]);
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
        // 每次尝试各通知一次:导入快照失败的那次、普通重导的那次
        assert.equal(readEnds, 2);
        assert.ok(mem.files.get("dump.pgcustom").length > 0);
        // 第一次尝试的副本带错结束,最后一次成功的那份与上传相同
        const results = await Promise.all(taps);
        assert.ok(results[0] instanceof Error, "the failed attempt's copy ends with an error");
        assert.ok(results.at(-1).equals(mem.files.get("dump.pgcustom")));
        assert.equal(createHash("sha256").update(results.at(-1)).digest("hex"), manifest.dump.sha256);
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

      await t.test("onDumpReadEnd fires when pg_dump exits, even while its output pipe stays open", async () => {
        // 包一层 pg_dump:真的 pg_dump 退出后留一个后台进程拿着标准输出 2 秒(管道还没关)
        const dir = mkdtempSync(join(tmpdir(), "bd-incr-readend-"));
        const wrapper = join(dir, "pg_dump");
        writeFileSync(wrapper, `#!/bin/sh
case "$*" in *--snapshot=*) ;; *) exec ${JSON.stringify(realPgDump)} "$@";; esac
${JSON.stringify(realPgDump)} "$@"
status=$?
(sleep 2) &
exit $status
`, { mode: 0o700 });
        const previous = process.env.BACKUPDRILL_PG_DUMP;
        process.env.BACKUPDRILL_PG_DUMP = wrapper;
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
          if (previous === undefined) delete process.env.BACKUPDRILL_PG_DUMP;
          else process.env.BACKUPDRILL_PG_DUMP = previous;
          await coordinator.query("rollback").catch(() => {});
          await coordinator.end();
          rmSync(dir, { recursive: true, force: true });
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

      await t.test("with Auth on: the Auth dump imports the same caller snapshot", async () => {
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
          // Auth 的 pg_dump 等测试放行才起步:主 dump 读完的通知要先到(不等 Auth),
          // "可以放掉快照"的通知要等 Auth 导入快照之后才到;收到它就放掉快照,Auth 照样备上
          const wrapDir = mkdtempSync(join(tmpdir(), "bd-incr-auth-late-"));
          const gate = join(wrapDir, "go");
          const wrapper = join(wrapDir, "pg_dump");
          writeFileSync(wrapper, `#!/bin/sh
case "$*" in *--table=auth.*) while [ ! -e ${JSON.stringify(gate)} ]; do sleep 0.05; done;; esac
exec ${JSON.stringify(realPgDump)} "$@"
`, { mode: 0o700 });
          const previous = process.env.BACKUPDRILL_PG_DUMP;
          process.env.BACKUPDRILL_PG_DUMP = wrapper;
          const events = [];
          let released;
          let manifest;
          try {
            manifest = await runBackup(
              { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
              { store: mem.store, incremental: { snapshotId: id, onDumpMode: (m) => modes.push(m),
                onDumpReadEnd: () => {
                  events.push("read end");
                  // 主 dump 读完时 Auth 还没起步:这时还不能放快照;放行 Auth
                  writeFileSync(gate, "");
                },
                onSnapshotReleasable: () => {
                  events.push("releasable");
                  released = coordinator.query("rollback");
                } } },
            );
          } finally {
            if (previous === undefined) delete process.env.BACKUPDRILL_PG_DUMP;
            else process.env.BACKUPDRILL_PG_DUMP = previous;
            rmSync(wrapDir, { recursive: true, force: true });
          }
          assert.deepEqual(events, ["read end", "releasable"]);
          await released; // 快照确实在备份过程中放掉了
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

      await t.test("with Auth on: a snapshot that cannot be imported leaves Auth out and the main dump plain", async () => {
        const mem = readableMemoryStore();
        const modes = [];
        const manifest = await runBackup(
          { projectName: "demo", schemas: ["public"], databaseUrl: url, auth: "default" },
          { store: mem.store, incremental: { snapshotId: "00000003-0000000F-1", onDumpMode: (m) => modes.push(m) } },
        );
        assert.deepEqual(modes, ["plain"]);
        assert.ok(mem.files.get("dump.pgcustom").length > 0);
        assert.notEqual(manifest.auth.status, "included", JSON.stringify(manifest.auth));
        assert.equal(manifest.auth.reason, "snapshot_unavailable");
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
