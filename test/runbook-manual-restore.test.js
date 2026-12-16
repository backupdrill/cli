// RECOVERY.md 手动恢复步骤真跑一遍:渲染手册,取出"恢复数据库"那一节的命令原样执行(只换连接串和密码输入),
// 看照着做的结果和手册说的一致。用户在灾难现场照抄这些命令,只比措辞的测试抓不到命令本身跑不通。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import pg from "pg";
import { renderIncrementalRecoveryDoc, renderRecoveryDoc } from "../dist/recovery-doc.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
// 手册里的命令用 pg_restore / psql:和 pg_dump 同一套客户端
const binDir = pgDump.includes("/") ? dirname(pgDump) : null;
const PATH = binDir ? `${binDir}:${process.env.PATH}` : process.env.PATH;

async function available(cmd, args) {
  try {
    await x(cmd, args, { env: { ...process.env, PATH } });
    return true;
  } catch {
    return false;
  }
}
const canRun =
  (await available("docker", ["version"])) &&
  (await available(pgDump, ["--version"])) &&
  (await available("pg_restore", ["--version"]));

async function startPostgres(ids) {
  // 数据目录放 tmpfs,不建匿名卷(drill.test.js 会数整台机器上新冒出来的匿名卷)
  const { stdout } = await x("docker", [
    "run", "-d", "--rm", "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD=pw",
    "-p", "127.0.0.1:0:5432", "postgres:17-alpine",
  ]);
  const id = stdout.trim();
  ids.push(id);
  const port = (await x("docker", ["port", id, "5432/tcp"])).stdout.trim().split("\n")[0].split(":").pop();
  for (let i = 0; i < 60; i++) {
    try {
      await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return `postgresql://postgres:pw@127.0.0.1:${port}`;
}

async function sql(url, text) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(text);
  } finally {
    await client.end();
  }
}

// 新 Supabase 项目的样子:public 已在,auth.users 是空的,还有一个空的 graphql schema(没开 pg_graphql 也会有)
const SUPABASE_LIKE = `create schema auth; create table auth.users(id uuid primary key, email text); create schema graphql;`;
const USERS = `insert into auth.users values ('11111111-1111-1111-1111-111111111111','a@x.test'),('22222222-2222-2222-2222-222222222222','b@x.test');`;

function manifestFor(dumpPath, database) {
  const bytes = readFileSync(dumpPath);
  return {
    schemaVersion: 2,
    tool: "backupdrill-cli",
    toolVersion: "test",
    createdAt: "2026-12-06T00:00:00.000Z",
    projectName: "runbook",
    database: { serverVersion: "17", pgDumpVersion: "pg_dump (PostgreSQL) 17", tableCount: 0, estimatedRowTotal: 0, tables: [], ...database },
    dump: { key: "p/runbook/s/dump.pgcustom", format: "custom", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    storage: null,
  };
}

/** 手册"恢复数据库"一节里的代码块:扩展 SQL、生成清单、恢复命令 */
function restoreBlocks(manifest, targetUrl) {
  const doc = renderRecoveryDoc(manifest, { snapshot: "s", projectName: "runbook", bucket: "b", prefix: "p" });
  const section = doc.slice(doc.indexOf("## Restore the database"), doc.indexOf("\n5. Set the grants"));
  const blocks = [...section.matchAll(/```(sql|bash)\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1], body: m[2] }));
  const bash = blocks.filter((b) => b.lang === "bash").map((b) =>
    b.body
      // 本地 Docker 没有 Supabase 的证书:只换连接串(手册里的 verify-full 在 Supabase 上由引擎同一张根证书保证)
      .replaceAll("postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt", targetUrl)
      .replace("IFS= read -rs PGPASSWORD || exit; export PGPASSWORD   # hidden prompt", "true")
  );
  return {
    doc,
    extensions: blocks.find((b) => b.lang === "sql").body,
    makeList: bash.find((b) => b.includes("database.list is ready")),
    saveCa: bash.find((b) => b.includes("cat > supabase-ca.crt <<'PEM'")),
    restore: bash.find((b) => b.includes("pg_restore --single-transaction")),
  };
}

async function followRunbook(work, manifest, targetUrl, editList) {
  const { extensions, makeList, saveCa, restore } = restoreBlocks(manifest, targetUrl);
  await sql(targetUrl, extensions);
  const env = { ...process.env, PATH };
  await x("bash", ["-c", saveCa], { cwd: work, env });
  const listed = await x("bash", ["-c", makeList], { cwd: work, env });
  assert.match(listed.stdout, /database\.list is ready/);
  if (editList) writeFileSync(join(work, "database.list"), editList(readFileSync(join(work, "database.list"), "utf8")));
  // 原样执行整块(包括结尾的 unset):照手册,成功与否看是否打印 restore committed
  try {
    const run = await x("bash", ["-c", restore], { cwd: work, env });
    return { ok: /restore committed/.test(run.stdout), stderr: String(run.stderr) };
  } catch (error) {
    return { ok: false, stderr: String(error.stderr) };
  }
}

test(
  "RECOVERY.md 手动恢复照做:单事务、外键缺用户或孤儿行时目标不留东西、先搬用户能恢复、去掉外键行能恢复、目标已有的 schema(扩展建的、新项目自带的)都能跳过、属主名带空格也认得准",
  { skip: canRun ? false : "requires Docker + pg_dump + pg_restore", timeout: 300_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-runbook-"));
    try {
      const base = await startPostgres(ids);
      await sql(`${base}/postgres`, "create database src");
      const src = `${base}/src`;
      await sql(src, `${SUPABASE_LIKE} ${USERS}
        create role "archive owner"; create role "public owner";
        alter schema public owner to "public owner";
        create schema "app archive"; create extension hstore schema "app archive";
        create schema app authorization "archive owner";
        create table app.notes(id int primary key); insert into app.notes values (1);
        create schema "ext	tab"; create extension pg_trgm schema "ext	tab";
        create schema "ext
line"; create extension ltree schema "ext
line";
        create schema "App"; create extension citext schema "App";
        create table "App".emails(e "App".citext primary key); insert into "App".emails values ('A@x');
        create table public.customers(id int primary key);
        create table public.orders(id int primary key, customer_id int references public.customers(id));
        create table public.profiles(id uuid primary key references auth.users(id));
        insert into public.customers values (1), (2);
        insert into public.orders values (10, 1), (11, 2);
        insert into public.profiles values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');`);
      const dump = join(work, "dump.pgcustom");
      // "app archive" 第 2 步装扩展时建好;属主叫 "archive owner" 的 app 在目录里写成 "SCHEMA - app archive owner",
      // 按行拆会被认成 "app archive"。public 的属主也带空格
      // 名字里带制表符、换行的扩展 schema:第 2 步照样建好,第 4 步要认出它们的 CREATE SCHEMA(换行让语句跨行)
      const SCHEMAS = {
        schemas: ["public", "App", "app archive", "app", "ext\ttab", "ext\nline", "graphql"],
        extensions: [
          { name: "citext", version: "1", schema: "App" },
          { name: "hstore", version: "1", schema: "app archive" },
          { name: "pg_trgm", version: "1", schema: "ext\ttab" },
          { name: "ltree", version: "1", schema: "ext\nline" },
        ],
      };
      const DUMP_ARGS = ["-Fc", ...SCHEMAS.schemas.flatMap((name) => ["-n", `"${name}"`]), "-f", dump, src];
      await x(pgDump, DUMP_ARGS);
      const manifest = manifestFor(dump, SCHEMAS);
      const { doc } = restoreBlocks(manifest, "x");
      // 列清单时问目标库:第 2 步建好的扩展 schema(名字带空格、制表符、换行)、新项目自带的 graphql 都拿掉
      // CREATE SCHEMA;属主叫 "archive owner" 的 app 这类目标上没有的照常建
      assert.ok(doc.includes("where starts_with(:'create', c.s || E'\\n'));"));

      // 手册里查指向 auth.users 的外键的命令:原样跑,带出表名和约束名
      const search = /`(pg_restore --section=post-data -f - dump\.pgcustom \| grep [^`]+)`/.exec(doc)[1];
      const found = await x("bash", ["-c", search], { cwd: work, env: { ...process.env, PATH } });
      assert.match(found.stdout, /ALTER TABLE ONLY public\.profiles\n\s+ADD CONSTRAINT profiles_id_fkey FOREIGN KEY \(id\) REFERENCES auth\.users\(id\)/);

      let n = 0;
      const freshTarget = async (withUsers) => {
        const name = `t${++n}`;
        await sql(`${base}/postgres`, `create database ${name}`);
        await sql(`${base}/${name}`, SUPABASE_LIKE + (withUsers ? USERS : ""));
        return `${base}/${name}`;
      };
      const publicTables = async (url) => Number((await sql(url, "select count(*) from pg_tables where schemaname in ('public', 'App', 'app')")).rows[0].count);

      // 1. 没先搬用户:外键建不成,整个事务回滚,目标上没有快照里的表
      const noUsers = await freshTarget(false);
      const r1 = await followRunbook(work, manifest, noUsers);
      assert.equal(r1.ok, false);
      assert.match(r1.stderr, /profiles_id_fkey/);
      assert.equal(await publicTables(noUsers), 0, "出错时目标上不留快照里的东西");

      // 2. 先按原 ID 搬好用户:照做成功,扩展所在的 "App" schema 第 2 步建过也不冲突
      const withUsers = await freshTarget(true);
      const r2 = await followRunbook(work, manifest, withUsers);
      assert.equal(r2.ok, true, r2.stderr);
      assert.equal(Number((await sql(withUsers, "select count(*) from public.profiles")).rows[0].count), 2);
      assert.equal(Number((await sql(withUsers, `select count(*) from "App".emails`)).rows[0].count), 1);
      assert.equal(Number((await sql(withUsers, "select count(*) from app.notes")).rows[0].count), 1, "属主带空格的 app 照样建出来");

      // 3. 用户找不回来:按手册删掉指向 auth.users 的 FK CONSTRAINT 行,数据照样恢复
      const lost = await freshTarget(false);
      const r3 = await followRunbook(work, manifest, lost, (list) => list.split("\n").filter((l) => !/FK CONSTRAINT public profiles profiles_id_fkey /.test(l)).join("\n"));
      assert.equal(r3.ok, true, r3.stderr);
      assert.equal(Number((await sql(lost, "select count(*) from public.profiles")).rows[0].count), 2);

      // 生成清单失败(归档坏了):不打印 ready,也不留下能用的 database.list(哪怕之前有一份旧的)
      const broken = mkdtempSync(join(tmpdir(), "bd-runbook-broken-"));
      try {
        writeFileSync(join(broken, "dump.pgcustom"), readFileSync(dump).subarray(0, 64));
        writeFileSync(join(broken, "database.list"), "stale\n");
        const { makeList } = restoreBlocks(manifest, "x");
        const failed = await x("bash", ["-c", makeList], { cwd: broken, env: { ...process.env, PATH } }).catch((e) => e);
        assert.doesNotMatch(String(failed.stdout ?? ""), /database\.list is ready/);
        assert.equal(existsSync(join(broken, "database.list")), false, "旧清单在开头就删掉,失败时没有清单可用");
      } finally {
        rmSync(broken, { recursive: true, force: true });
      }

      // 4. 源库自带孤儿行(外键有效、行指向不存在的父行):照做失败,目标不留东西
      await sql(src, "set session_replication_role = replica; insert into public.orders values (99, 777);");
      await x(pgDump, DUMP_ARGS);
      const orphanManifest = manifestFor(dump, SCHEMAS);
      const orphan = await freshTarget(true);
      const r4 = await followRunbook(work, orphanManifest, orphan);
      assert.equal(r4.ok, false);
      assert.match(r4.stderr, /orders_customer_id_fkey/);
      assert.equal(await publicTables(orphan), 0);
      // 按手册删掉那条外键的 FK CONSTRAINT 行再跑一次:数据恢复出来,外键留给读者修好数据后再加
      const r5 = await followRunbook(work, orphanManifest, orphan, (list) => list.split("\n").filter((l) => !/FK CONSTRAINT public orders orders_customer_id_fkey /.test(l)).join("\n"));
      assert.equal(r5.ok, true, r5.stderr);
      assert.equal(Number((await sql(orphan, "select count(*) from public.orders")).rows[0].count), 3);
    } finally {
      for (const id of ids) await x("docker", ["rm", "-fv", id]).catch(() => {});
      rmSync(work, { recursive: true, force: true });
    }
  }
);

test(
  "增量点 RECOVERY.md 手工步骤照做:扩展装在备份范围内的 schema 里,pre-data 也能整段跑完",
  { skip: canRun ? false : "requires Docker + pg_dump + pg_restore", timeout: 300_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-runbook-incr-"));
    try {
      const base = await startPostgres(ids);
      await sql(`${base}/postgres`, "create database src");
      await sql(`${base}/postgres`, "create database target");
      // schema 名带反引号和换行;函数体里有一行以 CREATE SCHEMA 开头,不能被改写
      await sql(`${base}/src`, `
        create schema "Ext \`\`\`\nx"; create extension pg_trgm schema "Ext \`\`\`\nx"; create schema empty_one;
        create table "Ext \`\`\`\nx".notes(id int primary key, body text);
        create view public.scores as select id, "Ext \`\`\`\nx".similarity(body, 'a') as score from "Ext \`\`\`\nx".notes;
        create function public.make() returns text language sql as $f$ select '
CREATE SCHEMA untouched' $f$;`);
      await x(pgDump, ["--format=custom", "--schema-only", "--no-owner", "--no-privileges",
        "--schema=public", "--schema=\"Ext\"*", "--schema=empty_one",
        "--dbname", `${base}/src`, "-f", join(work, "schema.pgcustom")], { env: { ...process.env, PATH } });
      const ref = (key) => ({ key, sha256: "a".repeat(64), bytes: 1 });
      const doc = renderIncrementalRecoveryDoc({
        schemaVersion: 3, kind: "incremental",
        database: { schemas: ["public", "Ext ```\nx", "empty_one"], tableCount: 1, grants: [],
          extensions: [{ name: "pg_trgm", version: "1.6", schema: "Ext ```\nx" }] },
        chain: { depth: 1, parent: { name: "p", manifestKey: "p/manifest.json" },
          base: { name: "b", manifestKey: "b/manifest.json", catalog: ref("c") },
          meta: { schema: ref("schema.pgcustom"), catalog: ref("c"), digests: ref("d") } },
        tables: [], sequences: ref("q"), auth: null, dump: null, storage: null,
      }, { snapshot: "s", bucket: "b", prefix: "p", projectName: "runbook" });
      const manual = doc.slice(doc.indexOf("## Replaying by hand"));
      const prepare = manual.match(/```bash\n([\s\S]*?)```/)[1].replace(/^gunzip .*$/m, "");
      const install = manual.match(/^(`{4,})sql\n([\s\S]*?)\n\1$/m)[2];
      await x("bash", ["-euo", "pipefail", "-c", prepare], { cwd: work, env: { ...process.env, PATH } });
      writeFileSync(join(work, "run.sql"), `BEGIN;\n${install}\n\\i pre-data.sql\nCOMMIT;\n`);
      await x("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-d", `${base}/target`, "-f", "run.sql"], { cwd: work, env: { ...process.env, PATH } });
      const { rows } = await sql(`${base}/target`, `select to_regclass('public.scores') is not null as view,
        to_regnamespace('empty_one') is not null as schema, public.make() as body`);
      assert.deepEqual(rows, [{ view: true, schema: true, body: "\nCREATE SCHEMA untouched" }]);
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", id]).catch(() => {});
      rmSync(work, { recursive: true, force: true });
    }
  }
);
