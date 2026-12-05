// PostgreSQL 11 的源库:数据库照常备;另备 Auth 用户(auth.dump)要 12,检查 auth.users 用到 12 才有的
// pg_attribute.attgenerated。显式要求(on)记 failed(CLI 退出码 3),默认记 skipped,关掉时不提 Auth。
// 本机没有 PostgreSQL 11 镜像,按 backup-credentials.test.js 的办法打桩:服务端版本报 11,pg_dump 换成脚本
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { runBackup } from "../dist/backup.js";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";

async function backupOnPg11(auth) {
  const dir = mkdtempSync(join(tmpdir(), "bd-pg11-"));
  const fakePgDump = join(dir, "pg_dump");
  writeFileSync(
    fakePgDump,
    ["#!/bin/sh", 'if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 17.2"; exit 0; fi', 'printf "PGDMP-fake"', ""].join("\n")
  );
  chmodSync(fakePgDump, 0o755);
  const previousPgDump = process.env.BACKUPDRILL_PG_DUMP;
  process.env.BACKUPDRILL_PG_DUMP = fakePgDump;
  const queries = [];
  const mocks = [
    mock.method(pg.Client.prototype, "connect", async () => {}),
    mock.method(pg.Client.prototype, "end", async () => {}),
    mock.method(pg.Client.prototype, "query", async (sql) => {
      queries.push(String(sql));
      if (sql === "show server_version") return { rows: [{ server_version: "11.22" }] };
      if (sql === "show server_version_num") return { rows: [{ server_version_num: "110022" }] };
      if (typeof sql === "string" && sql.includes("pg_catalog.pg_namespace")) return { rows: [{ name: "public" }] };
      if (sql.includes("pg_total_relation_size")) return { rows: [{ bytes: "1024" }] };
      return { rows: [] };
    }),
    mock.method(S3Client.prototype, "send", async () => ({})),
    mock.method(console, "error", () => {}),
    mock.method(Upload.prototype, "done", async function () {
      for await (const _chunk of this.params.Body);
      return {};
    }),
  ];
  try {
    const manifest = await runBackup({
      databaseUrl: "postgresql://postgres:pw@127.0.0.1:1/postgres",
      projectName: "pg11",
      schemas: ["public"],
      auth,
      storage: {
        endpoint: "http://127.0.0.1:1",
        region: "us-east-1",
        bucket: "target",
        accessKeyId: "k",
        secretAccessKey: "s",
        prefix: "backupdrill",
        forcePathStyle: true,
      },
    });
    return { manifest, queries };
  } finally {
    for (const m of mocks) m.mock.restore();
    if (previousPgDump === undefined) delete process.env.BACKUPDRILL_PG_DUMP;
    else process.env.BACKUPDRILL_PG_DUMP = previousPgDump;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("PostgreSQL 11: the database is backed up; Auth users need 12, and the manifest says so", async () => {
  const off = await backupOnPg11("off");
  assert.equal(off.manifest.auth, undefined);
  assert.equal(off.manifest.database.serverVersion, "11.22");

  const byDefault = await backupOnPg11("default");
  assert.deepEqual(byDefault.manifest.auth, { status: "skipped", reason: "server_too_old" });

  const required = await backupOnPg11("on");
  assert.deepEqual(required.manifest.auth, { status: "failed", reason: "server_too_old" });
  // 没去碰 12 才有的列,也没导出共享快照
  assert.ok(!required.queries.some((q) => q.includes("attgenerated") || q.includes("pg_export_snapshot")));

  const doc = renderRecoveryDoc(required.manifest, { snapshot: "s", bucket: "target", prefix: "backupdrill", projectName: "pg11" });
  assert.match(doc, /not in this snapshot \(the source database runs PostgreSQL 11, and a separate `auth.dump` requires PostgreSQL 12 or newer\)/);
});
