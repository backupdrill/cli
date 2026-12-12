import type { Client } from "pg";
import { quotedName } from "./auth-backup.js";
import type { Manifest } from "./manifest.js";
import { quoteIdent } from "./restore-engine.js";
import { connectPg } from "./supabase-ca.js";

/**
 * 访问规则(RLS 策略)点名的自建角色(2026-12-12,真实用户的首演):`CREATE POLICY … TO app_staff` 要这个角色在场
 * 才建得出来。角色属于整个实例,pg_dump --schema 的转储里从来没有 CREATE ROLE,所以这些规则在沙箱里建不出来,
 * 演练失败。
 *
 * 做法:备份时记下这些角色的名字(manifest database.roles),演练沙箱里先把它们建成 NOLOGIN 角色,规则才能建出来
 * 接受检查;报告里写明恢复进新项目前要先建好它们。沙箱是一次性的,多建一个没用到的角色没有影响。
 * Storage 规则点名的角色在数据库恢复完、建 Storage 规则之前才建:提前建会让没记 database.roles 的旧快照里、
 * 两边共用一个角色的数据库规则也建得出来,演练比真实恢复宽松。
 * 真实恢复不替用户建角色(建出来的角色没有源库上的成员,规则管住的人就不一样了),也不在恢复前硬拦(角色可能
 * 由要装的扩展建出来,记录也可能多出转储里没用到的):dry-run 提示目标上缺哪些、给出建角色的语句;真的因为缺角色
 * 失败时(单事务整个回滚),报错里同样给出语句。RECOVERY.md 在恢复步骤前列出要先建的角色。
 * 没有记录的旧快照演练不建,和之前一样失败。
 *
 * 不记的:pg_ 开头(PostgreSQL 保留,建不了)、Data API 角色和别的平台角色(新项目自带)。其余照记,包括 supabase_、
 * pgsodium_ 开头的:用户也可能这样起名,沙箱里已有的平台角色反正不会重建(只建缺的)。
 */
const PLATFORM_ROLES = [
  "postgres", "anon", "authenticated", "service_role", "authenticator", "dashboard_user", "pgbouncer",
  "supabase_admin", "supabase_auth_admin", "supabase_storage_admin", "supabase_functions_admin", "supabase_realtime_admin",
  "supabase_replication_admin", "supabase_read_only_user", "supabase_etl_admin", "pgsodium_keyholder", "pgsodium_keyiduser", "pgsodium_keymaker",
];

const NAMED_ROLES_SQL = `
  select coalesce(pg_catalog.json_agg(distinct r.rolname order by r.rolname), '[]') as roles
    from pg_catalog.pg_policy p
    join pg_catalog.pg_class c on c.oid = p.polrelid
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    cross join lateral pg_catalog.unnest(p.polroles) as pr(oid)
    join pg_catalog.pg_roles r on r.oid = pr.oid
   where n.nspname = any($1::text[])
     and r.rolname !~ '^pg_' and r.rolname <> all($2::text[])`;

/**
 * 读源库:备份范围里的访问规则点名的自建角色。可以在调用方开好的事务(导入的快照)里读。
 * Storage 的访问规则另记在 manifest storagePolicies 里(带角色名,见 storagePolicyRoles)
 */
export async function captureRoleNames(client: Client, schemas: string[]): Promise<string[]> {
  const { rows } = await client.query<{ roles: string[] }>(NAMED_ROLES_SQL, [schemas, PLATFORM_ROLES]);
  // 一行必有(coalesce 兜成数组);这里再兜一次,只为别的查询桩换来的空行不炸
  return Array.isArray(rows[0]?.roles) ? rows[0].roles : [];
}

export async function readRoleNames(databaseUrl: string, schemas: string[]): Promise<string[]> {
  const client = await connectPg(databaseUrl);
  try {
    return await captureRoleNames(client, schemas);
  } finally {
    await client.end();
  }
}

/**
 * 把几次读数并起来。普通路径并转储前后两次:转储的快照可能还带着期间删掉的规则,要的角色只多不少;
 * dump 来自调用方快照时只传快照里那一次。一个都没有就不写这个字段,manifest 与之前逐字节一致
 */
export function rolesSeenThroughout(...reads: string[][]): string[] | undefined {
  const all = [...new Set(reads.flat())].sort();
  return all.length ? all : undefined;
}

const ours = (name: string) => name !== "public" && !name.startsWith("pg_") && !PLATFORM_ROLES.includes(name);

/** manifest 另记的 Storage 访问规则点名的自建角色 */
export function storagePolicyRoles(manifest: Pick<Manifest, "storagePolicies">): string[] {
  const section = manifest.storagePolicies;
  if (section?.status !== "included") return [];
  return [...new Set(section.policies.flatMap((p) => p.roles).filter(ours))].sort();
}

/** 这些角色里目标上没有的 */
export async function missingRoles(client: Client, roles: string[] | undefined): Promise<string[]> {
  if (!roles?.length) return [];
  const { rows } = await client.query<{ rolname: string }>(
    "select rolname from pg_catalog.pg_roles where rolname = any($1::text[])",
    [roles]
  );
  const present = new Set(rows.map((row) => row.rolname));
  return roles.filter((role) => !present.has(role));
}

/** 只给名字里没有控制字符和换行类字符的出建角色语句(和 quotedName 转义的同一批):贴进 SQL 编辑器会被拆开 */
const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/;

/** 能直接贴进 SQL 编辑器的建角色语句;名字带控制字符的不给 */
export function createRolesSql(roles: string[]): string {
  return roles.filter((role) => PRINTABLE.test(role)).map((role) => `create role ${quoteIdent(role)} nologin;`).join(" ");
}

/** 演练沙箱里把记录的角色建成 NOLOGIN(没有的才建),返回这次建的。绝不对真实目标调用 */
export async function createRolesInSandbox(connString: string, roles: string[] | undefined): Promise<string[]> {
  if (!roles?.length) return [];
  const client = await connectPg(connString);
  try {
    const missing = await missingRoles(client, roles);
    for (const role of missing) await client.query(`create role ${quoteIdent(role)} nologin`);
    return missing;
  } finally {
    await client.end().catch(() => {});
  }
}

/** 演练报告里的一句:数据库规则点名的角色,恢复数据库前要在目标上建好 */
export function sandboxRolesNote(created: string[]): string {
  return (
    `the access rules name ${created.length} role(s) made on the source: ${created.map(quotedName).join(", ")}. ` +
    "The drill created them to rebuild the rules. A restore into a new project needs them created there first, with the same members as on the source"
  );
}

/** Storage 规则另外点名的角色:只在重建 Storage 规则时需要 */
export function sandboxStorageRolesNote(created: string[]): string {
  return (
    `the Storage access rules name ${created.length} role(s) made on the source: ${created.map(quotedName).join(", ")}. ` +
    "The drill created them to rebuild those rules. Recreating the rules on a new project needs them created there first, with the same members as on the source"
  );
}

/**
 * dry-run 的提示:记录的角色里目标上缺的(备份期间新加的规则可能多出一个转储里没用到的)。
 * Storage 规则另外点名的,缺了是数据库恢复完之后建 Storage 规则那一步失败
 */
export function missingRolesWarning(missing: string[], rules: "database" | "storage" = "database"): string {
  const sql = createRolesSql(missing);
  return (
    `roles: the ${rules === "storage" ? "Storage " : ""}access rules in this snapshot name role(s) the target doesn't have: ` +
    `${missing.map(quotedName).join(", ")}. ` +
    `Create them first${sql ? ` (SQL Editor: ${sql})` : ""}, with the same members as on the source, ` +
    (rules === "storage"
      ? "or those rules fail after the database is restored"
      : "or the restore stops at the first rule that needs one and rolls back")
  );
}

/**
 * 恢复失败在 `role "…" does not exist` 上时接在报错后面的话。failures 每项以服务端主错误开头,后面可能接着
 * DETAIL/HINT 和语句(firstRestoreError、firstPsqlError 拼成一行):先截掉这些,剩下的才是主错误。
 * 平台角色不给语句:新项目本该自带,自己建一个替身不对
 */
export function missingRoleAdvice(failures: string[]): string {
  let ambiguous = false;
  const names = [...new Set(failures.flatMap((failure) => {
    const primary = failure.split(/ (?:DETAIL|HINT): | \(statement: /)[0];
    const match = /^role "(.*)" does not exist$/.exec(primary);
    if (!match || !ours(match[1])) return [];
    // 名字本身也可能带这些分隔文字:语句之前出现不止一次 `" does not exist`,就说不准名字到哪为止
    if ((failure.split(" (statement: ")[0].match(/" does not exist/g) ?? []).length > 1) ambiguous = true;
    return [match[1]];
  }))];
  if (!names.length) return "";
  // 说不准名字的时候只点名不给语句,免得建出一个不相干的角色
  const sql = ambiguous ? "" : createRolesSql(names);
  return (
    ` The access rules in this snapshot name ${names.map(quotedName).join(", ")}, which the target doesn't have; ` +
    "a database dump doesn't include roles. " +
    `Create ${names.length === 1 ? "it" : "them"} on the target${sql ? ` (SQL Editor: ${sql})` : ""}, with the same members as on the source, ` +
    "then run restore again."
  );
}
