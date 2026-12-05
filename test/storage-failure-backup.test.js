// Storage 失败不拖累数据库(2.12.0):整条 runBackup 跑一遍,Storage 源拒绝列举,
// 数据库归档、RECOVERY.md、manifest 照样落进目标桶,manifest 写明 storageFailure。
// pg_dump 换成输出固定字节的脚本、pg 客户端打桩(同 backup-credentials.test.js);两个桶都是内存假桶。
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { startFakeS3 } from "./fake-s3.js";
import { runBackup } from "../dist/backup.js";

test("Storage that cannot be listed leaves a complete database snapshot with storageFailure in its manifest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bd-fake-pgdump-"));
  const fakePgDump = join(dir, "pg_dump");
  writeFileSync(
    fakePgDump,
    ["#!/bin/sh", 'if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 17.2"; exit 0; fi', 'printf "PGDMP-fake"', ""].join("\n")
  );
  chmodSync(fakePgDump, 0o755);
  const source = await startFakeS3({ bucket: "avatars" });
  const target = await startFakeS3({ bucket: "backups" });
  source.objects.set("a.png", Buffer.from("png"));
  source.fail((req) => (req.query["list-type"] === "2" ? { status: 403, code: "AccessDenied" } : null));
  const previous = process.env.BACKUPDRILL_PG_DUMP;
  process.env.BACKUPDRILL_PG_DUMP = fakePgDump;
  const mocks = [
    mock.method(pg.Client.prototype, "connect", async () => {}),
    mock.method(pg.Client.prototype, "end", async () => {}),
    mock.method(pg.Client.prototype, "query", async (sql) => {
      if (sql === "show server_version") return { rows: [{ server_version: "17.2" }] };
      if (sql === "show server_version_num") return { rows: [{ server_version_num: "170002" }] };
      // 备份范围先在库上解析成 schema 名字(schema-patterns.ts)
      if (typeof sql === "string" && sql.includes("pg_catalog.pg_namespace")) return { rows: [{ name: "public" }] };
      if (sql === "show server_encoding") return { rows: [{ server_encoding: "UTF8" }] };
      if (typeof sql === "string" && sql.includes("pg_total_relation_size")) return { rows: [{ bytes: "1024" }] };
      return { rows: [] };
    }),
    mock.method(console, "error", () => {}),
  ];
  try {
    const manifest = await runBackup({
      databaseUrl: "postgresql://reader:secret@127.0.0.1:5432/postgres",
      projectName: "demo",
      schemas: ["public"],
      storage: {
        endpoint: target.endpoint,
        region: "us-east-1",
        bucket: "backups",
        accessKeyId: "k",
        secretAccessKey: "s",
        prefix: "backupdrill",
        forcePathStyle: true,
      },
      supabaseStorage: {
        endpoint: source.endpoint,
        region: "us-east-1",
        accessKeyId: "k",
        secretAccessKey: "s",
        buckets: ["avatars"],
      },
    });
    assert.equal(manifest.storage, null);
    assert.deepEqual(manifest.storageFailure, { reason: "could not list Storage files: access denied" });
    const keys = [...target.objects.keys()];
    assert.ok(keys.some((k) => k.endsWith("/dump.pgcustom")), keys.join(","));
    assert.ok(keys.some((k) => k.endsWith("/RECOVERY.md")));
    const manifestKey = keys.find((k) => k.endsWith("/manifest.json"));
    assert.ok(manifestKey, "the snapshot is committed");
    assert.match(target.objects.get(manifestKey).toString(), /"storageFailure"/);
    assert.match(target.objects.get(keys.find((k) => k.endsWith("/RECOVERY.md"))).toString(), /copying them failed \(could not list Storage files: access denied\)/);
  } finally {
    for (const m of mocks) m.mock.restore();
    if (previous === undefined) delete process.env.BACKUPDRILL_PG_DUMP;
    else process.env.BACKUPDRILL_PG_DUMP = previous;
    await source.close();
    await target.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
