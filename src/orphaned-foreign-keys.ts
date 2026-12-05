// 源库自带的孤儿行:子表里有行指向父表里已经不存在的行,而外键在源库里又标着"已校验"
// (典型来源:在 session_replication_role = replica 下删父表的行,外键触发器不触发)。
// pg_dump 原样带走这些行,恢复时重建外键就会以 23503 失败。
//
// 演练和真实恢复对它的处理一致:先照原样加外键;失败原因是 23503 时,改成 NOT VALID 再加一次,
// 并数出孤儿行。NOT VALID 的外键照样约束之后写入的行,只是不回头检查已有的行——恢复出的库
// 与源库的实际状态一致,数据一行不丢。真实恢复和演练因此都成功,报告里列出这些外键。我们管的是
// 备份完整、能完整恢复,不让用户去改自己的数据(创始人决策 2026-10-31,起因是 2026-10-30 一个 Team 项目的演练)。
//
// 只处理两端的数据都完整地在本次快照里的外键(两张表都由 dump 建、都有 TABLE DATA):孤儿行这时只能来自源库。
// 指向备份之外(如 auth.users)或扩展自带的表(数据不在 dump 里或只有一部分,恢复后是目标上扩展装出来的那份)
// 的外键照旧严格校验,另有预检(external-refs.ts)和沙箱托管豁免。分区表两端的外键也不处理:分区父表上
// PostgreSQL 不允许加 NOT VALID 外键;被引用的是分区表时,数据挂在各分区上,这里不去追。
import type { Client } from "pg";
import { formatQualified, type ForeignKeyDef, type QualifiedName } from "./dump-sql.js";
import { quoteIdent } from "./restore-engine.js";

export interface OrphanedForeignKey {
  constraint: string;
  /** schema.name */
  table: string;
  referencedTable: string;
  /** 外键列和被引用列,逐列对应:报告/邮件据此给出定位这些行的查询 */
  columns: string[];
  referencedColumns: string[];
  /** MATCH FULL:引用列部分为空的行也算违反(定位查询要按这个口径写) */
  matchFull: boolean;
  /** 违反约束的行数;数不出来(比如列类型没有可用的 = 运算符)时为 null */
  orphanRows: number | null;
}

/**
 * 归档目录里由 dump 自己建、又带着数据的表的建表条目:`<id>; 1259 <oid> TABLE …` 和
 * `<id>; 0 <oid> TABLE DATA …` 的 oid 相同。只看 TABLE DATA 不够:扩展的配置表(pg_extension_config_dump)
 * 由 CREATE EXTENSION 建、没有 TABLE 条目,数据条目里只有过了扩展过滤条件的行(交叉审查复现)。
 * 按 oid 配对,不按名字:目录里的名字和属主都不加引号、可以带空格,拆不准(交叉审查复现)。
 * 确切的表名由调用方让 pg_restore 把这些条目写成 SQL 再读(parseCreatedTables)。
 */
export function fullyDumpedTableEntries(listing: string): string[] {
  const lines = listing.split("\n");
  const withData = new Set<string>();
  for (const line of lines) {
    const match = /^\d+; 0 (\d+) TABLE DATA /.exec(line);
    if (match) withData.add(match[1]);
  }
  return lines.filter((line) => {
    const match = /^\d+; \d+ (\d+) TABLE (?!DATA )/.exec(line);
    return match !== null && withData.has(match[1]);
  });
}

export function tableKey(table: QualifiedName): string {
  return `${table.schema}\u0000${table.name}`;
}

/**
 * 能交给 addForeignKeys 处理的外键:两端的行都完整地在快照里(fullyDumped,tableKey)、会校验已有行、
 * 不在分区父表上。指向分区表的外键也照旧严格:分区表自己没有 TABLE DATA,数据在各个分区上。
 */
export function isDeferrableForeignKey(fk: ForeignKeyDef, fullyDumped: Set<string>): boolean {
  return (
    fk.validatesRows &&
    !fk.onPartitionedTable &&
    fullyDumped.has(tableKey(fk.table)) &&
    fullyDumped.has(tableKey(fk.references))
  );
}

/** 同一条语句改成 NOT VALID:选项(ON DELETE、DEFERRABLE…)之后、分号之前。 */
export function notValidStatement(statement: string): string {
  return statement.replace(/;\s*$/, " NOT VALID;");
}

/**
 * 外键自己比较时用的运算符(pg_constraint.conpfeqop,逐列 PK = FK)和被引用表是不是分区表。
 * 从刚建好的约束上读:裸 = 的语义可能不同(citext 列上外键按不区分大小写比),继承子表也不该算进来。
 */
export interface ComparisonPlan {
  operators: Array<{ schema: string; name: string; left: string; right: string }>;
  referencedPartitioned: boolean;
}

export const COMPARISON_PLAN_SQL = `
  select n.nspname as schema, o.oprname as name,
         format_type(o.oprleft, null) as left, format_type(o.oprright, null) as right,
         (select relkind = 'p' from pg_class where oid = c.confrelid) as referenced_partitioned
    from pg_constraint c
    cross join lateral unnest(c.conpfeqop) with ordinality as u(op, i)
    join pg_operator o on o.oid = u.op
    join pg_namespace n on n.oid = o.oprnamespace
   where c.conname = $1 and c.conrelid = $2::regclass
   order by u.i`;

/**
 * 数违反外键的行,与 PostgreSQL 校验外键(RI_Initial_Check)同一个口径:引用方 ONLY(外键不管继承子表),
 * 被引用方普通表 ONLY、分区表带上分区;比较用约束记录的运算符和类型。
 * MATCH SIMPLE 只查引用列全非空的行;MATCH FULL 另算"部分为空"的行。
 */
export function orphanCountSql(fk: ForeignKeyDef, plan: ComparisonPlan): string {
  const child = (column: string) => `c.${quoteIdent(column)}`;
  const allSet = fk.columns.map((column) => `${child(column)} is not null`).join(" and ");
  const anySet = fk.columns.map((column) => `${child(column)} is not null`).join(" or ");
  const matches = fk.columns
    .map((column, i) => {
      const op = plan.operators[i];
      return (
        `p.${quoteIdent(fk.referencedColumns[i])}::${op.left} ` +
        `OPERATOR(${quoteIdent(op.schema)}.${op.name}) ${child(column)}::${op.right}`
      );
    })
    .join(" and ");
  const parent = `${plan.referencedPartitioned ? "" : "only "}${quoteIdent(fk.references.schema)}.${quoteIdent(fk.references.name)}`;
  const missing = `not exists (select 1 from ${parent} p where ${matches})`;
  const where = fk.matchFull ? `(${anySet}) and (not (${allSet}) or ${missing})` : `${allSet} and ${missing}`;
  return `select count(*)::bigint as n from only ${quoteIdent(fk.table.schema)}.${quoteIdent(fk.table.name)} c where ${where}`;
}

/** 一条孤儿外键给人看的说法。 */
export function describeOrphanedForeignKey(orphaned: OrphanedForeignKey): string {
  const rows = orphaned.orphanRows === null ? "Some rows" : `${orphaned.orphanRows} row(s)`;
  // 不说"指向不存在的行":MATCH FULL 下部分为空的行也算违反,它们未必缺对应的行(文案审查)
  return `${rows} in ${orphaned.table} break foreign key ${orphaned.constraint}, which references ${orphaned.referencedTable}`;
}

/**
 * 外键两端的键列里有没有生成列(attgenerated:存储型 's',PostgreSQL 18 起还有虚拟型 'v')。
 * 生成列和 attgenerated 都是 12 才有的:恢复目标是 11 时没有生成列,也不能去查这一列——
 * 查了会报 "column does not exist",把整个恢复事务弄坏
 */
async function hasGeneratedKeyColumn(client: Client, fk: ForeignKeyDef): Promise<boolean> {
  const version = await client.query<{ server_version_num: string }>("show server_version_num");
  if (Number(version.rows[0].server_version_num) < 120000) return false;
  const qualified = (table: QualifiedName) => `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
  const { rows } = await client.query<{ generated: boolean }>(
    `select exists (
       select 1 from pg_attribute
        where ((attrelid = to_regclass($1) and attname = any($2::text[]))
            or (attrelid = to_regclass($3) and attname = any($4::text[])))
          and attgenerated <> ''
     ) as generated`,
    [qualified(fk.table), fk.columns, qualified(fk.references), fk.referencedColumns]
  );
  return rows[0].generated;
}

/**
 * 演练和真实恢复报告里共用的一项:算通过。我们管的是备份完整、能完整恢复;源库里本来就有的这些行
 * 原样回来,不让用户去改自己的数据(创始人 2026-10-31)。
 */
export function orphanedForeignKeysCheck(orphaned: OrphanedForeignKey[]): { name: string; pass: boolean; detail: string } {
  return {
    name: "foreign keys",
    pass: true,
    detail:
      `${orphaned.length} added as NOT VALID: ${orphaned.map(describeOrphanedForeignKey).join("; ")}. ` +
      `Those rows were already in the database when it was backed up and are restored as they are. ` +
      `New writes are still checked.`,
  };
}

export interface AddForeignKeysResult {
  orphaned: OrphanedForeignKey[];
  /** 沙箱托管豁免命中数(与 classifyBlocks 同口径) */
  expectedSkips: number;
  /** 其余失败,只在 stopOnError=false 时出现 */
  failures: string[];
}

/**
 * 在一个事务里逐条加外键,每条一个 savepoint。23503 → 改加 NOT VALID 并数孤儿行。
 * 其余错误:stopOnError(真实目标)= 回滚整个事务并抛出;否则(沙箱)按 allow 分类后继续。
 * 调用方负责连接和最终的 commit/rollback 之外的一切——这里自己 begin/commit。
 */
/** pg_dump 的外键语句里 ADD CONSTRAINT <名> 之后、分号之前那一段,就是源库上 pg_get_constraintdef 的输出 */
export function foreignKeyDefinition(fk: ForeignKeyDef): string {
  const match = /ADD CONSTRAINT (?:"(?:[^"]|"")+"|[a-z_][a-z0-9_]*) ([\s\S]*?);\s*$/.exec(fk.statement);
  return match ? match[1] : fk.statement;
}

/**
 * 比较外键定义:引号外的空白归一,NOT VALID 不算差别(源库的孤儿行会让恢复把它建成 NOT VALID)。
 * 引号里的不动:"parent  table" 和 "parent table" 是两张表
 */
export function normalizedConstraintDef(def: string): string {
  let out = "";
  let quoted = false;
  let pendingSpace = false;
  for (const ch of def.trim()) {
    if (!quoted && /\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    // "" 是引号里的一个双引号:翻两次,quoted 不变
    if (ch === '"') quoted = !quoted;
    out += ch;
  }
  return out.replace(/ NOT VALID$/, "");
}

export async function addForeignKeys(
  client: Client,
  fks: ForeignKeyDef[],
  opts: {
    allow: RegExp;
    stopOnError: boolean;
    /** 这些外键上的 COMMENT(pg_restore 写出的 SQL):外键加完再执行,不然注释对象还不存在 */
    commentSql?: string;
    /**
     * 接着做(restore --finish):表上已经有同名外键时,定义一样(NOT VALID 与否不论)就不再加——是 NOT VALID 的
     * 照样数孤儿行、写进报告,和一次成功的恢复一样;定义不一样就报错,不覆盖。比较在下面的 search_path 下做,
     * pg_get_constraintdef 和 pg_dump 一样写全限定名
     */
    resume?: boolean;
  }
): Promise<AddForeignKeysResult> {
  const result: AddForeignKeysResult = { orphaned: [], expectedSkips: 0, failures: [] };
  // 和 pg_restore 的脚本头一样关掉超时:角色上配的 statement_timeout 会让大表的外键校验中途被掐断。
  // search_path 钉在 pg_catalog:pg_dump 的语句都是全限定名,计数用的类型名和运算符也就不会被用户
  // schema 里的同名对象截走(沙箱里这条连接是超级用户)。
  // row_security 也和 pg_restore 一样关掉:这时策略已经建好,表属主在 FORCE ROW LEVEL SECURITY 下
  // 加外键,PostgreSQL 的校验查询会被策略滤掉行,孤儿行照样被标成已校验;关掉后改为直接报错(交叉审查复现)
  await client.query(
    "set statement_timeout = 0; set lock_timeout = 0; set idle_in_transaction_session_timeout = 0; " +
      "set search_path = pg_catalog; set row_security = off"
  );
  // transaction_timeout 是 PostgreSQL 17 才有的参数,旧版本上 set 会报"无此参数",忽略即可
  await client.query("set transaction_timeout = 0").catch((error: Error & { code?: string }) => {
    if (error.code !== "42704") throw error;
  });
  await client.query("begin");
  try {
    // 这些外键在 pg_restore 那边本来排在启用行级安全之前;挪到这里时策略已经生效。表属主在
    // FORCE ROW LEVEL SECURITY 下加外键会撞上 row_security = off(数据没问题也报错,交叉审查复现)。
    // 在同一个事务里先 NO FORCE、加完再 FORCE 回去:属主不受策略约束,PostgreSQL 照常看全部行校验,
    // 事务外看不到中间状态。超级用户和 BYPASSRLS 角色本来就不受影响,执行这两句也无害
    const forced = await client.query<{ name: string }>(
      // to_regclass:沙箱里某张表可能没建出来,那条外键自会记成失败,这里不该整体报错
      "select oid::regclass::text as name from pg_class " +
        "where oid in (select to_regclass(name) from unnest($1::text[]) as name) and relforcerowsecurity",
      [[...new Set(fks.flatMap((fk) => [fk.table, fk.references]).map((t) => `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`))]]
    );
    for (const { name } of forced.rows) await client.query(`alter table only ${name} no force row level security`);
    /** 数违反这条外键的行;数不出来(类型没有可用的运算符等)时为 null,只影响报告 */
    const countOrphans = async (fk: ForeignKeyDef): Promise<number | null> => {
      await client.query("savepoint count_orphans");
      try {
        const plan = await client.query<{
          schema: string;
          name: string;
          left: string;
          right: string;
          referenced_partitioned: boolean;
        }>(COMPARISON_PLAN_SQL, [fk.constraint, `${quoteIdent(fk.table.schema)}.${quoteIdent(fk.table.name)}`]);
        if (plan.rows.length !== fk.columns.length) throw new Error("comparison operators not found");
        const counted = await client.query<{ n: string }>(
          orphanCountSql(fk, {
            operators: plan.rows,
            referencedPartitioned: plan.rows[0].referenced_partitioned,
          })
        );
        await client.query("release savepoint count_orphans");
        return Number(counted.rows[0].n);
      } catch {
        await client.query("rollback to savepoint count_orphans");
        return null;
      }
    };
    const orphanedEntry = (fk: ForeignKeyDef, orphanRows: number | null): OrphanedForeignKey => ({
      constraint: fk.constraint,
      table: formatQualified(fk.table),
      referencedTable: formatQualified(fk.references),
      columns: fk.columns,
      referencedColumns: fk.referencedColumns,
      matchFull: fk.matchFull,
      orphanRows,
    });
    for (const fk of fks) {
      if (opts.resume) {
        const existing = await client.query<{ def: string; valid: boolean }>(
          `select pg_get_constraintdef(c.oid) as def, c.convalidated as valid from pg_constraint c
            where c.conrelid = to_regclass($1) and c.conname = $2 and c.contype = 'f'`,
          [`${quoteIdent(fk.table.schema)}.${quoteIdent(fk.table.name)}`, fk.constraint]
        );
        if (existing.rows.length) {
          if (normalizedConstraintDef(existing.rows[0].def) !== normalizedConstraintDef(foreignKeyDefinition(fk))) {
            throw new Error(
              `${formatQualified(fk.table)} already has a foreign key ${fk.constraint} with a different definition ` +
                `(${existing.rows[0].def}); it was left as it is`
            );
          }
          if (!existing.rows[0].valid) {
            const orphanRows = await countOrphans(fk);
            if (orphanRows !== 0) result.orphaned.push(orphanedEntry(fk, orphanRows));
          }
          continue;
        }
      }
      await client.query("savepoint add_fk");
      try {
        await client.query(fk.statement);
        await client.query("release savepoint add_fk");
        continue;
      } catch (error) {
        await client.query("rollback to savepoint add_fk");
        const pgError = error as Error & { code?: string };
        // 生成列的值是恢复时重算的,不是快照里的原值:生成函数改过定义,重算出的键就可能对不上,
        // 这种违反不是源库带来的,不能放宽(交叉审查复现)
        if (pgError.code !== "23503" || (await hasGeneratedKeyColumn(client, fk))) {
          if (opts.stopOnError) throw error;
          if (opts.allow.test(pgError.message)) result.expectedSkips += 1;
          else result.failures.push(`foreign key ${fk.constraint} on ${formatQualified(fk.table)}: ${pgError.message}`);
          continue;
        }
      }
      // NOT VALID 失败就是真失败:不在这里吞
      try {
        await client.query(notValidStatement(fk.statement));
      } catch (error) {
        await client.query("rollback to savepoint add_fk");
        if (opts.stopOnError) throw error;
        result.failures.push(`foreign key ${fk.constraint} on ${formatQualified(fk.table)}: ${(error as Error).message}`);
        continue;
      }
      // 计数只为报告:失败(类型没有 = 运算符等)不影响已经加上的外键
      const orphanRows = await countOrphans(fk);
      await client.query("release savepoint add_fk");
      result.orphaned.push(orphanedEntry(fk, orphanRows));
    }
    if (opts.commentSql) {
      await client.query("savepoint add_comments");
      try {
        await client.query(opts.commentSql);
        await client.query("release savepoint add_comments");
      } catch (error) {
        await client.query("rollback to savepoint add_comments");
        if (opts.stopOnError) throw error;
        const message = (error as Error).message;
        if (opts.allow.test(message)) result.expectedSkips += 1;
        else result.failures.push(`comments on foreign keys: ${message}`);
      }
    }
    for (const { name } of forced.rows) await client.query(`alter table only ${name} force row level security`);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
  return result;
}
