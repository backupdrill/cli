// 演练里 Auth 检查超时后的收尾(不需要 Docker):叫停之后不再起任何连接或 pg_restore,
// 已经在跑的当场停掉;事后清理会话的那条连接有硬时限,沙箱不回应也挂不住进程。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgRestoreOutput, spawnPgRestore } from "../dist/restore-engine.js";
import { connectCancellable } from "../dist/auth-backup.js";
import { authDrillSection, runAuthDrill, stopAuthSessions } from "../dist/auth-drill.js";

/**
 * 假 Postgres。answerStartup 为 true 时对启动包回 AuthenticationOk + ReadyForQuery(客户端认为连上了),
 * 之后的查询一概不回 —— 正是"沙箱卡住、查询石沉大海"的形状;为 false 时连握手都不回。
 */
function stalledPostgres({ answerStartup }) {
  const sockets = [];
  let closed = 0;
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("close", () => closed++);
    socket.on("error", () => {});
    // 一直读走(不回):不读的话对端关掉时这边收不到 EOF,也就看不到 close
    socket.resume();
    if (answerStartup) {
      socket.once("data", () => {
        socket.write(Buffer.concat([Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]), Buffer.from([0x5a, 0, 0, 0, 5, 0x49])]));
      });
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({
        url: `postgresql://u:p@127.0.0.1:${server.address().port}/db`,
        connections: () => sockets.length,
        closed: () => closed,
        stop: async () => {
          for (const s of sockets) s.destroy();
          await new Promise((r) => server.close(r));
        },
      })
    );
  });
}

test("spawnPgRestore:已经叫停就不起进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bd-cancel-"));
  try {
    const marker = join(dir, "started");
    await assert.rejects(
      spawnPgRestore("touch", [marker], {}, { supabaseHost: false, signal: AbortSignal.abort() }),
      /stopped by the caller/
    );
    assert.equal(existsSync(marker), false, "叫停之后不能再起 pg_restore");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 替身 pg_restore:查版本时报一个带安全修复的版本(启动前要过版本闸),其余参数交给 sleep
function sleepingPgRestore() {
  const dir = mkdtempSync(join(tmpdir(), "bd-sleep-"));
  const bin = join(dir, "pg_restore");
  const started = join(dir, "started");
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) 17.12"; exit 0; fi\ntouch "${started}"\nexec sleep "$@"\n`);
  chmodSync(bin, 0o755);
  // 等替身真的起来(启动前要先查一次版本,负载高时会慢)再叫停,测的是"运行中叫停"
  const whenStarted = async () => {
    for (let i = 0; i < 200 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 50));
  };
  return { bin, whenStarted, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("spawnPgRestore:运行中叫停,进程当场停掉", async () => {
  const stop = new AbortController();
  const started = Date.now();
  const sleeper = sleepingPgRestore();
  const run = spawnPgRestore(sleeper.bin, ["30"], {}, { supabaseHost: false, signal: stop.signal }).finally(sleeper.cleanup);
  sleeper.whenStarted().then(() => stop.abort());
  const result = await run;
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - started < 5000, "叫停后进程要立刻退出");
});

test("pgRestoreOutput:已经叫停就不起进程,运行中叫停就停掉", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bd-cancel-"));
  try {
    const marker = join(dir, "started");
    await assert.rejects(pgRestoreOutput("touch", [marker], { signal: AbortSignal.abort() }), /stopped by the caller/);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const stop = new AbortController();
  const started = Date.now();
  const sleeper = sleepingPgRestore();
  const run = pgRestoreOutput(sleeper.bin, ["30"], { signal: stop.signal }).finally(sleeper.cleanup);
  sleeper.whenStarted().then(() => stop.abort());
  const result = await run;
  assert.notEqual(result.code, 0);
  assert.ok(Date.now() - started < 5000, "叫停后进程要立刻退出");
});

test("runAuthDrill:建临时目录失败时还没连沙箱,不会留下连接", async () => {
  const pgServer = await stalledPostgres({ answerStartup: true });
  const dir = mkdtempSync(join(tmpdir(), "bd-cancel-"));
  const previousTmp = process.env.TMPDIR;
  try {
    const authPath = join(dir, "auth.dump");
    writeFileSync(authPath, "not a real archive");
    const sha256 = createHash("sha256").update("not a real archive").digest("hex");
    const manifest = { auth: { status: "included", dump: { sha256 } }, database: { schemas: ["public"] } };
    process.env.TMPDIR = join(dir, "missing", "deeper");
    await assert.rejects(runAuthDrill(pgServer.url, manifest, join(dir, "dump.pgcustom"), { path: authPath }), /ENOENT/);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pgServer.connections(), 0, "临时目录建不出来时不该已经连上沙箱");
  } finally {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    rmSync(dir, { recursive: true, force: true });
    await pgServer.stop();
  }
});

test("connectCancellable:已经叫停就不连", async () => {
  const pgServer = await stalledPostgres({ answerStartup: true });
  try {
    await assert.rejects(connectCancellable(pgServer.url, AbortSignal.abort()), /stopped by the caller/);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(pgServer.connections(), 0, "叫停之后不能再开连接");
  } finally {
    await pgServer.stop();
  }
});

test("connectCancellable:握手中途叫停,connect 立刻 reject(不是永远悬着)", async () => {
  const pgServer = await stalledPostgres({ answerStartup: false });
  try {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const started = Date.now();
    await assert.rejects(connectCancellable(pgServer.url, stop.signal), /stopped by the caller/);
    assert.ok(Date.now() - started < 3000, `等了 ${Date.now() - started} ms`);
  } finally {
    await pgServer.stop();
  }
});

test("stopAuthSessions:沙箱连上了却不回查询,到点就放手并关掉连接", async () => {
  const pgServer = await stalledPostgres({ answerStartup: true });
  try {
    const started = Date.now();
    await stopAuthSessions(pgServer.url, 1000);
    assert.ok(Date.now() - started < 4000, `等了 ${Date.now() - started} ms`);
    assert.equal(pgServer.connections(), 1);
    // socket 必须真的关掉:只停止等待、连接还留着,CLI 就退不出去
    for (let i = 0; i < 50 && pgServer.closed() < 1; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(pgServer.closed(), 1, "清理连接到点后没有关掉");
  } finally {
    await pgServer.stop();
  }
});

test("stopAuthSessions:沙箱连握手都不回,到点就放手并关掉连接", async () => {
  const pgServer = await stalledPostgres({ answerStartup: false });
  try {
    const started = Date.now();
    await stopAuthSessions(pgServer.url, 1000);
    assert.ok(Date.now() - started < 4000, `等了 ${Date.now() - started} ms`);
    for (let i = 0; i < 50 && pgServer.closed() < 1; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(pgServer.closed(), 1, "清理连接到点后没有关掉");
  } finally {
    await pgServer.stop();
  }
});

// 托管 worker 叫停 Auth 附加检查(Auth PRD §0.1:Auth 不改变演练结论)
const includedManifest = {
  auth: { status: "included", dump: { key: "k", format: "custom", bytes: 1, sha256: "x" }, rows: { users: 1, identities: 1 } },
  database: { schemas: ["public"] },
};
// 拒绝连接的端口:叫停后的会话清理当场失败,不拖住测试
const REFUSED = "postgresql://u:p@127.0.0.1:1/db";

test("authDrillSection:supervisor 不让做(begin 被拒绝)就跳过这一节、停掉下载,不抛错", async () => {
  let stopped = 0;
  const report = await authDrillSection(REFUSED, includedManifest, "/nonexistent", new Promise(() => {}), () => stopped++, {
    begin: async () => {
      throw new Error("not now");
    },
  });
  assert.deepEqual(report, { status: "not_checked", summary: "the drill runner didn't allow the Auth check this time" });
  assert.equal(stopped, 1);
});

test("authDrillSection:运行中被 supervisor 叫停,立刻记 not_checked 并带上原因;已经叫停的不再开始", async () => {
  let release;
  const authDump = new Promise((resolve) => (release = resolve));
  let begun = 0;
  const stop = new AbortController();
  const started = Date.now();
  const pending = authDrillSection(REFUSED, includedManifest, "/nonexistent", authDump, () => release({ error: "stopped" }), {
    begin: async () => {
      begun++;
    },
    stop: stop.signal,
  });
  await new Promise((r) => setTimeout(r, 20));
  stop.abort("low disk space on the drill host");
  const report = await pending;
  assert.equal(begun, 1);
  assert.deepEqual(report, { status: "not_checked", summary: "the drill runner stopped the Auth check (low disk space on the drill host)" });
  assert.ok(Date.now() - started < 2000, "returned right away");

  const already = new AbortController();
  already.abort("low disk space on the drill host");
  let downloadStopped = 0;
  const skipped = await authDrillSection(REFUSED, includedManifest, "/nonexistent", new Promise(() => {}), () => downloadStopped++, {
    stop: already.signal,
  });
  assert.equal(skipped.status, "not_checked");
  assert.equal(downloadStopped, 1);
});

test("authDrillSection:supervisor 迟迟不回 begin 时照样能叫停:立刻返回、停掉下载、不再开始检查", async () => {
  let downloadStopped = 0;
  const stop = new AbortController();
  const pending = authDrillSection(REFUSED, includedManifest, "/nonexistent", new Promise(() => {}), () => downloadStopped++, {
    begin: () => new Promise(() => {}),
    stop: stop.signal,
  });
  await new Promise((r) => setTimeout(r, 20));
  stop.abort("low disk space on the drill host");
  const started = Date.now();
  const report = await pending;
  assert.equal(report.summary, "the drill runner stopped the Auth check (low disk space on the drill host)");
  assert.ok(Date.now() - started < 500);
  assert.equal(downloadStopped, 1);
});

test("authDrillSection:提前退出后下载那边才失败,不留下没人接的 rejection", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let failDownload;
    const authDump = new Promise((_resolve, reject) => (failDownload = reject));
    const report = await authDrillSection(REFUSED, includedManifest, "/nonexistent", authDump, () => failDownload(new Error("download stopped")), {
      begin: async () => {
        throw new Error("not now");
      },
    });
    assert.equal(report.status, "not_checked");
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
