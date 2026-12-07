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
//
// 文件主人:恢复的文件经 Storage API 用服务端密钥上传,owner / owner_id 回来是空的。用 owner = auth.uid()
// 这类相等比较的规则,对没主人的文件只会拒绝;但 IS NULL、COALESCE、CASE、NOT EXISTS、子查询、自定义函数等写法
// 可能把"没主人"当成放行。上传还会重置 created_at、metadata 这些列。规则读到恢复不按原样带回的列,
// 或以相等比较以外的写法用到主人列,整套都不自动建,留给人在文件回传、核对之后手动建(见 manualOnlyReason)。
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
                      and d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass), '{}') as function_schemas,
         p.oid::text || ':' || p.xmin::text as version
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'storage'
   order by 1, 2`;

// 演练沙箱照这些列建空表。pg_catalog 的类型照写;storage schema 自己的类型(storage.buckettype 这类枚举)
// 照名字记下,沙箱里建成同名的 text 域,规则里的 'x'::storage.buckettype 才建得上;别的 schema 的类型记成 text
const TABLES_SQL = `
  select c.relname::text as "table",
         pg_catalog.array_agg(a.attname::text order by a.attnum) as names,
         pg_catalog.array_agg(case when tn.nspname = 'pg_catalog' and (et.oid is null or etn.nspname = 'pg_catalog')
                                   then pg_catalog.format_type(a.atttypid, a.atttypmod)
                                   when coalesce(etn.nspname, tn.nspname) = 'storage'
                                   then 'storage.' || coalesce(et.typname, t.typname)::text || case when et.oid is not null then '[]' else '' end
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

interface PolicyRow {
  table: string;
  name: string;
  permissive: boolean;
  command: StoragePolicy["command"];
  roles: string[];
  using: string | null;
  with_check: string | null;
  function_schemas: string[];
  /** 规则行的 oid 和 xmin:改过又改回、删了重建,定义文本一样,这两个也会变 */
  version: string;
}

type Included = Extract<StoragePoliciesSection, { status: "included" }>;

/**
 * 读、建、演练都在同一种会话设置下做:空 search_path(表达式里的名字都带 schema),
 * standard_conforming_strings 打开(pg_get_expr 按会话设置写字符串里的反斜杠,建的时候要按同一种读)
 */
async function pinSession(client: Client): Promise<void> {
  await client.query("set local search_path = ''");
  await client.query("set local standard_conforming_strings = on");
  // 表达式里的日期、时间间隔常量按会话格式写出、按会话格式读回,两边用同一种
  await client.query("set local datestyle = 'ISO, YMD'");
  await client.query("set local intervalstyle = 'postgres'");
  await client.query("set local timezone = 'UTC'");
}

async function readPolicies(client: Client): Promise<StoragePolicy[]> {
  return (await readPolicyRows(client)).map(toPolicy);
}

async function readPolicyRows(client: Client): Promise<PolicyRow[]> {
  return (await client.query<PolicyRow>(POLICIES_SQL)).rows;
}

function toPolicy(r: PolicyRow): StoragePolicy {
  return {
    table: r.table,
    name: r.name,
    permissive: r.permissive,
    command: r.command,
    roles: r.roles,
    using: r.using,
    withCheck: r.with_check,
    functionSchemas: [...r.function_schemas].sort(),
  };
}

/** 备份端的一次读取:要记进 manifest 的内容,外加只用来比两次读取的规则行版本 */
export interface StoragePoliciesReading {
  section: StoragePoliciesSection;
  versions?: string[];
}

async function readOnce(client: Client): Promise<StoragePoliciesReading> {
  await client.query("begin isolation level repeatable read read only");
  try {
    await pinSession(client);
    const rows = await readPolicyRows(client);
    const tables = await client.query<{ table: string; names: string[]; types: string[] }>(TABLES_SQL);
    return {
      section: {
        status: "included",
        policies: rows.map(toPolicy),
        tables: tables.rows.map(
          (r): StorageTableShape => ({ table: r.table, columns: r.names.map((name, i) => ({ name, type: r.types[i] })) })
        ),
      },
      versions: rows.map((r) => r.version).sort(),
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
export async function readStoragePolicies(databaseUrl: string): Promise<StoragePoliciesReading | null> {
  let client: Client;
  try {
    client = await connectPg(databaseUrl);
  } catch (error) {
    return { section: { status: "skipped", reason: `the database couldn't be reached to read them (${(error as Error).message})` } };
  }
  try {
    if (!(await hasStorageSchema(client))) return null;
    return await readOnce(client);
  } catch (error) {
    return { section: { status: "skipped", reason: `they couldn't be read (${(error as Error).message})` } };
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 转储前和文件复制完各读一次,两次一样才记。为什么:文件是转储之后才复制的,规则不跟着哪一个时刻走。
 * 中途先收紧规则、再放进敏感文件,只读前一次会把宽的规则配上敏感文件;只读后一次反过来也一样。
 * 比的不只是定义:每条规则行的 oid 和 xmin 也要一样,中途改了又改回、删了重建都认得出来。
 * 两次不一样就不记,恢复时一条不建(对 API 角色全部拒绝),说明要按当前的规则人手建
 */
export function settleStoragePolicies(
  before: StoragePoliciesReading | null,
  after: StoragePoliciesReading | null
): StoragePoliciesSection | undefined {
  if (before === null && after === null) return undefined;
  if (before?.section.status === "skipped") return before.section;
  if (after?.section.status === "skipped") return after.section;
  if (
    before === null ||
    after === null ||
    JSON.stringify(before.section) !== JSON.stringify(after.section) ||
    JSON.stringify(before.versions) !== JSON.stringify(after.versions)
  ) {
    return { status: "skipped", reason: "they changed while the backup ran" };
  }
  return after.section;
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

/** 逐条执行(每条都经 runSingle) */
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

/** 一条规则的完整定义(表、名字、宽严、命令、角色、两段表达式),用来比两边是不是同一套 */
function definitionKey(p: StoragePolicy): string {
  return JSON.stringify([p.table, p.name, p.permissive, p.command, p.roles, p.using, p.withCheck]);
}

/** 两套规则逐条完整比对;库的排序规则和 JS 不一样,两边都用 JS 排 */
function sameDefinitions(a: StoragePolicy[], b: StoragePolicy[]): boolean {
  const left = a.map(definitionKey).sort();
  const right = b.map(definitionKey).sort();
  return left.length === right.length && left.every((key, i) => key === right[i]);
}

// 主人列,和把整行交出去的写法(objects.*):函数拿到整行也能看主人
const OWNER_REFERENCE = /(?:^|[^\w$"])(?:"?owner"?|"?owner_id"?)(?![\w$])|\.\*/i;
// 碰上空值不跟着变成"拒绝"的写法:空值判断、空值替换、分支、子查询(NOT EXISTS、count(*) = 0 在主人为空时是真)
const NULL_TOLERANT = /\b(?:IS|DISTINCT|COALESCE|NULLIF|GREATEST|LEAST|CASE|EXISTS|SELECT|CONCAT|CONCAT_WS|ARRAY_TO_STRING|FORMAT)\b/i;
// 表达式里的函数调用(带或不带 schema)。pg_get_expr 写函数调用时名字和括号之间没有空格,
// AND (、NOT (、ANY ( 这类关键字后面有空格,不会被当成函数
const FUNCTION_CALL = /((?:[A-Za-z_][\w$]*|"[^"]+")\.)?([A-Za-z_][\w$]*|"[^"]+")\(/g;
// 已知只读当前登录身份或文件名、不看主人的函数
const OWNER_SAFE_FUNCTIONS = new Set([
  "auth.uid", "auth.jwt", "auth.role", "auth.email",
  "storage.foldername", "storage.filename", "storage.extension",
]);

/**
 * 这条规则会不会因为文件没有主人(恢复回来的文件都是这样)而放行原来不放行的访问。
 * 只认得出"主人列只出现在相等比较里"这种安全写法;拿不准的都算会,宁可让人手动建
 */
function isOwnerSafeFunction(call: RegExpMatchArray): boolean {
  const unquote = (s: string) => s.replace(/^"|"$/g, "").toLowerCase();
  const schema = call[1] ? unquote(call[1].slice(0, -1)) : "";
  return OWNER_SAFE_FUNCTIONS.has(`${schema}.${unquote(call[2])}`);
}

// Supabase 推荐的写法 (select auth.uid()):只取当前登录身份的标量子查询,不看主人,先换回函数调用再判断
const AUTH_SUBSELECT = /\( SELECT (?:\(auth\.(?:uid|jwt|role|email)\(\)\)::[a-z ]+|auth\.(?:uid|jwt|role|email)\(\)) AS "?[\w$]+"?\)/gi;

export function ownerSensitivePolicy(p: StoragePolicy): boolean {
  return [p.using, p.withCheck].some((original) => {
    if (original === null || !OWNER_REFERENCE.test(original)) return false;
    const expr = original.replace(AUTH_SUBSELECT, "auth.uid()");
    if (NULL_TOLERANT.test(expr)) return true;
    for (const call of expr.matchAll(FUNCTION_CALL)) {
      if (!isOwnerSafeFunction(call)) return true;
    }
    return false;
  });
}

// 恢复时按原样带回来的列:文件按原桶、原路径上传(path_tokens 由 name 生成),桶按记下的设置重建。
// 主人列也在这里,但恢复回来是空的,只许出现在相等比较里(见 ownerSensitivePolicy)。
// 其他列(id、created_at、updated_at、metadata、version 等)上传时重新生成,规则读到它们就可能变了意思
const RESTORED_AS_IS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["objects", new Set(["bucket_id", "name", "path_tokens", "owner", "owner_id"])],
  ["buckets", new Set(["id", "name", "public", "file_size_limit", "allowed_mime_types", "owner", "owner_id"])],
]);

/** 去掉字符串常量:常量里的字样不是列,也不是函数 */
function withoutLiterals(expr: string): string {
  return expr.replace(/'(?:[^']|'')*'/g, "''");
}

/** 从 open 处的左括号起,取到与它配对的右括号之间的文本(已去掉字符串常量) */
function argumentsAt(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 表达式读到了这张表的哪些列(先去掉字符串常量;别的表的 m.col 不算;拿不准时多算,只会更保守) */
function referencedColumns(expr: string, table: string, columns: string[]): string[] {
  const text = withoutLiterals(expr);
  return columns.filter((column) => {
    const name = `"?${escapeRegExp(column)}"?`;
    const after = `(?![\\w$"(.])`;
    return (
      new RegExp(`(?<![\\w$".])${name}${after}`).test(text) ||
      new RegExp(`(?<![\\w$".])"?${escapeRegExp(table)}"?\\.${name}${after}`).test(text)
    );
  });
}

/**
 * 这条规则为什么不能在恢复时自动建(null = 可以):读到了恢复不按原样带回的列,或可能把没主人的文件当成放行。
 * 恢复、演练、RECOVERY.md 用同一个判断
 */
export function manualOnlyReason(p: StoragePolicy, section: Included): string | null {
  const columns = section.tables.find((t) => t.table === p.table)?.columns.map((c) => c.name) ?? [];
  const keep = RESTORED_AS_IS.get(p.table) ?? new Set<string>();
  const expressions = [p.using, p.withCheck].filter((e): e is string => e !== null);
  const changed = [...new Set(expressions.flatMap((e) => referencedColumns(e, p.table, columns)))].filter((c) => !keep.has(c));
  if (changed.length) return `reads ${changed.join(", ")}, which a restore doesn't bring back as it was`;
  if (ownerSensitivePolicy(p)) return "may let anyone in to files that have no owner, and restored files come back without one";
  // 自定义函数拿到这一行的列(或整行),就能自己去查主人、metadata 这些恢复后变了的值;不拿列的
  // (public.is_admin() 这类)只看当前登录的人,和文件无关
  for (const expr of expressions) {
    const text = withoutLiterals(expr);
    for (const call of text.matchAll(FUNCTION_CALL)) {
      if (!call[1] || isOwnerSafeFunction(call)) continue;
      const args = argumentsAt(text, call.index! + call[0].length - 1);
      if (/\.\*/.test(args) || referencedColumns(args, p.table, columns).length) {
        return `passes this row's columns to ${call[0].slice(0, -1)}(), which may read values a restore doesn't bring back`;
      }
    }
  }
  return null;
}

function manualOnly(section: Included): Array<{ policy: StoragePolicy; reason: string }> {
  return section.policies.flatMap((policy) => {
    const reason = manualOnlyReason(policy, section);
    return reason ? [{ policy, reason }] : [];
  });
}

function describeManualOnly(list: Array<{ policy: StoragePolicy; reason: string }>): string {
  return list.map(({ policy, reason }) => `rule ${JSON.stringify(policy.name)} on storage.${policy.table} ${reason}`).join("; ");
}

/** 要查行级安全的 storage 表:有规则的表,加上管文件和桶访问的 objects、buckets(源库没给它们规则也要开着) */
function guardedTables(section: Included): string[] {
  const shapes = new Set(section.tables.map((t) => t.table));
  return [...new Set([...section.policies.map((p) => p.table), ...["objects", "buckets"].filter((t) => shapes.has(t))])].sort();
}

/**
 * 这些 storage 表里哪些已经有行。先锁住(读不挡,写要等到这个事务结束;建规则本来也要在同一事务里锁这张表),
 * 检查和随后建规则之间不会有人往里写。row_security 关掉:连接用的角色要是受行级安全限制,
 * 查询直接报错(当没核对成),不会因为规则把行藏起来而误判成空表。表不存在的跳过
 */
async function tablesWithRows(client: Client, tables: string[]): Promise<string[]> {
  await client.query("set local row_security = off");
  const occupied: string[] = [];
  for (const table of tables) {
    const { rows: [{ present }] } = await client.query<{ present: boolean }>(
      `select pg_catalog.to_regclass(pg_catalog.format('storage.%I', $1::text)) is not null as present`,
      [table]
    );
    if (!present) continue;
    const name = `storage.${quoteIdent(table)}`;
    await client.query(`lock table ${name} in share row exclusive mode`);
    const { rows: [{ any }] } = await client.query<{ any: boolean }>(`select exists (select 1 from ${name}) as any`);
    if (any) occupied.push(table);
  }
  return occupied;
}

/** 这些 storage 表里,有没有没开行级安全的(没开,规则一条都不起作用) */
async function tablesWithoutRls(client: Client, tables: string[]): Promise<string[]> {
  if (!tables.length) return [];
  const res = await client.query<{ table: string }>(
    `select c.relname::text as "table" from pg_catalog.pg_class c
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'storage' and c.relname = any($1::text[]) and not c.relrowsecurity`,
    [tables]
  );
  return res.rows.map((r) => r.table).sort();
}

/** 恢复端的结果。restored:全部建上了;否则一条没建,reason 说为什么 */
export type StoragePolicyRestore =
  | { restored: true; count: number; reason?: never; targetMismatch?: never; retryable?: never }
  | {
      restored: false;
      reason: string;
      count: number;
      /** 目标上的访问控制和备份对不上(已有别的规则、没开行级安全):这时不该往目标传文件 */
      targetMismatch?: true;
      /** 出错(断线之类)没建成,原因修好再跑 restore --finish 能接着建 */
      retryable?: true;
    };

/**
 * 真实目标:数据库恢复完之后,在一个事务里把规则全部建上、回读完整定义核对,任何一条不行就全部回滚。
 * 规则表达式里会调到恢复出来的函数,所以必须在数据库恢复之后。这一步出任何错都只记在结果里,不抛:
 * 数据库已经提交了,后面的文件回传照样要做
 */
export async function restoreStoragePolicies(
  connString: string,
  section: Included
): Promise<StoragePolicyRestore> {
  const count = section.policies.length;
  const manual = manualOnly(section);
  const tables = guardedTables(section);
  let client: Client | undefined;
  try {
    client = await connectPg(connString);
    // 显式 READ COMMITTED:目标库默认隔离级别若是 REPEATABLE READ,快照在第一条查询时就定了,
    // 下面锁表之后查空表会看不到等锁期间别人提交的行
    await client.query("begin isolation level read committed");
    await pinSession(client);
    // 先看目标:行级安全没开,或已有和备份不一样的规则,都不建,也不该往里传文件
    const existing = await readPolicies(client);
    const noRls = await tablesWithoutRls(client, tables);
    if (noRls.length) {
      await client.query("rollback");
      return { restored: false, count, targetMismatch: true, reason: rlsOffReason(noRls) };
    }
    if (existing.length > 0 || count === 0) {
      await client.query("rollback");
      return existingRulesOutcome(existing, section, manual);
    }
    if (manual.length) {
      // 目标没有规则、行级安全开着:文件传进去对 API 角色一律拒绝,等人手建
      await client.query("rollback");
      return {
        restored: false,
        count,
        reason:
          `none were added, because ${describeManualOnly(manual)}. ` +
          `Upload the files and set those columns first, then run the SQL in RECOVERY.md`,
      };
    }
    // 目标的 Storage 表里已经有东西(别人的文件、桶):备份里的规则一建上,就可能把这些原本对 API 角色关着的文件放开。
    // 在建规则的同一个事务里锁住这些表(挡住并发写入到提交为止)再看,有就一条都不建,也不往里传文件
    // 规则挂的表之外,文件(objects)和桶(buckets)总要看:放开的是这两张表里的东西
    const occupied = await tablesWithRows(client, [...new Set([...tables, "objects", "buckets"])].sort());
    if (occupied.length) {
      await client.query("rollback");
      return {
        restored: false,
        count,
        targetMismatch: true,
        reason:
          `the target project's ${occupied.map((t) => `storage.${t}`).join(", ")} already ` +
          `${occupied.length === 1 ? "has" : "have"} data, so none were added: the backup's rules could open up ` +
          `files that are private there now`,
      };
    }
    await createPolicies(client, section.policies);
    const after = await readPolicies(client);
    if (!sameDefinitions(after, section.policies)) {
      throw new Error(`reading them back didn't match the ${count} rule(s) recorded`);
    }
    await client.query("commit");
    return { restored: true, count };
  } catch (error) {
    await client?.query("rollback").catch(() => {});
    return { restored: false, count, retryable: true, reason: `none were added, because ${(error as Error).message}` };
  } finally {
    await client?.end().catch(() => {});
  }
}

/**
 * 目标上已经有规则时的结论(建规则和只读检查共用)。
 * 完全一样的一套已经在了:多半是 restore --finish 之前那一次建好的,不重复建。
 * 但里面有要人手建的规则时,那是有人已经照原样建上了,没主人的文件传进去可能被放行,不算好
 */
function existingRulesOutcome(existing: StoragePolicy[], section: Included, manual: ReturnType<typeof manualOnly>): StoragePolicyRestore {
  const count = section.policies.length;
  if (sameDefinitions(existing, section.policies) && !manual.length) return { restored: true, count };
  if (sameDefinitions(existing, section.policies)) {
    return {
      restored: false,
      count,
      targetMismatch: true,
      reason:
        `the target project already has these rules, and ${describeManualOnly(manual)}. ` +
        `Set those columns on the restored files before uploading`,
    };
  }
  return {
    restored: false,
    count,
    targetMismatch: true,
    reason:
      `the target project's Storage tables already have ${existing.length} access rule(s) that differ from the ` +
      `${count} in the backup, so none were added, to keep the two sets from mixing`,
  };
}

/**
 * 只恢复数据库、文件以后单独传的运行(托管恢复交给用户用 CLI 传;只传文件的运行不再查规则):规则不建,
 * 只读地看一眼目标。目标的规则会让传进去的文件被人读到(没开行级安全、已有别的规则、没主人的文件会被放行),
 * 或者看不成时,返回 targetMismatch 的结果,调用方据此先别让人传文件;目标没问题返回 null
 */
export async function checkStorageTargetForLaterUpload(
  connString: string,
  section: Included
): Promise<StoragePolicyRestore | null> {
  const count = section.policies.length;
  let client: Client | undefined;
  try {
    client = await connectPg(connString);
    await client.query("begin read only");
    await pinSession(client);
    const noRls = await tablesWithoutRls(client, guardedTables(section));
    if (noRls.length) return { restored: false, count, targetMismatch: true, reason: rlsOffReason(noRls) };
    const existing = await readPolicies(client);
    // 一条规则都没有:行级安全开着,传进去的文件对 API 角色一律拒绝
    if (!existing.length) return null;
    const outcome = existingRulesOutcome(existing, section, manualOnly(section));
    return outcome.restored ? null : outcome;
  } catch (error) {
    return {
      restored: false,
      count,
      targetMismatch: true,
      reason: `the target's Storage access rules couldn't be checked (${(error as Error).message})`,
    };
  } finally {
    await client?.query("rollback").catch(() => {});
    await client?.end().catch(() => {});
  }
}

function rlsOffReason(tables: string[]): string {
  return (
    `row level security is off on ${tables.map((t) => `storage.${t}`).join(", ")} in the target project, ` +
    `so the rules wouldn't apply there; none were added`
  );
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

// 沙箱里 Supabase 自带的 storage 函数用桩代替(只要签名对得上,规则就建得上;演练从不执行它们)。
// 不照备份里记的函数定义建:那是从桶里读来的文本,不在沙箱里以超级用户身份执行
const STORAGE_FUNCTION_STUBS = [
  "create function storage.foldername(name text) returns text[] language sql immutable as 'select null::text[]'",
  "create function storage.filename(name text) returns text language sql immutable as 'select null::text'",
  "create function storage.extension(name text) returns text language sql immutable as 'select null::text'",
];

// 列类型只认这几种写法,别的就不建沙箱:pg_catalog 的类型名(可带长度、数组)和 storage 自己的类型
const SANDBOX_COLUMN_TYPE = /^(?:[a-z][a-z0-9_ ]*(?:\(\d+(?:,\d+)?\))?[a-z ]*|"char"|storage\.[a-z_][a-z0-9_]*)(?:\[\])?$/;

/**
 * 演练:沙箱是裸 Postgres,没有 storage schema。照备份时记下的列建同形空表、Supabase 自带的 storage 函数建桩,
 * 再逐条把规则建一遍(每条一个保存点,一条建不上不挡后面的),看真恢复时建不建得上。做完回滚,沙箱里什么也不留。
 * 搭不起来,或某条只因为沙箱里本来就没有的 Supabase 对象(auth.users、别的 storage 函数之类)建不上,记"没测成",
 * 不判失败;有一条是别的原因建不上就判失败
 */
export async function drillStoragePolicies(
  connString: string,
  section: Included,
  dumpedSchemas: string[] = []
): Promise<{ name: string; pass: boolean; detail: string }> {
  const count = section.policies.length;
  if (!count) return storagePoliciesCheck({ restored: true, count: 0 }, "drill");
  const name = "storage access rules";
  const client = await connectPg(connString);
  try {
    await client.query("begin");
    try {
      try {
        await pinSession(client);
        await client.query("set local check_function_bodies = off");
        await client.query("create schema if not exists storage");
        const storageTypes = new Set<string>();
        for (const t of section.tables) {
          for (const c of t.columns) {
            if (!SANDBOX_COLUMN_TYPE.test(c.type)) throw new Error(`column ${t.table}.${c.name} has an unexpected type`);
            if (c.type.startsWith("storage.")) storageTypes.add(c.type.replace(/\[\]$/, ""));
          }
        }
        for (const type of storageTypes) await runSingle(client, `create domain ${type} as text`);
        for (const t of section.tables) {
          const columns = t.columns.map((c) => `${quoteIdent(c.name)} ${c.type}`).join(", ");
          await runSingle(client, `create table storage.${quoteIdent(t.table)} (${columns})`);
          await runSingle(client, `alter table storage.${quoteIdent(t.table)} enable row level security`);
        }
        for (const stub of STORAGE_FUNCTION_STUBS) await runSingle(client, stub);
      } catch (error) {
        return { name, pass: true, detail: `not checked: the test database couldn't mirror the Storage tables (${(error as Error).message})` };
      }
      // 备份里转了的 schema(比如带上了 auth),里面缺东西就是真缺,不算沙箱本来没有
      const missingInSandbox = sandboxManagedError(dumpedSchemas);
      const missingStorageFunction = /^function storage\.[^(]+\([^)]*\) does not exist$/i;
      const notChecked: string[] = [];
      for (const p of section.policies) {
        await client.query("savepoint storage_policy");
        try {
          await runSingle(client, createPolicySql(p));
          await client.query("release savepoint storage_policy");
        } catch (error) {
          await client.query("rollback to savepoint storage_policy");
          const reason = (error as Error).message;
          if (missingInSandbox.test(reason) || missingStorageFunction.test(reason)) {
            notChecked.push(new PolicyError(p, reason).message);
            continue;
          }
          return storagePoliciesCheck({ restored: false, count, reason: new PolicyError(p, reason).message }, "drill");
        }
      }
      // 和真实恢复同一个判断:有这种规则,恢复时整套都要人手建,演练里写明,不让人到恢复时才发现
      const manual = manualOnly(section);
      const manualNote = manual.length
        ? `. A restore won't recreate them automatically, because ${describeManualOnly(manual)}; RECOVERY.md has the SQL`
        : "";
      if (notChecked.length) {
        const checked = count - notChecked.length;
        return {
          name,
          pass: true,
          detail:
            `${checked} of ${count} rule(s) rebuilt in the test database; not checked: ${notChecked.join("; ")}, ` +
            `because the test database doesn't have that Supabase object${manualNote}`,
        };
      }
      const ok = storagePoliciesCheck({ restored: true, count }, "drill");
      return { ...ok, detail: ok.detail + manualNote };
    } finally {
      await client.query("rollback").catch(() => {});
    }
  } finally {
    await client.end().catch(() => {});
  }
}

function sqlLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** RECOVERY.md 里给手动恢复的人跑的 SQL:一个事务,建完全部规则 */
export function recoveryStoragePoliciesSql(section: Included): string {
  return [
    "begin;",
    // 表达式里的反斜杠按这个设置写出来的,建的时候要按同一种读
    "set local standard_conforming_strings = on;",
    "set local datestyle = 'ISO, YMD';",
    "set local intervalstyle = 'postgres';",
    "set local timezone = 'UTC';",
    // 和自动恢复同一道检查:新项目的 Storage 表上已经有规则、或没开行级安全,就停下
    "do $guard$ begin",
    "  if exists (select 1 from pg_catalog.pg_policy p join pg_catalog.pg_class c on c.oid = p.polrelid",
    "             join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'storage') then",
    "    raise exception 'the Storage tables already have access rules; compare them with the ones below before adding these';",
    "  end if;",
    "  if exists (select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace",
    `             where n.nspname = 'storage' and c.relname in (${guardedTables(section).map(sqlLiteral).join(", ")}) and not c.relrowsecurity) then`,
    "    raise exception 'row level security is off on a Storage table, so these rules would not apply; turn it on first';",
    "  end if;",
    "end $guard$;",
    ...section.policies.map((p) => `${createPolicySql(p)};`),
    "commit;",
  ].join("\n");
}
