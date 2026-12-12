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
 * 真实恢复这次不动:目标上缺这些角色时照旧失败并整个回滚(恢复前的检查和手册说明另做)。
 * 没有记录的旧快照不建,和之前一样失败。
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

/** 演练沙箱里要建的:数据库规则点名的,加上 Storage 规则点名的(沙箱是一次性的,两种规则都要建出来接受检查) */
export function rolesForSandbox(manifest: Pick<Manifest, "database" | "storagePolicies">): string[] {
  return [...new Set([...(manifest.database.roles ?? []), ...storagePolicyRoles(manifest)])].sort();
}

/** 演练沙箱里把记录的角色建成 NOLOGIN(没有的才建),返回这次建的。绝不对真实目标调用 */
export async function createRolesInSandbox(connString: string, roles: string[] | undefined): Promise<string[]> {
  if (!roles?.length) return [];
  const client = await connectPg(connString);
  try {
    const { rows } = await client.query<{ rolname: string }>(
      "select rolname from pg_catalog.pg_roles where rolname = any($1::text[])",
      [roles]
    );
    const present = new Set(rows.map((row) => row.rolname));
    const missing = roles.filter((role) => !present.has(role));
    for (const role of missing) await client.query(`create role ${quoteIdent(role)} nologin`);
    return missing;
  } finally {
    await client.end().catch(() => {});
  }
}

/** 演练报告里的一句。数据库规则的角色是恢复数据库的前提;只有 Storage 规则用到的,重建那些规则时才要 */
export function sandboxRolesNote(created: string[], databaseRoles: string[]): string {
  const forDatabase = created.filter((role) => databaseRoles.includes(role));
  const forStorage = created.filter((role) => !databaseRoles.includes(role));
  const list = (roles: string[]) => roles.map(quotedName).join(", ");
  const parts = [
    `the access rules name ${created.length} role(s) made on the source, and the drill created them to rebuild the rules.`,
    forDatabase.length
      ? `A restore into a new project needs ${list(forDatabase)} created there first, with the same members as on the source.`
      : "",
    forStorage.length ? `${list(forStorage)} ${forStorage.length === 1 ? "is" : "are"} needed only to recreate the Storage access rules.` : "",
  ];
  return parts.filter(Boolean).join(" ");
}
