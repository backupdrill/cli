import type { Client } from "pg";
import type { RolesSection } from "./manifest.js";
import { quoteIdent } from "./restore-engine.js";
import { connectPg } from "./supabase-ca.js";

/**
 * 访问规则(RLS 策略)点名的自建角色(2026-12-12,真实用户的首演):`CREATE POLICY … TO app_staff` 要这个角色在场
 * 才建得出来。角色属于整个实例,pg_dump --schema 的转储里从来没有 CREATE ROLE,所以恢复进新项目时这些规则一条
 * 也建不出来(真实恢复是单事务,整个回滚),演练也如实失败。
 *
 * 做法:备份时记下这些角色和牵涉它们的成员关系(manifest database.roles),恢复前在目标上把没有的建成 NOLOGIN
 * 角色、照原样补回成员关系,规则就能原样建出来,也照原样约束到同样的人。只建角色不补成员关系不行:源库上
 * authenticated 属于 app_staff 时,TO app_staff 的限制性规则也管着 authenticated,少了这层关系恢复出来就放宽了。
 * 密码、登录权限、这些角色在表上的权限都不在备份里,要人手补(恢复报告和 RECOVERY.md 说明)。
 * 演练和真实恢复走同一段,两边结论一致;没有记录的旧快照不建,和之前一样失败。
 *
 * 不记的:pg_ 开头(PostgreSQL 保留)、Data API 角色和别的平台角色(新项目自带)。成员关系的另一端只认
 * 记下的角色和 Data API 的几个角色(新项目自带),别的角色不在目标上。
 */
const API_ROLES = ["anon", "authenticated", "service_role", "authenticator"];
/** 新项目自带、不用我们建的别的平台角色(pg_、supabase_、pgsodium_ 开头的另按前缀排除) */
const PLATFORM_ROLES = ["postgres", "dashboard_user", "pgbouncer"];

const CAPTURE_SQL = `
  with named as (
    select distinct r.oid, r.rolname, r.rolinherit
      from pg_catalog.pg_policy p
      join pg_catalog.pg_class c on c.oid = p.polrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      cross join lateral pg_catalog.unnest(p.polroles) as pr(oid)
      join pg_catalog.pg_roles r on r.oid = pr.oid
     where (n.nspname = any($1::text[]) or n.nspname = 'storage')
       and r.rolname !~ '^(pg_|supabase_|pgsodium_)' and r.rolname <> all($3::text[])
  )
  select
    (select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object('name', rolname, 'inherit', rolinherit) order by rolname), '[]')
       from named) as roles,
    (select coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
              'role', g.rolname, 'member', u.rolname, 'admin', m.admin_option,
              'inherit', (pg_catalog.to_jsonb(m) ->> 'inherit_option')::boolean,
              'set', (pg_catalog.to_jsonb(m) ->> 'set_option')::boolean)
            order by g.rolname, u.rolname), '[]')
       from pg_catalog.pg_auth_members m
       join pg_catalog.pg_roles g on g.oid = m.roleid
       join pg_catalog.pg_roles u on u.oid = m.member
      where (m.roleid in (select oid from named) or m.member in (select oid from named))
        and (g.oid in (select oid from named) or g.rolname = any($2::text[]))
        and (u.oid in (select oid from named) or u.rolname = any($2::text[]))) as memberships`;

/** 读源库:备份范围(和 storage)里的访问规则点名的自建角色,和牵涉它们的成员关系 */
export async function captureRoles(client: Client, schemas: string[]): Promise<RolesSection> {
  const { rows } = await client.query<{ roles: RolesSection["roles"]; memberships: Array<RolesSection["memberships"][number] & { inherit: boolean | null; set: boolean | null }> }>(
    CAPTURE_SQL,
    [schemas, API_ROLES, [...API_ROLES, ...PLATFORM_ROLES]]
  );
  // 两列都由 coalesce 兜成数组,一行必有;这里再兜一次,只为别的查询桩换来的空行不炸
  const memberships = (rows[0]?.memberships ?? []).map(({ inherit, set, ...rest }) => ({
    ...rest,
    ...(inherit === null ? {} : { inherit }),
    ...(set === null ? {} : { set }),
  }));
  return { roles: rows[0]?.roles ?? [], memberships };
}

export async function readRoles(databaseUrl: string, schemas: string[]): Promise<RolesSection> {
  const client = await connectPg(databaseUrl);
  try {
    return await captureRoles(client, schemas);
  } finally {
    await client.end();
  }
}

/**
 * 转储前后各读一次,完全一样才记:角色和成员关系不在转储的快照里,中途变过就说不清 dump 里的规则对应的是哪一版。
 * 变过就不记(恢复端不建,点名它们的规则照旧失败,下一次备份再记),不猜哪一版
 */
export function rolesHeldThroughout(before: RolesSection, after: RolesSection): RolesSection | undefined {
  if (!before.roles.length && !after.roles.length) return undefined;
  return JSON.stringify(before) === JSON.stringify(after) ? after : undefined;
}

/** 这次恢复新建的角色,和给它们补上的成员关系;恢复没提交时 dropCreatedRoles 据此撤掉 */
export interface CreatedRoles {
  roles: Array<{ name: string; oid: number }>;
  /** 补上的成员关系 "role member";没补上的(另一端目标上没有)在 skipped 里 */
  granted: string[];
  skipped: string[];
}

const membershipKey = (role: string, member: string) => `${role}\u0000${member}`;

/**
 * 目标上没有的记录角色建成 NOLOGIN(源库 NOINHERIT 的照样),再补牵涉新建角色的成员关系,一个事务里做完。
 * 目标上本来就有的角色不动(它是谁的、属于谁,以目标为准),它们之间的成员关系也不动
 */
export async function createRecordedRoles(connString: string, section: RolesSection | undefined): Promise<CreatedRoles> {
  const none: CreatedRoles = { roles: [], granted: [], skipped: [] };
  if (!section?.roles.length) return none;
  const client = await connectPg(connString);
  try {
    await client.query("begin");
    const names = section.roles.map((r) => r.name);
    const existing = await client.query<{ rolname: string }>(
      "select rolname from pg_catalog.pg_roles where rolname = any($1::text[])",
      [names]
    );
    const present = new Set(existing.rows.map((row) => row.rolname));
    const toCreate = section.roles.filter((r) => !present.has(r.name));
    for (const role of toCreate) {
      await client.query(`create role ${quoteIdent(role.name)} nologin${role.inherit ? "" : " noinherit"}`);
    }
    const created = new Set(toCreate.map((r) => r.name));
    const version = await client.query<{ v: string }>("select current_setting('server_version_num') as v");
    const perGrantOptions = Number(version.rows[0].v) >= 160000;
    const all = await client.query<{ rolname: string; oid: number }>(
      "select rolname, oid::int8 as oid from pg_catalog.pg_roles where rolname = any($1::text[])",
      [[...names, ...API_ROLES]]
    );
    const oids = new Map(all.rows.map((row) => [row.rolname, Number(row.oid)]));
    const granted: string[] = [];
    const skipped: string[] = [];
    for (const m of section.memberships) {
      if (!created.has(m.role) && !created.has(m.member)) continue;
      if (!oids.has(m.role) || !oids.has(m.member)) {
        skipped.push(`${m.member} in ${m.role}`);
        continue;
      }
      const options = [
        ...(m.admin ? ["admin true"] : []),
        ...(perGrantOptions && m.inherit !== undefined ? [`inherit ${m.inherit}`] : []),
        ...(perGrantOptions && m.set !== undefined ? [`set ${m.set}`] : []),
      ];
      await client.query(
        `grant ${quoteIdent(m.role)} to ${quoteIdent(m.member)}${options.length ? ` with ${options.join(", ")}` : ""}`
      );
      granted.push(membershipKey(m.role, m.member));
    }
    await client.query("commit");
    return { roles: toCreate.map((r) => ({ name: r.name, oid: oids.get(r.name)! })), granted, skipped };
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 恢复没提交:撤掉这次建的角色,目标回到恢复前的样子。只撤还是同一个(oid 没变)、成员关系也只有我们补的那些的;
 * 期间别人动过的留着并说明。还有规则用着的角色 DROP ROLE 会被拒,同样留着。返回没撤掉的说明(不抛,不盖住恢复本身的错误)
 */
export async function dropCreatedRoles(connString: string, created: CreatedRoles): Promise<string | null> {
  if (!created.roles.length) return null;
  const left: string[] = [];
  let client: Client | undefined;
  try {
    client = await connectPg(connString);
    const ours = new Set(created.granted);
    for (const role of created.roles) {
      try {
        await client.query("begin");
        const now = await client.query<{ oid: string; me: string }>(
          "select oid::int8 as oid, current_user as me from pg_catalog.pg_roles where rolname = $1",
          [role.name]
        );
        if (!now.rows.length) {
          await client.query("rollback");
          continue;
        }
        if (Number(now.rows[0].oid) !== role.oid) throw new Error("it was replaced by another role of the same name");
        const links = await client.query<{ role: string; member: string }>(
          `select g.rolname as role, u.rolname as member from pg_catalog.pg_auth_members m
             join pg_catalog.pg_roles g on g.oid = m.roleid join pg_catalog.pg_roles u on u.oid = m.member
            where m.roleid = $1::oid or m.member = $1::oid`,
          [role.oid]
        );
        // 建角色的用户自己会被自动授予新角色(PG16 起非超级用户的 CREATEROLE 创建者拿到 ADMIN):不算别人加的
        const me = now.rows[0].me;
        const foreign = links.rows.filter(
          (l) => !ours.has(membershipKey(l.role, l.member)) && !(l.role === role.name && l.member === me)
        );
        if (foreign.length) {
          throw new Error(`its memberships changed meanwhile (${foreign.map((l) => `${l.member} in ${l.role}`).join(", ")})`);
        }
        await client.query(`drop role ${quoteIdent(role.name)}`);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback").catch(() => {});
        left.push(`${role.name} (${(error as Error).message})`);
      }
    }
  } catch (error) {
    left.push(...created.roles.map((r) => r.name), `(${(error as Error).message})`);
  } finally {
    await client?.end().catch(() => {});
  }
  return left.length ? `role(s) created for the restore are still on the target: ${left.join("; ")}` : null;
}

/** 恢复/演练报告里的一句:建了哪些角色、补了几条成员关系、还要人手做什么 */
export function createdRolesNote(created: CreatedRoles): string {
  const names = created.roles.map((r) => r.name);
  return (
    `created ${names.length} role(s) that the access rules name: ${names.join(", ")}` +
    (created.granted.length ? `, with ${created.granted.length} membership(s) as on the source` : "") +
    (created.skipped.length ? `; not added because the other role isn't here: ${created.skipped.join(", ")}` : "") +
    ". They can't log in and have no password; grant them their table privileges by hand as on the source"
  );
}
