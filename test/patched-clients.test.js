// 2026 年 11 月安全修复的最低版本(CVE-2026-116314 pg_restore、CVE-2026-18408 psql):一份常量,
// 恢复、演练、手册、README 都用它。边界版本、带发行版后缀的版本串、拒绝理由、文档里的写法都锁在这里
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PATCHED_CLIENT_LIST,
  PATCHED_CLIENT_MINIMUMS,
  clientIsPatched,
  parseToolVersion,
  unpatchedClientProblem,
} from "../dist/pgbin.js";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";

test("最低版本:两个公告合起来各系列取较高的那一版,19 起全部可以,13 没有修复", () => {
  assert.deepEqual({ ...PATCHED_CLIENT_MINIMUMS }, { 14: 25, 15: 20, 16: 16, 17: 12, 18: 7 });
  assert.equal(PATCHED_CLIENT_LIST, "14.25, 15.20, 16.16, 17.12 or 18.7");
  for (const v of [[17, 12], [17, 13], [18, 7], [16, 16], [15, 20], [14, 25], [19, 0], [19, 2], [20, 1]]) {
    assert.equal(clientIsPatched(v), true, v.join("."));
  }
  for (const v of [[17, 11], [17, 6], [18, 6], [16, 15], [15, 19], [14, 24], [13, 99], [13, 22], [12, 22]]) {
    assert.equal(clientIsPatched(v), false, v.join("."));
  }
});

test("版本串:锚在 (PostgreSQL) 上,发行版后缀和 Homebrew 标记都不影响", () => {
  assert.deepEqual(parseToolVersion("pg_restore (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)\n"), [17, 12]);
  assert.deepEqual(parseToolVersion("pg_restore (PostgreSQL) 17.11 (Debian 17.11-1.pgdg120+1)"), [17, 11]);
  assert.deepEqual(parseToolVersion("psql (PostgreSQL) 18.7 (Homebrew)"), [18, 7]);
  assert.deepEqual(parseToolVersion("pg_restore (PostgreSQL) 19rc2"), [19, 0]);
  assert.equal(parseToolVersion("pg_restore something else"), null);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)")), true);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 17.11 (Ubuntu 17.11-1.pgdg24.04+1)")), false);
});

test("拒绝理由:写明要升到哪个版本、为什么;13 说没有修复", () => {
  assert.equal(unpatchedClientProblem("pg_restore", [17, 12]), null);
  const old = unpatchedClientProblem("pg_restore", [17, 11]);
  assert.match(old, /^pg_restore 17\.11 lacks the November 2026 security fixes: opening a tampered backup file can run code on this machine/);
  assert.match(old, /CVE-2026-116314, CVE-2026-18408/);
  assert.ok(old.includes(`Update the PostgreSQL client to at least ${PATCHED_CLIENT_LIST} in its series, or 19+`));
  assert.doesNotMatch(old, /gets no fix/);
  assert.match(unpatchedClientProblem("psql", [13, 22]), /^psql 13\.22 lacks .*; PostgreSQL 13 gets no fix$/);
});

test("手册和 README 写的最低版本就是这份常量", () => {
  const manifest = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "2.14.1", createdAt: "x", projectName: "demo",
    database: { serverVersion: "17.6", pgDumpVersion: "pg_dump (PostgreSQL) 17.12", schemas: ["public"], tableCount: 1, estimatedRowTotal: 1, tables: [], extensions: [] },
    dump: { key: "p/demo/s/dump.pgcustom", format: "custom", bytes: 1, sha256: "a" },
    storage: null,
  };
  const doc = renderRecoveryDoc(manifest, { snapshot: "s", bucket: "b", prefix: "p", projectName: "demo" });
  // 目录里那一行在任何命令之前
  const requirement = `use a PostgreSQL client with the November 2026 security fixes: at least ${PATCHED_CLIENT_LIST} in its series, or 19+`;
  assert.ok(doc.includes(requirement));
  assert.ok(doc.indexOf(requirement) < doc.indexOf("pg_restore --section=post-data"));
  assert.doesNotMatch(doc, /17\.6, 16\.10/);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes(`with the November 2026 security fixes: at least ${PATCHED_CLIENT_LIST} in its series, or 19+.`));
  assert.ok(readme.includes(`both must have the November 2026 security fixes: at least ${PATCHED_CLIENT_LIST} in their series, or 19+`));
  assert.doesNotMatch(readme, /17\.6, 16\.10, 15\.14/);
});

test("本机工具检查:pg_restore 或 psql 没有修复就拒绝,版本读不到时交给原有的处理", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pgRestoreProblem } = await import("../dist/pgbin.js");
  const { psqlProblem } = await import("../dist/auth-restore.js");
  const dir = mkdtempSync(join(tmpdir(), "bd-pgbin-"));
  const fake = (name, version) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho "${name} (PostgreSQL) ${version}"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const saved = { r: process.env.BACKUPDRILL_PG_RESTORE, p: process.env.BACKUPDRILL_PSQL };
  try {
    process.env.BACKUPDRILL_PG_RESTORE = fake("pg_restore", "17.11 (Ubuntu 17.11-1.pgdg24.04+1)");
    process.env.BACKUPDRILL_PSQL = fake("psql", "17.12");
    assert.match(await pgRestoreProblem(), /^pg_restore 17\.11 lacks the November 2026 security fixes/);
    assert.match(await psqlProblem(), /^pg_restore 17\.11 lacks/);

    process.env.BACKUPDRILL_PG_RESTORE = fake("pg_restore", "17.12 (Ubuntu 17.12-1.pgdg24.04+1)");
    assert.equal(await pgRestoreProblem(), null);
    assert.equal(await psqlProblem(), null);

    // psql 和 pg_restore 同一个包:psql 没修复也拦
    process.env.BACKUPDRILL_PG_RESTORE = fake("pg_restore", "18.7");
    process.env.BACKUPDRILL_PSQL = fake("psql", "18.6");
    assert.match(await psqlProblem(), /^psql 18\.6 lacks/);

    // 读不到版本:pgRestoreProblem 不下结论,由恢复/演练原有的"找不到或解析不了"那条处理
    process.env.BACKUPDRILL_PG_RESTORE = join(dir, "missing-pg_restore");
    assert.equal(await pgRestoreProblem(), null);
  } finally {
    if (saved.r === undefined) delete process.env.BACKUPDRILL_PG_RESTORE; else process.env.BACKUPDRILL_PG_RESTORE = saved.r;
    if (saved.p === undefined) delete process.env.BACKUPDRILL_PSQL; else process.env.BACKUPDRILL_PSQL = saved.p;
    rmSync(dir, { recursive: true, force: true });
  }
});
