// Storage 访问规则(storage-policies.ts,2.16.0 起):备份时从源库读出 storage 表上的 RLS 策略,
// 恢复完数据库之后在目标上照原样建回去;演练在沙箱里照原样建一遍。
// 目标上要么全部建上、要么一条不建(只建上一部分可能放开访问);目标已有别的规则时一条不建。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import {
  createPolicySql,
  drillStoragePolicies,
  manualOnlyReason,
  ownerSensitivePolicy,
  recoveryStoragePoliciesSql,
  readStoragePolicies,
  restoreStoragePolicies,
  settleStoragePolicies,
  storagePoliciesCheck,
} from "../dist/storage-policies.js";
import { parseManifest } from "../dist/manifest.js";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";
import { finishRestore, runRestore } from "../dist/restore.js";
import { fileRestoreRecords, restoreRecordKey } from "../dist/restore-record.js";
import { targetIdentity } from "../dist/auth-restore.js";
import { sandboxShimSql } from "../dist/restore-engine.js";

const x = promisify(execFile);

async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}
const canRun = await available("docker", ["version"]);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
const canRestore = canRun && (await available(pgDump, ["--version"]));

async function startPostgres(ids) {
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
      return port;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("postgres did not become ready");
}

async function createDatabase(port, name, sql) {
  const admin = new pg.Client({ connectionString: `postgresql://postgres:pw@127.0.0.1:${port}/postgres` });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = `postgresql://postgres:pw@127.0.0.1:${port}/${name}`;
  if (sql) await run(url, sql);
  return url;
}

async function run(url, sql) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

// 和 Supabase 新项目同形的 storage:两张表(buckets 带 storage 自己的枚举类型)、foldername 函数、RLS 打开、没有规则
const SUPABASE_LIKE = `
  ${sandboxShimSql({ authFunctions: true })}
  create schema storage;
  create type storage.buckettype as enum ('STANDARD', 'ANALYTICS');
  create table storage.buckets (id text primary key, name text not null, public boolean default false,
                                type storage.buckettype not null default 'STANDARD');
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id),
                                name text, owner uuid, owner_id text, metadata jsonb, path_tokens text[]);
  create function storage.foldername(name text) returns text[] language plpgsql as $f$
    begin return (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]; end $f$;
  alter table storage.buckets enable row level security;
  alter table storage.objects enable row level security;
  create function public.is_admin() returns boolean language sql stable as $f$ select false $f$;
`;

// 源库上的规则:覆盖 PERMISSIVE/RESTRICTIVE、各种命令、角色、带引号的名字、调用 storage 函数和 public 函数
const SOURCE_POLICIES = `
  create policy "Read own folder" on storage.objects for select to authenticated
    using (bucket_id = 'docs' and (storage.foldername(name))[1] = auth.uid()::text);
  create policy "Owner's ""upload"" rule" on storage.objects for insert to authenticated
    with check (bucket_id = 'docs' and owner = auth.uid());
  create policy "no pdf for anon" on storage.objects as restrictive for all to anon, authenticated
    using (name not like '%\\.exe') with check (name not like '%\\.exe');
  create policy admins on storage.objects for delete to authenticated using (public.is_admin());
  create policy "list public buckets" on storage.buckets for select to public using (public);
`;

// 读 storage 自己的枚举列:演练里要建得上;真实恢复时桶类型不按原样带回,不自动建
const ENUM_POLICY = `
  create policy "analytics buckets" on storage.buckets for select to authenticated
    using (type = 'ANALYTICS'::storage.buckettype);
`;

const READ_BACK = `
  select c.relname as table, p.polname as name, p.polpermissive as permissive, p.polcmd as cmd,
         (select array_agg(case when r = 0 then 'public' else pg_get_userbyid(r)::text end order by 1)
            from unnest(p.polroles) r) as roles,
         pg_get_expr(p.polqual, p.polrelid) as using, pg_get_expr(p.polwithcheck, p.polrelid) as with_check
    from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'storage' order by 1, 2`;

test(
  "备份读出 storage 表上的规则,恢复到同形的新项目后逐条一样;再跑一次不重复建",
  { skip: canRun ? false : "requires Docker", timeout: 180_000 },
  async () => {
    const ids = [];
    try {
      const port = await startPostgres(ids);
      const source = await createDatabase(port, "source", SUPABASE_LIKE + SOURCE_POLICIES);
      const section = (await readStoragePolicies(source)).section;
      assert.equal(section.status, "included");
      assert.equal(section.policies.length, 5);
      assert.ok(section.policies.find((p) => p.name === "no pdf for anon").using.includes("\\."), "反斜杠原样记下");
      const read = section.policies.find((p) => p.name === "Read own folder");
      assert.deepEqual(read.roles, ["authenticated"]);
      assert.equal(read.command, "SELECT");
      assert.ok(read.functionSchemas.includes("storage") && read.functionSchemas.includes("auth"), "表达式里调用的函数所在 schema 都记下");
      assert.equal(section.policies.find((p) => p.name === "no pdf for anon").permissive, false);
      assert.deepEqual(section.policies.find((p) => p.name === "list public buckets").roles, ["public"]);
      // 演练用的表形状:storage 自己的枚举类型照名字记(沙箱里建成同名的域),pg_catalog 的照写
      const buckets = section.tables.find((t) => t.table === "buckets");
      assert.equal(buckets.columns.find((c) => c.name === "type").type, "storage.buckettype");
      assert.equal(section.tables.find((t) => t.table === "objects").columns.find((c) => c.name === "path_tokens").type, "text[]");
      assert.equal("functions" in section, false, "不记函数定义:演练不执行从桶里读来的 SQL");
      // 写进 manifest 再读回来,结构校验放行
      parseManifest(JSON.stringify(baseManifest({ storagePolicies: section })));

      const target = await createDatabase(port, "target", SUPABASE_LIKE);
      const outcome = await restoreStoragePolicies(target, section);
      assert.deepEqual(outcome, { restored: true, count: 5 });
      assert.deepEqual((await run(target, READ_BACK)).rows, (await run(source, READ_BACK)).rows, "目标上的规则和源库逐条一样");
      assert.equal(storagePoliciesCheck(outcome, "restore").pass, true);

      // restore --finish 之类再跑一次:同一套已经在了,不重复建、不报错
      assert.deepEqual(await restoreStoragePolicies(target, section), { restored: true, count: 5 });
      assert.equal((await run(target, READ_BACK)).rows.length, 5);

      // RECOVERY.md 里给人手动跑的 SQL:新项目上建出同样的一套;已有规则的项目上整段停下
      const manual = await createDatabase(port, "manual", SUPABASE_LIKE);
      await run(manual, recoveryStoragePoliciesSql(section));
      assert.deepEqual((await run(manual, READ_BACK)).rows, (await run(source, READ_BACK)).rows);
      await assert.rejects(run(manual, recoveryStoragePoliciesSql(section)), /already have access rules/);
      assert.equal((await run(manual, READ_BACK)).rows.length, 5, "第二次一条没加");
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

test(
  "目标上只要有一条建不出来就一条不建;目标已有别的规则时也一条不建",
  { skip: canRun ? false : "requires Docker", timeout: 180_000 },
  async () => {
    const ids = [];
    try {
      const port = await startPostgres(ids);
      const source = await createDatabase(port, "source", SUPABASE_LIKE + SOURCE_POLICIES);
      const section = (await readStoragePolicies(source)).section;

      // 目标少了 public.is_admin():admins 这一条建不出来,其余也都不留(RESTRICTIVE 那条若单独没建上就会放开)
      const withoutAdmin = SUPABASE_LIKE.replace(/\n\s*create function public\.is_admin\(\)[^\n]*\n/, "\n");
      assert.ok(!withoutAdmin.includes("public.is_admin"));
      const missingFunction = await createDatabase(port, "missing_fn", withoutAdmin);
      const failed = await restoreStoragePolicies(missingFunction, section);
      assert.equal(failed.restored, false);
      assert.match(failed.reason, /admins/);
      assert.equal((await run(missingFunction, READ_BACK)).rows.length, 0, "一条都没留下");
      const check = storagePoliciesCheck(failed, "restore");
      assert.equal(check.pass, false);
      assert.match(check.detail, /RECOVERY\.md/);

      const occupied = await createDatabase(
        port,
        "occupied",
        SUPABASE_LIKE + `create policy "someone else's" on storage.objects for select to anon using (true);`
      );
      const refused = await restoreStoragePolicies(occupied, section);
      assert.equal(refused.restored, false);
      assert.match(refused.reason, /already have 1 access rule/);
      assert.deepEqual((await run(occupied, READ_BACK)).rows.map((r) => r.name), ["someone else's"], "别人的规则原样,没混进我们的");

      // 同表同名、内容更宽的一套:按完整定义比,不当成已经建好
      const lookalike = await createDatabase(port, "lookalike", SUPABASE_LIKE + SOURCE_POLICIES.replace(
        "using (bucket_id = 'docs' and (storage.foldername(name))[1] = auth.uid()::text)", "using (true)"));
      const different = await restoreStoragePolicies(lookalike, section);
      assert.equal(different.restored, false);
      assert.match(different.reason, /differ from the 5 in the backup/);
      assert.equal(different.targetMismatch, true);

      // 目标的 storage.objects 没开行级安全:规则建了也不起作用,不建,也不该往里传文件
      const rlsOff = await createDatabase(port, "rls_off", SUPABASE_LIKE + "alter table storage.objects disable row level security;");
      const offOutcome = await restoreStoragePolicies(rlsOff, section);
      assert.equal(offOutcome.restored, false);
      assert.equal(offOutcome.targetMismatch, true);
      assert.match(offOutcome.reason, /row level security is off on storage\.objects/);
      assert.equal((await run(rlsOff, READ_BACK)).rows.length, 0);
      // 源库一条规则都没有也要查:objects 没开行级安全,传进去的文件谁都能读
      const noneRecorded = await restoreStoragePolicies(rlsOff, { ...section, policies: [] });
      assert.equal(noneRecorded.targetMismatch, true);
      // 要人手建的规则也一样先看目标
      const manualOnRlsOff = await restoreStoragePolicies(rlsOff, {
        ...section,
        policies: [policy({ name: "orphans", using: "(owner IS NULL)" })],
      });
      assert.equal(manualOnRlsOff.targetMismatch, true);
      // 手动 SQL 同样停下
      await assert.rejects(run(rlsOff, recoveryStoragePoliciesSql(section)), /row level security is off/);

      // 源库一条规则都没有,目标上却有:同样不算恢复好了
      const empty = { ...section, policies: [] };
      assert.equal((await restoreStoragePolicies(occupied, empty)).restored, false);
      const fresh = await createDatabase(port, "fresh", SUPABASE_LIKE);
      assert.deepEqual(await restoreStoragePolicies(fresh, empty), { restored: true, count: 0 });

      // 有一条把"没主人"当放行:恢复回来的文件都没主人,整套都不自动建
      const ownerless = {
        ...section,
        policies: [...section.policies, policy({ name: "orphans are public", roles: ["anon"], using: "(owner IS NULL)" })],
      };
      const unsafe = await restoreStoragePolicies(fresh, ownerless);
      assert.equal(unsafe.restored, false);
      assert.match(unsafe.reason, /"orphans are public".*no owner/);
      assert.equal(unsafe.targetMismatch, undefined);
      assert.equal((await run(fresh, READ_BACK)).rows.length, 0);
      // 有人已经照原样把这套(含要人手建的)建上了:不算恢复好,也不传文件
      await run(fresh, recoveryStoragePoliciesSql(ownerless));
      const prebuilt = await restoreStoragePolicies(fresh, ownerless);
      assert.equal(prebuilt.restored, false);
      assert.equal(prebuilt.targetMismatch, true);

      // 连不上目标:不抛错(数据库已经提交,后面的文件回传还要做),只记没建上
      const unreachable = await restoreStoragePolicies(`postgresql://postgres:pw@127.0.0.1:1/target`, section);
      assert.equal(unreachable.restored, false);
      assert.equal(unreachable.retryable, true, "出错没建成:restore --finish 还能接着建");
      assert.match(unreachable.reason, /^none were added, because /);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

// 目标项目里一个私有文件:RLS 开着、没有规则,API 角色谁都读不到
const PRIVATE_FILE = `
  insert into storage.buckets (id, name) values ('private', 'private');
  insert into storage.objects (bucket_id, name) values ('private', 'contracts/secret.pdf');
`;

test(
  "目标的 Storage 里已经有文件或桶:一条规则都不建,不放开目标上原本关着的文件",
  { skip: canRun ? false : "requires Docker", timeout: 180_000 },
  async () => {
    const ids = [];
    try {
      const port = await startPostgres(ids);
      const source = await createDatabase(port, "source", SUPABASE_LIKE + SOURCE_POLICIES);
      const section = (await readStoragePolicies(source)).section;

      const withFile = await createDatabase(port, "with_file", SUPABASE_LIKE + PRIVATE_FILE);
      const refused = await restoreStoragePolicies(withFile, section);
      assert.equal(refused.restored, false);
      assert.equal(refused.targetMismatch, true, "也不往里传文件");
      assert.equal(refused.retryable, undefined, "不是出错,restore --finish 再跑也一样");
      assert.match(refused.reason, /storage\.buckets, storage\.objects already have data, so none were added/);
      assert.equal((await run(withFile, READ_BACK)).rows.length, 0, "一条都没建");
      assert.equal(storagePoliciesCheck(refused, "restore").pass, false);

      // 只有桶没有文件:桶上的规则照样会放开它,不建
      const bucketOnly = await createDatabase(
        port,
        "bucket_only",
        SUPABASE_LIKE + "insert into storage.buckets (id, name) values ('private', 'private');"
      );
      assert.match((await restoreStoragePolicies(bucketOnly, section)).reason, /storage\.buckets already has data/);
      assert.equal((await run(bucketOnly, READ_BACK)).rows.length, 0);

      // 备份里的规则只挂在 buckets 上:文件表照样要看
      const bucketRules = {
        ...section,
        policies: section.policies.filter((p) => p.table === "buckets"),
        tables: section.tables.filter((t) => t.table === "buckets"),
      };
      assert.ok(bucketRules.policies.length > 0);
      const fileOnly = await createDatabase(
        port,
        "file_only",
        SUPABASE_LIKE + "insert into storage.objects (name) values ('loose.pdf');"
      );
      assert.match((await restoreStoragePolicies(fileOnly, bucketRules)).reason, /storage\.objects already has data/);
      assert.equal((await run(fileOnly, READ_BACK)).rows.length, 0);

      // 连接用的角色受行级安全限制、看不到行:不当成空表,当没核对成,一条不建
      const rlsBound = await createDatabase(
        port,
        "rls_bound",
        SUPABASE_LIKE +
          PRIVATE_FILE +
          `do $r$ begin
             if not exists (select 1 from pg_roles where rolname = 'restorer') then create role restorer login password 'pw'; end if;
           end $r$;
           grant usage on schema storage to restorer;
           grant select, update on storage.objects, storage.buckets to restorer;`
      );
      const blind = await restoreStoragePolicies(rlsBound.replace("postgres:pw@", "restorer:pw@"), section);
      assert.equal(blind.restored, false);
      assert.equal(blind.retryable, true);
      assert.match(blind.reason, /row-level security/);
      assert.equal((await run(rlsBound, READ_BACK)).rows.length, 0);

      // 空的新项目照常建(对照)
      const fresh = await createDatabase(port, "fresh", SUPABASE_LIKE);
      assert.deepEqual(await restoreStoragePolicies(fresh, section), { restored: true, count: 5 });
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

test(
  "只恢复数据库(托管恢复的 skipStorage、快照里没有文件)时不建 Storage 规则;文件以后要传的,只读地查目标;--finish 照恢复记录",
  { skip: canRestore ? false : "requires Docker + pg_dump", timeout: 300_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-policies-dbonly-"));
    try {
      const port = await startPostgres(ids);
      const source = await createDatabase(
        port,
        "source",
        SUPABASE_LIKE +
          SOURCE_POLICIES +
          `create table public.notes (id int primary key, body text);
           insert into public.notes select g, 'n' || g from generate_series(1, 5) g;`
      );
      const section = (await readStoragePolicies(source)).section;
      const dumpPath = join(work, "dump.pgcustom");
      await x(pgDump, ["--format=custom", "--no-owner", "--no-privileges", "--schema=public", "--dbname", source, "-f", dumpPath]);
      const buf = readFileSync(dumpPath);
      const withFiles = baseManifest({
        projectName: "policies",
        database: {
          serverVersion: "17.6",
          pgDumpVersion: (await x(pgDump, ["--version"])).stdout.trim(),
          schemas: ["public"],
          tableCount: 1,
          estimatedRowTotal: 5,
          tables: [{ schema: "public", name: "notes", estimatedRows: 5 }],
          grants: [],
        },
        dump: {
          key: "backupdrill/policies/snap/dump.pgcustom",
          format: "custom",
          bytes: buf.length,
          sha256: createHash("sha256").update(buf).digest("hex"),
        },
        storage: { fileCount: 1, totalBytes: 3, files: [{ bucket: "docs", key: "a/readme.txt", bytes: 3, sha256: "0".repeat(64) }] },
        storagePolicies: section,
      });
      const noFiles = { ...withFiles, storage: null };
      const localStore = (manifest) => ({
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
      });
      const config = { databaseUrl: source, projectName: "policies", schemas: ["public"], storage: { bucket: "unused" } };
      // 目标:同形的空项目(public 里没东西,过得了空目标门;storage 表空着,旧版本会在这里把规则建上)。
      // localhost 而不是 127.0.0.1:同源阻断按主机+用户比
      const emptyProject = SUPABASE_LIKE.replace(/\n\s*create function public\.is_admin\(\)[^\n]*\n/, "\n");
      assert.ok(!emptyProject.includes("public.is_admin"));
      const target = async (name) => (await createDatabase(port, name, emptyProject)).replace("127.0.0.1", "localhost");

      // 托管恢复:快照里有文件,但只恢复数据库
      const hostedTarget = await target("hosted_target");
      const hosted = await runRestore(config, {
        store: localStore(withFiles),
        targetDatabaseUrl: hostedTarget,
        confirmTarget: "localhost",
        skipStorage: true,
      });
      assert.equal(hosted.restoredToDatabase, true);
      assert.equal(hosted.databaseVerified, true);
      assert.equal(hosted.storagePolicies, undefined, "没碰 Storage 规则");
      assert.equal((await run(hostedTarget, READ_BACK)).rows.length, 0, "目标上一条规则都没加");

      // 快照里本来就没有文件:这次没有 Storage 要恢复,同样不建
      const plainTarget = await target("plain_target");
      const plain = await runRestore(config, { store: localStore(noFiles), targetDatabaseUrl: plainTarget, confirmTarget: "localhost" });
      assert.equal(plain.restoredToDatabase, true);
      assert.equal(plain.storagePolicies, undefined);
      assert.equal((await run(plainTarget, READ_BACK)).rows.length, 0);

      // 文件以后要单独传(托管恢复交给用户用 CLI 传):目标的规则会让文件被人读到时写进结果,调用方据此先别让人传;
      // 只读,不建也不改
      const rlsOffTarget = (
        await createDatabase(port, "rls_off_target", emptyProject + "alter table storage.objects disable row level security;")
      ).replace("127.0.0.1", "localhost");
      const rlsOff = await runRestore(config, {
        store: localStore(withFiles),
        targetDatabaseUrl: rlsOffTarget,
        confirmTarget: "localhost",
        skipStorage: true,
      });
      assert.equal(rlsOff.restoredToDatabase, true);
      assert.equal(rlsOff.storagePolicies.restored, false);
      assert.equal(rlsOff.storagePolicies.targetMismatch, true);
      assert.match(rlsOff.storagePolicies.reason, /row level security is off on storage\.objects/);
      assert.equal((await run(rlsOffTarget, READ_BACK)).rows.length, 0);
      const otherRuleTarget = (
        await createDatabase(port, "other_rule_target", emptyProject + `create policy "anyone reads" on storage.objects for select to anon using (true);`)
      ).replace("127.0.0.1", "localhost");
      const otherRule = await runRestore(config, {
        store: localStore(withFiles),
        targetDatabaseUrl: otherRuleTarget,
        confirmTarget: "localhost",
        skipStorage: true,
      });
      assert.equal(otherRule.storagePolicies.targetMismatch, true);
      assert.match(otherRule.storagePolicies.reason, /already have 1 access rule/);
      assert.deepEqual((await run(otherRuleTarget, READ_BACK)).rows.map((r) => r.name), ["anyone reads"], "别人的规则原样");

      // Storage 一节在、但一个文件一个桶都没有:没东西可传,不建也不查
      const emptyStorage = { ...withFiles, storage: { fileCount: 0, totalBytes: 0, files: [], buckets: [] } };
      const emptyStorageTarget = (
        await createDatabase(port, "empty_storage_target", emptyProject + "alter table storage.objects disable row level security;")
      ).replace("127.0.0.1", "localhost");
      const nothingToUpload = await runRestore(config, {
        store: localStore(emptyStorage),
        targetDatabaseUrl: emptyStorageTarget,
        confirmTarget: "localhost",
        skipStorage: true,
      });
      assert.equal(nothingToUpload.storagePolicies, undefined);

      // restore --finish:只在恢复记录说原来那次连同文件一起传进目标时补建规则(--finish 命令本身不带目标 Storage)
      const records = fileRestoreRecords(join(work, "records"));
      const finishInto = async (name, extra) => {
        const url = await target(name);
        const done = await runRestore(config, { store: localStore(withFiles), targetDatabaseUrl: url, confirmTarget: "localhost", skipStorage: true });
        assert.equal(done.restoredToDatabase, true);
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        const identity = await targetIdentity(client);
        const xid = (await client.query("select pg_current_xact_id()::text as xid")).rows[0].xid;
        await client.end();
        const now = new Date().toISOString();
        await records.save(restoreRecordKey(url), {
          version: 1,
          snapshot: "snap",
          projectName: withFiles.projectName,
          dumpSha256: withFiles.dump.sha256,
          manifestSha256: createHash("sha256").update(JSON.stringify(withFiles)).digest("hex"),
          target: "test",
          identity,
          xid,
          ...extra,
          phase: "committed",
          startedAt: now,
          updatedAt: now,
        });
        const finished = await finishRestore(config, {
          targetDatabaseUrl: url,
          confirmTarget: "localhost",
          restoreRecords: records,
          store: localStore(withFiles),
        });
        assert.equal((await records.load(restoreRecordKey(url))).phase, "done");
        return { url, finished };
      };
      const hostedFinish = await finishInto("finish_hosted", {});
      assert.equal(hostedFinish.finished.storagePolicies, undefined);
      assert.equal((await run(hostedFinish.url, READ_BACK)).rows.length, 0, "托管恢复的接着做:不建规则");
      const combinedFinish = await finishInto("finish_combined", { restoresStorage: true });
      assert.deepEqual(combinedFinish.finished.storagePolicies, { restored: true, count: 5 });
      assert.equal((await run(combinedFinish.url, READ_BACK)).rows.length, 5, "连同文件的恢复接着做:规则补上");
    } finally {
      rmSync(work, { recursive: true, force: true });
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

test(
  "演练:没有 storage schema 的沙箱里照原样建一遍再撤掉;建不上判失败,缺的是沙箱本来就没有的 Supabase 表时记没测成",
  { skip: canRun ? false : "requires Docker", timeout: 180_000 },
  async () => {
    const ids = [];
    try {
      const port = await startPostgres(ids);
      const source = await createDatabase(port, "source", SUPABASE_LIKE + SOURCE_POLICIES);
      const section = (await readStoragePolicies(source)).section;
      // 沙箱:裸库 + auth 桩 + 恢复出来的 public 函数,没有 storage schema
      const sandboxSql = `${sandboxShimSql({ authFunctions: true })}
        create function public.is_admin() returns boolean language sql stable as $f$ select false $f$;`;
      const sandbox = await createDatabase(port, "sandbox", sandboxSql);
      const ok = await drillStoragePolicies(sandbox, section);
      assert.equal(ok.pass, true);
      assert.match(ok.detail, /all 5 rule\(s\).*rebuilt in the test database/);
      assert.ok(!ok.detail.includes("won't recreate"));

      // 枚举列的规则在沙箱里照样建得上;演练写明真实恢复时这一条要人手建
      const enumSource = await createDatabase(port, "source_enum", SUPABASE_LIKE + SOURCE_POLICIES + ENUM_POLICY);
      const enumSection = (await readStoragePolicies(enumSource)).section;
      const enumDrill = await drillStoragePolicies(sandbox, enumSection);
      assert.equal(enumDrill.pass, true);
      assert.match(enumDrill.detail, /all 6 rule\(s\).*A restore won't recreate them automatically, because rule "analytics buckets" on storage\.buckets reads type/);
      const left = await run(sandbox, "select to_regnamespace('storage') is null as gone");
      assert.equal(left.rows[0].gone, true, "沙箱里什么都没留下");

      // 规则调用了备份里没有的函数:真恢复时也建不上,演练判失败
      const noAdmin = await createDatabase(port, "sandbox_no_admin", sandboxShimSql({ authFunctions: true }));
      const failed = await drillStoragePolicies(noAdmin, section);
      assert.equal(failed.pass, false);
      assert.match(failed.detail, /admins.*same error/s);

      // 规则查了 auth.users:沙箱刻意没有这张表,记没测成,不判失败
      const withAuthUsers = {
        ...section,
        policies: [
          ...section.policies,
          {
            table: "objects", name: "members only", permissive: true, command: "SELECT", roles: ["authenticated"],
            using: "(EXISTS ( SELECT 1 FROM auth.users u WHERE (u.id = auth.uid())))", withCheck: null,
            functionSchemas: ["auth"],
          },
        ],
      };
      const notChecked = await drillStoragePolicies(sandbox, withAuthUsers);
      assert.equal(notChecked.pass, true);
      assert.match(notChecked.detail, /^5 of 6 rule\(s\) rebuilt in the test database; not checked: .*auth\.users/);

      // 没测成的那条排在前面,后面一条真建不上的照样判失败(每条一个保存点)
      const skippableFirst = { ...withAuthUsers, policies: [withAuthUsers.policies[5], ...section.policies] };
      const stillFails = await drillStoragePolicies(noAdmin, skippableFirst);
      assert.equal(stillFails.pass, false);
      assert.match(stillFails.detail, /admins/);

      // 调用了沙箱没有桩的 storage 函数:记没测成
      const customStorageFn = {
        ...section,
        policies: [policy({ name: "custom fn", using: "(storage.can_read(bucket_id))", functionSchemas: ["storage"] })],
      };
      const custom = await drillStoragePolicies(sandbox, customStorageFn);
      assert.equal(custom.pass, true);
      assert.match(custom.detail, /0 of 1 .*storage\.can_read/);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

test("备份前后两次读到的规则不一样就不记;读不到的原因原样带过来", () => {
  const a = { section: { status: "included", policies: [policy()], tables: [] }, versions: ["16500:900"] };
  const b = { section: { status: "included", policies: [policy({ using: "true" })], tables: [] }, versions: ["16500:901"] };
  const changed = { status: "skipped", reason: "they changed while the backup ran" };
  assert.equal(settleStoragePolicies(null, null), undefined, "没有 storage schema:不记这一段");
  assert.deepEqual(settleStoragePolicies(a, structuredClone(a)), a.section);
  assert.deepEqual(settleStoragePolicies(a, b), changed);
  // 定义一样,规则行的版本却变了:中途改过又改回
  assert.deepEqual(settleStoragePolicies(a, { ...structuredClone(a), versions: ["16500:950"] }), changed);
  const denied = { section: { status: "skipped", reason: "they couldn't be read (permission denied)" } };
  assert.deepEqual(settleStoragePolicies(denied, a), denied.section);
  assert.deepEqual(settleStoragePolicies(a, denied), denied.section);
});

test("文件主人:只有主人列只出现在相等比较里才算安全,拿不准的都算会放开", () => {
  const safe = [
    "(owner = auth.uid())",
    "((owner_id = (auth.uid())::text) AND (bucket_id = 'docs'::text))",
    "((storage.foldername(name))[1] = (auth.uid())::text)",
    "(owner = ANY (ARRAY[auth.uid()]))",
    "(bucket_id = 'is null'::text)",
    "(owner_id = ( SELECT (auth.uid())::text AS uid))",
    "((bucket_id = 'docs'::text) AND (owner = ( SELECT auth.uid() AS uid)))",
  ];
  for (const using of safe) assert.equal(ownerSensitivePolicy(policy({ using })), false, using);
  const risky = [
    "(owner IS NULL)",
    "(owner_id IS DISTINCT FROM (auth.uid())::text)",
    "(COALESCE(owner_id, ''::text) = ''::text)",
    "(CASE WHEN (owner = auth.uid()) THEN false ELSE true END)",
    "(NOT (EXISTS ( SELECT 1 FROM public.members m WHERE (m.user_id = objects.owner))))",
    "public.may_read(owner)",
    "public.may_read(objects.*)",
    '("owner" IS NULL)',
    "(owner_id = ( SELECT m.user_id FROM public.members m LIMIT 1))",
  ];
  for (const using of risky) assert.equal(ownerSensitivePolicy(policy({ using })), true, using);
  assert.equal(ownerSensitivePolicy(policy({ using: null, withCheck: "(owner IS NULL)" })), true);
});

test("恢复不按原样带回的列:规则读到就只能人手建", () => {
  const section = {
    status: "included",
    policies: [],
    tables: [{ table: "objects", columns: ["id", "bucket_id", "name", "owner", "owner_id", "created_at", "metadata"].map((name) => ({ name, type: "text" })) }],
  };
  assert.equal(manualOnlyReason(policy({ using: "((bucket_id = 'created_at'::text) AND (storage.filename(name) <> ''::text))" }), section), null);
  assert.equal(manualOnlyReason(policy({ using: "(owner_id = ( SELECT (auth.uid())::text AS uid))" }), section), null);
  assert.equal(manualOnlyReason(policy({ using: "(EXISTS ( SELECT 1 FROM public.t m WHERE (m.created_at > now())))" }), section), null);
  assert.match(manualOnlyReason(policy({ using: "(created_at > (now() - '1 day'::interval))" }), section), /reads created_at/);
  assert.match(manualOnlyReason(policy({ using: "((objects.metadata ->> 'mimetype'::text) = 'image/png'::text)" }), section), /reads metadata/);
  assert.match(manualOnlyReason(policy({ using: "(owner IS NULL)" }), section), /no owner/);
  // 自定义函数:不拿这一行的列没关系,拿了(哪怕是 name)就可能自己去查别的列
  assert.equal(manualOnlyReason(policy({ using: "(public.is_admin() AND (bucket_id = 'x'::text))" }), section), null);
  assert.match(manualOnlyReason(policy({ using: "public.can_read(bucket_id, name)" }), section), /passes this row's columns to public\.can_read\(\)/);
  assert.match(manualOnlyReason(policy({ using: "public.can_read(objects.*)" }), section), /no owner|passes this row/);
  // 表名恰好是 JS 对象上的属性名,不出错
  assert.equal(manualOnlyReason(policy({ table: "constructor", using: "true" }), section), null);
});

test("CREATE POLICY:名字加引号、PUBLIC 不加引号、表达式原样括起来", () => {
  assert.equal(
    createPolicySql(policy({ name: 'a "quoted" name', roles: ["public", "authenticated"], withCheck: "(owner = auth.uid())" })),
    `CREATE POLICY "a ""quoted"" name" ON storage."objects" AS PERMISSIVE FOR SELECT TO PUBLIC, "authenticated" ` +
      `USING ((bucket_id = 'docs'::text)) WITH CHECK ((owner = auth.uid()))`
  );
  assert.equal(
    createPolicySql(policy({ permissive: false, command: "INSERT", using: null, withCheck: "true" })),
    `CREATE POLICY "p" ON storage."objects" AS RESTRICTIVE FOR INSERT TO "authenticated" WITH CHECK (true)`
  );
});

test("manifest 结构校验:规则的命令、角色错型拒读;认不出的状态当没记", () => {
  const good = { status: "included", policies: [policy()], tables: [] };
  parseManifest(JSON.stringify(baseManifest({ storagePolicies: good })));
  assert.throws(
    () => parseManifest(JSON.stringify(baseManifest({ storagePolicies: { ...good, policies: [policy({ command: "TRUNCATE" })] } }))),
    /storagePolicies\.policies\[\]/
  );
  assert.throws(
    () => parseManifest(JSON.stringify(baseManifest({ storagePolicies: { ...good, policies: [policy({ roles: [] })] } }))),
    /roles/
  );
  parseManifest(JSON.stringify(baseManifest({ storagePolicies: { status: "something_new" } })));
});

test("恢复手册:记了规则就在第 6 步给出建规则的 SQL,不再让人手重建;没记成的照旧提醒", () => {
  const ctx = { snapshot: "s", bucket: "b", prefix: "backupdrill", projectName: "demo" };
  const recorded = baseManifest({
    storagePolicies: { status: "included", policies: [policy({ using: "(name ~~ '%`x`%'::text)" })], tables: [] },
  });
  const doc = renderRecoveryDoc(recorded, ctx);
  assert.match(doc, /6\. Recreate the Storage access rules/);
  assert.ok(doc.includes(`CREATE POLICY "p" ON storage."objects"`));
  assert.ok(!doc.includes("Recreate your policies on `storage.objects`"));
  assert.ok(!doc.includes("Storage access policies, secret values"));
  assert.ok(doc.includes("set local standard_conforming_strings = on;"));
  assert.ok(doc.includes("raise exception 'the Storage tables already have access rules"), "新项目已有规则就停下");
  assert.ok(!doc.includes("read columns that a restore doesn't bring back"));
  const ownerless = renderRecoveryDoc(
    baseManifest({ storagePolicies: { status: "included", policies: [policy({ name: "orphans", using: "(owner IS NULL)" })], tables: [] } }),
    ctx
  );
  assert.ok(ownerless.includes(`"orphans" may let anyone in to files that have no owner`));
  assert.ok(ownerless.includes("Upload the files first, set those columns"));

  const skipped = baseManifest({ storagePolicies: { status: "skipped", reason: "they changed while the backup ran" } });
  const old = renderRecoveryDoc(skipped, ctx);
  assert.ok(!old.includes("6. Recreate the Storage access rules"));
  assert.ok(old.includes("Recreate your policies on `storage.objects`"));
});

function policy(overrides = {}) {
  return {
    table: "objects",
    name: "p",
    permissive: true,
    command: "SELECT",
    roles: ["authenticated"],
    using: "(bucket_id = 'docs'::text)",
    withCheck: null,
    functionSchemas: [],
    ...overrides,
  };
}

function baseManifest(extra) {
  return {
    schemaVersion: 2,
    tool: "backupdrill-cli",
    toolVersion: "2.16.0",
    createdAt: "2026-12-07T00:00:00.000Z",
    projectName: "demo",
    database: {
      serverVersion: "17.6",
      pgDumpVersion: "pg_dump (PostgreSQL) 17.6",
      schemas: ["public"],
      tableCount: 0,
      estimatedRowTotal: 0,
      tables: [],
      grants: [],
    },
    dump: { key: "backupdrill/demo/s/dump.pgcustom", format: "custom", bytes: 1, sha256: "x" },
    storage: null,
    ...extra,
  };
}
