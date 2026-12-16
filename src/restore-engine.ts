// 统一数据库恢复引擎(恢复闭环 PRD §5.2):drill 沙箱与真实 Supabase 目标共用同一条
// pg_restore 路径与错误分类,同一快照不得在演练与真实恢复中得出不同结论。
//
// R0 spike 的三条实证直接塑造了这里的形状:
//  1. 裸退出码在真实目标上永远不干净 → 成功判定 = 零未分类错误(版本化 allowlist);
//  2. 不用 --clean:与"只允许空目标"(D5)冲突、制造伪错,且在真实 Supabase 上
//     DROP/CREATE public 会抹掉 anon/authenticated 的默认授权,恢复出的 API 直接 401;
//  (转储不带授权,表的授权在恢复完由 grants.ts 照快照记录补回,见那里的头注)
//  3. dump 自带 CREATE SCHEMA,而目标(新容器或 Supabase)恒有同名 schema →
//     pre-data 阶段的 schema "already exists" 是两类目标共同的预期冲突。
//
// 真实目标(2.7.0 起)整份恢复放在一个事务里:失败就整体回滚,目标还是空的,修好原因可以在同一个
// 项目上直接重跑。此前两遍恢复各自自动提交,post-data 里一条外键失败,表和数据已经落库,重跑被
// 空目标门挡住(2026-10-22 实验:profiles → auth.users)。沙箱用完即毁,不需要事务,保留两遍 + 并行。
// 两端都在备份里的外键(2.8.0 起)在主事务提交后另起一个事务加,源库自带孤儿行的建成 NOT VALID,
// 沙箱走同一个函数(orphaned-foreign-keys.ts)。
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "pg";
import { extensionsInInstallOrder, type ExtensionInfo } from "./manifest.js";
import {
  MAX_COPY_HEADER,
  parseCopyHeader,
  parseCreatedTables,
  parseCreateSchemas,
  parseForeignKeys,
  type ForeignKeyDef,
} from "./dump-sql.js";
import {
  addForeignKeys,
  describeOrphanedForeignKey,
  fullyDumpedTableEntries,
  isDeferrableForeignKey,
  tableKey,
  type OrphanedForeignKey,
} from "./orphaned-foreign-keys.js";
import { guardArchiveTool, resolvePgRestoreBin } from "./pgbin.js";
import { restoreGrants, revokeApiAccess, type GrantRestore, type GrantedObject } from "./grants.js";
import { dumpUrlFor, connectPg, isSupabaseHost } from "./supabase-ca.js";
import { interrupted, onInterrupt, stopOnInterrupt } from "./interrupt.js";

export type RestoreTargetKind = "sandbox" | "supabase";

/** 主机名规范化:先按驱动语义百分号解码(pg-connection-string / libpq 都会解码主机名,
 * `supabase%2Ecom` 在驱动眼里就是 supabase.com),再剥掉合法的 DNS 根点(db.x.supabase.co. ≡
 * db.x.supabase.co)。身份比较不规范化 = 一个尾点或一个 %2E 就能绕过同源阻断(交叉审查)。 */
/**
 * 连接串任何位置解码后出现 NUL(或原文里的 %00)都视为启动包字段注入:驱动把 NUL 当字段分隔符,
 * 后面的内容(user=… / options=reference=…)会成为额外的启动参数,连接目标与身份判定脱节。
 * 合法连接串不存在 NUL,整串一刀切,不再逐字段追(交叉审查:query 值里的 NUL 同样能注入)。
 */
export function containsNul(connString: string): boolean {
  if (/%00/i.test(connString)) return true;
  try {
    return decodeURIComponent(connString).includes("\0");
  } catch {
    return connString.includes("\0");
  }
}

/** Supavisor 集群别名语法:用户名里出现字面量小写 `.cluster.`(handler_helpers.ex),之后全是别名。 */
export function isClusterAliasUsername(username: string): boolean {
  return username.includes(".cluster.");
}

export function normalizeHost(hostname: string): string {
  let decoded = hostname;
  try {
    decoded = decodeURIComponent(hostname);
  } catch {
    // 非法百分号序列:驱动同样解不开,按原样比较
  }
  return decoded.replace(/\.$/, "").toLowerCase();
}

/**
 * 从连接串提取 Supabase 项目 ref(纯函数):直连主机 `db.<ref>.supabase.co` 或
 * pooler 用户名 `<role>.<ref>`:Supavisor 在**最后一个点**切分租户(handler_helpers.ex),角色名
 * 可以含大写、连字符甚至点,所以角色段不做限制、只认最后一段 ref;并且必须是 Supabase pooler
 * 主机——同样形状的用户名落在别的主机上不是 Supabase 租户身份(交叉审查)。
 * 放在引擎层:备份端(写 manifest.sourceProjectRef)
 * 与恢复端(同源阻断)共用同一个身份判定。非 Supabase 形态返回 null。
 */
export function projectRefOf(connString: string): string | null {
  if (containsNul(connString)) return null;
  try {
    const url = new URL(connString);
    const direct = normalizeHost(url.hostname).match(/^db\.([a-z0-9]{16,})\.supabase\.co$/);
    if (direct) return direct[1];
    // 用户名必须先解码再匹配:URL 解析器保留百分号编码,而 pg/libpq 会解码——
    // postgres%2Eref 在驱动眼里就是 postgres.ref,不解码 = 身份判定可被编码绕过
    // [\s\S] 而不是 .:Postgres 加引号的角色名可含换行,`.` 不匹配行终止符会让这类角色身份判定失效。
    // 解码后含 NUL 一律不认:启动包用 NUL 分隔字段,`postgres%00options%00reference=…%00x.<ref>`
    // 在驱动/Supavisor 眼里是 user=postgres 外加一个 options 字段,身份判定看到的 ref 是假的(交叉审查)
    const username = decodeURIComponent(url.username);
    // `<user>.cluster.<alias>` 是 Supavisor 的保留语法(只认小写 `.cluster.`,别名可含点):
    // 别名经成员关系解析到真正的项目,不是 ref,认不出就不猜;连接本身由 assertNoHostOverride 拒绝
    if (isClusterAliasUsername(username)) return null;
    const pooled = username.match(/^[\s\S]+\.([a-z0-9]{16,})$/);
    if (pooled && /\.pooler\.supabase\.com$/.test(normalizeHost(url.hostname))) return pooled[1];
    return null;
  } catch {
    return null;
  }
}

/** 从 Supabase Storage S3 端点(https://<ref>.storage.supabase.co/…)提取项目 ref。 */
export function refFromStorageEndpoint(endpoint: string): string | null {
  try {
    const match = normalizeHost(new URL(endpoint).hostname).match(/^([a-z0-9]{16,})\.(?:storage\.)?supabase\.co$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export interface ClassifiedPass {
  /** allowlist 命中数(环境预期/托管冲突)——如实入报告,不算失败 */
  expectedSkips: number;
  /** 真失败(压缩空白、按 FAILURE_DETAIL_MAX_CHARS 截断的错误块) */
  failures: string[];
}

export interface EngineResult {
  preData: ClassifiedPass;
  postData: ClassifiedPass;
  ok: boolean;
  /** 因源库自带孤儿行而以 NOT VALID 建成的外键(见 orphaned-foreign-keys.ts);沙箱和真实目标一样,不算失败 */
  orphanedForeignKeys?: OrphanedForeignKey[];
  /** 授权重建的结果(grants.ts);恢复没走到这一步时不存在 */
  grants?: GrantRestore;
  /**
   * 真实目标:失败发生在主事务提交之后(授权或外键那一步),表和数据已经在目标上。
   * 调用方据此如实说明,不能再说"已整体回滚"。
   */
  committed?: boolean;
}

/**
 * 空目标门数的对象(见 restore.ts assertEmptyTarget):这些 schema 里不属于扩展的关系、函数、类型。
 * schemas 是一个 text[] 表达式(参数 $1::text[] 或字面量数组)。带 Auth 的恢复在事务里锁住之后用同一判据重查
 */
export function userObjectCountSql(schemas: string): string {
  return `(select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = any(${schemas}) and c.relkind in ('r','p','m','v','S','f','c')
             and not (exists (select 1 from pg_depend d where d.deptype = 'e'
                                and ((d.classid = 'pg_class'::regclass and d.objid = c.oid)
                                  -- 扩展建的复合类型(dblink 的 dblink_pkey_results)登记在类型上,不在关系上
                                  or (d.classid = 'pg_type'::regclass and d.objid = c.reltype)))
                      and not exists (select 1 from pg_extension e where c.oid = any(e.extconfig))))
       + (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = any(${schemas})
             and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass
                               and d.objid = p.oid and d.deptype = 'e'))
       + (select count(*) from pg_type t join pg_namespace n on n.oid = t.typnamespace
           where n.nspname = any(${schemas}) and t.typtype in ('e','d','r')
             and not exists (select 1 from pg_depend d where d.classid = 'pg_type'::regclass
                               and d.objid = t.oid and d.deptype = 'e'))`;
}

/** 恢复完要重建授权的范围与依据:manifest.database.schemas 和 manifest.database.grants。 */
export interface GrantsToRestore {
  schemas: string[];
  /** undefined = 旧快照没有记录,按 Supabase 以前的默认授权补 public */
  recorded: GrantedObject[] | undefined;
}

async function applyGrants(connString: string, grants: GrantsToRestore): Promise<GrantRestore> {
  const client = await connectPg(connString);
  try {
    return await restoreGrants(client, grants);
  } finally {
    await client.end();
  }
}

/**
 * 真实目标补授权失败后的退路:数据已经提交,目标的默认授权可能把源库关着的表开着。先把这几个角色的
 * 权限全部收走,宁可应用 42501,也不让该关的开着;返回给用户看的一句话。
 */
async function lockDownAfterGrantFailure(connString: string, schemas: string[]): Promise<string> {
  try {
    const client = await connectPg(connString);
    try {
      await revokeApiAccess(client, schemas);
    } finally {
      await client.end();
    }
    return "anon, authenticated and service_role were then given no access to the restored objects, so nothing is open that shouldn't be; grant what your app needs by hand";
  } catch (error) {
    return `taking access away from anon, authenticated and service_role failed as well (${(error as Error).message}): the target's default grants still apply to the restored objects, check them before the app goes live`;
  }
}

/**
 * 从目录条目里挑出交给 addForeignKeys 的外键(isDeferrableForeignKey)。让 pg_restore 把全部外键条目
 * 写成 SQL,第 i 条语句对第 i 行(-L 按清单顺序输出)。对不上数或对不上名字(认不出的外键形态)
 * 就一条也不挪:全部留给 pg_restore,行为和以前一样。
 * 这些外键上的 COMMENT 一起挪:它们依赖外键本身,留在原处会因为对象还不存在而失败(交叉审查复现)。
 */
async function deferredForeignKeys(
  bin: string,
  dumpPath: string,
  entries: string[],
  listDir: string,
  alsoFullyDumped: string[] = [],
  /**
   * restore --finish 用:读不出来就报错,不退回"一条也不挪"。正常恢复里退回是安全的(外键全留给 pg_restore,
   * 在主事务里建),接着做的时候退回就是漏加外键
   */
  strict = false
): Promise<{ lines: Set<string>; fks: ForeignKeyDef[]; commentSql?: string }> {
  const none = { lines: new Set<string>(), fks: [] };
  const giveUp = (why: string): typeof none => {
    if (strict) throw new Error(`the foreign keys to add couldn't be read from the dump (${why})`);
    return none;
  };
  const fkEntries = entries.filter((line) => /^\d+; \d+ \d+ FK CONSTRAINT /.test(line));
  if (!fkEntries.length) return none;
  // 沙箱那边传进来的只有 post-data 条目,数据条目要看完整目录
  const fullListing = await pgRestoreOutput(bin, ["--list", dumpPath]);
  if (fullListing.code !== 0) return giveUp(`pg_restore --list exited with code ${fullListing.code}`);
  const tableEntries = fullyDumpedTableEntries(fullListing.stdout);
  if (!tableEntries.length) return none;
  const tableList = join(listDir, "tables.list");
  await writeFile(tableList, tableEntries.join("\n") + "\n");
  const tableDdl = await pgRestoreOutput(bin, ["-f", "-", `--use-list=${tableList}`, dumpPath]);
  if (tableDdl.code !== 0) return giveUp(`pg_restore exited with code ${tableDdl.code} writing the table definitions`);
  const fullyDumped = new Set([...parseCreatedTables(tableDdl.stdout).map(tableKey), ...alsoFullyDumped]);
  const listFile = join(listDir, "foreign-keys.list");
  await writeFile(listFile, fkEntries.join("\n") + "\n");
  const ddl = await pgRestoreOutput(bin, ["-f", "-", `--use-list=${listFile}`, dumpPath]);
  const parsed = parseForeignKeys(ddl.stdout);
  if (ddl.code !== 0 || parsed.length !== fkEntries.length) return giveUp("the foreign key definitions didn't match the listing");
  if (parsed.some((fk, i) => !fkEntries[i].includes(fk.constraint))) return giveUp("the foreign key definitions didn't match the listing");
  const lines = new Set<string>();
  const fks: ForeignKeyDef[] = [];
  parsed.forEach((fk, i) => {
    if (!isDeferrableForeignKey(fk, fullyDumped)) return;
    lines.add(fkEntries[i]);
    fks.push(fk);
  });
  // 目录里的注释条目:`<id>; 0 0 COMMENT <schema> CONSTRAINT <名> ON <表> <属主>`。这里的名字经过 fmtId,
  // 需要时带双引号(大写、空格、关键字),所以原样和加引号两种写法都认(交叉审查复现)。
  // 多挪了一条别的外键的注释无害:那条外键已在主事务里建好,注释晚一点加照样成功
  const spellings = (name: string) => [name, `"${name.replace(/"/g, '""')}"`];
  const commentLines = entries.filter(
    (line) =>
      /^\d+; \d+ \d+ COMMENT /.test(line) &&
      fks.some((fk) =>
        spellings(fk.constraint).some((constraint) =>
          spellings(fk.table.name).some((table) => line.includes(` CONSTRAINT ${constraint} ON ${table}`))
        )
      )
  );
  if (!commentLines.length) return { lines, fks };
  const commentList = join(listDir, "foreign-key-comments.list");
  await writeFile(commentList, commentLines.join("\n") + "\n");
  const comments = await pgRestoreOutput(bin, ["-f", "-", `--use-list=${commentList}`, dumpPath]);
  if (comments.code !== 0) return giveUp(`pg_restore exited with code ${comments.code} writing the foreign key comments`);
  for (const line of commentLines) lines.add(line);
  return { lines, fks, commentSql: withoutRestrictWrapper(comments.stdout) };
}

/**
 * 新版 pg_restore 的脚本首尾各有一条 psql 元命令(\restrict <key> / \unrestrict <key>),node-pg 执行不了。
 * 只认位置:开头那条是第一行非空、非 -- 注释的行,结尾那条是最后一行非空行。注释正文是字符串,
 * 里面换行后恰好以 \restrict 开头的行要原样保留(交叉审查)。
 */
export function withoutRestrictWrapper(script: string): string {
  const lines = script.split("\n");
  const opening = lines.findIndex((line) => line.trim() !== "" && !line.startsWith("--"));
  let closing = lines.length - 1;
  while (closing >= 0 && lines[closing].trim() === "") closing -= 1;
  const drop = new Set<number>();
  if (opening >= 0 && /^\\restrict \S+$/.test(lines[opening])) drop.add(opening);
  if (closing > opening && /^\\unrestrict \S+$/.test(lines[closing])) drop.add(closing);
  return lines.filter((_, i) => !drop.has(i)).join("\n");
}

/**
 * libpq 环境变量里会改写**连接到哪里、以谁的身份**的那些:剔除它们,子进程才只认 --dbname 里的
 * URL。TLS 策略(PGSSLMODE / PGSSLROOTCERT…)、超时、编码、应用名这类**不改目标**的变量保留——
 * 外部 Postgres 用户常靠 PGSSLMODE=require 上 TLS,一刀切剔除等于把他们降级到 prefer(交叉审查)。
 * Supabase 主机的 TLS 由 dumpUrlFor 直接写进 URL(verify-full + 打包 CA),不依赖环境。
 * 密码来源保留:URL 不带密码时 node-postgres 同样读 PGPASSWORD,也经 pgpass 模块读 PGPASSFILE,
 * 两个客户端才对得上;URL 带密码时 credentialSafeDbArgs 会显式覆盖。
 * 服务文件三件套(PGSERVICE / PGSERVICEFILE / PGSYSCONFDIR)剔除:pg_service.conf 能整段改写
 * host/options,是 libpq 独有的旁路;URL 里的 ?service= 也在 assertNoHostOverride 拒绝。
 */
const LIBPQ_TARGET_ENV = new Set([
  "PGHOST",
  "PGHOSTADDR",
  "PGPORT",
  "PGDATABASE",
  "PGUSER",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGSYSCONFDIR",
  "PGTARGETSESSIONATTRS",
]);

/**
 * libpq 子进程(pg_dump / pg_restore)的环境。`supabaseHost` 为真时再剔除 PGOPTIONS:Supavisor 会从
 * options 里读租户覆盖(reference=…),而 Node 客户端对 Supabase 主机已显式钉死 options;非 Supabase
 * 主机两边都尊重用户的 PGOPTIONS——两个客户端在任何情况下看到的都是同一份连接语义。
 */
export function libpqChildEnv(
  extraEnv: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
  opts: { supabaseHost: boolean; urlSslMode?: string | null } = { supabaseHost: false }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // node-postgres 独有的 sslmode 值:no-verify = 加密但**不验证书**。libpq 里最接近的是 require,
  // 但 require 一旦找到根证书就升级成 verify-ca(显式 sslrootcert、sslrootcert=system,或默认
  // 发现 ~/.postgresql/root.crt 都算),遇到 sslrootcert=system 还直接拒连。翻译时:去掉 CRL 变量,
  // 并把 PGSSLROOTCERT 指向一个不存在的路径——libpq 对显式路径 stat 失败时在 require 模式下
  // 跳过验证、且不再去找默认的 root.crt,子进程才真的是"加密、不验",与 Node 侧一致(交叉审查)。
  // URL 里自带 sslmode 时它压过环境变量(两个客户端都如此),这时不做 no-verify 翻译——否则
  // 哨兵根证书会让 verify-full 因"证书文件不存在"而拒连(交叉审查)
  const noVerify = base.PGSSLMODE === "no-verify" && !opts.urlSslMode;
  for (const [key, value] of Object.entries(base)) {
    if (LIBPQ_TARGET_ENV.has(key)) continue;
    if (opts.supabaseHost && key === "PGOPTIONS") continue;
    if (noVerify) {
      if (key === "PGSSLMODE") {
        env[key] = "require";
        continue;
      }
      if (key === "PGSSLROOTCERT" || key === "PGSSLCRL" || key === "PGSSLCRLDIR") continue;
    }
    env[key] = value;
  }
  if (noVerify) env.PGSSLROOTCERT = NO_VERIFY_ROOTCERT_SENTINEL;
  // 消息语言钉成 C:恢复的成败判定按英文前缀 `pg_restore: error:` 切块(classifyBlocks)。带翻译
  // (NLS)的客户端在非英文系统上写的是 "pg_restore: 错误:" / "Fehler:",一个预期冲突都认不出来,
  // 健康的备份被判失败(2026-10-11 在中文 macOS 上用 Homebrew postgresql@17 复现)。macOS 的
  // gettext 在 LANG 未设时还会去读系统首选语言,所以必须显式给 LC_ALL,extraEnv 也不许覆盖;
  // LANGUAGE 在 C locale 下本就被 gettext 忽略,一并去掉免得歧义。只影响消息语言:pg_dump /
  // pg_restore 的客户端编码取自数据库 / 归档本身,与 locale 无关。
  delete env.LANGUAGE;
  return { ...env, ...extraEnv, LC_ALL: "C" };
}

/** 见 libpqChildEnv:一个绝不存在的根证书路径 = 让 libpq 的 require 既不验证也不去找默认 root.crt。 */
export const NO_VERIFY_ROOTCERT_SENTINEL = "/nonexistent/backupdrill-no-verify-root.crt";

/** 连接串 query 里的 sslmode(驱动语义:URL 优先于环境变量);解析不了或没写 → null。 */
export function urlSslModeOf(connString: string): string | null {
  try {
    // 重复参数两个驱动都取最后一个;最后一个为空视同没写(pg 会回退环境变量)
    const all = new URL(connString).searchParams.getAll("sslmode");
    const last = all.length ? all[all.length - 1] : "";
    return last === "" ? null : last;
  } catch {
    return null;
  }
}

export async function spawnPgRestore(
  bin: string,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  opts: { supabaseHost: boolean; urlSslMode?: string | null; signal?: AbortSignal } = { supabaseHost: false }
): Promise<{ code: number | null; stderr: string }> {
  // 收到信号之后不再起新的一遍(两遍恢复、并行建索引后的重跑都是一个接一个起的)
  if (interrupted()) throw new Error("interrupted; not starting pg_restore");
  // 调用方叫停(演练的 Auth 检查超时):已叫停就不起,起了就停掉。不传 signal 的调用方行为不变
  if (opts.signal?.aborted) throw new Error("stopped by the caller; not starting pg_restore");
  // 查版本和真正运行用同一份环境(只算一次):两次之间环境变了,也不会查的是一个、跑的是另一个
  const childEnv = libpqChildEnv(extraEnv, process.env, opts);
  await guardArchiveTool("pg_restore", bin, childEnv);
  if (interrupted()) throw new Error("interrupted; not starting pg_restore");
  if (opts.signal?.aborted) throw new Error("stopped by the caller; not starting pg_restore");
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env: childEnv,
    });
    // `kill <pid>` 只发给 node 时 pg_restore 收不到;中断时由我们停掉它
    stopOnInterrupt(proc);
    const stopOnAbort = () => proc.kill("SIGTERM");
    opts.signal?.addEventListener("abort", stopOnAbort, { once: true });
    proc.once("close", () => opts.signal?.removeEventListener("abort", stopOnAbort));
    let stderr = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d: string) => (stderr += d));
    // 不透传原始 spawn Error:node 会把 spawnargs(含 --dbname 连接串=凭据)挂在
    // 异常对象上,顺着 reject 流进日志/Sentry。只保留启动失败的事实与 bin 名。
    proc.on("error", (error) =>
      reject(new Error(`${bin} failed to start: ${(error as NodeJS.ErrnoException).code ?? error.message}`))
    );
    proc.on("close", (code) => resolve({ code, stderr }));
  });
}

// 演练沙箱是裸 Postgres,Supabase 托管的 schema/表必然缺席。post-data 里引用它们的
// 失败是"环境预期",不是备份坏了;其余失败才是演练要抓的。
// 真实 Supabase 目标不适用:托管 schema/角色恒在,post-data 全严格。
//
// 沙箱经 installSandboxShim 预置了 auth schema 的桩函数与三个标准角色(2026-09-11),
// 所以缺席的形态从 schema/role 级变成了 relation/function 级(FK → auth.users、
// 调到没桩的 auth.xxx())。旧形态保留:manifest 更老的路径、或 shim 本身没装上时仍会出现。
// 托管 schema 两张清单。relation/function 级豁免**刻意不含 extensions**(交叉审查
// 2026-09-11 复现):那个 schema 装的是扩展对象,installExtensions 能装的都装了;里面还缺
// 函数/表 = 扩展没装上,或用户把自己的函数放进了 extensions —— 两种都该让演练失败并走
// "沙箱装不上扩展"的归因,吞成跳过就是给一份缺索引的备份盖"通过"章。schema 级形态保留
// (那是 schema 本身没建出来的老路径)。条目是正则片段(graphql[a-z_]* 覆盖 graphql_public)。
const MANAGED_SCHEMA_PATTERNS = ["auth", "storage", "realtime", "vault", "extensions", "graphql[a-z_]*"];
const MANAGED_OBJECT_SCHEMA_PATTERNS = ["auth", "storage", "realtime", "vault", "graphql[a-z_]*"];

/** 从托管清单里剔掉**这份转储自己带了**的 schema:带了就不再是"沙箱预期缺席"。 */
function notDumped(patterns: string[], dumpedSchemas: string[]): string[] {
  return patterns.filter(
    (pattern) => !dumpedSchemas.some((schema) => new RegExp(`^(?:${pattern})$`, "i").test(schema))
  );
}

/**
 * 沙箱 allowlist,**按 manifest 实际转储的 schema 生成**(交叉审查 2026-09-11 第五轮):
 * CLI 用户用 BACKUPDRILL_SCHEMAS=public,auth 把 auth 也转了,那 auth 里的对象就是**他自己的**
 * 备份内容 —— 缺了是真失败,不能再当托管缺席豁免;否则一条依赖 auth.normalize_key() 的
 * 唯一索引建不出来,演练照样 PASS。这是 installSandboxShim "转储带 auth 就不建桩"的对称
 * 另一半:桩不建、豁免也不给,两边口径一致。角色豁免不受影响 —— 转储里从来没有 CREATE ROLE。
 *
 * **两端锚定**(第四轮,终结子串匹配这一整类):匹配的是 classifyBlocks 抽出来的**整条主消息**,
 * 必须从头到尾就是一条"缺对象"诊断。不锚定的话用户行值能借道混进来 —— 表达式索引 `(col::uuid)`
 * 撞上一行内容恰好是 `relation "auth.users" does not exist` 的数据,主消息就是
 * `invalid input syntax for type uuid: "relation "auth.users" does not exist"`,子串一匹配,
 * 一条建失败的唯一索引就被报成了预期跳过。旧的 \bauth\.uid\b / \bauth\.jwt\b 裸子串已删:
 * 它们唯一对应的真实诊断 `function auth.uid() does not exist` 由 function 分支覆盖。
 */
export function sandboxManagedError(dumpedSchemas: string[] = []): RegExp {
  const schemas = notDumped(MANAGED_SCHEMA_PATTERNS, dumpedSchemas).join("|");
  const objects = notDumped(MANAGED_OBJECT_SCHEMA_PATTERNS, dumpedSchemas).join("|");
  const alternatives = [
    ...(schemas ? [`schema "(${schemas})" does not exist`] : []),
    ...(objects
      ? [
          `relation "(${objects})\\.[^"]+" does not exist`,
          // 完整签名:auth.can_read(uuid, uuid) / auth.x(character varying) 都带空格
          `function (${objects})\\.[^(]+\\([^)]*\\) does not exist`,
        ]
      : []),
    `role "(authenticated|anon|service_role|supabase_[a-z_]+)" does not exist`,
  ];
  return new RegExp(`^(?:${alternatives.join("|")})$`, "i");
}

/** 默认形态(什么托管 schema 都没转):兼容层与"只转 public"的托管 worker 路径。 */
export const SANDBOX_MANAGED_ERROR = sandboxManagedError();

// pre-data 唯一的预期冲突(见文件头注 3)。目标空门/新容器保证没有其他冲突源,
// 任何别的 "already exists" 都是真冲突,必须失败。同样两端锚定。
export const SCHEMA_EXISTS_ERROR = /^schema "[^"]+" already exists$/i;

const NEVER_MATCH = /(?!)/;

/**
 * 把 pg_restore 的 stderr 拆成单个错误块并按 allowlist 分类。
 * **只对 ERROR 那一行分类**:不看 "Command was:" 之后的语句文本,也不看 DETAIL /
 * CONTEXT / LINE 行。前者的理由:一个恰好引用 auth.uid 的用户对象因"损坏/语法错误"
 * 失败时,会被误判成预期跳过。后者(交叉审查 2026-09-11 复现):DETAIL 里带的是**行值**
 * —— `Key (message)=(relation "auth.users" does not exist) already exists` 是用户的数据,
 * 不是错误原因,拿它匹配等于让用户数据决定演练结论;一条失败的唯一索引就能这样混过去。
 * Postgres 的主消息恒为单行,且在块的第一行(`pg_restore: error: ... ERROR:  …`)。
 * 抽出 `ERROR:` 之后的那段作为主消息,allowlist 对它**整条**匹配(两端锚定,见上);
 * 没有 `ERROR:` 前缀的块(归档器致命错等)整行当主消息,锚定的 allowlist 不会认它 → 失败。
 */
/**
 * 单条失败写进报告时的长度上限。要装得下 ERROR 行 + DETAIL 行:外键校验失败时,被引用的父表名和
 * 完整的键只在 DETAIL 里,原先 200 字符会把它们截掉(2026-10-30 一次外键失败的报告只剩半个 UUID)。
 * 末尾的 "Command was:" 语句最先被截,无妨。
 */
const FAILURE_DETAIL_MAX_CHARS = 500;

export function classifyBlocks(stderr: string, allow: RegExp): ClassifiedPass {
  const blocks = stderr
    .split(/(?=pg_restore: error:)/)
    .filter((b) => /pg_restore: error:/.test(b));
  let expectedSkips = 0;
  const failures: string[] = [];
  for (const block of blocks) {
    const firstLine = block.split("\n")[0];
    const message = firstLine.replace(/^.*?\bERROR:\s+/, "").trim();
    if (allow.test(message)) {
      expectedSkips += 1;
    } else {
      failures.push(block.replace(/\s+/g, " ").trim().slice(0, FAILURE_DETAIL_MAX_CHARS));
    }
  }
  return { expectedSkips, failures };
}

/**
 * 一遍恢复的最终裁决,两条独立规则:
 * 1. 被信号杀死(code=null)**无条件失败**——即使 stderr 里已有被 allowlist 解释的
 *    错误块。真实目标恒有一个预期 schema 跳过,若跳过能抵扣信号死亡,中途被 OOM/kill
 *    的半截恢复就会被报成功(评审第 7 轮抓出的假成功路径)。
 * 2. 非零退出且零错误块(归档器致命错、非英文 locale…)同样不能谎报成功。
 *    非零退出但每个错误都已分类 = pg_restore 对被忽略错误的正常退出形态,通过。
 * 3. 并行遍(`parallel`)不能只信切块:多个 worker 进程共用一个 stderr,而 PostgreSQL 一条
 *    报错分好几次 write(`pg_restore:`、` `、`error: `、正文,见 src/common/logging.c),
 *    两条同时写会交错,一条真错误的前缀可能被拆散、正文挂到另一条预期跳过的块里——切块
 *    看不到它,演练照样 PASS。所以并行遍只在两种情况下通过:退出码 0(一个错误都没有),
 *    或 pg_restore 最后打印的 "errors ignored on restore: N" 恰好等于预期跳过数。
 *    worker 里出的错 PostgreSQL 会多算一次(17 实测 4 个错报 8,mark_restore_job_done
 *    又 +1),所以只要 worker 出过错 N 就一定大于预期跳过数——这条规则只放行"所有错误都出在
 *    fork 之前的单进程阶段"的那种并行遍,调用方要据此安排哪些对象放进并行遍。
 *    没有这行汇总的非零退出 = 中途致命退出,同样失败。
 */
export function finalizePass(
  code: number | null,
  stderr: string,
  classified: ClassifiedPass,
  opts: { parallel?: boolean } = {}
): ClassifiedPass {
  const detail = stderr.trim().replace(/\s+/g, " ").slice(0, 200) || "(no stderr)";
  if (code === null) {
    return {
      ...classified,
      failures: [...classified.failures, `pg_restore was killed by a signal: ${detail}`],
    };
  }
  if (code !== 0 && classified.expectedSkips === 0 && classified.failures.length === 0) {
    return { ...classified, failures: [`pg_restore exited with code ${code}: ${detail}`] };
  }
  if (opts.parallel && code !== 0 && classified.failures.length === 0) {
    const reported = ignoredErrorTotal(stderr);
    if (reported === null || reported !== classified.expectedSkips) {
      return {
        ...classified,
        failures: [
          `parallel pg_restore reported ${reported ?? "an unknown number of"} error(s), ` +
            `but only ${classified.expectedSkips} could be attributed to expected skips: ${detail}`,
        ],
      };
    }
  }
  return classified;
}

/**
 * pg_restore 正常跑完时打印的错误总数;没跑完(致命退出)或认不出时返回 null。
 * 只认 stderr 的最后一个非空行、且整行就是这句汇总:这行在所有 worker 退出之后由主进程打印,
 * 不会和别的输出交错;前面 "Command was:" 里的用户 SQL 就算含同样字样也冒充不了它。
 */
export function ignoredErrorTotal(stderr: string): number | null {
  const lastLine = stderr.trimEnd().split("\n").pop() ?? "";
  const match = /^pg_restore: warning: errors ignored on restore: (\d+)$/.exec(lastLine);
  return match ? Number(match[1]) : null;
}

/** 标识符转义(内嵌引号翻倍)。导出:任何把目录里读到的名字拼进 SQL 的地方都必须用它。 */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * 恢复前把 manifest 记录的扩展装进目标(--schema 转储不含 CREATE EXTENSION)。
 * 必须装进与源库相同的 schema:dump 里的类型是限定名(如 extensions.vector)。
 * 装不上的扩展如实收集返回,由调用方按目标类型裁决:沙箱记录后继续(托管扩展
 * 本就装不上,public 转储通常不引用),真实目标应当阻断(用户能在 dashboard 开启)。
 */
export async function installExtensions(
  connString: string,
  extensions: ExtensionInfo[],
  /** 调用方开着的事务:装在它里面(每个扩展一个保存点,装不上的不连累别的),提交与否由调用方定 */
  inTransaction?: Client
): Promise<string[]> {
  if (!extensions.length) return [];
  // pgConnectOptions:Supabase 主机自动带打包根 CA(node-pg 把 require 按 verify-full
  // 处理,裸 Client 对 pooler 必报 self-signed chain);沙箱等非 Supabase 目标原样透传
  const client = inTransaction ?? (await connectPg(connString));
  const unavailable: string[] = [];
  try {
    for (const ext of extensionsInInstallOrder(extensions)) {
      if (inTransaction) await client.query("savepoint backupdrill_extension");
      try {
        await client.query(`create schema if not exists ${quoteIdent(ext.schema)}`);
        // CASCADE 兜住清单里没记的依赖;记了的靠安装顺序进各自的 schema
        await client.query(
          `create extension if not exists ${quoteIdent(ext.name)} schema ${quoteIdent(ext.schema)} cascade`
        );
        if (inTransaction) await client.query("release savepoint backupdrill_extension");
      } catch {
        if (inTransaction) await client.query("rollback to savepoint backupdrill_extension");
        unavailable.push(ext.name);
      }
    }
  } finally {
    if (!inTransaction) await client.end();
  }
  return unavailable;
}

/**
 * 沙箱专用:Supabase 自带、沙箱镜像装不上的扩展,建同名空表顶替它们自己的表(2.17.0)。
 *
 * 触因(2026-12-11,真实用户):用户 schema 里的视图 JOIN 了 pg_net 的 net._http_response。
 * Supabase 上 pg_net 现成,真实恢复没问题;沙箱是普通 Postgres 镜像,装不上 pg_net,视图在 pre-data
 * 就建不出来,整个 schema 被判成恢复不了、排除在备份之外。pg_cron 的 cron.job 同理。
 *
 * 表和列写死,取自 supabase/postgres 17.6.1.084 上新装的 pg_net 0.20.0 / pg_cron 1.6.4 的 pg_dump(连非空、主键、默认值、
 * net.http_method 类型一起,交叉审查 2026-12-11),
 * 不照用户源库的样子建:恢复目标是新建的 Supabase 项目,只有新装的扩展会有的表和列才能算数。
 * 源库上多出来的列、ALTER EXTENSION ADD 进去的表,视图引用了照样建不出来,演练如实失败(交叉审查 2026-12-11)。
 * 只建表结构,不建函数:恢复时 plpgsql 函数体不检查,视图和列默认值才会在建的时候解析到表。
 * 这两个扩展的 schema(net、cron)是扩展自己的,托管服务的备份范围永远不含它们;CLI 用户硬要
 * 把它们纳入范围时不顶替,由转储自己负责。
 */
/**
 * grants:Supabase 上 postgres(恢复用的角色)对这几张表除了读以外还有的权限,决定用户的外键、触发器能不能建。
 * 取自 supabase/postgres 17.6.1.084:net 两张表对 PUBLIC 全开;cron.job_run_details 对 postgres 开 REFERENCES、UPDATE;
 * cron.job 只能读(UPDATE 决定物化视图里锁行的查询能不能跑)。cron 两张表的 TRIGGER 按 Supabase 2026-07-30 的迁移(revoke_trigger_on_cron_tables_from_postgres)算没有。
 */
type StandInPrivilege = "REFERENCES" | "TRIGGER" | "UPDATE";
const EXTENSION_STAND_INS = new Map<string, { schema: string; sql: string; grants: Record<string, StandInPrivilege[]> }>([
  [
    "pg_net",
    {
      schema: "net",
      grants: {
        "net._http_response": ["REFERENCES", "TRIGGER", "UPDATE"],
        "net.http_request_queue": ["REFERENCES", "TRIGGER", "UPDATE"],
      },
      // pg_dump 出来的原样(列、非空、默认值、类型 net.http_method、对 PUBLIC 的授权);只去掉 pg_net 自己函数驱动的部分。
      // 序列不写 unlogged:PostgreSQL 14 不认,整段会失败(交叉审查 2026-12-11);空序列记不记日志不影响演练
      sql: `create schema if not exists net;
        create domain net.http_method as text
          constraint http_method_check check ((value ~~* 'get'::text) or (value ~~* 'post'::text) or (value ~~* 'delete'::text));
        create type net.request_status as enum ('PENDING', 'SUCCESS', 'ERROR');
        create type net.http_response as (status_code integer, headers jsonb, body text);
        create type net.http_response_result as (status net.request_status, message text, response net.http_response);
        create unlogged table net._http_response (
          id bigint, status_code integer, content_type text, headers jsonb, content text, timed_out boolean, error_msg text,
          created timestamp with time zone default pg_catalog.now() not null);
        create index _http_response_created_idx on net._http_response using btree (created);
        create unlogged table net.http_request_queue (
          id bigint not null, method net.http_method not null, url text not null, headers jsonb, body bytea,
          timeout_milliseconds integer not null);
        create sequence net.http_request_queue_id_seq owned by net.http_request_queue.id;
        alter table only net.http_request_queue
          alter column id set default pg_catalog.nextval('net.http_request_queue_id_seq'::regclass);
        grant usage on schema net to public;
        grant all on net._http_response, net.http_request_queue to public;
        grant all on sequence net.http_request_queue_id_seq to public;`,
    },
  ],
  [
    "pg_cron",
    {
      schema: "cron",
      grants: { "cron.job": [], "cron.job_run_details": ["REFERENCES", "UPDATE"] },
      // 同上;cron.job 上 pg_cron 自己的缓存触发器不建(它的函数不在)。cron schema 在 Supabase 上只给 postgres 用,
      // 沙箱新建的 schema 默认也不对 PUBLIC 开放,不用再收权限
      sql: `create schema if not exists cron;
        create sequence cron.jobid_seq;
        create table cron.job (
          jobid bigint default pg_catalog.nextval('cron.jobid_seq'::regclass) not null, schedule text not null,
          command text not null, nodename text default 'localhost'::text not null,
          nodeport integer default pg_catalog.inet_server_port() not null,
          database text default pg_catalog.current_database() not null, username text default current_user not null,
          active boolean default true not null, jobname text,
          constraint job_pkey primary key (jobid), constraint jobname_username_uniq unique (jobname, username));
        create sequence cron.runid_seq;
        create table cron.job_run_details (
          jobid bigint, runid bigint default pg_catalog.nextval('cron.runid_seq'::regclass) not null, job_pid integer,
          database text, username text, command text, status text, return_message text,
          start_time timestamp with time zone, end_time timestamp with time zone,
          constraint job_run_details_pkey primary key (runid));`,
    },
  ],
]);

/** 装不上的扩展里,有顶替的那几个(按名字排序);转储范围含它们 schema 的不顶替 */
export function extensionStandIns(unavailable: string[], dumpedSchemas: string[]): string[] {
  return unavailable
    .filter((name) => {
      const standIn = EXTENSION_STAND_INS.get(name);
      return standIn !== undefined && !dumpedSchemas.includes(standIn.schema);
    })
    .sort();
}

/**
 * 恢复后查:有没有用户对象在顶替表上建了 Supabase 不让建的东西。Supabase 上 pg_net、pg_cron 的表属于 supabase_admin,
 * 用 postgres 恢复时:
 * - 挂在用户自己表上的对象(视图、访问规则、索引、约束、触发器、分区键)只是读到它们,照常能建;
 *   函数、列默认值、类型(域的默认值等)同理;
 * - 用户表的外键指向它们要 REFERENCES,建在它们上面的触发器、FROM 它们的约束触发器要 TRIGGER,按 grants 判;
 * - 其余(继承它们的子表,直接建在它们上面的索引、规则、访问规则、约束、扩展统计等)都要属主,一律建不了。
 * 沙箱以超级用户恢复,这些都建得出来,演练不能替这种备份盖"通过"章。逐个补漏补不完
 * (交叉审查 2026-12-11 先后找出继承、外键),所以按"挂在哪张表上"一条规则判;认不出的对象往严里判。
 * baseline:建完顶替表那一刻已经依赖它们的对象("<classid>:<objid>",顶替表自己的索引、约束、序列),不算用户的。
 * allowed:"<表 oid>:<权限>",来自 grants。
 */
export async function standInDependents(
  connString: string,
  standIn: { relationOids: string[]; baseline: string[]; allowed: string[] }
): Promise<string[]> {
  if (!standIn.relationOids.length) return [];
  const client = await connectPg(connString);
  try {
    const res = await client.query<{ what: string }>(
      `with stand_in as (select pg_catalog.unnest($1::pg_catalog.oid[]) as oid),
            dependents as (
              select distinct d.classid, d.objid, d.objsubid, d.refobjid
                from pg_catalog.pg_depend d
               where d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
                 and d.refobjid in (select oid from stand_in)
                 and d.deptype in ('n', 'a')
                 and pg_catalog.format('%s:%s', d.classid, d.objid) <> all($2::text[])),
            -- 每个对象挂在哪张表上;null = 不挂在表上的(函数、列默认值另算)或认不出的
            hosted as (
              select dep.*,
                     case dep.classid
                       when 'pg_catalog.pg_rewrite'::pg_catalog.regclass then
                         (select r.ev_class from pg_catalog.pg_rewrite r where r.oid = dep.objid)
                       when 'pg_catalog.pg_policy'::pg_catalog.regclass then
                         (select p.polrelid from pg_catalog.pg_policy p where p.oid = dep.objid)
                       when 'pg_catalog.pg_trigger'::pg_catalog.regclass then
                         (select t.tgrelid from pg_catalog.pg_trigger t where t.oid = dep.objid)
                       when 'pg_catalog.pg_constraint'::pg_catalog.regclass then
                         (select c.conrelid from pg_catalog.pg_constraint c where c.oid = dep.objid)
                       when 'pg_catalog.pg_statistic_ext'::pg_catalog.regclass then
                         (select x.stxrelid from pg_catalog.pg_statistic_ext x where x.oid = dep.objid)
                       when 'pg_catalog.pg_class'::pg_catalog.regclass then
                         -- 索引按它建在哪张表上;继承顶替表的子表按父表算(要属主);
                         -- 其余表(分区键等表达式里点名了顶替表)算挂在自己身上
                         coalesce(
                           (select i.indrelid from pg_catalog.pg_index i where i.indexrelid = dep.objid),
                           (select h.inhparent from pg_catalog.pg_inherits h
                             where h.inhrelid = dep.objid and h.inhparent in (select oid from stand_in) limit 1),
                           dep.objid)
                     end as host,
                     -- 约束触发器的 FROM 表:也要 TRIGGER 权限
                     (select t.tgconstrrelid from pg_catalog.pg_trigger t
                       where dep.classid = 'pg_catalog.pg_trigger'::pg_catalog.regclass
                         and t.oid = dep.objid and t.tgconstrrelid <> 0) as trigger_from,
                     (select c.confrelid from pg_catalog.pg_constraint c
                       where dep.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass
                         and c.oid = dep.objid and c.contype = 'f') as fk_target
                from dependents dep)
       select distinct pg_catalog.pg_describe_object(classid, objid, objsubid) as what
         from hosted
        where classid not in ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_attrdef'::pg_catalog.regclass,
                              'pg_catalog.pg_type'::pg_catalog.regclass)
          and not (
            -- 约束触发器 FROM 顶替表、而没有 TRIGGER 权限的,不论挂在哪都建不了
            (trigger_from is null or trigger_from not in (select oid from stand_in)
              or pg_catalog.format('%s:TRIGGER', trigger_from) = any($3::text[]))
            and (
              -- 挂在用户表上:外键指向顶替表的要 REFERENCES,其余只是读
              (host is not null and host not in (select oid from stand_in)
                and (fk_target is null or fk_target not in (select oid from stand_in)
                     or pg_catalog.format('%s:REFERENCES', fk_target) = any($3::text[]))
                -- 物化视图恢复时会真的跑一遍查询,查询里锁行(FOR UPDATE 等)要 UPDATE 权限;
                -- 不细查查询内容,读到没有 UPDATE 的顶替表(cron.job)就往严里判(交叉审查 2026-12-12)
                and not (classid = 'pg_catalog.pg_rewrite'::pg_catalog.regclass
                         and (select c.relkind from pg_catalog.pg_class c where c.oid = host) = 'm'
                         and (select c.relkind from pg_catalog.pg_class c where c.oid = refobjid) in ('r', 'p')
                         and pg_catalog.format('%s:UPDATE', refobjid) <> all($3::text[])))
              -- 建在顶替表上的触发器要 TRIGGER
              or (host in (select oid from stand_in) and classid = 'pg_catalog.pg_trigger'::pg_catalog.regclass
                  and pg_catalog.format('%s:TRIGGER', host) = any($3::text[]))))
        order by 1`,
      [standIn.relationOids, standIn.baseline, standIn.allowed]
    );
    return res.rows.map((row) => row.what);
  } finally {
    await client.end();
  }
}

/** 建顶替的空表;返回建成了哪几个扩展的、哪几个没建成(写进演练报告) */
export async function installExtensionStandIns(
  connString: string,
  unavailable: string[],
  dumpedSchemas: string[]
): Promise<{ created: string[]; failed: string[]; relationOids: string[]; baseline: string[]; allowed: string[] }> {
  const names = extensionStandIns(unavailable, dumpedSchemas);
  if (!names.length) return { created: [], failed: [], relationOids: [], baseline: [], allowed: [] };
  const client = await connectPg(connString);
  const created: string[] = [];
  const failed: string[] = [];
  try {
    for (const name of names) {
      try {
        await client.query(EXTENSION_STAND_INS.get(name)!.sql);
        created.push(name);
      } catch {
        failed.push(name);
      }
    }
    // 建完这一刻这几个 schema 里的全部关系(表、序列、索引),和已经依赖它们的对象:恢复后据此分辨哪些是用户建进去的
    const schemas = created.map((name) => EXTENSION_STAND_INS.get(name)!.schema);
    const oids = schemas.length
      ? await client.query<{ oid: string }>(
          `select c.oid::text as oid from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            where n.nspname = any($1::text[])`,
          [schemas]
        )
      : { rows: [] };
    const allowed: string[] = [];
    for (const name of created) {
      for (const [table, privileges] of Object.entries(EXTENSION_STAND_INS.get(name)!.grants)) {
        const { rows } = await client.query<{ oid: string }>("select pg_catalog.to_regclass($1)::pg_catalog.oid::text as oid", [table]);
        for (const privilege of privileges) allowed.push(`${rows[0].oid}:${privilege}`);
      }
    }
    const relationOids = oids.rows.map((row) => row.oid);
    const baseline = relationOids.length
      ? (
          await client.query<{ key: string }>(
            `select distinct pg_catalog.format('%s:%s', d.classid, d.objid) as key from pg_catalog.pg_depend d
              where d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.refobjid = any($1::pg_catalog.oid[])`,
            [relationOids]
          )
        ).rows.map((row) => row.key)
      : [];
    return { created, failed, relationOids, baseline, allowed };
  } finally {
    await client.end();
  }
}

/**
 * 沙箱专用:预置 Supabase 的最小运行面,让**引用**它的用户对象能建出来被验证,而不是
 * 被当作"托管对象跳过"。只装桩,不装数据 —— 演练验证的是用户自己的 schema。
 *
 * 触因(2026-09-11,真实用户 105 表 12 GB 库的首次演练):`create function
 * public.is_admin(p uuid default auth.uid())` —— 函数在 pre-data,参数默认值建函数时
 * 就要解析,沙箱没有 auth schema 就整遍硬失败。同一根因还会吃掉更常见的
 * `create table ... (created_by uuid default auth.uid())`:表建不出来、数据也没了,
 * 演练只能报"缺表"。把 pre-data 的容错放宽不解决后者;补上运行面两者都解决。
 *
 * 桩的形状:
 *   auth.uid() → uuid、auth.jwt() → jsonb、auth.role() → text、auth.email() → text,
 *   全部返回 null(恢复过程中不会真调它们:COPY 不求值列默认,策略/函数体不执行);
 *   角色 anon / authenticated / service_role(nologin):RLS 策略的 `to authenticated`
 *   要它们在场才能建;恢复完重建授权(grants.ts)也要它们,演练因此和真实恢复走同一段。
 * 刻意不建 auth.users 之类的表:空的 auth.users 会让 FK 校验在 post-data 真失败,
 * 比"缺表跳过"更糟。FK → auth.users 仍按 SANDBOX_MANAGED_ERROR 的 relation 形态跳过。
 *
 * 转储自带 auth schema 时(CLI 的 BACKUPDRILL_SCHEMAS=public,auth,自托管场景)**不建函数**:
 * pg_restore 的 CREATE FUNCTION auth.uid() 会撞我们的桩报 "already exists",而那是 pre-data、
 * 全严格 → 一次本来能过的演练被 shim 弄挂(交叉审查 2026-09-11)。角色照建:转储里
 * 从来没有 CREATE ROLE。
 *
 * **绝不对真实 Supabase 目标调用**:那里 auth 是真的,create or replace 会覆盖平台函数。
 */
export function sandboxShimSql(opts: { authFunctions: boolean }): string {
  const roles = `
      do $$
      declare r text;
      begin
        foreach r in array array['anon', 'authenticated', 'service_role'] loop
          if not exists (select 1 from pg_roles where rolname = r) then
            execute format('create role %I nologin', r);
          end if;
        end loop;
      end $$;`;
  if (!opts.authFunctions) return roles;
  return `
      create schema if not exists auth;
      create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      create or replace function auth.jwt() returns jsonb language sql stable as $$ select null::jsonb $$;
      create or replace function auth.role() returns text language sql stable as $$ select null::text $$;
      create or replace function auth.email() returns text language sql stable as $$ select null::text $$;
      ${roles}`;
}

export async function installSandboxShim(
  connString: string,
  opts: { authFunctions: boolean }
): Promise<void> {
  const client = await connectPg(connString);
  try {
    await client.query(sandboxShimSql(opts));
  } finally {
    await client.end();
  }
}

/**
 * 两遍恢复(真实首演炸出的设计;2.7.0 起只用于演练沙箱,真实目标见 restoreInOneTransaction):
 * 1. pre-data+data —— 表结构 + 数据。除 schema 冲突(预期)外任何错误都是硬失败。
 * 2. post-data —— 用户自己的索引/约束/触发器必须恢复成功;沙箱豁免 Supabase 托管对象引用。
 */
/**
 * 凭据不进 argv(D6 同源要求):连接串里的密码对 `ps` 全程可见——拆出来经
 * PGPASSWORD 环境变量传给 libpq,argv 里的 URL 不再携带。解析不了的连接串
 * 原样透传(libpq 自己适配的形态,不在这里破坏)。
 */
export function credentialSafeDbArgs(connString: string): { url: string; env: NodeJS.ProcessEnv } {
  let url: URL;
  try {
    url = new URL(connString);
  } catch {
    // 非 URL(libpq keyword)形态拆不了密码——含内联密码的一律拒绝,不赌
    if (/\bpassword\s*=/i.test(connString)) {
      throw new Error(
        "keyword-style connection strings with an inline password are not accepted — " +
          "use the URL form; the password is moved into PGPASSWORD automatically"
      );
    }
    return { url: connString, env: {} };
  }
  // 兜底(入口的 assertNoHostOverride 已拒字面 #):片段留在输出里,libpq 会把 `#?host=…` 当查询参数
  if (url.hash) {
    throw new Error(
      "connection string contains a literal '#' — percent-encode it as %23 (for example inside the password)."
    );
  }
  let password = "";
  if (url.password) {
    try {
      password = decodeURIComponent(url.password);
    } catch {
      // 编码坏了不许 fail-open(评审第 13 轮):原样放行 = 密码整段留在 argv
      throw new Error(
        "the connection string password contains malformed percent-encoding — " +
          "fix the URL; refusing to pass it through argv"
      );
    }
    url.password = "";
  }
  // ?password= 同样不许进 argv(libpq 认它)。剥参按**解码后的键名**匹配
  // (pass%77ord= 也是 password=,评审第 15 轮),不用 URLSearchParams.delete:
  // 它会重序列化其余参数(%20 变 +),libpq 按字面处理,options 之类会被改坏
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  if (rawQuery) {
    const kept: string[] = [];
    const queryPasswords: string[] = [];
    for (const part of rawQuery.split("&")) {
      const eq = part.indexOf("=");
      const rawKey = eq === -1 ? part : part.slice(0, eq);
      let key: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, "%20"));
      } catch {
        key = rawKey;
      }
      if (/^password$/i.test(key)) {
        const rawValue = eq === -1 ? "" : part.slice(eq + 1);
        try {
          // 空值也要记:libpq 取最后一个(空 = 回落 .pgpass),只记非空会把前面的旧值
          // 当成密码——?password=stale&password= 预检走 .pgpass、pg_dump 却用 stale
          queryPasswords.push(decodeURIComponent(rawValue.replace(/\+/g, "%20")));
        } catch {
          throw new Error(
            "the connection string ?password= value contains malformed percent-encoding — " +
              "fix the URL; refusing to pass it through argv"
          );
        }
      } else {
        kept.push(part);
      }
    }
    if (queryPasswords.length) {
      // authority 与查询、以及重复查询项之间不一致:libpq 的取值优先级和我们的猜测
      // 可能不同,预检用 A 通过、pg_restore 用 B 失败的分叉不可接受——直接拒绝
      const distinct = new Set(password ? [password, ...queryPasswords] : queryPasswords);
      if (distinct.size > 1) {
        throw new Error(
          "the connection string carries two different passwords (authority/?password=) — remove one"
        );
      }
      password = [...distinct][0];
      url.search = kept.length ? `?${kept.join("&")}` : "";
    }
  }
  return { url: url.toString(), env: password ? { PGPASSWORD: password } : {} };
}

/**
 * 拒绝连接串里的 host/hostaddr/user 查询覆盖:驱动会让它们改写实际连接目标/租户——
 * 身份判定(ref/主机)看的是 authority,读写却发生在别处。备份侧(源身份自记)与
 * 恢复侧(确认门/同源阻断)共用本检查。
 * Supabase pooler 主机上再拒绝**任何** `?options=`:Supavisor 从 options 里解析 `reference=<ref>`
 * 并让它优先于用户名里的租户段(handler_helpers.ex),而且会再解一次编码、认反斜杠转义——
 * 试图识别"哪种 options 值是租户覆盖"是在追它的解析器,`%2572eference` 这类双重编码就绕过了
 * (交叉审查)。pooler 串本来就不需要 options,整个参数一律拒绝;非 pooler 主机(普通 Postgres
 * 目标)的 options 没有租户语义,照常放行。
 */
export function assertNoHostOverride(connString: string): void {
  // 整串 NUL 检查放在 URL 解析之前:query 值、路径、任何位置的 NUL 都是启动包注入,
  // libpq 稍后也会拒,但驱动侧先发出的启动包已经到了 pooler——在任何连接之前就拒
  if (containsNul(connString)) {
    throw new Error("connection string contains a NUL byte — use a plain connection string.");
  }
  // 字面 # 同样在解析前拒:WHATWG URL 把 # 之后当片段,这里看到的主机干净;libpq 不认片段,
  // 剥掉 ?password= 后剩下的 `#?host=…` 会被它读成查询参数,改写连接目标(交叉审查)。
  // 合法的 # 只会出现在密码等值里,写成 %23 即可
  if (connString.includes("#")) {
    throw new Error(
      "connection string contains a literal '#' — percent-encode it as %23 (for example inside the password)."
    );
  }
  // 解析不了的连接串直接拒:曾经"放行让 pg 自己报错",但 pg 的解析器比 WHATWG URL 宽
  // (`postgresql://user@/db?host=…` 这类串 pg 接受、这里解析失败),放行 = 身份判定为空却照样连接
  // (交叉审查)。校验逻辑放在 try 外面——曾按文案里有没有 "override" 决定重抛,新理由一措辞不同就被吞。
  let url: URL;
  try {
    url = new URL(connString);
  } catch {
    throw new Error(
      "connection string could not be parsed as a URL — use a plain postgresql://user:password@host:port/database string."
    );
  }
  // 空 authority(postgresql:///db):主机只能来自环境变量或 ?host=,Node 与 libpq 子进程各自
  // 回退到不同默认值,身份判定也无从谈起——必须显式写主机(交叉审查)
  if (!url.hostname) {
    throw new Error(
      "connection string has no host — use a plain postgresql://user:password@host:port/database string."
    );
  }
  const params = url.searchParams;
  const isSupabasePooler = /\.pooler\.supabase\.com$/.test(normalizeHost(url.hostname));
  let username: string;
  try {
    username = decodeURIComponent(url.username);
  } catch {
    // 非法百分号编码不能按原样放行:pg 会做部分解码(%75 → u,%GG 保留),这里看到的字符串
    // 与驱动实际发出的用户名不同,别名/身份判定都可能被绕过(交叉审查)。解不开就拒。
    throw new Error("connection string username has invalid percent-encoding — use a plain connection string.");
  }
  // 集群别名连接:我们解析不出它真正路由到哪个项目,身份判定为空 → 同源/目标一致性都没法保证,
  // 在任何 I/O 之前拒绝,而不是让"null 身份"静默放行
  if (isSupabasePooler && isClusterAliasUsername(username)) {
    throw new Error(
      "connection string uses Supavisor's <user>.cluster.<alias> syntax — BackupDrill cannot resolve which project " +
        "the alias routes to, so identity checks cannot run. Use the project's own pooler string (<user>.<project-ref>)."
    );
  }
  for (const key of params.keys()) {
    // dbname 也算目标覆盖:libpq 让 ?dbname= 压过路径里的库名,node-postgres 却不认这个键——
    // 预检看的是一个库、pg_restore 写的是另一个。service/servicefile 让 libpq 从 pg_service.conf
    // 整段加载 host/options(含租户覆盖),node-postgres 不认——同样拒绝(交叉审查)。
    // URLSearchParams 已把键解码,%64bname 这类编码形态同样命中。
    if (/^(host|hostaddr|user|dbname|service|servicefile)$/i.test(key)) {
      throw new Error(
        `connection string carries a ?${key}= override — the effective server/identity would ` +
          `differ from the URL authority that identity checks inspect. Use a plain connection string.`
      );
    }
    if (isSupabasePooler && /^options$/i.test(key)) {
      throw new Error(
        "connection string carries ?options= on a Supabase pooler host — the pooler reads a tenant override " +
          "(reference=…) from it, so identity checks could not trust the username. Remove ?options= entirely."
      );
    }
  }
}

/**
 * 把 `pg_restore --list --section=post-data` 的目录拆成两份 -L 清单:
 * - `indexBuilds`:INDEX 和 CONSTRAINT(主键/唯一/排除约束,本质也是建索引)。恢复里最慢的就是
 *   它们(2026-10-17 实测 post-data 占 pg_restore 时间的 67–77%,大头是建索引)。并行跑;
 *   出过错的条目再单连接重跑一遍定结论(见 restoreDatabaseArtifact)。
 * - `rest`:FK CONSTRAINT、TRIGGER、POLICY、INDEX ATTACH、COMMENT 等。指向 auth.users 的外键
 *   这类预期跳过全在这里,并行时 worker 报错会交错、计数也不准(见 finalizePass 规则 3),
 *   所以这份始终单连接跑,保留逐块分类。外键依赖主键/唯一约束,也必须排在 indexBuilds 之后。
 * 注释行(`;` 开头)和空行丢掉:-L 只按行首的 dumpId 认条目。
 */
export function splitPostDataList(listing: string): { indexBuilds: string[]; rest: string[] } {
  const indexBuilds: string[] = [];
  const rest: string[] = [];
  for (const line of listing.split("\n")) {
    if (!/^\d+;/.test(line)) continue;
    // 格式:`<dumpId>; <tableoid> <oid> <类型> <schema> <名字> <属主>`,类型可含空格
    // (FK CONSTRAINT、INDEX ATTACH),所以按类型开头匹配并单独排除 INDEX ATTACH
    if (/^\d+; \d+ \d+ (INDEX|CONSTRAINT) /.test(line) && !/^\d+; \d+ \d+ INDEX ATTACH /.test(line)) {
      indexBuilds.push(line);
    } else {
      rest.push(line);
    }
  }
  return { indexBuilds, rest };
}

/** pgRestoreOutput 默认读进内存的上限(字符,离 V8 的字符串上限留足余量);导出给测试 */
export const PG_RESTORE_OUTPUT_LIMIT = 384 * 1024 * 1024;

/**
 * 不连库的 pg_restore(--list、-f - 出 SQL),整段收集 stdout。只用于目录和 DDL 这类小输出。
 * limit:读进内存的字符上限;归档来自不受信任的地方(增量回放)时调用方传更低的值
 */
export async function pgRestoreOutput(
  bin: string,
  args: string[],
  opts: { signal?: AbortSignal; limit?: number } = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const limit = opts.limit ?? PG_RESTORE_OUTPUT_LIMIT;
  // 和 spawnPgRestore 一样:收到信号之后不再起,起了的中断时停掉(并行演练里读目录的那一步也是它)
  if (interrupted()) throw new Error("interrupted; not starting pg_restore");
  // 调用方叫停同理;不传 signal 的调用方行为不变
  if (opts.signal?.aborted) throw new Error("stopped by the caller; not starting pg_restore");
  // 没有 2026-11 安全修复的 pg_restore 打开被篡改的归档会在本机执行代码:不启动
  const childEnv = libpqChildEnv();
  await guardArchiveTool("pg_restore", bin, childEnv);
  if (interrupted()) throw new Error("interrupted; not starting pg_restore");
  if (opts.signal?.aborted) throw new Error("stopped by the caller; not starting pg_restore");
  return new Promise((resolve, reject) => {
    // 只读归档、不连库,但同样钉 C locale,和恢复子进程一致
    const proc = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    stopOnInterrupt(proc);
    const stopOnAbort = () => proc.kill("SIGTERM");
    opts.signal?.addEventListener("abort", stopOnAbort, { once: true });
    proc.once("close", () => opts.signal?.removeEventListener("abort", stopOnAbort));
    let stdout = "";
    let stderr = "";
    let tooLarge = false;
    // 按流解码:一个多字节字符可能被拆在两块里,逐块 toString 会把它解坏(schema 名里的中文就会对不上)
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    // 归档来自客户的桶:输出拼成一个字符串,超过 V8 的字符串上限会在事件回调里抛错、带走整个进程。
    // 正常的目录和结构脚本远小于这个上限,超了就停掉这一次,报成这次恢复的错误
    proc.stdout.on("data", (d: string) => {
      if (tooLarge) return;
      if (stdout.length + d.length > limit) {
        tooLarge = true;
        stdout = "";
        proc.kill("SIGKILL");
        return;
      }
      stdout += d;
    });
    // 调用方只看第一条错误,留开头就够
    proc.stderr.on("data", (d: string) => {
      if (stderr.length < 64 * 1024) stderr += d;
    });
    proc.on("error", (error) =>
      reject(new Error(`${bin} failed to start: ${(error as NodeJS.ErrnoException).code ?? error.message}`))
    );
    proc.on("close", (code) =>
      tooLarge
        ? reject(new Error(`${bin} output exceeded BackupDrill's ${limit}-character limit.`))
        : resolve({ code, stdout, stderr })
    );
  });
}

/**
 * 并行建索引那遍(带 --verbose)里出过错的条目 dumpId。pg_restore 对每个出错条目先打一行
 * `from TOC entry <dumpId>; …`(warn_or_exit_horribly,只在 verbose 下输出)。这行正文是一次
 * write 写完的:并行时它的 `pg_restore: ` 前缀可能被别的 worker 拆开,正文本身不会,
 * 所以按子串找、不按行首找。
 */
export function failedTocEntries(stderr: string): Set<string> {
  return new Set([...stderr.matchAll(/from TOC entry (\d+);/g)].map((match) => match[1]));
}

function mergePasses(passes: ClassifiedPass[]): ClassifiedPass {
  return {
    expectedSkips: passes.reduce((sum, pass) => sum + pass.expectedSkips, 0),
    failures: passes.flatMap((pass) => pass.failures),
  };
}

/**
 * 真实目标:整份归档一次 `pg_restore --single-transaction`(隐含 --exit-on-error),任何一条语句失败,
 * 连接断开,服务端回滚,目标上不留任何东西。Supabase 官方的整库恢复指引(psql --single-transaction
 * + ON_ERROR_STOP)也是这个做法。
 *
 * 唯一的障碍是文件头注 3 的预期冲突:dump 自带 CREATE SCHEMA public,一报错整个事务就没了。所以先用
 * 目录(-L)把**目标上已经存在**的 schema 条目拿掉,其余照原顺序原样恢复;目标上没有的 schema
 * (比如 BACKUPDRILL_SCHEMAS 里的自定义 schema)照常 CREATE。拿掉之后就没有任何可以容忍的错误了,
 * 和两遍恢复时真实目标"除 schema 冲突外零豁免"的口径一致。
 * 代价是锁:每张表连同索引、序列、TOAST 各占一个锁槽,直到提交。max_connections 60 的目标上实测
 * 900 张表能过、1200 张表报 out of shared memory(restore.ts restoreFailureAdvice 给出调参办法);
 * 撞上了也是整体回滚,不会留半截。
 *
 * 例外是两端都在备份里的外键(deferredForeignKeys):它们不进这个事务,提交之后在另一个事务里
 * 逐条加(addForeignKeys),源库自带孤儿行的那几条建成 NOT VALID,恢复照样成功。代价是那一步
 * 出别的错时表和数据已经提交(committed);可能的原因只剩连接断开、锁槽这类和数据无关的情况——
 * 被引用的表和唯一索引都已在主事务里建好。
 */
async function restoreInOneTransaction(
  bin: string,
  dumpPath: string,
  connString: string,
  common: string[],
  env: NodeJS.ProcessEnv,
  childOpts: { supabaseHost: boolean; urlSslMode?: string | null },
  grantsToRestore: GrantsToRestore
): Promise<{ pass: ClassifiedPass; orphaned?: OrphanedForeignKey[]; committed?: boolean; grants?: GrantRestore }> {
  const fail = (failure: string) => ({ pass: { expectedSkips: 0, failures: [failure] } });
  const listDir = await mkdtemp(join(tmpdir(), "backupdrill-restore-"));
  try {
    const prepared = await prepareMainRestore(bin, dumpPath, connString, listDir);
    if (!prepared.ok) return fail(prepared.failure);
    const run = await spawnPgRestore(bin, ["--single-transaction", `--use-list=${prepared.listFile}`, ...common], env, childOpts);
    if (run.code === null) return fail(`pg_restore was killed by a signal: ${firstRestoreError(run.stderr)}`);
    if (run.code !== 0) return fail(firstRestoreError(run.stderr));
    return await afterCommit(connString, grantsToRestore, prepared.deferred);
  } finally {
    await rm(listDir, { recursive: true, force: true });
  }
}

/** 主 dump 要恢复的条目清单(写在 listDir 里),和留到提交之后再加的外键 */
export type MainRestorePlan =
  | { ok: true; listFile: string; deferred: Awaited<ReturnType<typeof deferredForeignKeys>> }
  | { ok: false; failure: string };

/**
 * 单事务恢复要交给 pg_restore 的清单:目标上已经有的 schema 条目拿掉(见 restoreInOneTransaction),
 * 两端都在备份里的外键拿掉、留到提交之后加。alsoFullyDumped(tableKey)是同一次恢复里另外整表写进去的表
 * ——带 Auth 的恢复里的 auth.users、auth.identities:指向它们的外键也留到提交之后,源库的孤儿行建成 NOT VALID
 */
export async function prepareMainRestore(
  bin: string,
  dumpPath: string,
  connString: string,
  listDir: string,
  opts: { alsoFullyDumped?: string[]; schemasCreatedFirst?: string[] } = {}
): Promise<MainRestorePlan> {
  const listing = await pgRestoreOutput(bin, ["--list", dumpPath]);
  if (listing.code !== 0) {
    return {
      ok: false,
      failure: `pg_restore --list exited with code ${listing.code}: ${listing.stderr.trim().replace(/\s+/g, " ").slice(0, 200)}`,
    };
  }
  const entries = listing.stdout.split("\n").filter((line) => /^\d+;/.test(line));
  // 目录行里的名字和属主之间只隔一个空格,名字本身又可以带空格,拆不准。让 pg_restore 把这几条
  // 写成 SQL,按顺序读 CREATE SCHEMA 后面的标识符,第 i 条语句就是第 i 行
  const schemaEntries = entries.filter((line) => /^\d+; \d+ \d+ SCHEMA - /.test(line));
  const skip = new Set<string>();
  if (schemaEntries.length) {
    const schemaList = join(listDir, "schemas.list");
    await writeFile(schemaList, schemaEntries.join("\n") + "\n");
    const ddl = await pgRestoreOutput(bin, ["-f", "-", `--use-list=${schemaList}`, dumpPath]);
    const names = parseCreateSchemas(ddl.stdout);
    if (ddl.code !== 0 || names.length !== schemaEntries.length) {
      return { ok: false, failure: `could not read the schema entries in the archive (pg_restore exited with code ${ddl.code})` };
    }
    const client = await connectPg(connString);
    try {
      const existing = await client.query<{ nspname: string }>(
        "select nspname from pg_namespace where nspname = any($1::text[])",
        [names]
      );
      // 同一个事务里先建好的 schema(带 Auth 的恢复在事务开头装扩展,会建扩展所在的 schema)也算已存在
      const present = new Set([...existing.rows.map((row) => row.nspname), ...(opts.schemasCreatedFirst ?? [])]);
      schemaEntries.forEach((line, i) => {
        if (present.has(names[i])) skip.add(line);
      });
    } finally {
      await client.end();
    }
  }
  const deferred = await deferredForeignKeys(bin, dumpPath, entries, listDir, opts.alsoFullyDumped);
  const listFile = join(listDir, "restore.list");
  await writeFile(listFile, entries.filter((line) => !skip.has(line) && !deferred.lines.has(line)).join("\n") + "\n");
  return { ok: true, listFile, deferred };
}

/**
 * 主事务提交之后:先补授权,再加留下来的外键。授权紧跟着主事务、放在外键前面:提交到这里之间,恢复出来的
 * 对象用的是目标的默认授权(主事务插不进别的语句)。外键那一步更可能失败,不能让它拖住授权
 */
export async function afterCommit(
  connString: string,
  grantsToRestore: GrantsToRestore,
  deferred: { fks: ForeignKeyDef[]; commentSql?: string },
  opts: {
    /** 授权补完之后调用(带 Auth 的恢复据此更新恢复记录);它抛错按授权失败处理之外的失败,原样抛出 */
    onGrantsApplied?: () => Promise<void> | void;
    /**
     * 接着做(restore --finish):目标上已经有同名外键的,定义一样(NOT VALID 与否不论,孤儿行会让它 NOT VALID)
     * 就跳过,不一样就停下报告,不覆盖。授权本来就可以重复执行
     */
    resume?: boolean;
  } = {}
): Promise<{ pass: ClassifiedPass; orphaned?: OrphanedForeignKey[]; committed?: true; grants?: GrantRestore }> {
  // committed 只在提交之后的步骤出错时带上(和拆分之前一样):调用方据此说明"数据已经在目标上了"
  let grants: GrantRestore;
  try {
    grants = await applyGrants(connString, grantsToRestore);
  } catch (error) {
    const fallback = await lockDownAfterGrantFailure(connString, grantsToRestore.schemas);
    return {
      pass: {
        expectedSkips: 0,
        failures: [`setting grants for the Data API roles failed: ${(error as Error).message}; ${fallback}`],
      },
      committed: true,
    };
  }
  await opts.onGrantsApplied?.();
  if (!deferred.fks.length) return { pass: { expectedSkips: 0, failures: [] }, grants };
  try {
    const client = await connectPg(connString);
    try {
      const added = await addForeignKeys(client, deferred.fks, {
        allow: NEVER_MATCH,
        stopOnError: true,
        commentSql: deferred.commentSql,
        resume: opts.resume,
      });
      return { pass: { expectedSkips: 0, failures: [] }, orphaned: added.orphaned, grants };
    } finally {
      await client.end();
    }
  } catch (error) {
    return {
      pass: { expectedSkips: 0, failures: [`adding foreign keys failed: ${(error as Error).message}`] },
      committed: true,
      grants,
    };
  }
}

/**
 * restore --finish 用:提交之后要加的外键,和那次恢复算出来的一模一样(同一份 dump、同一套 deferredForeignKeys 规则)
 */
export async function deferredForeignKeysOf(
  dumpPath: string,
  listDir: string,
  alsoFullyDumped: string[]
): Promise<{ fks: ForeignKeyDef[]; commentSql?: string }> {
  const bin = resolvePgRestoreBin();
  const listing = await pgRestoreOutput(bin, ["--list", dumpPath]);
  if (listing.code !== 0) throw new Error(`pg_restore --list exited with code ${listing.code}`);
  const entries = listing.stdout.split("\n").filter((line) => /^\d+;/.test(line));
  const deferred = await deferredForeignKeys(bin, dumpPath, entries, listDir, alsoFullyDumped, true);
  return { fks: deferred.fks, commentSql: deferred.commentSql };
}

/**
 * 单事务恢复只会有一条错误(--exit-on-error)。给人看的形态:主消息 + DETAIL/HINT 全文,再带上出错
 * 语句的开头,方便认出是哪个对象。不再截成 200 字符——那样会把 "is not present in table" 这半句
 * 切掉,用户看不出缺的是什么(2026-10-22 实验原样截在 "is no")。
 */
export function firstRestoreError(stderr: string): string {
  const block = stderr.split(/(?=pg_restore: error:)/).find((b) => b.startsWith("pg_restore: error:"));
  if (!block) return stderr.trim().replace(/\s+/g, " ").slice(0, 300) || "(no stderr)";
  const lines = block.split("\n");
  const message = lines[0]
    .replace(/^pg_restore: error: (?:could not execute query: )?/, "")
    .replace(/^ERROR:\s+/, "")
    .trim();
  const details = lines.filter((line) => /^(?:DETAIL|HINT):/.test(line)).map((line) => line.replace(/\s+/g, " ").trim());
  const commandAt = lines.findIndex((line) => line.startsWith("Command was:"));
  const command =
    commandAt < 0
      ? ""
      : lines.slice(commandAt).join(" ").replace(/^Command was:\s*/, "").replace(/\s+/g, " ").trim();
  const statement = command ? ` (statement: ${command.length > 160 ? `${command.slice(0, 160)}…` : command})` : "";
  return [message, ...details].join(" ") + statement;
}

/**
 * 两遍恢复(形状见 credentialSafeDbArgs 上方那段"两遍恢复"注释),`jobs` > 1 时按下面的方式并行(2026-10-17 实测:2 核机器上同一份
 * dump,原生 -j2 比 -j1 在 5 GB 快 14%、10 GB 快 12%):
 * 1. pre-data+data 一遍加 --jobs。pg_restore 并行时先在主进程里单独跑完 pre-data,fork 之后
 *    才并行灌数据,所以唯一的预期冲突(schema 已存在)一定出在单进程阶段,finalizePass
 *    规则 3 的计数核对成立。同一遍里建表再灌数据,pg_restore 才会用 TRUNCATE+COPY,
 *    wal_level=minimal 的沙箱因此不写这部分 WAL——拆成两遍就没了这个加速。
 * 2. post-data 拆成两份清单(splitPostDataList):建索引那份并行,退出码 0 即通过,报过错
 *    的条目单连接重跑定结论;其余单连接、照旧按目标类型分类。
 *    两遍下来,同一份备份不管几路并行,结论都和 jobs=1 一样。
 * 真实 Supabase 目标(restore.ts)不走这里:单事务恢复(restoreInOneTransaction)不能并行,
 * 而且每一路都是一条 pooler 连接,小规格项目的连接数和算力都紧。
 */
export async function restoreDatabaseArtifact(opts: {
  dumpPath: string;
  connString: string;
  target: RestoreTargetKind;
  /** manifest.database.schemas:沙箱 allowlist 据此剔掉转储自带的托管 schema(见 sandboxManagedError)。 */
  dumpedSchemas?: string[];
  /** pg_restore 并行路数;不传或 ≤1 = 单连接两遍。 */
  jobs?: number;
  /** 恢复完照它重建 PUBLIC 和 API 角色的授权;沙箱和真实目标一样做 */
  grants: GrantsToRestore;
}): Promise<EngineResult> {
  const bin = resolvePgRestoreBin();
  // TLS 全链路 verify-full(创始人承诺项):pg_restore 与 pg_dump 同一改写——
  // Supabase 主机强制 verify-full + 打包根 CA(libpq 的 require 不验证书,
  // 中间人可拿到连接与数据);沙箱/外部主机原样透传。先改写 SSL 再拆密码。
  const { url, env } = credentialSafeDbArgs(dumpUrlFor(opts.connString));
  const common = ["--no-owner", "--no-privileges", "--dbname", url, opts.dumpPath];
  const childOpts = { supabaseHost: isSupabaseHost(opts.connString), urlSslMode: urlSslModeOf(url) };
  if (opts.target === "supabase") {
    const { pass, orphaned, committed, grants } = await restoreInOneTransaction(
      bin,
      opts.dumpPath,
      opts.connString,
      common,
      env,
      childOpts,
      opts.grants
    );
    return {
      preData: pass,
      postData: { expectedSkips: 0, failures: [] },
      ok: pass.failures.length === 0,
      orphanedForeignKeys: orphaned,
      committed,
      grants,
    };
  }
  const jobs = Math.max(1, Math.floor(opts.jobs ?? 1));
  const parallel = jobs > 1;
  const jobsArg = parallel ? [`--jobs=${jobs}`] : [];

  const first = await spawnPgRestore(
    bin,
    ["--section=pre-data", "--section=data", ...jobsArg, ...common],
    env,
    childOpts
  );
  const preData = finalizePass(
    first.code,
    first.stderr,
    classifyBlocks(first.stderr, SCHEMA_EXISTS_ERROR),
    { parallel }
  );
  if (preData.failures.length) {
    return { preData, postData: { expectedSkips: 0, failures: [] }, ok: false };
  }

  const postDataAllow = opts.target === "sandbox" ? sandboxManagedError(opts.dumpedSchemas ?? []) : NEVER_MATCH;
  const listing = await pgRestoreOutput(bin, ["--list", "--section=post-data", opts.dumpPath]);
  if (listing.code !== 0) {
    const detail = listing.stderr.trim().replace(/\s+/g, " ").slice(0, 200) || "(no stderr)";
    const postData = { expectedSkips: 0, failures: [`pg_restore --list exited with code ${listing.code}: ${detail}`] };
    return { preData, postData, ok: false };
  }
  const listDir = await mkdtemp(join(tmpdir(), "backupdrill-restore-"));
  const forgetListDir = onInterrupt(() => rm(listDir, { recursive: true, force: true }).catch(() => {}));
  let orphanedForeignKeys: OrphanedForeignKey[] | undefined;
  try {
    const postEntries = listing.stdout.split("\n").filter((line) => /^\d+;/.test(line));
    // 两端都在备份里的外键不交给 pg_restore,最后由 addForeignKeys 加:与真实恢复同一套判定
    const deferred = await deferredForeignKeys(bin, opts.dumpPath, postEntries, listDir);
    const passes: ClassifiedPass[] = [];
    if (!parallel) {
      const args = ["--section=post-data", ...common];
      if (deferred.lines.size) {
        const listFile = join(listDir, "post-data.list");
        await writeFile(listFile, postEntries.filter((line) => !deferred.lines.has(line)).join("\n") + "\n");
        args.splice(1, 0, `--use-list=${listFile}`);
      }
      const second = await spawnPgRestore(bin, args, env, childOpts);
      passes.push(finalizePass(second.code, second.stderr, classifyBlocks(second.stderr, postDataAllow)));
    } else {
      const { indexBuilds, rest: allRest } = splitPostDataList(listing.stdout);
      const rest = allRest.filter((line) => !deferred.lines.has(line));
      if (indexBuilds.length) {
        const listFile = join(listDir, "index-builds.list");
        await writeFile(listFile, indexBuilds.join("\n") + "\n");
        const run = await spawnPgRestore(
          bin,
          ["--section=post-data", `--use-list=${listFile}`, "--verbose", ...jobsArg, ...common],
          env,
          childOpts
        );
        // 退出码 0 = 一个错都没有。出过错时不读交错的报错正文,只取出错条目的 dumpId,把这些条目
        // 单连接重跑、照单连接的规则分类:一条 CREATE INDEX / ADD CONSTRAINT 失败不留半成品,
        // 重跑得到的就是 jobs=1 时的结论(交叉审查:引用托管 schema 函数的索引在单连接时是预期
        // 跳过,并行时不能因此判失败;也不能靠忽略"已存在"去猜哪些建好了,沙箱里预装的扩展
        // 对象会和用户索引撞名)。资源原因偶发失败的条目,重跑成功即通过,和单连接本来一样。
        if (run.code !== 0) {
          const failedIds = failedTocEntries(run.stderr);
          const failed = indexBuilds.filter((line) => failedIds.has(line.slice(0, line.indexOf(";"))));
          // 被信号杀死、没有汇总行(中途致命退出,后面的条目根本没跑)、或认不出任何出错条目:
          // 都说明这一遍没走完或没法归因,直接失败,不重跑
          // 出错条目的编号即使被用户 SQL 冒充,也只会多重跑一条、让它报"已存在"而判失败,不会漏掉真错误
          const finished = run.code !== null && ignoredErrorTotal(run.stderr) !== null && failed.length > 0;
          if (!finished) {
            const detail = run.stderr.trim().replace(/\s+/g, " ").slice(-200) || "(no stderr)";
            passes.push({
              expectedSkips: 0,
              failures: [`parallel index builds did not finish cleanly (exit ${run.code ?? "signal"}): ${detail}`],
            });
          } else {
            const rerunFile = join(listDir, "index-builds-rerun.list");
            await writeFile(rerunFile, failed.join("\n") + "\n");
            const rerun = await spawnPgRestore(
              bin,
              ["--section=post-data", `--use-list=${rerunFile}`, ...common],
              env,
              childOpts
            );
            passes.push(finalizePass(rerun.code, rerun.stderr, classifyBlocks(rerun.stderr, postDataAllow)));
          }
        }
      }
      if (rest.length) {
        const listFile = join(listDir, "rest.list");
        await writeFile(listFile, rest.join("\n") + "\n");
        const run = await spawnPgRestore(bin, ["--section=post-data", `--use-list=${listFile}`, ...common], env, childOpts);
        passes.push(finalizePass(run.code, run.stderr, classifyBlocks(run.stderr, postDataAllow)));
      }
    }
    if (deferred.fks.length) {
      const client = await connectPg(opts.connString);
      try {
        const added = await addForeignKeys(client, deferred.fks, {
          allow: postDataAllow,
          stopOnError: false,
          commentSql: deferred.commentSql,
        });
        // 孤儿外键不算失败:真实恢复同样建成 NOT VALID、数据一行不少,演练报告里另列一项说明
        passes.push({ expectedSkips: added.expectedSkips, failures: added.failures });
        orphanedForeignKeys = added.orphaned;
      } finally {
        await client.end();
      }
    }
    let grants: GrantRestore | undefined;
    try {
      grants = await applyGrants(opts.connString, opts.grants);
    } catch (error) {
      passes.push({
        expectedSkips: 0,
        failures: [`setting grants for the Data API roles failed: ${(error as Error).message}`],
      });
    }
    const postData = mergePasses(passes);
    return { preData, postData, ok: postData.failures.length === 0, orphanedForeignKeys, grants };
  } finally {
    await rm(listDir, { recursive: true, force: true });
    forgetListDir();
  }
}

/**
 * 逐块读 `pg_restore --data-only -f -` 的输出,判断某张表的 COPY 段有没有数据行。
 * 返回一个喂数据的函数:能下结论时返回 "rows" / "empty",确定查不清返回 "unknown",
 * 还要更多输出返回 null。纯函数,方便单测。
 *
 * 只按 \n 切行,不用 readline:readline 把 \r 也当换行(引号名里可以有 \r),还会把一整行数据
 * 读进内存(大 bytea 行能有几百 MB)。COPY 头之后只看紧跟着的几个字符。
 * 带引号的名字里还可以有换行(列名里甚至能写 FROM stdin; 和 \.),COPY 头就会跨行:攒到引号配平、
 * 以 FROM stdin; 结尾为止,再按 COPY 头的语法解析、核对是不是这张表(同 scanDumpData)。
 */
export function copyDataProbe(
  schema: string,
  table: string
): (chunk: string) => "rows" | "empty" | "unknown" | null {
  let buffer = "";
  let header: string | null = null;
  let inData = false;
  return (chunk) => {
    buffer += chunk;
    for (;;) {
      if (inData) {
        // 结束符一行只有 \.;数据里以 \. 开头的值会被转义成 \\.,不会混淆
        if (buffer.startsWith("\\.\n")) return "empty";
        if (!"\\.\n".startsWith(buffer)) return "rows";
        return null; // 字符还不够判断
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return buffer.length + (header?.length ?? 0) > MAX_COPY_HEADER ? "unknown" : null;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (header === null && !line.startsWith("COPY ")) continue;
      header = header === null ? line : `${header}\n${line}`;
      const balanced = (header.split('"').length - 1) % 2 === 0;
      if (!(balanced && header.endsWith(" FROM stdin;"))) {
        if (header.length > MAX_COPY_HEADER) return "unknown";
        continue;
      }
      const parsed = parseCopyHeader(header);
      header = null;
      if (!parsed || parsed.table.schema !== schema || parsed.table.name !== table) return "unknown";
      inData = true;
    }
  };
}

/**
 * 这张表在 dump 里有没有数据行(判断见 copyDataProbe)。拿到答案就停掉 pg_restore,不读完整份 dump。
 * 没有 COPY 段(matview 的数据是 REFRESH)、COPY 头读不懂或不是这张表、pg_restore 起不来或出错,
 * 都返回 "unknown",由调用方按"查不清"处理。
 */
export async function tableDataInDump(
  dumpPath: string,
  schema: string,
  table: string
): Promise<"rows" | "empty" | "unknown"> {
  if (interrupted()) return "unknown";
  // 没有安全修复(或读不到版本)的 pg_restore 不启动:按"查不清"处理
  // 二进制和环境只取一次,查版本和启动用同一份
  const bin = resolvePgRestoreBin();
  const childEnv = libpqChildEnv();
  try {
    await guardArchiveTool("pg_restore", bin, childEnv);
  } catch {
    return "unknown";
  }
  if (interrupted()) return "unknown";
  return new Promise((resolve) => {
    // -n/-t 在 pg_restore 里是精确名,不是 pg_dump 那种模式;不连库,只往 stdout 出 SQL。
    // 和 pgRestoreOutput 一样钉 C locale
    const proc = spawn(
      bin,
      ["--data-only", `--schema=${schema}`, `--table=${table}`, "--file=-", dumpPath],
      { stdio: ["ignore", "pipe", "ignore"], env: childEnv }
    );
    const forget = stopOnInterrupt(proc);
    const probe = copyDataProbe(schema, table);
    let answer: "rows" | "empty" | "unknown" | null = null;
    // 按流解码:多字节字符可能被拆在两块里
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (answer !== null) return;
      answer = probe(chunk);
      if (answer !== null) proc.kill("SIGTERM");
    });
    proc.on("error", () => {
      forget();
      resolve("unknown");
    });
    // 拿到答案后是我们自己停的,退出码不看;没拿到答案就退出(出错或没有 COPY 段)= 查不清
    proc.on("close", () => {
      forget();
      resolve(answer ?? "unknown");
    });
  });
}

/**
 * 逐块读 `pg_restore --data-only -f -` 的整份输出,数出每个 COPY 段的数据行数(键 = tableKey)。
 * 返回喂数据的 feed 和收尾的 finish;读不懂的 COPY 头、超长的头、没收尾的 COPY 段都让 finish 返回 null:
 * 数不准就不给数,绝不拿半截结果去比。纯函数,方便单测。
 *
 * COPY 文本格式里一行就是一条记录(值里的换行被转义成 \n),所以数 \n 就是数行;结束符是只有 \. 的一行,
 * 数据里以 \. 开头的值会被转义成 \\.。数据行只记前三个字符,不缓存整行:大 bytea 行能有几百 MB。
 * COPY 头的多行拼接和解析与 copyDataProbe 相同(带引号的名字里可以有换行)。
 */
export function copyRowCounter(): { feed(chunk: string): void; finish(): Map<string, number> | null } {
  const counts = new Map<string, number>();
  let broken = false;
  // 不在数据段时:当前行已读到的内容(只在它可能是 COPY 头时才攒),以及攒到一半的多行 COPY 头
  let line = "";
  let skippingLine = false;
  let header: string | null = null;
  // 在数据段时:正在数的表、已数的行数、当前行的前三个字符
  let current: string | null = null;
  let rows = 0;
  let linePrefix = "";

  const endOfHeaderLine = (complete: string) => {
    header = header === null ? complete : `${header}\n${complete}`;
    const balanced = (header.split('"').length - 1) % 2 === 0;
    if (!(balanced && header.endsWith(" FROM stdin;"))) {
      if (header.length > MAX_COPY_HEADER) broken = true;
      return;
    }
    const parsed = parseCopyHeader(header);
    header = null;
    if (!parsed) {
      broken = true;
      return;
    }
    current = tableKey(parsed.table);
    rows = 0;
    linePrefix = "";
  };

  return {
    feed(chunk) {
      let at = 0;
      while (!broken && at < chunk.length) {
        const newline = chunk.indexOf("\n", at);
        const end = newline < 0 ? chunk.length : newline;
        if (current !== null) {
          if (linePrefix.length < 3) linePrefix += chunk.slice(at, Math.min(end, at + 3 - linePrefix.length));
          if (newline < 0) break;
          if (linePrefix === "\\.") {
            counts.set(current, (counts.get(current) ?? 0) + rows);
            current = null;
          } else {
            rows++;
          }
          linePrefix = "";
        } else if (skippingLine) {
          if (newline < 0) break;
          skippingLine = false;
        } else {
          line += chunk.slice(at, end);
          // 不在拼 COPY 头、这一行也不以 COPY 开头:SET、注释、setval、大对象数据,整行跳过不攒
          if (header === null && line.length >= 5 && !line.startsWith("COPY ")) {
            line = "";
            skippingLine = newline < 0;
            if (newline < 0) break;
          } else if ((header?.length ?? 0) + line.length > MAX_COPY_HEADER) {
            broken = true;
            break;
          } else if (newline >= 0) {
            const complete = line;
            line = "";
            if (header !== null || complete.startsWith("COPY ")) endOfHeaderLine(complete);
          }
        }
        at = end + 1;
      }
    },
    finish() {
      // 输出停在 COPY 段或 COPY 头中间 = pg_restore 没写完,不给数
      if (broken || current !== null || header !== null) return null;
      return counts;
    },
  };
}

/**
 * 备份文件里每张表的确切行数:让 pg_restore 把 dump 的数据段写成 SQL,边读边数(copyRowCounter)。
 * 只写 TABLE DATA 条目(--use-list):序列的 setval、大对象这些 SQL 里有字符串字面量,
 * 带换行的名字能在里面造出一行以 "COPY " 开头的假头,混进来就会多数行。
 * 不连库,也不碰源库。matview 的数据是 REFRESH、分区父表没有自己的数据,都不会出现在结果里。
 * pg_restore 起不来、出错退出、被中断,或者输出读不懂,都返回 null,由调用方按"数不出来"处理。
 */
export async function countRowsInDump(dumpPath: string, signal?: AbortSignal): Promise<Map<string, number> | null> {
  // 绝不抛错:调用方是在逐表 count(*) 之前就把它挂在后台的,临时目录建不了、写不进、删不掉,
  // 都只能落成"数不出来",不能变成没人接的 rejection 把演练进程带崩
  try {
    return await countRowsInDumpOrThrow(dumpPath, signal);
  } catch {
    return null;
  }
}

async function countRowsInDumpOrThrow(dumpPath: string, signal?: AbortSignal): Promise<Map<string, number> | null> {
  if (interrupted() || signal?.aborted) return null;
  const bin = resolvePgRestoreBin();
  let listing: { code: number | null; stdout: string };
  try {
    listing = await pgRestoreOutput(bin, ["--list", dumpPath], { signal });
  } catch {
    return null;
  }
  if (listing.code !== 0) return null;
  const dataEntries = listing.stdout.split("\n").filter((line) => /^\d+; 0 \d+ TABLE DATA /.test(line));
  if (dataEntries.length === 0) return new Map();
  if (signal?.aborted) return null;
  const listDir = await mkdtemp(join(tmpdir(), "backupdrill-rowcount-"));
  try {
    const listFile = join(listDir, "table-data.list");
    await writeFile(listFile, dataEntries.join("\n") + "\n");
    // 建临时目录、写清单的这两步里也可能被叫停。abort 事件已经发过,后面挂的监听收不到,
    // 不在这里再看一眼,起来的 pg_restore 就会把整份 dump 读完。这一眼和下面挂监听在同一拍里,中间没有空档
    if (signal?.aborted) return null;
    // 每次启动前都查一遍实际要用的二进制(和上面列目录那次之间,PATH 或安装可能变了)
    const childEnv = libpqChildEnv();
    await guardArchiveTool("pg_restore", bin, childEnv);
    if (signal?.aborted) return null;
    return await new Promise((resolve) => {
      // 和 pgRestoreOutput 一样钉 C locale
      const proc = spawn(bin, ["--data-only", `--use-list=${listFile}`, "--file=-", dumpPath], {
        stdio: ["ignore", "pipe", "ignore"],
        env: childEnv,
      });
      const forget = stopOnInterrupt(proc);
      const counter = copyRowCounter();
      // 按流解码:多字节字符可能被拆在两块里
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk: string) => counter.feed(chunk));
      let settled = false;
      const settle = (result: Map<string, number> | null) => {
        if (settled) return;
        settled = true;
        forget();
        resolve(result);
      };
      // 调用方叫停(演练别处已经失败):停掉 pg_restore,不在后台把整份 dump 读完
      const stop = () => proc.kill("SIGTERM");
      signal?.addEventListener("abort", stop, { once: true });
      proc.on("error", () => settle(null));
      proc.on("close", (code) => {
        signal?.removeEventListener("abort", stop);
        settle(code === 0 && !signal?.aborted ? counter.finish() : null);
      });
    });
  } finally {
    await rm(listDir, { recursive: true, force: true });
  }
}
