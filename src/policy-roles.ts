import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";
import { quotedName } from "./auth-backup.js";
import type { Manifest } from "./manifest.js";
import { resolvePgRestoreBin } from "./pgbin.js";
import { pgRestoreOutput, quoteIdent } from "./restore-engine.js";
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
 * 真实恢复不替用户建角色(建出来的角色没有源库上的成员,规则管住的人就不一样了):写任何东西之前查目标上有没有、
 * 归档里的规则是不是真用到(记录可能多出转储之后才加的),缺了就停,报错给出建角色的语句;RECOVERY.md 在恢复步骤前
 * 列出要先建的角色。Storage 规则点名的角色恢复时不查:建 Storage 规则失败照旧单独报告,手册里写明要先建。
 * 没有记录的旧快照不建也不查,和之前一样。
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

/** pg_dump 写出的标识符:quote_ident 的结果,要么带双引号(里面的双引号写两遍),要么是不带引号的小写名字 */
const IDENT = String.raw`(?:"(?:[^"]|"")*"|[a-z_\u0080-\uffff][a-z0-9_$\u0080-\uffff]*)`;
/**
 * pg_dump 写 CREATE POLICY 的固定顺序(pg_dump.c dumpPolicy):名字 ON 表 [AS RESTRICTIVE] [FOR 命令] [TO 角色, …],
 * 之后才是 USING / WITH CHECK。TO 省略 = PUBLIC
 */
const POLICY_HEAD = new RegExp(
  String.raw`^CREATE POLICY ${IDENT} ON ${IDENT}\.${IDENT}(?: AS RESTRICTIVE)?(?: FOR [A-Z]+)?(?: TO (${IDENT}(?:, ${IDENT})*))?(?: USING \(| WITH CHECK \(|;)`
);

/**
 * pg_restore 只放 POLICY 条目时写出的脚本里,各条 CREATE POLICY 点名的角色。每个条目前有 `-- Name: …; Type: POLICY;`
 * 的注释头,语句从注释头后第一行开始:只认这一行,规则条件里多行字符串中的文字不会被当成语句。
 * 读不全(脚本不是 UTF-8、条目头后面不是认得出的 CREATE POLICY、条目数对不上)返回 null
 */
export function policyRolesInSql(sql: string, expectedEntries?: number): Set<string> | null {
  // 归档按源库编码写出;只有 UTF-8 才能按字节原样比对名字(Supabase 都是 UTF-8)
  const encoding = /^SET client_encoding = '([^']*)';$/m.exec(sql)?.[1];
  if (encoding !== undefined && encoding.toUpperCase() !== "UTF8") return null;
  const roles = new Set<string>();
  let entries = 0;
  let awaitingStatement = false;
  for (const line of sql.split("\n")) {
    if (/^-- Name: .*; Type: POLICY; /.test(line)) {
      if (awaitingStatement) return null;
      awaitingStatement = true;
      entries++;
      continue;
    }
    if (!awaitingStatement || line === "--" || line === "") continue;
    awaitingStatement = false;
    const head = POLICY_HEAD.exec(line);
    if (!head) return null;
    for (const [name] of (head[1] ?? "").matchAll(new RegExp(IDENT, "g"))) {
      roles.add(name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name);
    }
  }
  if (awaitingStatement || (expectedEntries !== undefined && entries !== expectedEntries)) return null;
  return roles;
}

/**
 * 归档里的访问规则真正点名的角色。备份记的名字是转储前后两次读数的并集(rolesSeenThroughout),可能多出转储之后
 * 才加的规则用到的角色:真实恢复只为归档里确实用到的拦。读不全时返回 null,调用方照记录的名字处理
 */
export async function rolesUsedInArchive(dumpPath: string, workdir: string): Promise<Set<string> | null> {
  const bin = resolvePgRestoreBin();
  const listing = await pgRestoreOutput(bin, ["--list", dumpPath]);
  if (listing.code !== 0) return null;
  const policies = listing.stdout.split("\n").filter((line) => /^\d+; \d+ \d+ POLICY /.test(line));
  if (!policies.length) return new Set();
  const listFile = join(workdir, "policies.list");
  await writeFile(listFile, `${policies.join("\n")}\n`);
  const script = await pgRestoreOutput(bin, ["-L", listFile, "-f", "-", dumpPath]);
  return script.code === 0 ? policyRolesInSql(script.stdout, policies.length) : null;
}

/**
 * 目标上缺、归档里又确实用到的角色(真实恢复和 dry-run 共用)。只有记录、读不了归档时照记录的名字算
 */
export async function missingRolesForArchive(
  client: Client, recorded: string[] | undefined, archive: { dumpPath: string; workdir: string } | null
): Promise<string[]> {
  const missing = await missingRoles(client, recorded);
  if (!missing.length || !archive) return missing;
  const used = await rolesUsedInArchive(archive.dumpPath, archive.workdir);
  return used ? missing.filter((role) => used.has(role)) : missing;
}

/** 只给名字里没有控制字符和换行类字符的出建角色语句(和 quotedName 转义的同一批):贴进 SQL 编辑器会被拆开 */
const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/;

/** 真实恢复前目标上缺角色时的报错:列出缺的,给出能直接贴进 SQL 编辑器的建角色语句 */
export function missingRolesMessage(missing: string[]): string {
  const sql = missing.filter((role) => PRINTABLE.test(role)).map((role) => `create role ${quoteIdent(role)} nologin;`);
  return (
    `the access rules in this backup name role(s) the target doesn't have: ${missing.map(quotedName).join(", ")}. ` +
    `Create them on the target first${sql.length ? ` (SQL Editor: ${sql.join(" ")})` : ""}, ` +
    "and give them the same members as on the source so the rules apply to the same people. Then run the restore again"
  );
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
