import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePolicyRoles } from "./dump-sql.js";
import type { Manifest } from "./manifest.js";
import { pgRestoreOutput, quoteIdent } from "./restore-engine.js";
import { connectPg } from "./supabase-ca.js";

/**
 * 访问规则(RLS 策略)里点名的自建角色(2026-12-12,真实用户的首演):`CREATE POLICY … TO app_staff` 要这个角色
 * 在场才建得出来。角色属于整个实例,pg_dump --schema 的转储里从来没有 CREATE ROLE,所以恢复进新项目时这些规则
 * 一条也建不出来(真实恢复是单事务,整个回滚),演练也如实失败。
 *
 * 做法:恢复前照归档里的规则读出角色名,目标上没有的建成空角色(NOLOGIN,没有密码、成员和权限)。规则因此能原样
 * 建出来;谁属于这些角色、它们有哪些权限,和其他自建角色的授权一样不在备份里,要人手补(恢复报告和 RECOVERY.md 说明)。
 * 演练和真实恢复走同一段,两边结论一致。
 *
 * 不建的:pg_ 开头(PostgreSQL 保留,建不了)、supabase_ 开头(平台角色,新项目自带;沙箱里照旧按托管对象跳过)。
 */
const NOT_OURS_TO_CREATE = /^(?:pg_|supabase_)/;

export function rolesToCreate(names: Iterable<string>): string[] {
  return [...new Set(names)].filter((name) => name !== "public" && !NOT_OURS_TO_CREATE.test(name)).sort();
}

/** 归档里所有访问规则点名的角色(不含 PUBLIC);认不出的规则条数如实带回 */
export async function rolesNamedByPolicies(
  bin: string,
  dumpPath: string,
  opts: { limit?: number } = {}
): Promise<{ roles: string[]; unreadable: number }> {
  const listing = await pgRestoreOutput(bin, ["--list", dumpPath], opts);
  if (listing.code !== 0) throw new Error(`pg_restore --list exited with code ${listing.code}`);
  const entries = listing.stdout.split("\n").filter((line) => /^\d+; \d+ \d+ POLICY /.test(line));
  if (!entries.length) return { roles: [], unreadable: 0 };
  const dir = await mkdtemp(join(tmpdir(), "backupdrill-policies-"));
  try {
    const list = join(dir, "policies.list");
    await writeFile(list, entries.join("\n") + "\n");
    const sql = await pgRestoreOutput(bin, ["-f", "-", `--use-list=${list}`, dumpPath], opts);
    if (sql.code !== 0) throw new Error(`pg_restore exited with code ${sql.code} while reading the access rules`);
    const parsed = parsePolicyRoles(sql.stdout);
    return { roles: parsed.roles, unreadable: Math.max(parsed.unreadable, entries.length - parsed.policies) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** 这次恢复要先有的角色:归档里的规则点名的,加上 manifest 另记的 Storage 访问规则点名的(恢复完照它们建规则) */
export async function rolesForRestore(
  bin: string,
  dumpPath: string,
  manifest: Pick<Manifest, "storagePolicies">,
  opts: { limit?: number } = {}
): Promise<{ roles: string[]; unreadable: number }> {
  // 读不了归档(坏了、版本不对)不在这里报:接下来的恢复会读同一份归档,给出它自己的原始错误
  const named = await rolesNamedByPolicies(bin, dumpPath, opts).catch(() => ({ roles: [] as string[], unreadable: 0 }));
  const storage = manifest.storagePolicies?.status === "included" ? manifest.storagePolicies.policies.flatMap((p) => p.roles) : [];
  return { roles: rolesToCreate([...named.roles, ...storage]), unreadable: named.unreadable };
}

/** 目标上没有的建成空角色(NOLOGIN),一个事务里建完;返回这次新建的,恢复没提交时由 dropCreatedRoles 撤掉 */
export async function createMissingRoles(connString: string, roles: string[]): Promise<string[]> {
  if (!roles.length) return [];
  const client = await connectPg(connString);
  try {
    await client.query("begin");
    const existing = await client.query<{ rolname: string }>(
      "select rolname from pg_catalog.pg_roles where rolname = any($1::text[])",
      [roles]
    );
    const present = new Set(existing.rows.map((row) => row.rolname));
    const created = roles.filter((role) => !present.has(role));
    for (const role of created) await client.query(`create role ${quoteIdent(role)} nologin`);
    await client.query("commit");
    return created;
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/** 恢复没提交:把这次新建的空角色撤掉,目标回到恢复前的样子。撤不掉的返回说明(不抛,不能盖住恢复本身的错误) */
export async function dropCreatedRoles(connString: string, roles: string[]): Promise<string | null> {
  if (!roles.length) return null;
  try {
    const client = await connectPg(connString);
    try {
      for (const role of roles) await client.query(`drop role if exists ${quoteIdent(role)}`);
    } finally {
      await client.end().catch(() => {});
    }
    return null;
  } catch (error) {
    return `the empty role(s) ${roles.join(", ")} created for the restore are still on the target (${(error as Error).message})`;
  }
}

/** 恢复报告里的一句:建了哪些角色、还要人手做什么 */
export function createdRolesNote(roles: string[]): string {
  return (
    `created ${roles.length} empty role(s) that the access rules name: ${roles.join(", ")}. ` +
    "They have no login, password, members or privileges; add those by hand as on the source"
  );
}

/**
 * 同一套"没有就建空角色"写成一条 SQL,给在一个事务里执行整段脚本的路径用(增量回放):事务回滚时角色一起撤掉。
 * 名字只经字面量进 SQL;DO 块的 $ 标记带随机串,名字里的文本收不了它
 */
export function createRolesSql(roles: string[]): string {
  const tag = `$bd${randomBytes(8).toString("hex")}$`;
  const literal = (text: string) => `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  return (
    `DO ${tag} DECLARE r pg_catalog.text; BEGIN ` +
    `FOREACH r IN ARRAY ARRAY[${roles.map(literal).join(", ")}]::pg_catalog.text[] LOOP ` +
    `IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) r) THEN ` +
    `EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN', r); END IF; END LOOP; END ${tag};`
  );
}
