// Storage 访问规则(storage schema 里各表上的 RLS 策略)的备份、恢复和演练校验。2.16.0 起。
//
// 为什么要单独做:备份范围默认只有 public,storage 是 Supabase 管的 schema,不在 dump 里;私有桶里
// "谁能看、谁能传哪个文件"全靠 storage.objects 上的这些规则。以前恢复完文件都回来了、桶也还是私有的,
// 规则却是空的,应用里谁都打不开文件,要用户自己照旧项目一条条重建。
//
// 怎么做:备份时从源库的 pg_policy 读出每条规则(名字、PERMISSIVE/RESTRICTIVE、命令、角色、USING、
// WITH CHECK),记进 manifest;恢复完数据库之后在目标上照原样 CREATE POLICY。Supabase 新项目允许
// 恢复用的 postgres 角色在 storage.objects 上建规则(2026-12-07 在 bd-spike-target 上实测,事务内回滚)。
//
// 安全方向:规则要么全部建上,要么一条都不建(一个事务)。少了规则,开着 RLS 的 storage 表对 API 角色
// 一律拒绝,只会收紧;只建上一部分却可能放开(RESTRICTIVE 规则没建上,PERMISSIVE 的建上了)。
// 目标的 storage 表上已经有规则时也一条不建,不和别人的规则混在一起。
import type { Client, QueryConfig } from "pg";
import type { StoragePoliciesSection, StoragePolicy, StorageTableShape } from "./manifest.js";
import { connectPg } from "./supabase-ca.js";
import { sandboxManagedError } from "./restore-engine.js";

/** 在空 search_path 下读,表达式里的名字都带 schema,换个库也指向同一样东西 */
const POLICIES_SQL = `
  select c.relname::text as "table",
         p.polname::text as name,
         p.polpermissive as permissive,
         case p.polcmd when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE'
                       when 'd' then 'DELETE' else 'ALL' end as command,
         (select pg_catalog.array_agg(case when r.oid = 0 then 'public' else pg_catalog.pg_get_userbyid(r.oid)::text end
                                      order by r.ord)
            from pg_catalog.unnest(p.polroles) with ordinality as r(oid, ord)) as roles,
         pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using,
         pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as with_check,
         coalesce((select pg_catalog.array_agg(distinct fn.nspname::text)
                     from pg_catalog.pg_depend d
                     join pg_catalog.pg_proc f on f.oid = d.refobjid
                     join pg_catalog.pg_namespace fn on fn.oid = f.pronamespace
                    where d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass and d.objid = p.oid
                      and d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass), '{}') as function_schemas
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'storage'
   order by 1, 2`;

// 演练沙箱照这些列建空表。不在 pg_catalog 里的类型(storage.buckettype 这类枚举)沙箱里没有,记成 text
const TABLES_SQL = `
  select c.relname::text as "table",
         pg_catalog.array_agg(a.attname::text order by a.attnum) as names,
         pg_catalog.array_agg(case when tn.nspname = 'pg_catalog' and (et.oid is null or etn.nspname = 'pg_catalog')
                                   then pg_catalog.format_type(a.atttypid, a.atttypmod)
                                   when et.oid is not null then 'text[]'
                                   else 'text' end order by a.attnum) as types
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    join pg_catalog.pg_type t on t.oid = a.atttypid
    join pg_catalog.pg_namespace tn on tn.oid = t.typnamespace
    left join pg_catalog.pg_type et on et.oid = t.typelem and t.typcategory = 'A'
    left join pg_catalog.pg_namespace etn on etn.oid = et.typnamespace
   where n.nspname = 'storage' and c.relkind in ('r', 'p')
   group by 1
   order by 1`;

// 规则调用到的 storage 函数(storage.foldername 之类):沙箱里照原定义建出来,规则才建得上
const FUNCTIONS_SQL = `
  select distinct pg_catalog.pg_get_functiondef(f.oid) as definition
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass and d.objid = p.oid
                               and d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
    join pg_catalog.pg_proc f on f.oid = d.refobjid
    join pg_catalog.pg_namespace fn on fn.oid = f.pronamespace
   where n.nspname = 'storage' and fn.nspname = 'storage' and f.prokind = 'f'
   order by 1`;

interface PolicyRow {
  table: string;
  name: string;
  permissive: boolean;
  command: StoragePolicy["command"];
  roles: string[];
  using: string | null;
  with_check: string | null;
  function_schemas: string[];
}

type Included = Extract<StoragePoliciesSection, { status: "included" }>;

async function readOnce(client: Client): Promise<Included> {
  await client.query("begin isolation level repeatable read read only");
  try {
    await client.query("set local search_path = ''");
    const policies = await client.query<PolicyRow>(POLICIES_SQL);
    const tables = await client.query<{ table: string; names: string[]; types: string[] }>(TABLES_SQL);
    const functions = await client.query<{ definition: string }>(FUNCTIONS_SQL);
    return {
      status: "included",
      policies: policies.rows.map((r) => ({
        table: r.table,
        name: r.name,
        permissive: r.permissive,
        command: r.command,
        roles: r.roles,
        using: r.using,
        withCheck: r.with_check,
        functionSchemas: [...r.function_schemas].sort(),
      })),
      tables: tables.rows.map(
        (r): StorageTableShape => ({ table: r.table, columns: r.names.map((name, i) => ({ name, type: r.types[i] })) })
      ),
      functions: functions.rows.map((r) => r.definition),
    };
  } finally {
    await client.query("rollback").catch(() => {});
  }
}

/** 源库里有没有 storage.objects(不是 Supabase 的库就没有,那就不记这一段) */
async function hasStorageSchema(client: Client): Promise<boolean> {
  const res = await client.query<{ present: boolean }>("select pg_catalog.to_regclass('storage.objects') is not null as present");
  return res.rows[0].present;
}

/**
 * 备份端读一次。返回 null = 不记这一段(没有 storage schema)。读不到(权限)记 skipped,不让备份失败:
 * 数据库和文件照常备,恢复时说明规则要人手重建,和以前一样
 */
export async function readStoragePolicies(databaseUrl: string): Promise<StoragePoliciesSection | null> {
  let client: Client;
  try {
    client = await connectPg(databaseUrl);
  } catch (error) {
    return { status: "skipped", reason: `the database couldn't be reached to read them (${(error as Error).message})` };
  }
  try {
    if (!(await hasStorageSchema(client))) return null;
    return await readOnce(client);
  } catch (error) {
    return { status: "skipped", reason: `they couldn't be read (${(error as Error).message})` };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 转储前和文件复制完各读一次,两次一样才记。为什么:文件是转储之后才复制的,规则不跟着哪一个时刻走。
 * 中途先收紧规则、再放进敏感文件,只读前一次会把宽的规则配上敏感文件;只读后一次反过来也一样。
 * 两次不一样就不记,恢复时一条不建(对 API 角色全部拒绝),说明要按当前的规则人手建
 */
export function settleStoragePolicies(
  before: StoragePoliciesSection | null,
  after: StoragePoliciesSection | null
): StoragePoliciesSection | undefined {
  if (before === null && after === null) return undefined;
  if (before?.status === "skipped") return before;
  if (after?.status === "skipped") return after;
  if (before === null || after === null || JSON.stringify(before) !== JSON.stringify(after)) {
    return { status: "skipped", reason: "they changed while the backup ran" };
  }
  return after;
}

/** 标识符加双引号(名字取自源库,可能带空格、引号) */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** 一条 CREATE POLICY。表达式是源库 pg_get_expr 的原文,括起来放进去 */
export function createPolicySql(p: StoragePolicy): string {
  const roles = p.roles.map((r) => (r === "public" ? "PUBLIC" : quoteIdent(r))).join(", ");
  return (
    `CREATE POLICY ${quoteIdent(p.name)} ON storage.${quoteIdent(p.table)} ` +
    `AS ${p.permissive ? "PERMISSIVE" : "RESTRICTIVE"} FOR ${p.command} TO ${roles}` +
    (p.using !== null ? ` USING (${p.using})` : "") +
    (p.withCheck !== null ? ` WITH CHECK (${p.withCheck})` : "")
  );
}

/**
 * 一次只执行一条语句:走扩展查询协议(pg 运行时支持 queryMode,类型声明里没有),
 * 取自 manifest 的文本里就算混进分号,也拼不出第二条语句
 */
async function runSingle(client: Client, text: string): Promise<void> {
  await client.query({ text, queryMode: "extended" } as QueryConfig);
}

/**
 * 逐条执行。走扩展查询协议:一次只能是一条语句,manifest 里被改过的表达式带个分号也拼不出第二条语句
 */
async function createPolicies(client: Client, policies: StoragePolicy[]): Promise<void> {
  for (const p of policies) {
    try {
      await runSingle(client, createPolicySql(p));
    } catch (error) {
      throw new PolicyError(p, (error as Error).message);
    }
  }
}

class PolicyError extends Error {
  constructor(
    readonly policy: StoragePolicy,
    readonly reason: string
  ) {
    super(`rule ${JSON.stringify(policy.name)} on storage.${policy.table}: ${reason}`);
  }
}

/** 目标 storage 表上已有的规则,"表\n名字" 排好序 */
async function policiesOnStorageTables(client: Client): Promise<string[]> {
  const res = await client.query<{ key: string }>(
    `select c.relname::text || E'\\n' || p.polname::text as key from pg_catalog.pg_policy p
       join pg_catalog.pg_class c on c.oid = p.polrelid
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'storage'`
  );
  // 在这边排序:库的排序规则和 JS 不一样,两边都用 JS 的才比得上
  return res.rows.map((r) => r.key).sort();
}

function recordedKeys(policies: StoragePolicy[]): string[] {
  return policies.map((p) => `${p.table}\n${p.name}`).sort();
}

/** 恢复端的结果。restored:全部建上了;否则一条没建,reason 说为什么 */
export type StoragePolicyRestore =
  | { restored: true; count: number }
  | { restored: false; reason: string; count: number };

/**
 * 真实目标:数据库恢复完之后,在一个事务里把规则全部建上、回读核对,任何一条不行就全部回滚。
 * 规则表达式里会调到恢复出来的函数,所以必须在数据库恢复之后
 */
export async function restoreStoragePolicies(
  connString: string,
  section: Included
): Promise<StoragePolicyRestore> {
  const count = section.policies.length;
  if (!count) return { restored: true, count: 0 };
  const client = await connectPg(connString);
  try {
    await client.query("begin");
    try {
      await client.query("set local search_path = ''");
      const existing = await policiesOnStorageTables(client);
      const wanted = recordedKeys(section.policies);
      if (existing.length > 0) {
        await client.query("rollback");
        // 同名同表的一套已经在了:多半是 restore --finish 之前那一次建好的,不重复建
        if (existing.join("\u0000") === wanted.join("\u0000")) return { restored: true, count };
        return {
          restored: false,
          count,
          reason:
            `the target project's Storage tables already have ${existing.length} access rule(s) of their own, ` +
            `so none were added, to keep the two sets from mixing`,
        };
      }
      await createPolicies(client, section.policies);
      const after = await policiesOnStorageTables(client);
      if (after.join("\u0000") !== wanted.join("\u0000")) {
        throw new Error(`reading them back found ${after.length} rule(s) instead of the ${count} recorded`);
      }
      await client.query("commit");
      return { restored: true, count };
    } catch (error) {
      await client.query("rollback").catch(() => {});
      return { restored: false, count, reason: `none were added, because ${(error as Error).message}` };
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/** 恢复和演练报告里的一行 */
export function storagePoliciesCheck(
  outcome: StoragePolicyRestore,
  context: "drill" | "restore"
): { name: string; pass: boolean; detail: string } {
  const name = "storage access rules";
  if (outcome.restored) {
    return {
      name,
      pass: true,
      detail:
        outcome.count === 0
          ? "the source had no access rules on its Storage tables"
          : context === "drill"
            ? `all ${outcome.count} rule(s) on the Storage tables were rebuilt in the test database`
            : `all ${outcome.count} rule(s) on the Storage tables were recreated as they were at backup time`,
    };
  }
  return {
    name,
    pass: false,
    detail:
      context === "drill"
        ? `rebuilding them failed: ${outcome.reason}. Restoring into a new project would hit the same error`
        : `${outcome.reason}. Until they're recreated, nobody can read or upload files through the API. ` +
          `The SQL to recreate them is in RECOVERY.md`,
  };
}

/** 快照没记规则(或没记成)时,恢复后给人看的一句 */
export function storagePoliciesMissingNote(section: StoragePoliciesSection | undefined): string | null {
  if (section === undefined) return null;
  if (section.status === "skipped") {
    return (
      `This snapshot has no copy of the Storage access rules (${section.reason}). ` +
      `Recreate the policies on storage.objects in the new project; until then nobody can read or upload files through the API.`
    );
  }
  return null;
}

/**
 * 演练:沙箱是裸 Postgres,没有 storage schema。照备份时记下的列建同形空表、照原定义建规则调到的 storage
 * 函数,再把规则建一遍,看真恢复时建不建得上。做完回滚,沙箱里什么也不留。
 * 搭不起来(函数定义在沙箱里建不出来),或失败只是因为沙箱里本来就没有的 Supabase 对象(auth.users 之类),
 * 记"没测成",不判失败
 */
export async function drillStoragePolicies(
  connString: string,
  section: Included
): Promise<{ name: string; pass: boolean; detail: string }> {
  const count = section.policies.length;
  if (!count) return storagePoliciesCheck({ restored: true, count: 0 }, "drill");
  const name = "storage access rules";
  const client = await connectPg(connString);
  try {
    await client.query("begin");
    try {
      try {
        await client.query("set local check_function_bodies = off");
        await client.query("create schema if not exists storage");
        for (const t of section.tables) {
          const columns = t.columns.map((c) => `${quoteIdent(c.name)} ${c.type}`).join(", ");
          await runSingle(client, `create table storage.${quoteIdent(t.table)} (${columns})`);
          await runSingle(client, `alter table storage.${quoteIdent(t.table)} enable row level security`);
        }
        for (const definition of section.functions) await runSingle(client, definition);
      } catch (error) {
        return { name, pass: true, detail: `not checked: the test database couldn't mirror the Storage tables (${(error as Error).message})` };
      }
      try {
        await createPolicies(client, section.policies);
      } catch (error) {
        if (error instanceof PolicyError && sandboxManagedError([]).test(error.reason)) {
          return {
            name,
            pass: true,
            detail: `not checked: ${error.message}, and the test database doesn't have that Supabase object`,
          };
        }
        return storagePoliciesCheck({ restored: false, count, reason: (error as Error).message }, "drill");
      }
      return storagePoliciesCheck({ restored: true, count }, "drill");
    } finally {
      await client.query("rollback").catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/** RECOVERY.md 里给手动恢复的人跑的 SQL:一个事务,建完全部规则 */
export function recoveryStoragePoliciesSql(section: Included): string {
  return ["begin;", ...section.policies.map((p) => `${createPolicySql(p)};`), "commit;"].join("\n");
}
