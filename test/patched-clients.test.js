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
  assert.deepEqual(parseToolVersion("pg_restore (PostgreSQL) 19rc2"), [19, -1], "prerelease");
  assert.equal(parseToolVersion("pg_restore something else"), null);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)")), true);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 17.11 (Ubuntu 17.11-1.pgdg24.04+1)")), false);
});

test("拒绝理由:写明要升到哪个版本、为什么;13 说没有修复", () => {
  assert.equal(unpatchedClientProblem("pg_restore", [17, 12]), null);
  const old = unpatchedClientProblem("pg_restore", [17, 11]);
  assert.ok(old.startsWith(`pg_restore 17.11 is older than the PostgreSQL client BackupDrill needs to open a backup: at least ${PATCHED_CLIENT_LIST} in its series, or a 19+ release.`));
  assert.match(old, /Before the November 2026 fix \(CVE-2026-116314\), a crafted archive could run code on this machine through pg_restore; the August 2026 fix \(CVE-2026-18408\) closed a separate way to run code through psql during a restore$/);
  assert.doesNotMatch(old, /gets no fix/);
  assert.match(unpatchedClientProblem("psql", [13, 22]), /^psql 13\.22 is older .*; PostgreSQL 13 gets no fix$/);
  // 预发布版一律不算(CVE-2026-116314 的修复到 19 RC2 才有)
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 19rc1")), false);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 19beta2")), false);
  assert.equal(clientIsPatched(parseToolVersion("pg_restore (PostgreSQL) 19devel")), false);
  assert.match(unpatchedClientProblem("pg_restore", parseToolVersion("pg_restore (PostgreSQL) 19rc1")), /^pg_restore 19 \(prerelease\) is older .*; prereleases don't count$/);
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
  const requirement = `use a PostgreSQL client package of at least ${PATCHED_CLIENT_LIST} in its series, or a 19+ release`;
  assert.ok(doc.includes(requirement));
  assert.ok(doc.indexOf(requirement) < doc.indexOf("pg_restore --section=post-data"));
  assert.doesNotMatch(doc, /17\.6, 16\.10/);
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes(`of at least ${PATCHED_CLIENT_LIST} in its series, or a 19+ release.`));
  assert.ok(readme.includes(`both must be at least ${PATCHED_CLIENT_LIST} in their series, or a 19+ release`));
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
    assert.match(await pgRestoreProblem(), /^pg_restore 17\.11 is older than the PostgreSQL client BackupDrill needs/);
    assert.match(await psqlProblem(), /^pg_restore 17\.11 is older/);

    process.env.BACKUPDRILL_PG_RESTORE = fake("pg_restore", "17.12 (Ubuntu 17.12-1.pgdg24.04+1)");
    assert.equal(await pgRestoreProblem(), null);
    assert.equal(await psqlProblem(), null);

    // psql 和 pg_restore 同一个包:psql 没修复也拦
    process.env.BACKUPDRILL_PG_RESTORE = fake("pg_restore", "18.7");
    process.env.BACKUPDRILL_PSQL = fake("psql", "18.6");
    assert.match(await psqlProblem(), /^psql 18\.6 is older/);

    // 读不到版本:不放行(fail-closed)
    process.env.BACKUPDRILL_PG_RESTORE = join(dir, "missing-pg_restore");
    assert.match(await pgRestoreProblem(), /^BackupDrill couldn't read the version from `.*missing-pg_restore --version`\. Set BACKUPDRILL_PG_RESTORE to a pg_restore/);
    const { guardArchiveTool } = await import("../dist/pgbin.js");
    await assert.rejects(guardArchiveTool("pg_restore", join(dir, "missing-pg_restore")), /Set BACKUPDRILL_PG_RESTORE to a pg_restore/);
    await assert.rejects(guardArchiveTool("psql", join(dir, "missing-psql")), /Set BACKUPDRILL_PSQL to a psql/);
  } finally {
    if (saved.r === undefined) delete process.env.BACKUPDRILL_PG_RESTORE; else process.env.BACKUPDRILL_PG_RESTORE = saved.r;
    if (saved.p === undefined) delete process.env.BACKUPDRILL_PSQL; else process.env.BACKUPDRILL_PSQL = saved.p;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("查版本和启动是同一个二进制:查版本期间配置换成未修复的,启动的仍是查过的那个", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { tableDataInDump } = await import("../dist/restore-engine.js");
  const dir = mkdtempSync(join(tmpdir(), "bd-pgbin-swap-"));
  // A:查版本时慢一点(留出换配置的空档),报 17.12;其余调用记下参数
  // B:没有修复,被叫到就记下来
  const fake = (name, version, slow) => {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then ${slow ? "sleep 0.5; " : ""}echo "pg_restore (PostgreSQL) ${version}"; exit 0; fi\necho "$@" >> "${path}.log"\nexit 1\n`
    );
    chmodSync(path, 0o755);
    return path;
  };
  const checked = fake("pg_restore-a", "17.12", true);
  const unpatched = fake("pg_restore-b", "17.11", false);
  const saved = process.env.BACKUPDRILL_PG_RESTORE;
  try {
    process.env.BACKUPDRILL_PG_RESTORE = checked;
    const pending = tableDataInDump(join(dir, "dump.pgcustom"), "public", "items");
    await new Promise((resolve) => setTimeout(resolve, 150));
    process.env.BACKUPDRILL_PG_RESTORE = unpatched;
    assert.equal(await pending, "unknown");
    assert.equal(existsSync(`${unpatched}.log`), false, "the unpatched binary was never started");
    assert.match(readFileSync(`${checked}.log`, "utf8"), /--data-only/);
  } finally {
    if (saved === undefined) delete process.env.BACKUPDRILL_PG_RESTORE; else process.env.BACKUPDRILL_PG_RESTORE = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

// 未打补丁的 pg_restore:dry-run 和正式恢复都不能用它打开归档。假 pg_restore 只把版本报成 17.11,
// 并记下每次被调用的参数;除了查版本的 --version,一次都不该被叫到
{
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const x = promisify(execFile);
  const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
  const realPgRestore = pgDump.includes("/") ? pgDump.replace(/pg_dump$/, "pg_restore") : "pg_restore";
  const canRun = await x("docker", ["version"]).then(() => true, () => false) && (await x(pgDump, ["--version"]).then(() => true, () => false));
  // 19 起没有"未修复"的小版本可假扮:这台机器的 pg_dump 是 19+ 时跳过
  const hostMajor = canRun ? Number((await x(pgDump, ["--version"])).stdout.match(/\(PostgreSQL\)\s+(\d+)/)[1]) : null;
  const hasUnpatchedRelease = hostMajor !== null && hostMajor in PATCHED_CLIENT_MINIMUMS;

  test(
    "未打补丁的 pg_restore:dry-run 和正式恢复都拒绝,而且除了 --version 一次都不启动它",
    { skip: !canRun ? "requires Docker + pg_dump" : !hasUnpatchedRelease ? "pg_dump 19+ has no unpatched release to fake" : false, timeout: 180_000 },
    async () => {
      const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync, copyFileSync, existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { createHash } = await import("node:crypto");
      const pg = (await import("pg")).default;
      const { runRestore } = await import("../dist/restore.js");
      const sql = async (url, text) => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
          return await client.query(text);
        } finally {
          await client.end();
        }
      };
      const work = mkdtempSync(join(tmpdir(), "bd-unpatched-"));
      const ids = [];
      const saved = process.env.BACKUPDRILL_PG_RESTORE;
      try {
        const { stdout } = await x("docker", [
          "run", "-d", "--rm", "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD=pw", "-p", "127.0.0.1:0:5432", "postgres:17-alpine",
        ]);
        const id = stdout.trim();
        ids.push(id);
        const port = (await x("docker", ["port", id, "5432/tcp"])).stdout.trim().split("\n")[0].split(":").pop();
        for (let i = 0; i < 60; i++) {
          if (await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]).then(() => true, () => false)) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        const base = `postgresql://postgres:pw@127.0.0.1:${port}`;
        await sql(`${base}/postgres`, "create database src");
        await sql(`${base}/postgres`, "create database target");
        await sql(`${base}/src`, "create table public.t (id int primary key); insert into public.t values (1);");
        const dumpPath = join(work, "dump.pgcustom");
        await x(pgDump, ["--format=custom", "--no-owner", "--no-privileges", "--schema=public", "--dbname", `${base}/src`, "-f", dumpPath]);
        const buf = readFileSync(dumpPath);
        const manifest = {
          schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-12-06T00:00:00.000Z", projectName: "unpatched",
          database: {
            serverVersion: "17.6", pgDumpVersion: (await x(pgDump, ["--version"])).stdout.trim(), schemas: ["public"],
            tableCount: 1, estimatedRowTotal: 1, tables: [{ schema: "public", name: "t", estimatedRows: 1 }], extensions: [],
          },
          dump: { key: "p/unpatched/snap/dump.pgcustom", format: "custom", bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") },
          storage: null,
        };
        const store = {
          createSnapshot: async () => {
            throw new Error("read-only test store");
          },
          openSnapshot: async () => ({
            name: "snap",
            readManifest: async () => JSON.stringify(manifest),
            downloadDump: async (_m, dest) => {
              copyFileSync(dumpPath, dest);
              return { bytes: buf.length, sha256: manifest.dump.sha256 };
            },
            storageFiles: () => null,
          }),
        };
        const calls = join(work, "calls.log");
        const fake = join(work, "pg_restore");
        // 假 pg_restore 报本机 pg_dump 同一个主版本、但低于修复版的小版本:归档读得了,只因为安全版本被拒
        const unpatched = `${hostMajor}.${PATCHED_CLIENT_MINIMUMS[hostMajor] - 1}`;
        writeFileSync(
          fake,
          `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nif [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) ${unpatched} (Ubuntu ${unpatched}-1.pgdg24.04+1)"; exit 0; fi\nexec "${realPgRestore}" "$@"\n`
        );
        chmodSync(fake, 0o755);
        process.env.BACKUPDRILL_PG_RESTORE = fake;
        const config = { databaseUrl: `${base}/src`, projectName: "unpatched", schemas: ["public"], storage: { bucket: "unused" } };
        const targetUrl = `postgresql://postgres:pw@localhost:${port}/target`;

        await assert.rejects(
          runRestore(config, { store, targetDatabaseUrl: targetUrl, dryRun: true }),
          new RegExp(`pg_restore ${unpatched.replace(".", "\\.")} is older than the PostgreSQL client BackupDrill needs`)
        );
        await assert.rejects(
          runRestore(config, { store, targetDatabaseUrl: targetUrl, confirmTarget: "localhost" }),
          new RegExp(`pg_restore ${unpatched.replace(".", "\\.")} is older than the PostgreSQL client BackupDrill needs`)
        );
        const invocations = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];
        assert.ok(invocations.length > 0, "the version was checked");
        assert.deepEqual([...new Set(invocations)], ["--version"], "pg_restore was never started on the archive");
        const tables = await sql(`${base}/target`, "select count(*)::int as n from pg_tables where schemaname = 'public'");
        assert.equal(tables.rows[0].n, 0, "nothing was written to the target");
      } finally {
        if (saved === undefined) delete process.env.BACKUPDRILL_PG_RESTORE; else process.env.BACKUPDRILL_PG_RESTORE = saved;
        for (const id of ids) await x("docker", ["rm", "-fv", id]).catch(() => {});
        rmSync(work, { recursive: true, force: true });
      }
    }
  );
}

test("版本不兼容时的退路只推荐带安全修复的旧客户端,13 及更早不推荐", async () => {
  const { restoreToolTargetBlocker } = await import("../dist/pgbin.js");
  assert.match(restoreToolTargetBlocker(17, 16, 15), /point BACKUPDRILL_PG_RESTORE at a pg_restore 16\.16 or newer in that series/);
  // 13 及更早的客户端没有修复:退路是能读这份归档的修复版 16,不推荐 13
  const pg13 = restoreToolTargetBlocker(17, 13, 13);
  assert.match(pg13, /point BACKUPDRILL_PG_RESTORE at a pg_restore 16\.16 or newer in that series \(this archive only needs v13\)/);
  assert.doesNotMatch(pg13, /pg_restore 13/);
  // 归档要 17 才读得了时,退路不存在,只能换目标
  assert.match(restoreToolTargetBlocker(17, 11, 17), /Create the target on PostgreSQL 17 or newer\.$/);
});
