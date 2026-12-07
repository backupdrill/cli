// Storage 访问规则(storage-policies.ts,2.16.0 起):备份时从源库读出 storage 表上的 RLS 策略,
// 恢复完数据库之后在目标上照原样建回去;演练在沙箱里照原样建一遍。
// 目标上要么全部建上、要么一条不建(只建上一部分可能放开访问);目标已有别的规则时一条不建。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import {
  createPolicySql,
  drillStoragePolicies,
  readStoragePolicies,
  restoreStoragePolicies,
  settleStoragePolicies,
  storagePoliciesCheck,
} from "../dist/storage-policies.js";
import { parseManifest } from "../dist/manifest.js";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";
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
    using (name not like '%.exe') with check (name not like '%.exe');
  create policy admins on storage.objects for delete to authenticated using (public.is_admin());
  create policy "list public buckets" on storage.buckets for select to public using (public);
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
      const section = await readStoragePolicies(source);
      assert.equal(section.status, "included");
      assert.equal(section.policies.length, 5);
      const read = section.policies.find((p) => p.name === "Read own folder");
      assert.deepEqual(read.roles, ["authenticated"]);
      assert.equal(read.command, "SELECT");
      assert.ok(read.functionSchemas.includes("storage") && read.functionSchemas.includes("auth"), "表达式里调用的函数所在 schema 都记下");
      assert.equal(section.policies.find((p) => p.name === "no pdf for anon").permissive, false);
      assert.deepEqual(section.policies.find((p) => p.name === "list public buckets").roles, ["public"]);
      // 演练用的表形状:storage 自己的枚举类型在沙箱里没有,记成 text
      const buckets = section.tables.find((t) => t.table === "buckets");
      assert.equal(buckets.columns.find((c) => c.name === "type").type, "text");
      assert.equal(section.tables.find((t) => t.table === "objects").columns.find((c) => c.name === "path_tokens").type, "text[]");
      assert.equal(section.functions.length, 1);
      assert.match(section.functions[0], /FUNCTION storage\.foldername/);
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
      const section = await readStoragePolicies(source);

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
    } finally {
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
      const section = await readStoragePolicies(source);
      // 沙箱:裸库 + auth 桩 + 恢复出来的 public 函数,没有 storage schema
      const sandboxSql = `${sandboxShimSql({ authFunctions: true })}
        create function public.is_admin() returns boolean language sql stable as $f$ select false $f$;`;
      const sandbox = await createDatabase(port, "sandbox", sandboxSql);
      const ok = await drillStoragePolicies(sandbox, section);
      assert.equal(ok.pass, true);
      assert.match(ok.detail, /all 5 rule\(s\).*rebuilt in the test database/);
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
      assert.match(notChecked.detail, /^not checked: .*auth\.users/);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", "-v", id]).catch(() => {})));
    }
  }
);

test("备份前后两次读到的规则不一样就不记;读不到的原因原样带过来", () => {
  const a = { status: "included", policies: [], tables: [], functions: [] };
  const b = { status: "included", policies: [policy()], tables: [], functions: [] };
  assert.equal(settleStoragePolicies(null, null), undefined, "没有 storage schema:不记这一段");
  assert.deepEqual(settleStoragePolicies(a, structuredClone(a)), a);
  assert.deepEqual(settleStoragePolicies(a, b), { status: "skipped", reason: "they changed while the backup ran" });
  const denied = { status: "skipped", reason: "they couldn't be read (permission denied)" };
  assert.deepEqual(settleStoragePolicies(denied, a), denied);
  assert.deepEqual(settleStoragePolicies(a, denied), denied);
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
  const good = { status: "included", policies: [policy()], tables: [], functions: [] };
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
    storagePolicies: { status: "included", policies: [policy({ using: "(name ~~ '%`x`%'::text)" })], tables: [], functions: [] },
  });
  const doc = renderRecoveryDoc(recorded, ctx);
  assert.match(doc, /6\. Recreate the Storage access rules/);
  assert.ok(doc.includes(`CREATE POLICY "p" ON storage."objects"`));
  assert.ok(!doc.includes("Recreate your policies on `storage.objects`"));
  assert.ok(!doc.includes("Storage access policies, secret values"));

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
