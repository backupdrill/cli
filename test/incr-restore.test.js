// 恢复增量点到真实目标(PRD 增补「大库增量备份」§3.7):CLI `restore --snapshot <增量点>` 和库函数 restoreIncrementalPoint。
// 本机 Docker Postgres 造一条链(真实 runBackup 出的基线 + 3 个增量点,放在内存假桶里),恢复到空库后逐表比对;
// 对账不符整笔回滚、目标非空被空目标门拦下、主版本不同拒绝并提示改恢复基线、基线仍走原来的全量路径。
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { runBackup } from "../dist/backup.js";
import {
  deleteBucketSql,
  isIncrementalManifestText,
  renderIncrementalRecoveryDoc,
  restoreIncrementalPoint,
  s3ChainObjects,
  MIN_INCREMENTAL_RESTORE_CLI,
} from "../dist/lib.js";
import { replayChain } from "../dist/incr/replay.js";
import { quoteIdent } from "../dist/restore-engine.js";
import { restoreRecordKey } from "../dist/restore-record.js";
import { AUTH_DDL, SETUP, sql, startPostgres } from "./auth-fixtures.js";
import { startFakeS3 } from "./fake-s3.js";

const run = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
const dockerSkip = await (async () => {
  for (const [tool, args, why] of [
    ["docker", ["version"], "requires a reachable Docker daemon"],
    ["docker", ["image", "inspect", "postgres:17-alpine"], "requires a local postgres:17-alpine image"],
    [pgDump, ["--version"], "requires pg_dump"],
    ["psql", ["--version"], "requires psql"],
  ]) {
    try { await run(tool, args); } catch { return why; }
  }
  return false;
})();

const sha = (data) => createHash("sha256").update(data).digest("hex");
const prefix = "test-backups";
const project = "demo";
const root = `${prefix}/${project}`;
const chainId = "00000000-0000-4000-8000-000000000100";
const source = { projectRef: "abcdefghijklmnopqrst", databaseOid: 1, generation: "fixture" };
const relation = ({ schema, name }) => `${quoteIdent(schema)}.${quoteIdent(name)}`;
const identList = (columns) => columns.map(quoteIdent).join(", ");
const pointName = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString().replace(/[:.]/g, "-");

/** 新项目的样子:平台建好的空 auth 两张表、三个 API 角色,public 是空的 */
const NEW_PROJECT = `
  ${AUTH_DDL}
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
  end $$;
`;

/** 源库上除了 auth-fixtures 的 SETUP 以外的应用表:有 CHECK、外键、identity、独立序列、无主键表 */
const APP_TABLES = `
  create table public.accounts (id uuid primary key, name text not null, balance int not null constraint balance_ok check (balance >= 0));
  create table public.events (id bigint primary key, account uuid references public.accounts (id), payload text,
    serial bigint generated always as identity);
  create sequence public.ticket_seq;
  insert into public.accounts values
    ('00000000-0000-4000-8000-000000000001', 'first', 10),
    ('00000000-0000-4000-8000-000000000002', 'second', 0),
    ('00000000-0000-4000-8000-000000000003', 'third', 5);
  insert into public.events (id, account, payload) values
    (1, '00000000-0000-4000-8000-000000000001', 'opened'), (2, '00000000-0000-4000-8000-000000000002', 'opened'),
    (1048577, null, 'far bucket');
  select nextval('public.ticket_seq');
  grant select on public.accounts to authenticated;
`;

/** 和 worker 写端同形的目录(只取 public 的普通表) */
async function catalogOf(url) {
  const result = await sql(url, `set search_path = pg_catalog;
    select json_build_object(
      'timezone', current_setting('TimeZone'), 'lcMonetary', current_setting('lc_monetary'),
      'sessionSettings', json_build_object('timezone', current_setting('TimeZone'), 'dateStyle', current_setting('DateStyle'),
        'intervalStyle', current_setting('IntervalStyle'), 'byteaOutput', current_setting('bytea_output'))::text,
      'datcollate', d.datcollate, 'datctype', d.datctype, 'serverVersionNum', current_setting('server_version_num')::int,
      'tables', (select json_agg(json_build_object(
        'oid', c.oid::int8, 'schema', n.nspname, 'name', c.relname, 'relkind', c.relkind, 'relpersistence', c.relpersistence,
        'relfilenode', c.relfilenode::text, 'dataBytes', pg_relation_size(c.oid), 'pkName', p.conname,
        'pkColumns', case when p.oid is not null then array(select a.attname from unnest(p.conkey) with ordinality as k(attnum, ord)
          join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum order by k.ord) end,
        'columns', array(select a.attname from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' order by a.attnum),
        'pkHasGenerated', false, 'shapeFp', md5(c.oid::text), 'rowCount', '0',
        'bucketing', case when p.oid is not null then json_build_object('kind', case when c.relname = 'events' then 'int_shift20' else 'md5_4096' end) end,
        'checks', coalesce((select json_agg(json_build_object('name', ch.conname, 'def', pg_get_constraintdef(ch.oid), 'validated', ch.convalidated))
          from pg_constraint ch where ch.conrelid = c.oid and ch.contype = 'c'), '[]'::json)) order by c.oid)
        from pg_class c join pg_namespace n on n.oid = c.relnamespace left join pg_constraint p on p.conrelid = c.oid and p.contype = 'p'
        where n.nspname = 'public' and c.relkind = 'r')) as catalog
    from pg_database d where d.datname = current_database()`);
  const { catalog } = result.at(-1).rows[0];
  for (const table of catalog.tables) {
    table.rowCount = (await sql(url, `select count(*)::text as n from only ${relation(table)}`)).rows[0].n;
  }
  return catalog;
}

async function copyOut(url, query) {
  const { stdout } = await run("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1", "-d", url, "-c", `copy (${query}) to stdout`],
    { env: { ...process.env, PGCLIENTENCODING: "UTF8" }, maxBuffer: 1 << 26 });
  return stdout;
}
const lines = (copy) => (copy ? copy.split("\n").slice(0, -1) : []);

/** 每张表每个桶的行数和两路主键哈希和(和 worker 的真值同一算法) */
async function bucketSums(url, table) {
  const bucket = deleteBucketSql(table.pkColumns.map(quoteIdent), table.bucketing);
  const pk = identList(table.pkColumns);
  const rows = lines(await copyOut(url, `select ${bucket}, count(*), sum(hashtextextended(row(${pk})::text, 1)::numeric),
    sum(hashtextextended(row(${pk})::text, 3)::numeric) from only ${relation(table)} group by 1`));
  return Object.fromEntries(rows.map((row) => {
    const [b, n, pk1, pk2] = row.split("\t");
    return [b, { n, pk1, pk2 }];
  }));
}

/** 应用数据的指纹:public 每张表的内容、Auth 用户、序列 */
async function fingerprint(url) {
  const { rows: tables } = await sql(url, `select c.oid::regclass::text as name from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`);
  const out = {};
  for (const { name } of tables) {
    out[name] = (await sql(url, `select count(*)::int as n, coalesce(md5(string_agg(t::text, E'\\n' order by t::text)), '') as h from only ${name} t`)).rows[0];
  }
  out.users = (await sql(url, "select coalesce(md5(string_agg(id::text || coalesce(email, ''), ',' order by id)), '') as h from auth.users")).rows[0].h;
  out.identities = (await sql(url, "select count(*)::int as n from auth.identities")).rows[0].n;
  out.ticket = (await sql(url, "select last_value::text as v, is_called from public.ticket_seq")).rows[0];
  return out;
}

/** 链的写端:每个点把当前源库整理成增量点(有主键的表写变化行和全部主键,其余整表) */
function chainWriter(fake, url, base) {
  const put = (key, data) => {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    fake.objects.set(key, body);
    return { key, sha256: sha(body), bytes: body.length };
  };
  let previous = { name: base.name, manifestKey: base.manifestKey, manifestSha256: base.manifestSha256, cursor: "10", catalog: base.catalog, depth: 0 };
  const namespace = { endpoint: "", bucket: fake.bucket, prefix, project };
  return {
    put,
    /** opts.full:这些表本点整表重导;opts.auth:本点的 Auth 段;opts.parent:接在哪个点后面(默认上一个) */
    async point(name, opts = {}) {
      const parent = opts.parent ?? previous;
      const cursor = String(Number(parent.cursor) + 10);
      const meta = `${root}/.incr/meta/${name}`;
      const catalog = await catalogOf(url);
      const schemaPath = join(opts.work, `${name}.schema`);
      await run(pgDump, ["-w", "-d", url, "-n", "public", "-Fc", "--schema-only", "-f", schemaPath]);
      const schema = put(`${meta}/schema.pgcustom`, await readFile(schemaPath));
      const digests = { encoding: "decimal-string-v1", tables: {} };
      const tables = [];
      const parentOids = new Set(parent.catalog.tables.map((t) => t.oid));
      for (const table of catalog.tables) {
        const from = `from only ${relation(table)}`;
        const cols = identList(table.columns);
        const dir = `${root}/${name}/tables/${table.oid}`;
        if (table.pkColumns) digests.tables[table.oid] = { buckets: await bucketSums(url, table) };
        if (!table.pkColumns || !parentOids.has(table.oid) || opts.full?.includes(table.name)) {
          const full = await copyOut(url, `select ${cols} ${from}`);
          tables.push({ oid: table.oid, mode: "full", reason: !table.pkColumns ? "no_pk" : parentOids.has(table.oid) ? "small" : "new_table",
            full: { ...put(`${dir}.full.copy.gz`, gzipSync(full)), count: lines(full).length, columns: table.columns } });
          continue;
        }
        const bucket = deleteBucketSql(table.pkColumns.map(quoteIdent), table.bucketing);
        const parentBuckets = Object.keys(parent.digests?.tables[table.oid]?.buckets ?? {});
        // 测试数据小:变化行就写整表,不等桶写上一个点和现在所有出现过的桶(已删空的桶也在里面)
        const rows = await copyOut(url, `select ${cols} ${from}`);
        const keep = await copyOut(url, `select ${bucket}, ${identList(table.pkColumns)} ${from}`);
        const buckets = [...new Set([...parentBuckets, ...Object.keys(digests.tables[table.oid].buckets)])];
        tables.push({ oid: table.oid, mode: "rows",
          rows: { ...put(`${dir}.rows.copy.gz`, gzipSync(rows)), count: lines(rows).length, columns: table.columns },
          pk: { ...put(`${dir}.pk.copy.gz`, gzipSync(keep)), buckets } });
      }
      const { rows: [seq] } = await sql(url, "select last_value::text as v, is_called from public.ticket_seq");
      const sequences = put(`${root}/${name}/sequences.sql`, `SELECT pg_catalog.setval('public.ticket_seq', ${seq.v}, ${seq.is_called});\n`);
      const digestBody = opts.tamperDigests ? opts.tamperDigests(digests) : digests;
      const manifest = {
        schemaVersion: 3, kind: "incremental",
        database: { schemas: ["public"], tableCount: catalog.tables.length, grants: base.grants, extensions: [] },
        chain: {
          chainId, depth: parent.depth + 1, cursor, snapshotXmax: String(Number(cursor) + 1), source, namespace, hashVersion: 1,
          formats: { digests: "decimal-string-v1" },
          parent: { name: parent.name, manifestKey: parent.manifestKey, manifestSha256: parent.manifestSha256, cursor: parent.cursor },
          base: { name: base.name, manifestKey: base.manifestKey, manifestSha256: base.manifestSha256, catalog: base.catalogRef },
          meta: {
            schema,
            catalog: put(`${meta}/catalog.json.gz`, gzipSync(JSON.stringify(catalog))),
            digests: put(`${meta}/digests.json.gz`, gzipSync(JSON.stringify(digestBody))),
          },
        },
        tables, sequences, auth: opts.auth ?? base.auth, dump: null, storage: null,
      };
      const text = JSON.stringify(manifest);
      const ref = put(`${root}/${name}/manifest.json`, text);
      const point = { name, manifestKey: ref.key, manifestSha256: ref.sha256, cursor, catalog, digests, depth: parent.depth + 1, manifest };
      if (!opts.parent && !opts.tamperDigests) previous = point;
      return point;
    },
  };
}

function runCli(args, env) {
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: "/" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

test("Docker: CLI restore 和库函数把增量点恢复到空库;对账不符回滚,非空、主版本不同都拒绝", { skip: dockerSkip, timeout: 600_000 }, async (t) => {
  const ids = [];
  const work = await mkdtemp(join(tmpdir(), "bd-incr-restore-"));
  const fake = await startFakeS3({ bucket: "test-backups" });
  try {
    const port = await startPostgres(ids);
    const admin = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
    await sql(admin, SETUP);
    await sql(admin, APP_TABLES);
    const storage = {
      endpoint: fake.endpoint, region: "us-east-1", bucket: fake.bucket, accessKeyId: "test", secretAccessKey: "test",
      prefix, forcePathStyle: true,
    };
    const okUrl = `postgresql://reader_ok:r@127.0.0.1:${port}/postgres`;
    await runBackup({ databaseUrl: okUrl, projectName: project, auth: "default", schemas: ["public"], storage });
    const baseManifestKey = [...fake.objects.keys()].find((key) => key.endsWith("/manifest.json"));
    const baseText = fake.objects.get(baseManifestKey).toString("utf8");
    const baseManifest = JSON.parse(baseText);
    assert.equal(baseManifest.auth.status, "included");
    const baseName = baseManifestKey.split("/").at(-2);
    const baseCatalog = await catalogOf(admin);
    const base = {
      name: baseName, manifestKey: baseManifestKey, manifestSha256: sha(baseText), catalog: baseCatalog,
      grants: baseManifest.database.grants, auth: baseManifest.auth,
    };
    const writer = chainWriter(fake, admin, base);
    base.catalogRef = writer.put(`${root}/.incr/meta/${baseName}/catalog.json.gz`, gzipSync(JSON.stringify(baseCatalog)));
    writer.put(`${root}/.incr/chains/${chainId}/base.json`, JSON.stringify({
      chainId, base: { name: baseName, manifestKey: baseManifestKey, manifestSha256: base.manifestSha256 }, cursor: "10", source,
      namespace: { endpoint: "", bucket: fake.bucket, prefix, project },
    }));
    const prints = new Map();

    // p1:改、插、删(删掉的 id=2 在桶里留下空桶),序列前进
    await sql(admin, `
      update public.accounts set balance = 20 where name = 'first';
      insert into public.events (id, account, payload) values (3, '00000000-0000-4000-8000-000000000003', 'new');
      delete from public.events where id = 2;
      select nextval('public.ticket_seq');`);
    const p1 = await writer.point(pointName(1), { work });
    prints.set(p1.name, await fingerprint(admin));
    // p2:新表(整表),accounts 本点整表重导,删一行
    await sql(admin, `
      create table public.tags (name text primary key, n int);
      insert into public.tags values ('alpha', 1), ('beta', 2);
      delete from public.accounts where name = 'second';
      update public.events set payload = 'changed' where id = 1;`);
    const p2 = await writer.point(pointName(2), { work, full: ["accounts"] });
    prints.set(p2.name, await fingerprint(admin));
    // p3:新 Auth 用户(源库的触发器顺带建 profile),本点自己的 auth.dump
    await sql(admin, `
      insert into auth.users (id, email) values ('55555555-5555-5555-5555-555555555555', 'new@example.test');
      insert into auth.identities (user_id, provider, provider_id) values ('55555555-5555-5555-5555-555555555555', 'email', 'x5');
      insert into public.events (id, account, payload) values (4, '00000000-0000-4000-8000-000000000001', 'late');
      -- 源库里绕过外键写进去的一行孤儿(外键本身是有效的):恢复后这条外键建成 NOT VALID,数据一行不少
      set session_replication_role = replica;
      insert into public.events (id, account, payload) values (5, '00000000-0000-4000-8000-000000000099', 'orphan');
      reset session_replication_role;
      select nextval('public.ticket_seq');`);
    const authPath = join(work, "p3-auth.dump");
    await run(pgDump, ["-w", "-d", admin, "--format=custom", "--no-owner", "--no-privileges",
      "--table=auth.users", "--table=auth.identities", "-f", authPath]);
    const p3Name = pointName(3);
    const authDump = writer.put(`${root}/${p3Name}/auth.dump`, await readFile(authPath));
    const counts = (await sql(admin, "select (select count(*)::int from auth.users) as users, (select count(*)::int from auth.identities) as identities")).rows[0];
    const p3 = await writer.point(p3Name, { work, auth: { ...base.auth, dump: { ...base.auth.dump, ...authDump }, rows: counts } });
    prints.set(p3.name, await fingerprint(admin));
    // 同一父点下另一个点:工件都对,摘要被改过(某个桶多算一行):对账必须拦下,目标原样
    const bad = await writer.point(pointName(4), {
      work, parent: p2, auth: { ...base.auth, dump: { ...base.auth.dump, ...authDump }, rows: counts },
      tamperDigests: (digests) => {
        const accounts = p3.catalog.tables.find((table) => table.name === "accounts");
        const [first] = Object.values(digests.tables[accounts.oid].buckets);
        first.n = String(Number(first.n) + 1);
        return digests;
      },
    });

    let n = 0;
    const freshTarget = async (extra = "") => {
      const name = `target${++n}`;
      await sql(admin, `create database ${name}`);
      const url = `postgresql://postgres:pw@127.0.0.1:${port}/${name}`;
      await sql(url, NEW_PROJECT + extra);
      return url;
    };
    const env = (targetUrl) => ({
      PATH: process.env.PATH, HOME: work, NO_COLOR: "1",
      BACKUPDRILL_STATE_DIR: join(work, "state"),
      BACKUPDRILL_S3_ENDPOINT: fake.endpoint, BACKUPDRILL_S3_REGION: "us-east-1", BACKUPDRILL_S3_BUCKET: fake.bucket,
      BACKUPDRILL_S3_ACCESS_KEY_ID: "test", BACKUPDRILL_S3_SECRET_ACCESS_KEY: "test", BACKUPDRILL_S3_PREFIX: prefix,
      BACKUPDRILL_PROJECT_NAME: project, BACKUPDRILL_TARGET_DATABASE_URL: targetUrl,
      ...(process.env.BACKUPDRILL_PG_RESTORE ? { BACKUPDRILL_PG_RESTORE: process.env.BACKUPDRILL_PG_RESTORE } : {}),
      ...(process.env.BACKUPDRILL_PSQL ? { BACKUPDRILL_PSQL: process.env.BACKUPDRILL_PSQL } : {}),
    });
    const restoreCli = (snapshot, targetUrl, extra = ["--confirm-target", "127.0.0.1"]) =>
      runCli(["restore", "--snapshot", snapshot, "--database", ...extra], env(targetUrl));
    const publicTables = async (url) => Number((await sql(url, "select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace")).rows[0].n);
    const authUsers = async (url) => Number((await sql(url, "select count(*)::int as n from auth.users")).rows[0].n);

    await t.test("CLI 恢复最新的点(带本点的 Auth 用户),逐表和源库一样;授权、外键、CHECK、触发器都在", async () => {
      const target = await freshTarget();
      // 目标默认 REPEATABLE READ 也照常:恢复事务自己写明 READ COMMITTED
      await sql(admin, `alter database target${n} set default_transaction_isolation = 'repeatable read'`);
      const dry = await restoreCli(p3.name, target, ["--dry-run"]);
      assert.equal(dry.code, 0, dry.stderr);
      assert.match(dry.stderr, /dry run passed/);
      assert.equal(await publicTables(target), 0);

      const res = await restoreCli(p3.name, target);
      assert.equal(res.code, 0, res.stderr);
      const result = JSON.parse(res.stdout);
      assert.equal(result.restoredToDatabase, true);
      assert.equal(result.databaseVerified, true);
      assert.equal(result.auth.restored, true);
      assert.equal(result.auth.users, counts.users);
      assert.deepEqual(await fingerprint(target), prints.get(p3.name));
      const { rows: [state] } = await sql(target, `select
        has_table_privilege('authenticated', 'public.accounts', 'select') as granted,
        (select convalidated from pg_constraint where conname = 'balance_ok') as check_valid,
        (select count(*)::int from pg_constraint where conrelid = 'public.profiles'::regclass and contype = 'f') as profile_fks,
        (select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal) as auth_triggers`);
      assert.deepEqual(state, { granted: true, check_valid: true, profile_fks: 1, auth_triggers: 1 });
      // 源库原有孤儿行的外键建成 NOT VALID,写进结果
      assert.deepEqual(result.orphanedForeignKeys.map((fk) => [fk.constraint, fk.table, fk.referencedTable]),
        [["events_account_fkey", "public.events", "public.accounts"]]);
      assert.ok(result.databaseChecks.some((check) => check.name === "foreign keys" && check.pass && /1 added as NOT VALID/.test(check.detail)));
      // 恢复记录:--status 说已提交、做完了
      const status = await runCli(["restore", "--status"], env(target));
      assert.equal(status.code, 0, status.stderr);
      assert.match(status.stdout + status.stderr, /committed/);

      // 提交了、授权那一步没做完(记录停在 committed):restore --finish 按目标目录补回授权
      await sql(target, "revoke all on public.accounts from authenticated");
      const recordPath = join(work, "state", `${restoreRecordKey(target)}.json`);
      const record = JSON.parse(await readFile(recordPath, "utf8"));
      assert.equal(record.phase, "done");
      assert.equal(record.manifestSha256, p3.manifestSha256);
      await writeFile(recordPath, JSON.stringify({ ...record, phase: "committed" }));
      const finished = await runCli(["restore", "--finish", "--confirm-target", "127.0.0.1"], env(target));
      assert.equal(finished.code, 0, finished.stderr);
      assert.equal(JSON.parse(finished.stdout).databaseVerified, true);
      assert.equal((await sql(target, "select has_table_privilege('authenticated', 'public.accounts', 'select') as ok")).rows[0].ok, true);
      assert.equal(JSON.parse(await readFile(recordPath, "utf8")).phase, "done");
    });

    await t.test("库函数恢复中间的点,和那一刻的源库一样;不带 Auth 用户时指向它们的外键让整笔回滚", async () => {
      const config = { projectName: project, storage, databaseUrl: "unused" };
      const objects = s3ChainObjects(config);
      const target = await freshTarget();
      const result = await restoreIncrementalPoint({
        objects, location: { prefix, project }, point: { manifestKey: p1.manifestKey, manifestSha256: p1.manifestSha256 },
        targetDatabaseUrl: target, confirmTarget: "127.0.0.1",
      });
      assert.equal(result.restoredToDatabase, true);
      assert.equal(result.databaseVerified, true);
      assert.deepEqual(result.databaseChecks.map((check) => [check.name, check.pass]), [["restore point reconciled", true], ["API grants", true]]);
      assert.deepEqual(await fingerprint(target), prints.get(p1.name));

      // --skip-auth:不下载 auth.dump(这里把它从桶里拿掉了也不影响);profiles 的外键指向不在目标上的用户,
      // 和全量恢复一样不提交,说清原因
      const empty = await freshTarget();
      const authBody = fake.objects.get(authDump.key);
      fake.objects.delete(authDump.key);
      try {
        await assert.rejects(restoreIncrementalPoint({
          objects, location: { prefix, project }, point: { name: p3.name }, targetDatabaseUrl: empty, confirmTarget: "127.0.0.1", skipAuth: true,
        }), /violates foreign key constraint.*rolled back.*such as Supabase Auth users/s);
      } finally {
        fake.objects.set(authDump.key, authBody);
      }
      assert.equal(await publicTables(empty), 0);

      // 只读这个项目目录里的点:别的项目的键、暂存区里没给 sha256 的点,读之前就拒绝
      await assert.rejects(restoreIncrementalPoint({
        objects, location: { prefix, project }, point: { manifestKey: `${prefix}/other/${p2.name}/manifest.json`, manifestSha256: null },
        targetDatabaseUrl: empty, confirmTarget: "127.0.0.1",
      }), /isn't a restore point of project demo/);
      await assert.rejects(restoreIncrementalPoint({
        objects, location: { prefix, project }, point: { manifestKey: `${root}/.incr/staging/${p2.name}-x/${p2.name}/manifest.json`, manifestSha256: null },
        targetDatabaseUrl: empty, confirmTarget: "127.0.0.1",
      }), /staged point: restoring it needs the checksum/);

      // 记下的 sha256 对不上就不恢复;没确认目标就不写
      await assert.rejects(restoreIncrementalPoint({
        objects, location: { prefix, project }, point: { manifestKey: p2.manifestKey, manifestSha256: "0".repeat(64) },
        targetDatabaseUrl: empty, confirmTarget: "127.0.0.1",
      }), /doesn't match the checksum recorded/);
      await assert.rejects(restoreIncrementalPoint({
        objects, location: { prefix, project }, point: { name: p2.name }, targetDatabaseUrl: empty, confirmTarget: "elsewhere",
      }), /confirm by re-running with --confirm-target 127\.0\.0\.1/);
      // 调用方配置的是别的项目:这个项目的点一个都不读
      await assert.rejects(restoreIncrementalPoint({
        objects, location: { prefix, project: "other" }, point: { manifestKey: p2.manifestKey, manifestSha256: p2.manifestSha256 },
        targetDatabaseUrl: empty, confirmTarget: "127.0.0.1",
      }), /isn't a restore point of project other/);
      assert.equal(await publicTables(empty), 0);
    });

    await t.test("摘要对不上:整笔回滚,目标原样(Auth 用户也没写进去)", async () => {
      const target = await freshTarget();
      const res = await restoreCli(bad.name, target);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /database restore failed: .*reconciling .*accounts.*rolled back/s);
      assert.equal(await publicTables(target), 0);
      assert.equal(await authUsers(target), 0);
      // 同一个目标修好原因(这里换成好的点)原地重跑就成功
      const retry = await restoreCli(p2.name, target);
      assert.equal(retry.code, 0, retry.stderr);
    });

    await t.test("--snapshot 指到暂存区的点:CLI 没有提交时的 sha256,不恢复", async () => {
      const staged = `.incr/staging/${p3.name}-x/${p3.name}`;
      writer.put(`${root}/${staged}/manifest.json`, fake.objects.get(p3.manifestKey));
      const target = await freshTarget();
      const res = await restoreCli(staged, target);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /is a staged point: restoring it needs the checksum recorded when it was committed/);
      assert.equal(await publicTables(target), 0);
    });

    await t.test("目标非空:空目标门拦下,什么都不写", async () => {
      const target = await freshTarget("create table public.leftover (id int);");
      const res = await restoreCli(p3.name, target);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /restore only writes into an empty target/);
      assert.equal(await publicTables(target), 1);
      assert.equal(await authUsers(target), 0);
    });

    const pg16 = await run("docker", ["image", "inspect", "postgres:16-alpine"]).then(() => false, () => "requires a local postgres:16-alpine image");
    await t.test("目标主版本不同:拒绝增量点,提示改恢复基线;基线照旧走全量路径恢复到同一个目标", { skip: pg16 }, async () => {
      const port16 = await startPostgres(ids, "postgres:16-alpine");
      const target = `postgresql://postgres:pw@127.0.0.1:${port16}/postgres`;
      await sql(target, NEW_PROJECT);
      const res = await restoreCli(p3.name, target);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /only restores into the same major version.*Restore its baseline, /s);
      assert.ok(res.stderr.includes(baseName));
      assert.equal(await publicTables(target), 0);

      // 本地源库的基线没有源项目 ref,全量路径照旧要求确认(行为不变)
      const baseline = await restoreCli(baseName, await freshTarget(), ["--confirm-target", "127.0.0.1", "--acknowledge-unverified-source"]);
      assert.equal(baseline.code, 0, baseline.stderr);
      assert.equal(JSON.parse(baseline.stdout).databaseVerified, true);
    });
  } finally {
    await fake.close();
    for (const id of ids) await run("docker", ["rm", "-f", id]).catch(() => {});
    await rm(work, { recursive: true, force: true });
  }
});

test("v3 manifest 才算增量点;基线和旧快照照旧走全量路径;--finish 的内部实现不从包入口导出", async () => {
  assert.equal((await import("../dist/lib.js")).finishIncrementalPoint, undefined);
  assert.equal(isIncrementalManifestText(JSON.stringify({ schemaVersion: 3, kind: "incremental" })), true);
  assert.equal(isIncrementalManifestText(JSON.stringify({ schemaVersion: 2, kind: "incremental" })), false);
  assert.equal(isIncrementalManifestText(JSON.stringify({ schemaVersion: 2 })), false);
  assert.equal(isIncrementalManifestText("{not json"), false);
});

test("增量点的 RECOVERY.md:新版 CLI 一条命令;旧 CLI / pg_restore 只能恢复基线;手工步骤按顺序", () => {
  const ref = (key) => ({ key, sha256: "a".repeat(64), bytes: 1 });
  const manifest = {
    schemaVersion: 3, kind: "incremental",
    database: { schemas: ["public"], tableCount: 2, grants: [], extensions: [] },
    chain: {
      chainId, depth: 2, cursor: "30", snapshotXmax: "31", source, namespace: { endpoint: "", bucket: "b", prefix: "p", project: "demo" },
      hashVersion: 1, formats: { digests: "decimal-string-v1" },
      parent: { name: "2026-01-02T00-00-00-000Z", manifestKey: "p/demo/2026-01-02T00-00-00-000Z/manifest.json", manifestSha256: "b".repeat(64), cursor: "20" },
      base: { name: "2026-01-01T00-00-00-000Z", manifestKey: "p/demo/2026-01-01T00-00-00-000Z/manifest.json", manifestSha256: "c".repeat(64),
        catalog: ref("p/demo/.incr/meta/2026-01-01T00-00-00-000Z/catalog.json.gz") },
      meta: { schema: ref("p/demo/.incr/meta/2026-01-03T00-00-00-000Z/schema.pgcustom"),
        catalog: ref("p/demo/.incr/meta/2026-01-03T00-00-00-000Z/catalog.json.gz"),
        digests: ref("p/demo/.incr/meta/2026-01-03T00-00-00-000Z/digests.json.gz") },
    },
    tables: [
      { oid: 1, mode: "full", reason: "small", full: { ...ref("p/demo/x/1.full.copy.gz"), count: 1, columns: ["a"] } },
      { oid: 2, mode: "rows", rows: { ...ref("p/demo/x/2.rows.copy.gz"), count: 1, columns: ["a"] }, pk: { ...ref("p/demo/x/2.pk.copy.gz"), buckets: ["1"] } },
    ],
    sequences: ref("p/demo/2026-01-03T00-00-00-000Z/sequences.sql"),
    auth: null, dump: null, storage: null,
  };
  const doc = renderIncrementalRecoveryDoc(manifest, {
    snapshot: "2026-01-03T00-00-00-000Z", bucket: "b", endpoint: "https://s3.example.test", prefix: "p", projectName: "demo",
  });
  assert.match(doc, /^# Recovering incremental restore point 2026-01-03T00-00-00-000Z/);
  assert.ok(doc.includes(`BackupDrill CLI ${MIN_INCREMENTAL_RESTORE_CLI} or later`));
  assert.match(doc, /backupdrill restore \\\n {2}--snapshot 2026-01-03T00-00-00-000Z \\\n {2}--bucket b \\\n {2}--endpoint https:\/\/s3\.example\.test \\\n {2}--prefix p \\\n {2}--project-name demo \\\n {2}--database \\\n {2}--confirm-target <target-ref>/);
  assert.match(doc, /can't\s+read an incremental point/);
  assert.ok(doc.includes("p/demo/2026-01-01T00-00-00-000Z/RECOVERY.md"));
  assert.match(doc, /changes made after that are not in it/);
  assert.ok(doc.includes("p/demo/.incr/status/2026-01-03T00-00-00-000Z.json"));
  assert.match(doc, /same PostgreSQL major version/);
  // 手工步骤按 §3.7 的顺序,最后一步先比对再 COMMIT
  const order = ["**Chain.**", "**Tables.**", "**Starting copy", "**Changes, oldest first.**", "**The rest of the structure.**", "**CHECK constraints**", "**Compare before you commit.**"]
    .map((heading) => doc.indexOf(heading));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), String(order));
  assert.match(doc, /type `ROLLBACK`, not `COMMIT`/);
  // 不含 Auth 的点不提 auth.dump
  assert.ok(!doc.includes("auth.dump"));
  assert.ok(!doc.includes("create extension"));
  // 有扩展的库:先装扩展(postgis 在 pgrouting 前),再放 Auth 用户,最后才是 pre-data
  const withExtensions = renderIncrementalRecoveryDoc({
    ...manifest,
    database: { ...manifest.database, extensions: [
      { name: "pgrouting", version: "3.4.1", schema: "public" },
      { name: "postgis", version: "3.3.7", schema: "extensions" },
    ] },
    auth: { status: "included", dump: ref("p/demo/2026-01-03T00-00-00-000Z/auth.dump") },
  }, { snapshot: "2026-01-03T00-00-00-000Z", bucket: "b", prefix: "p", projectName: "demo" });
  const steps = ["`BEGIN;`", 'create extension if not exists "postgis" schema "extensions" cascade;',
    'create extension if not exists "pgrouting" schema "public" cascade;', "Then the Auth users", "Then `\\i pre-data.sql`"]
    .map((text) => withExtensions.indexOf(text));
  assert.ok(steps.every((at, i) => at > 0 && (i === 0 || at > steps[i - 1])), String(steps));
});

test("replayChain:往真实目标回放必须带对账摘要;auth 和 onTransactionId 只给真实目标", async () => {
  const base = { plan: {}, targetCatalog: {}, inputs: {}, schemaRef: {}, sequencesRef: {}, baseDumpRef: {}, databaseUrl: "postgresql://x@h/d",
    pgRestoreBin: "pg_restore", psqlBin: "psql", commit: true, database: { schemas: ["public"], extensions: [] } };
  await assert.rejects(replayChain({ ...base, target: "real" }), /needs reconcile/);
  await assert.rejects(replayChain({ ...base, target: "sandbox", onTransactionId: () => {} }), /only for a real restore target/);
  await assert.rejects(replayChain({ ...base, target: "real", reconcile: { tables: {} }, auth: { archive: { path: "" }, rows: {} } }), /auth must hold/);
  await assert.rejects(replayChain({ ...base, target: "elsewhere" }), /needs an explicit target/);
});
