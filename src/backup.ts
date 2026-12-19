import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { promisify } from "node:util";
import type { Client } from "pg";
import type { BackupConfig } from "./config.js";
import { s3SnapshotStore, type DumpUpload, type SnapshotStore, type SnapshotWriter } from "./snapshot-store.js";
import { MANIFEST_SCHEMA_VERSION } from "./manifest.js";
import type { AuthSection, BucketAttrs, ExtensionInfo, Manifest, TableStat } from "./manifest.js";
import {
  AUTH_DUMP_MAX_BYTES,
  AUTH_TABLES,
  authDumpArgs,
  connectCancellable,
  exportSharedSnapshot,
  inspectAuth,
  manualAuthObjects,
  plainSchemaName,
  redactValues,
  type AuthMode,
  type SharedSnapshot,
} from "./auth-backup.js";
import { scrubPendingAuthTokens } from "./auth-archive.js";
import { syncStorage, StorageSyncError, type StorageNotCopiedReason, type StorageSyncOptions } from "./storage.js";
import { inspectBucketAttrs } from "./storage-catalog.js";
import { projectRefOf, refFromStorageEndpoint, assertNoHostOverride } from "./restore-engine.js";
import { log } from "./log.js";
import { TOOL_VERSION } from "./version.js";
import { parsePgDumpMajor } from "./pgbin.js";
import { relationBytes } from "./estimate.js";
import {
  captureIdentifiedGrants, captureIdentifiedGrantsInTransaction, grantsHeldThroughout, type GrantedObject, type IdentifiedGrants,
} from "./grants.js";
import { captureRoleNames, readRoleNames, rolesSeenThroughout } from "./policy-roles.js";
import { readStoragePolicies, settleStoragePolicies } from "./storage-policies.js";
import { resolveSchemaPatterns, schemaNamesText } from "./schema-patterns.js";

// 解析函数搬到了 pgbin(演练与恢复都要读 pg_restore 版本,放这里会成环);保留旧出口
export { parsePgDumpMajor };
import { dumpUrlFor, connectPg, isSupabaseHost } from "./supabase-ca.js";
import { credentialSafeDbArgs, libpqChildEnv, urlSslModeOf } from "./restore-engine.js";

const execFileAsync = promisify(execFile);

function majorOf(serverVersionNum: number): number {
  // server_version_num: 150004 → 15,  170002 → 17
  return Math.floor(serverVersionNum / 10000);
}

/**
 * 能备份的最老服务端:PostgreSQL 11,读授权要 pg_proc.prokind(11 起才有)。再老的库以前会在备份半途报一句
 * "column does not exist",现在动手之前就挡。Supabase 的项目都在 15 以上,这条只挡自建的老库
 */
export const MIN_SERVER_VERSION_NUM = 110000;
/** 另备 Auth 用户(auth.dump)要 12:检查 auth.users 用到 pg_attribute.attgenerated(12 起才有) */
export const MIN_AUTH_SERVER_VERSION_NUM = 120000;


async function pgDumpVersion(bin: string, signal?: AbortSignal): Promise<{ raw: string; major: number }> {
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], signal ? { signal } : {});
    const raw = stdout.trim();
    const major = parsePgDumpMajor(raw);
    if (major === null) throw new Error(`Unrecognized pg_dump version string: ${raw}`);
    return { raw, major };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error(
        `pg_dump not found (looked for "${bin}"). Install the PostgreSQL client ` +
          `matching your server's major version, or set BACKUPDRILL_PG_DUMP to its path.`
      );
    }
    throw error;
  }
}

/** pg_dump 主版本必须 ≥ 服务端,否则转储会失败或不完整(PRD §4.2) */
async function pgDumpFor(bin: string, serverVersionNum: number, signal?: AbortSignal): Promise<{ raw: string; major: number }> {
  const pgd = await pgDumpVersion(bin, signal);
  const serverMajor = majorOf(serverVersionNum);
  if (pgd.major < serverMajor) {
    throw new Error(
      `pg_dump is v${pgd.major} but the server is v${serverMajor}. ` +
        `pg_dump must be >= the server major version. Install postgresql-client-${serverMajor} ` +
        `(or newer) and/or point BACKUPDRILL_PG_DUMP at it.`
    );
  }
  return pgd;
}

interface DbFacts {
  serverVersion: string;
  serverVersionNum: number;
  /** 备份范围(pg_dump 的 --schema 模式)在源库上解析出来的 schema 名字,见 schema-patterns.ts */
  schemas: string[];
  /** 主 dump 会带上的 Auth 表(auth.users / auth.identities 里的哪几张);auth 不在 schemas 里时为空 */
  authTablesDumped: string[];
  tables: TableStat[];
  extensions: ExtensionInfo[];
  /** 要转储的表的磁盘占用;量不出来时为 null(只影响分片大小,不影响备份本身) */
  relationBytes: number | null;
}

async function inspectDatabase(
  databaseUrl: string,
  patterns: string[]
): Promise<DbFacts> {
  // Supabase 主机 → 用打包的根 CA 做 verify-full(pooler 证书自签、不在系统信任库);
  // 非 Supabase(本 CLI 不限制目标)→ 保持默认,别把开源用户挡在门外
  const client = await connectPg(databaseUrl);
  try {
    return await inspectWith(client, patterns);
  } finally {
    await client.end();
  }
}

/**
 * 在调用方导出的快照里读元数据和授权(增量备份的钩子路径):主 dump 也导入这个快照,manifest 记的表、扩展、授权
 * 和 dump 里的就是同一刻。快照导入不了(多半是经连接池、或调用方已经放掉了)返回 null,调用方整次按普通方式备份
 */
async function inspectUnderSnapshot(
  databaseUrl: string,
  patterns: string[],
  snapshotId: string
): Promise<{ db: DbFacts; grants: IdentifiedGrants[]; roles: string[] } | null> {
  // 连接、开事务、导入快照、读,哪一步出错都退回普通方式备份:这是钩子路径多开的一条连接,
  // 它一时连不上(连接池满了、网络抖一下)不能让客户这次本来能成功的全量失败
  let client: Client | undefined;
  try {
    client = await connectPg(databaseUrl);
    await client.query("begin isolation level repeatable read read only");
    // SET TRANSACTION SNAPSHOT 不收参数,只能拼进语句:快照号在 runBackup 入口按格式核过、取成固定的字符串,这里再按 SQL 字面量转义
    await client.query(`set transaction snapshot '${snapshotId.replace(/'/g, "''")}'`);
    const db = await inspectWith(client, patterns, { inTransaction: true });
    // 不能用 captureIdentifiedGrants:它自己开、自己提交事务,会提前结束这个导入了快照的事务
    const grants = await captureIdentifiedGrantsInTransaction(client, db.schemas);
    // 访问规则点名的角色也在这个快照里读一次:dump 里的规则就是这一刻的
    const roles = await captureRoleNames(client, db.schemas);
    return { db, grants, roles };
  } catch (error) {
    // 快照导入不了,或者快照里读不通(比如备份范围的 schema 是快照之后才建的):整次按普通方式备份,
    // 普通路径照今天的规矩读、照今天的规矩报错
    log.warn(`Couldn't read the database under the incremental snapshot (${shortReason(error)}); backing it up the usual way.`);
    return null;
  } finally {
    if (client) {
      await client.query("rollback").catch(() => {});
      await client.end().catch(() => {});
    }
  }
}

async function inspectWith(client: Client, patterns: string[], opts: { inTransaction?: boolean } = {}): Promise<DbFacts> {
  {
    const version = await client.query<{ server_version: string }>(
      "show server_version"
    );
    const versionNum = await client.query<{ server_version_num: string }>(
      "show server_version_num"
    );
    if (Number(versionNum.rows[0].server_version_num) < MIN_SERVER_VERSION_NUM) {
      throw new Error(
        `This database runs PostgreSQL ${version.rows[0].server_version}. BackupDrill backs up PostgreSQL 11 or newer ` +
          `(12 or newer for a separate auth.dump).`
      );
    }
    const schemas = await resolveSchemaPatterns(client, patterns);
    // 只统计将被 dump 的 schema,manifest 才与转储内容一致。
    // 口径 = pg_class relkind in ('r','p','m'):普通表 + 分区父表 + 物化视图,
    // 与 pg_dump 实际转储的关系集合一致,且必须与 drill 校验端(verifyRestored)
    // 用同一查询——两端口径不同曾导致含 matview 的库演练必然误报 FAIL。
    // 行数估算仍取 n_live_tup(planner 统计);分区父表本身不存行,天然为 0。
    const tables = await client.query<{
      schema: string;
      name: string;
      estimated_rows: string;
    }>(
      `select n.nspname as schema, c.relname as name,
              coalesce(s.n_live_tup, 0) as estimated_rows
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         left join pg_stat_all_tables s on s.relid = c.oid
        where c.relkind in ('r', 'p', 'm')
          and n.nspname = any($1::text[])
        order by 1, 2`,
      [schemas]
    );
    const authTablesDumped = await authTablesIn(client, schemas);
    // 非内置扩展清单(排除必装的 plpgsql):--schema 转储不含 CREATE EXTENSION,
    // 演练沙箱要靠它在恢复前把扩展类型(如 vector)装回来
    const extensions = await client.query<ExtensionInfo>(
      `select e.extname as name, e.extversion as version, n.nspname as schema
         from pg_extension e
         join pg_namespace n on n.oid = e.extnamespace
        where e.extname <> 'plpgsql'
        order by e.extname`
    );
    // 量体积失败不该让备份失败:分片退回保底值,200 GiB 以内的转储照常上传
    let measuredBytes: number | null = null;
    // 在事务里(调用方的快照)量体积出错会让整个事务作废,后面读授权就跟着失败:用保存点隔开
    if (opts.inTransaction) await client.query("savepoint measure_size");
    try {
      measuredBytes = await relationBytes(client, schemas);
      if (opts.inTransaction) await client.query("release savepoint measure_size");
    } catch (error) {
      if (opts.inTransaction) await client.query("rollback to savepoint measure_size");
      log.warn(
        `Could not measure database size (${(error as Error).message}); ` +
          `uploading with the baseline part size, which fits a dump of up to 200 GiB.`
      );
    }
    return {
      serverVersion: version.rows[0].server_version,
      serverVersionNum: Number(versionNum.rows[0].server_version_num),
      schemas,
      authTablesDumped,
      tables: tables.rows.map((r) => ({
        schema: r.schema,
        name: r.name,
        estimatedRows: Number(r.estimated_rows),
      })),
      extensions: extensions.rows,
      relationBytes: measuredBytes,
    };
  }
}

/**
 * 备份范围带上 auth 时,两张 Auth 表会不会进主 dump 决定这次算不算备了 Auth 用户(见 planAuth)。
 * 只算普通表:分区表的行在各个分区里,分区可以建在备份范围之外的 schema,pg_dump 只按 schema 导出;
 * 扩展自己的表 pg_dump 不导出,也不算。Supabase 的这两张表都是普通表。auth 不在范围里时为空
 */
async function authTablesIn(client: Client, schemas: string[]): Promise<string[]> {
  if (!schemas.includes("auth")) return [];
  const { rows } = await client.query<{ name: string }>(
    `select c.relname as name
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'auth' and c.relname = any($1::text[]) and c.relkind = 'r'
        and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_catalog.pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')`,
    [[...AUTH_TABLES]]
  );
  return rows.map((r) => r.name);
}

async function readSchemaNames(databaseUrl: string, patterns: string[]): Promise<string[]> {
  const client = await connectPg(databaseUrl);
  try {
    return await resolveSchemaPatterns(client, patterns);
  } finally {
    await client.end();
  }
}

async function readGrants(databaseUrl: string, schemas: string[]): Promise<IdentifiedGrants[]> {
  const client = await connectPg(databaseUrl);
  try {
    return await captureIdentifiedGrants(client, schemas);
  } finally {
    await client.end();
  }
}

/**
 * 主 dump 的 pg_dump 参数。patterns 是用户写的 --schema 模式,原样交给 pg_dump(为什么不换成解析出的名字见
 * schema-patterns.ts)。snapshotId 省略时与 2.10.0 之前逐字一致(Auth 关闭时就是这样)
 */
export function mainDumpArgs(patterns: string[], snapshotId?: string): string[] {
  return [
    "--format=custom",
    "--no-owner",
    "--no-privileges",
    ...(snapshotId ? [`--snapshot=${snapshotId}`] : []),
    ...patterns.map((s) => `--schema=${s}`),
  ];
}

class AuthDumpTooLarge extends Error {}

/** 等 p 最多 ms 毫秒(到点就不等了,p 仍在后台结束);谁先完成都会清掉计时器,不拖住进程退出 */
async function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    p.then(() => {}, () => {}),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  clearTimeout(timer);
}

/**
 * 增量备份的调用方(托管 worker 的影子期与基线,PRD 增补《大库增量备份》§3.2)给引擎的钩子。不传时备份与之前逐字节一致。
 */
export interface IncrementalHooks {
  /** 调用方已导出并一直持有的快照:主 dump(开了 Auth 时 Auth dump 也是)导入它。快照的生命周期归调用方 */
  snapshotId: string;
  /**
   * 主 dump 字节流的副本(和上传的是同一批字节、同样的顺序),调用方用来在途解析真值,不落盘、不多读源库。
   * 每次尝试导出都会调用一次;那次失败时交出去的流会带错结束,只有最后一次成功的那份算数。
   * 不施加背压:积压超过 TAP_BUFFER_LIMIT 就单独断开副本(带错结束),备份照常完成,这份副本作废。
   * 调用方的回调抛错或返回失败的 Promise 也只作废副本,不影响备份
   */
  tap?: (copy: Readable) => void;
  /**
   * 主 dump 最终导入了这个快照(snapshot),还是回退成了普通导出(plain,这份全量不能入链,PRD §3.2)。
   * 导到一半连接被断、要整份重导时也报 plain,这时第一份副本已经交出过字节,会带错结束
   */
  onDumpMode?: (mode: "snapshot" | "plain") => void;
  /**
   * 主 dump 的 pg_dump 进程退出了:全量对源库的整表读取结束。调用方据此叫停还没读完的旁路读取
   * (PRD §3.10:只在全量自己的读窗口里读)。之后引擎还有上传、Storage 同步,也还会连源库做几条轻量的核对
   * (结构名单、授权)。每次尝试都调一次;回调出错只记一句,不影响备份
   */
  onDumpReadEnd?: () => void;
  /**
   * 引擎不再需要调用方的快照了,调用方这时才可以放掉自己持有的快照(早放会让还没起步的 Auth dump 导入失败)。
   * 通常在每次尝试的主 pg_dump 退出后发(开了 Auth 时 Auth dump 也已导入快照或结束)。
   * 例外:引擎一开始就发现快照用不了(读元数据时导入不了)时,在任何 pg_dump 启动之前只发这一次,之后的尝试不再发。
   * 另备 auth.dump 时(2.16.3 起),Auth 用不了调用方的快照(Auth 导入不了它,或主 dump 在它里面没起来),
   * 引擎改用自己的快照照常备上 Auth:改之前先报 plain、发这一次,之后的尝试不再发(主 dump 没起来那次自己可能已经发过,
   * 调用方会收到两次)。所以它不代表读库已经结束:读库结束以 onDumpReadEnd 为准。回调出错只记一句
   */
  onSnapshotReleasable?: () => void;
}

/** 副本流最多积压这么多字节;调用方的解析掉队时宁可丢掉副本,也不能让 worker 内存跟着整份 dump 涨 */
export const TAP_BUFFER_LIMIT = 64 * 1024 * 1024;

/** 给一次主 dump 尝试开一个副本流;没有钩子时返回 undefined */
function openTap(hooks: IncrementalHooks | undefined): Readable | undefined {
  let copy: Readable | undefined;
  callHook(() => {
    // 没有 tap 就不建副本;有 getter 时只读一次,再把 hooks 作为 this 调用
    const tap = hooks?.tap;
    if (!tap) return;
    // 只有可读端的缓冲:积压就是还没被读走的字节数,每个字节只算一次(PassThrough 的两端缓冲会把同一块算两次)
    copy = new Readable({ read() {} });
    // 副本那一侧出错不能连累备份本身:错误只交给调用方自己的消费者
    copy.on("error", () => {});
    return Reflect.apply(tap, hooks, [copy]);
  }, (error) => {
    if (!copy) {
      warnHookFailed(error);
      return;
    }
    let failure: Error;
    try {
      failure = error instanceof Error ? error : new Error(String(error));
    } catch {
      failure = new Error(undefined, { cause: error });
    }
    copy.destroy(failure);
  });
  return copy;
}

/** 把一块主 dump 字节交给副本;放进去之后按还没被读走的字节算积压,超限就只断开副本(最后一块也算) */
export function feedTap(tap: Readable | undefined, chunk: Buffer): void {
  if (!tap || tap.destroyed) return;
  // 副本拿自己的一份:调用方的消费者改了缓冲区,也改不到上传的字节(manifest 的校验和按上传的算)
  tap.push(Buffer.from(chunk));
  if (tap.readableLength > TAP_BUFFER_LIMIT) {
    tap.destroy(new Error(`the incremental tap fell more than ${TAP_BUFFER_LIMIT} bytes behind the dump`));
  }
}

/** 在同一处接住钩子 getter、同步回调和 async 回调的错误,以免打断备份 */
function callHook(run: () => unknown, onError = warnHookFailed): void {
  try {
    Promise.resolve(run()).catch(onError);
  } catch (error) {
    onError(error);
  }
}

/** 主 pg_dump 退出:通知读完了;没有别的进程还要用调用方的快照时,同时通知可以放掉快照 */
function notifyDumpReadEnd(hooks: IncrementalHooks | undefined, releasable: Promise<void> = Promise.resolve()): void {
  callHook(() => hooks?.onDumpReadEnd?.());
  void releasable.then(() => callHook(() => hooks?.onSnapshotReleasable?.()));
}

/** 钩子回调出错只记一句;错误对象连转成字符串都会抛错(比如 Object.create(null))时用固定的说法,不能把错误传出去 */
function warnHookFailed(error: unknown): void {
  let reason: string;
  try {
    reason = shortReason(error);
  } catch {
    reason = "unreadable error";
  }
  log.warn(`The incremental backup hook failed (${reason}); the backup itself is unaffected.`);
}

/** 通知调用方 dump 的模式;回调出错只记一句,不能打断备份和 Auth 的收尾 */
function notifyDumpMode(hooks: IncrementalHooks | undefined, mode: "snapshot" | "plain"): void {
  callHook(() => hooks?.onDumpMode?.(mode));
}

/**
 * pg_dump 子进程的连接参数,主 dump 和调用方自己起的 pg_dump(增量备份的结构导出)共用这一份:
 * Supabase 主机才改写成 sslmode=verify-full + sslrootcert=<打包CA临时文件>;凭据不进 argv(D6,argv 对同机任何进程的 `ps` 可见),
 * 先改写 SSL 再拆密码,密码经 PGPASSWORD 交给 libpq;环境剔除改写目标/身份的 PG* 变量,pg_dump 只认 --dbname 里的 URL(TLS 策略等保留)
 */
export function pgDumpConnection(databaseUrl: string): { args: string[]; env: NodeJS.ProcessEnv } {
  // 和 runBackup 入口同一道检查:URL 里的 host/hostaddr/service 等会让 pg_dump 连到和调用方核对过的不同的库
  assertNoHostOverride(databaseUrl);
  const { url, env } = credentialSafeDbArgs(dumpUrlFor(databaseUrl));
  return {
    args: ["--dbname", withTcpKeepalives(url)],
    env: libpqChildEnv(env, process.env, { supabaseHost: isSupabaseHost(databaseUrl), urlSslMode: urlSslModeOf(url) }),
  };
}

/**
 * pg_dump 的 TCP keepalive:libpq 默认开着 keepalive,但空闲多久才探测取操作系统的值(Linux 是 2 小时)。
 * 大表 COPY 时上传一侧有背压,pg_dump 会停下不读 socket;中间的 NAT、负载均衡或连接池(Supavisor)
 * 看到一段时间没有流量就可能把连接掐掉,pg_dump 随后报 "SSL connection has been closed unexpectedly"。
 * 改成 30 秒空闲就探测、每 10 秒一次、连续 6 次没回应才算断,让中间设备一直看得到这条连接在用。
 * 只补连接串里没写的项(用户自己写了就按用户的),libpq 的 keyword 形态原样返回。
 */
export const PG_DUMP_KEEPALIVES: Readonly<Record<string, string>> = {
  keepalives: "1",
  keepalives_idle: "30",
  keepalives_interval: "10",
  keepalives_count: "6",
};

export function withTcpKeepalives(connString: string): string {
  let url: URL;
  try {
    url = new URL(connString);
  } catch {
    return connString;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return connString;
  const missing = Object.entries(PG_DUMP_KEEPALIVES).filter(([key]) => !url.searchParams.has(key));
  if (!missing.length) return connString;
  // 直接接在查询串后面,不用 searchParams.set:它会重写其余参数(%20 变 +),libpq 不把 + 当空格,options 之类会被改坏
  const added = missing.map(([key, value]) => `${key}=${value}`).join("&");
  url.search = url.search ? `${url.search}&${added}` : `?${added}`;
  return url.toString();
}

/**
 * pg_dump 的连接中途被断(不是被拒、不是 SQL 错误):Supavisor/网络掐断、服务端重启等,重来一次大多能成。
 * 认证失败、权限不够、找不到表这类重来也没用的不算。只认 pg_dump 自己的报错:上传一侧也会报连接被重置,那不是源库断线
 */
export function connectionDropped(error: unknown): boolean {
  const text = String((error as Error)?.message ?? error);
  if (!text.startsWith("pg_dump exited with code")) return false;
  return /SSL connection has been closed unexpectedly|server closed the connection unexpectedly|could not receive data from server|connection to server was lost|Connection reset by peer|SSL SYSCALL error: EOF detected|terminating connection due to administrator command/i.test(
    text
  );
}

/**
 * 断线后重读元数据时,源库一时连不上或又断了(正在重启、网络还没恢复):过一会儿再试有意义。
 * 只用在连源库的查询上,不拿来判断上传的错误。08* 是连接类错误,57P01–57P03 是服务端正在关闭、崩溃恢复、还没起来
 */
export function sourceUnreachable(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && /^(08...|57P0[123]|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/.test(code)) return true;
  return /^(Connection terminated|timeout expired)/i.test(String(message ?? ""));
}

/** 主 dump 断线后整份重导前等多久(导出供测试调短);最多重导的次数 = 数组长度 */
export const DROPPED_CONNECTION_RETRY_DELAYS_MS: number[] = [30_000, 120_000];

/**
 * 流式跑 pg_dump,边写快照边算 sha256 与字节数。返回校验和与大小。
 * onFirstByte:pg_dump 先导入快照才会吐出第一个字节,调用方据此尽早释放导出快照的连接。
 * maxBytes:超过就中止(只用于 auth.dump)。
 */
async function streamPgDump(opts: {
  databaseUrl: string;
  pgDumpBin: string;
  args: string[];
  upload: (body: Readable) => DumpUpload;
  onFirstByte?: () => void;
  maxBytes?: number;
  signal?: AbortSignal;
  endOnlyOnSuccess?: boolean;
  /** endOnlyOnSuccess 时,上传流正常结束(整份归档都交给了上传)的那一刻 */
  onBodyEnded?: () => void;
  /** 失败时等上传中止最多 5 秒(Auth 那些新路径用;主 dump 的老路径不传,照旧等到中止完成) */
  boundedCleanup?: boolean;
  /**
   * 上传前改写 pg_dump 的输出(只有 auth.dump 用:抹掉待处理的 token,见 auth-archive.ts)。
   * 字节数、sha256、大小上限都按改写后的内容算,和桶里的文件一致。要求同时传 endOnlyOnSuccess
   */
  rewrite?: (stdout: Readable) => Readable;
  /** 字节流副本(增量备份的在途解析用,见 IncrementalHooks.tap):成功才正常结束,失败带错结束 */
  tap?: Readable;
  /** pg_dump 进程退出(读源库结束)时调用一次,不管成败(见 IncrementalHooks.onDumpReadEnd) */
  onReadEnd?: () => void;
}): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (bytes === 0) opts.onFirstByte?.();
      hash.update(chunk);
      bytes += chunk.length;
      feedTap(opts.tap, chunk);
      if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
        cb(new AuthDumpTooLarge(`archive is larger than ${opts.maxBytes} bytes`));
        return;
      }
      cb(null, chunk);
    },
  });
  // 中止、超限时会带错 destroy 这个流;上传一侧若没在读它,没人接的 error 事件会让整个进程崩掉。
  // 错误本身由下面 dumpDone / upload.done 的 Promise 报出来,这里只需要接住
  meter.on("error", () => {});

  // pg_dump(libpq):Supabase 主机才改写成 sslmode=verify-full + sslrootcert=<打包CA临时文件>
  // 凭据不进 argv(D6):argv 对同机任何进程的 `ps` 可见。与恢复路径同一个函数——
  // 先改写 SSL 再拆密码,密码经 PGPASSWORD 交给 libpq
  const connection = pgDumpConnection(opts.databaseUrl);
  const dump = spawn(opts.pgDumpBin, [...opts.args, ...connection.args], { stdio: ["ignore", "pipe", "pipe"], env: connection.env });
  // 调用方要求停下(例如主 dump 失败了、或 Auth 等太久):杀掉 pg_dump,并直接中止上传和数据流——
  // pg_dump 可能早已退出、卡住的是上传,只杀进程停不下来
  let upload: DumpUpload | null = null;
  const onAbort = () => {
    dump.kill("SIGKILL");
    meter.destroy(new Error("stopped by the caller"));
    void upload?.abort().catch(() => {});
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  let stderr = "";
  dump.stderr.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  // endOnlyOnSuccess(主 dump 和 auth.dump 都传):pg_dump 成功退出才结束上传流,失败就带错中断,上传因此完不成——
  // 不在用户桶里留下一个空的或半截的归档,也不会晚到盖掉重导的那份
  const output = opts.rewrite ? opts.rewrite(dump.stdout) : dump.stdout;
  output.pipe(meter, { end: !opts.endOnlyOnSuccess });
  if (opts.endOnlyOnSuccess) {
    // 改写的那一步要把最后一段也交给 meter 才算完:pg_dump 0 退出 + 改写端读完,两样都到了才结束上传流
    const rewriteFinished = opts.rewrite
      ? new Promise<void>((resolve) => output.once("end", resolve))
      : Promise.resolve();
    dump.on("close", (code) => {
      if (code === 0) {
        void rewriteFinished.then(() => {
          // 已经被叫停、上传流已销毁的,不算交完整了(end 对销毁的流不起作用)
          if (meter.destroyed) return;
          opts.onBodyEnded?.();
          meter.end();
        });
      }
      else meter.destroy(new Error(`pg_dump exited with code ${code}`));
    });
  }
  if (opts.rewrite) {
    // 改写失败 = 没能抹干净:这份归档绝不能上传成功。pg_dump 自己中途失败时改写端也会先报"归档被截断",
    // 那时等它退出(最多 2 秒),原因以 pg_dump 的报错为准(上面的 close 处理);否则停掉 pg_dump、带着改写的错误中止
    output.on("error", (error) => {
      void (async () => {
        if (dump.exitCode === null && dump.signalCode === null) {
          await waitAtMost(new Promise((resolve) => dump.once("close", resolve)), 2000);
        }
        if (dump.exitCode !== null && dump.exitCode !== 0) return;
        dump.kill("SIGKILL");
        meter.destroy(error);
      })();
    });
  }

  // 读源库结束:pg_dump 退出(或根本没起来)就通知,不等上传
  let readEnded = false;
  const readEnd = () => {
    if (readEnded) return;
    readEnded = true;
    opts.onReadEnd?.();
  };
  dump.once("exit", readEnd);
  dump.once("error", readEnd);
  const dumpDone = new Promise<void>((resolve, reject) => {
    dump.on("error", reject); // 启动失败(如 ENOENT)
    dump.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`pg_dump exited with code ${code}: ${stderr.trim()}`))
    );
  });

  // 失败双向联动:dump 失败要中止上传(绝不把半截转储当成功);上传失败也必须
  // 杀掉 pg_dump —— 否则上传侧停止消费后,背压会让 pg_dump 永远阻塞在 stdout
  // 写入上,调用方(worker 的串行队列)随之永久挂起。Promise.all 会订阅两侧,
  // 先失败的一方抛出后,另一方稍后的 rejection 也已被视为 handled。
  // 开始上传也放进 try:实现可能在建上传时就同步抛错,那时 pg_dump 已经在跑,同样要杀掉。
  // 调用方要求停下时立刻以失败收场,不等 pg_dump 和上传各自收尾——卡住的可能正是它们之一。
  // 没传 signal(主 dump)时这个 Promise 永不 settle,行为与之前一致
  const stopped = new Promise<never>((_, reject) => {
    if (opts.signal?.aborted) reject(new Error("stopped by the caller"));
    opts.signal?.addEventListener("abort", () => reject(new Error("stopped by the caller")), { once: true });
  });
  stopped.catch(() => {});
  try {
    upload = opts.upload(meter);
    const finished = Promise.all([dumpDone, upload.done]);
    finished.catch(() => {}); // 被叫停后它可能才失败,不能变成没人接的 rejection
    await Promise.race([finished, stopped]);
    if (opts.tap && !opts.tap.destroyed) opts.tap.push(null);
  } catch (error) {
    opts.tap?.destroy(error instanceof Error ? error : new Error(String(error)));
    dumpDone.catch(() => {}); // 没走到 Promise.all 时,被杀的 pg_dump 的退出也得有人接住
    dump.kill("SIGKILL");
    meter.destroy();
    if (output !== dump.stdout) output.destroy();
    // 被叫停时中止上传但不等它(可能正卡在那)。可叫停的调用(Auth、共享快照那次)自己失败时,
    // 等中止最多 5 秒——中止本身也可能卡住,不能让调用方跟着卡。主 dump 的老路径照旧等中止完成
    if (opts.signal?.aborted) void upload?.abort().catch(() => {});
    else if (opts.signal || opts.boundedCleanup) await waitAtMost(upload?.abort() ?? Promise.resolve(), 5000);
    else await upload?.abort().catch(() => {});
    // 超限时先失败的往往是上传那一侧(流被 meter 报错中断),原因统一报成超限
    if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
      throw new AuthDumpTooLarge(`archive is larger than ${opts.maxBytes} bytes`);
    }
    throw error;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }

  return { bytes, sha256: hash.digest("hex") };
}

/** 主 dump 往哪写:只用到快照存储的这一个动作 */
type DumpWriter = Pick<SnapshotWriter, "uploadDump">;

type ReadableAuth = Extract<Awaited<ReturnType<typeof inspectAuth>>, { readable: true }>;

/**
 * Auth 一侧的两个时限(导出供测试调短,产品里不改):
 *  - waitAfterMainMs:主 dump 完成后还肯等 Auth 导出多久
 *  - prepareDeadlineMs:主 dump 开始前,导出快照 + 统计最多花多久(连接、锁、查询都算在内)
 */
export const AUTH_TIMEOUTS = {
  waitAfterMainMs: 10 * 60 * 1000,
  prepareDeadlineMs: 2 * 60 * 1000,
  /**
   * 两份 dump 一起启动后,主 dump 最迟多久要吐出第一个字节。连接池会排队的环境里(例如名额只有两个),
   * 导出快照的连接和 Auth dump 可能占满名额、让主 dump 一直排在后面——到点就放掉 Auth 这两条连接,
   * 把名额让给主 dump(它若还没导入快照,稍后会在写出任何东西之前失败,再按今天的方式重导)
   */
  mainStartGraceMs: 60 * 1000,
};

/** 做不了 Auth 备份时记什么:默认开启记 skipped(不算失败);显式要求记 failed */
function authNotDone(mode: AuthMode, reason: string): AuthSection {
  return mode === "on" ? { status: "failed", reason } : { status: "skipped", reason };
}

const AUTH_SKIP_TEXT: Record<string, string> = {
  no_permission:
    "the backup role can't read every row of auth.users and auth.identities (it needs BYPASSRLS or superuser, plus read access)",
  no_auth_schema: "this database has no Supabase auth schema",
  unsupported_destination: "this backup destination can't hold the Auth archive yet",
  schemas_include_auth: "the selected schemas include auth, so the Auth users are in the database dump",
  // 2.12.1 之前:模式写法算不清选中哪些 schema。新快照不再记这个原因,旧快照的说法照旧
  schemas_not_plain:
    "your schema list uses a pattern or a quoted name, so the Auth users aren't backed up separately " +
    "(they are in the database dump only if one of those patterns matches auth)",
  schema_names_not_plain:
    "one of the selected schema names blocks auth.dump, and the database dump excludes auth. " +
    "Each name must start with a–z or _ and use only a–z, 0–9 and _",
  too_large: "the Auth archive is larger than 2 GiB",
  snapshot_unavailable: "a consistent snapshot for the Auth export couldn't be set up",
  server_too_old:
    "the source database runs PostgreSQL 11, and a separate auth.dump requires PostgreSQL 12 or newer " +
    "(BackupDrill checks auth.users with a column added in 12); the database itself is backed up",
};

/** 报错只留第一行、截短:pg_dump / 上传的错误不该把大段原文(更不能是行值)带进 manifest 和告警 */
function shortReason(error: unknown): string {
  return redactValues(String((error as Error)?.message ?? error).split("\n")[0]).slice(0, 300);
}

type AuthPlan =
  | { kind: "none" }
  | { kind: "settled"; section: AuthSection }
  | { kind: "dump"; shared: SharedSnapshot; inspection: ReadableAuth; key: string; upload: (body: Readable) => DumpUpload };

/**
 * planAuth 的前半段:Auth 关着,或者主 dump 自己就带上 Auth(备份范围含 auth)时,这次的 Auth 结论在这里就定了;
 * 否则返回 null,要不要另备 auth.dump 由 planAuth 往下判。退回普通 dump 重读元数据之后也用它重算
 */
function authInMainDump(
  mode: AuthMode,
  db: Pick<DbFacts, "schemas" | "authTablesDumped">,
  warn = true
): AuthPlan | null {
  // db.schemas 是备份范围在源库上解析出来的 schema 名字,和主 dump 导出的一致(见 schema-patterns.ts)
  const authDumped = db.schemas.includes("auth");
  const authTablesDumped = AUTH_TABLES.every((name) => db.authTablesDumped.includes(name));
  // 2.11.1 起只有 auth.dump 抹掉待处理 token;主 dump 带着 auth.users 时,里面的 token 还是原样,
  // 每次备份提醒一句(只看 auth.users,token 都在这张表里)。不管 Auth 备份开没开都提醒:主 dump 的内容和它无关
  if (warn && db.authTablesDumped.includes("users")) {
    log.warn(
      "Your schema list includes auth, so dump.pgcustom holds the Auth tables as they are, " +
        "including pending password-reset and confirmation tokens. Only auth.dump has them cleared."
    );
  }
  if (mode === "off") return { kind: "none" };
  // 主 dump 已经带上 auth:今天怎样以后还怎样,不另备一份。两张 Auth 表都会进主 dump 才算备上了(skipped,数据在主 dump 里);
  // auth 这个 schema 在、表缺了一张(不是 Supabase 的库,或表归扩展所有、pg_dump 不导出),
  // 显式要求时记 failed——不能在 Auth 用户哪份归档都不在时报成功
  if (authDumped) {
    return {
      kind: "settled",
      section: authTablesDumped ? { status: "skipped", reason: "schemas_include_auth" } : authNotDone(mode, "no_auth_schema"),
    };
  }
  return null;
}

/**
 * 决定这次要不要、能不能另外备 Auth。任何"不能"都在这里落成 skipped/failed,不抛错——
 * 主 dump 永远不因 Auth 受影响。返回 dump 时,共享快照已经导出,调用方负责释放。
 */
async function planAuth(
  writer: SnapshotWriter,
  mode: AuthMode,
  db: Pick<DbFacts, "schemas" | "authTablesDumped" | "serverVersionNum">,
  databaseUrl: string,
  /** 增量备份调用方导出的快照号(入口核过格式的那个值);给了就不另导快照 */
  callerSnapshotId?: string
): Promise<AuthPlan> {
  const fromMainDump = authInMainDump(mode, db);
  if (fromMainDump) return fromMainDump;
  // 单独的 auth.dump 只在每个 schema 名字都是小写普通名字时才做:名字会进 RECOVERY.md 里给人复制的 SQL 和 shell,
  // 恢复端也按这个规则读(plainSchemaName)。带大写、$ 这类字符的名字(加引号建的 schema)不给拼接出错的机会
  if (!db.schemas.every((name) => plainSchemaName(name) === name)) {
    return { kind: "settled", section: authNotDone(mode, "schema_names_not_plain") };
  }
  if (!writer.uploadAuthDump || !writer.authDumpKey) {
    return { kind: "settled", section: authNotDone(mode, "unsupported_destination") };
  }
  // PostgreSQL 11 的库照常备数据库,只是做不了 auth.dump(见 MIN_AUTH_SERVER_VERSION_NUM)
  if (db.serverVersionNum < MIN_AUTH_SERVER_VERSION_NUM) {
    return { kind: "settled", section: authNotDone(mode, "server_too_old") };
  }
  // 导出快照和统计都发生在主 dump 之前,必须有总时限:连接池满时新连接会一直排队,
  // 不能让数据库备份陪着等。到点就按"快照不可用"放弃,并立刻断开 Auth 的两条连接
  // (不管它们还在排队还是在跑查询),把连接让给主 dump
  const stop = new AbortController();
  const prepared = prepareAuthDump(databaseUrl, writer, mode, stop.signal, callerSnapshotId);
  prepared.catch(() => {});
  let deadline: NodeJS.Timeout | undefined;
  const timedOut = new Promise<AuthPlan>((resolve) => {
    deadline = setTimeout(() => {
      stop.abort();
      void prepared.then((late) => (late.kind === "dump" ? late.shared.release() : undefined)).catch(() => {});
      resolve({ kind: "settled", section: authNotDone(mode, "snapshot_unavailable") });
    }, AUTH_TIMEOUTS.prepareDeadlineMs);
  });
  const plan = await Promise.race([prepared, timedOut]);
  clearTimeout(deadline);
  return plan;
}

/** auth.users 上有不是 Supabase 自带的约束、唯一索引或生成列:抹过的 auth.dump 可能恢复不了,不写(见 firstNonStockObject) */
function nonStockAuthSection(nonStockObject: string): AuthSection {
  return {
    status: "failed",
    reason: `BackupDrill stopped before writing auth.dump. Clearing pending Auth tokens could cause a restore to fail because of ${nonStockObject} on auth.users.`,
  };
}

/** 写成了的 auth.dump 记进 manifest 的 Auth 段(全量和增量点同一种写法) */
function includedAuthSection(key: string, written: { bytes: number; sha256: string }, inspection: ReadableAuth): AuthSection {
  return {
    status: "included",
    dump: { key, format: "custom", bytes: written.bytes, sha256: written.sha256 },
    rows: { users: inspection.users, identities: inspection.identities },
    passwordHashes: inspection.passwordHashes,
    anonymousUsers: inspection.anonymousUsers,
    ssoUsers: inspection.ssoUsers,
    mfaUsers: inspection.mfaUsers,
    triggers: inspection.triggers,
    policies: inspection.policies,
    grants: inspection.grants,
  };
}

async function prepareAuthDump(
  databaseUrl: string,
  writer: SnapshotWriter,
  mode: AuthMode,
  signal: AbortSignal,
  callerSnapshotId?: string
): Promise<AuthPlan> {
  // 增量备份的调用方已经导出并持有快照:Auth 和主 dump 都导入它,不另开一个(释放归调用方,这里什么都不做)
  const shared: SharedSnapshot | null = callerSnapshotId
    ? { id: callerSnapshotId, release: async () => {} }
    : await exportSharedSnapshot(databaseUrl, signal);
  if (!shared) return { kind: "settled", section: authNotDone(mode, "snapshot_unavailable") };
  let inspection: Awaited<ReturnType<typeof inspectAuth>>;
  try {
    inspection = await inspectAuth(databaseUrl, shared.id, signal);
  } catch (error) {
    await shared.release();
    // 导入快照失败(经连接池时最可能)按"快照不可用"跳过;其余是统计查询本身出错
    const section = /snapshot/i.test(shortReason(error))
      ? authNotDone(mode, "snapshot_unavailable")
      : ({ status: "failed", reason: `could not inspect the Auth tables: ${shortReason(error)}` } as AuthSection);
    return { kind: "settled", section };
  }
  if (!inspection.readable) {
    await shared.release();
    return { kind: "settled", section: authNotDone(mode, inspection.reason) };
  }
  // auth.users 上有不是 Supabase 自带的约束、唯一索引或生成列:抹过的 auth.dump 可能恢复不了,不写(见 firstNonStockObject)
  if (inspection.nonStockObject) {
    await shared.release();
    return { kind: "settled", section: nonStockAuthSection(inspection.nonStockObject) };
  }
  const uploadAuthDump = writer.uploadAuthDump!.bind(writer);
  return { kind: "dump", shared, inspection, key: writer.authDumpKey!, upload: (body) => uploadAuthDump(body) };
}

/**
 * 主 dump 和 auth dump 并行,都导入同一个共享快照。两份都吐出第一个字节(= 都已导入快照)后
 * 立刻释放导出快照的连接,所以它只占几秒,和主 dump 多大无关。
 * Auth 一侧失败只影响 Auth 段;主 dump 因导入快照失败而一个字节都没写出时,按今天的方式重导一次。
 */
async function dumpWithAuth(
  config: BackupConfig,
  writer: DumpWriter,
  pgDumpBin: string,
  relationBytes: number | null,
  mode: AuthMode,
  plan: Extract<AuthPlan, { kind: "dump" }>,
  hooks?: IncrementalHooks,
  beforePlain?: () => Promise<{ relationBytes: number | null }>,
  options: {
    /**
     * 调用方已经听到 plain、"可以放快照"也发过了(这次用的是引擎自己的快照):每次尝试只给副本和"读完了",
     * 不再说 dump 模式(plain 之后不能再说 snapshot)、不再说可以放快照
     */
    callerToldPlain?: boolean;
    /**
     * 用的是调用方的快照、主 dump 一个字节都没写出就失败时:不按普通方式导一份不带 Auth 的,而是交给它
     * (runBackup 改用引擎自己的快照照常做带 auth.dump 的全量)
     */
    ownSnapshotFallback?: () => Promise<{ main: { bytes: number; sha256: string }; auth: AuthSection }>;
  } = {}
): Promise<{ main: { bytes: number; sha256: string }; auth: AuthSection }> {
  const { shared, inspection } = plan;
  let mainStarted = false;
  let markMainStarted!: () => void;
  let markAuthStarted!: () => void;
  const mainStartedP = new Promise<void>((resolve) => (markMainStarted = resolve));
  const authStartedP = new Promise<void>((resolve) => (markAuthStarted = resolve));
  void Promise.all([mainStartedP, authStartedP]).then(() => shared.release());

  const authAbort = new AbortController();
  // 这次的 auth.dump 是不是已经完整交给了上传(pg_dump 正常结束、上传流已结束):改用自己的快照重做 Auth 前要看(见下)
  let authBodyEnded = false;
  const authRun = streamPgDump({
    databaseUrl: config.databaseUrl,
    pgDumpBin,
    args: authDumpArgs(shared.id),
    upload: plan.upload,
    onBodyEnded: () => (authBodyEnded = true),
    onFirstByte: () => markAuthStarted(),
    maxBytes: AUTH_DUMP_MAX_BYTES,
    signal: authAbort.signal,
    endOnlyOnSuccess: true,
    // 2.11.1 起:待处理的找回密码、邮箱确认等 token 不进桶(见 auth-archive.ts)
    rewrite: scrubPendingAuthTokens,
  }).then(
    (result) => ({ ok: true as const, ...result }),
    (error: unknown) => ({ ok: false as const, error })
  );
  void authRun.finally(() => markAuthStarted());

  // 看门狗:主 dump 迟迟没开始,就是被 Auth 的连接挤住了,先让路(见 AUTH_TIMEOUTS.mainStartGraceMs)
  const mainStartWatchdog = setTimeout(() => {
    if (mainStarted) return;
    log.warn("The database dump hasn't started yet; stopping the Auth export to free its connections.");
    authAbort.abort();
    void shared.release();
  }, AUTH_TIMEOUTS.mainStartGraceMs);

  let main: { bytes: number; sha256: string };
  try {
    main = await streamPgDump({
      databaseUrl: config.databaseUrl,
      pgDumpBin,
      args: mainDumpArgs(config.schemas, shared.id),
      upload: (body) => writer.uploadDump(body, relationBytes),
      tap: openTap(hooks),
      // 读完的通知立刻发;Auth dump 也导入同一个快照:它导入了(第一个字节到了)或已经结束,才通知可以放掉快照
      onReadEnd: () =>
        options.callerToldPlain ? callHook(() => hooks?.onDumpReadEnd?.()) : notifyDumpReadEnd(hooks, authStartedP),
      onFirstByte: () => {
        mainStarted = true;
        clearTimeout(mainStartWatchdog);
        markMainStarted();
      },
      // 这一次可能因导入快照失败而重来,重来写的是同一个键:失败的这次绝不能"正常结束"上传——
      // 否则它那份空的 PutObject 可能晚于重来的那份完成,把好的备份盖掉
      endOnlyOnSuccess: true,
      boundedCleanup: true,
    });
  } catch (error) {
    clearTimeout(mainStartWatchdog);
    markMainStarted();
    authAbort.abort();
    // 收尾都有上限:Auth 那边的清理(或者释放快照连接)就算卡住,也不能挡住下面的回退重导
    await waitAtMost(authRun, 5000);
    await waitAtMost(shared.release(), 5000);
    // 主 dump 一个字节都没写出就失败了(导入快照失败、连接名额被 Auth 的两条连接占满……原因不限):
    // Auth 的连接上面已经全部放掉,Auth 这次不做,主 dump 按今天的方式重导一次。
    // 重导再失败,就是今天也会失败的情况,照常报错
    if (!mainStarted) {
      // 重做的 Auth 和这次写同一个 auth.dump 键。这次的归档已经完整交给上传时,在途的写入可能晚于重做的那份落桶、
      // 把它盖掉(取消上传不保证请求没到),这时不重做,和以前一样这次不带 Auth。没交完整的上传流是带错中断的,
      // 上传完不成(endOnlyOnSuccess),重做才安全
      if (options.ownSnapshotFallback && !authBodyEnded) {
        log.warn(
          `The database dump couldn't start under the incremental snapshot (${shortReason(error)}); ` +
            `backing up the usual way with a snapshot of its own, so the Auth users can be backed up too.`
        );
        // 先说这次是 plain、快照可以放了,再开下一次导出:调用方不会把之后的字节当成它快照里的,也能马上放掉协调连接
        // (失败那次可能在 pg_dump 起来之前就失败了,没发过"可以放快照";多发一次调用方本来就要接得住)
        notifyDumpMode(hooks, "plain");
        callHook(() => hooks?.onSnapshotReleasable?.());
        return await options.ownSnapshotFallback();
      }
      log.warn(`The database dump couldn't start alongside the Auth export (${shortReason(error)}); dumping it the usual way.`);
      // 先说这次是 plain,再开重导那次的副本:调用方不会把它当成快照里的字节、去起旁路读取
      if (!options.callerToldPlain) notifyDumpMode(hooks, "plain");
      const plain = await plainDumpAfterAuthReleased(
        config, writer, pgDumpBin, relationBytes, hooks, beforePlain, { releasableSent: options.callerToldPlain }
      );
      return { main: plain, auth: authNotDone(mode, "snapshot_unavailable") };
    }
    throw error;
  }

  clearTimeout(mainStartWatchdog);
  if (!options.callerToldPlain) notifyDumpMode(hooks, "snapshot");
  // 主 dump 已经完成:Auth 两张表通常几秒就导完。万一那边卡住,最多再等这么久就放弃,
  // 不能让整份备份(以及 worker 的串行队列)陪着它挂住。到点就立刻判失败往下走,
  // 不再等 authRun 收尾——卡住的可能正是它
  let authTimer: NodeJS.Timeout | undefined;
  const authResult = await Promise.race([
    authRun,
    new Promise<Awaited<typeof authRun>>((resolve) => {
      authTimer = setTimeout(() => {
        authAbort.abort();
        resolve({ ok: false, error: new Error(`timed out ${Math.round(AUTH_TIMEOUTS.waitAfterMainMs / 1000)}s after the main dump`) });
      }, AUTH_TIMEOUTS.waitAfterMainMs);
    }),
  ]);
  clearTimeout(authTimer);
  await waitAtMost(shared.release(), 5000);
  if (!authResult.ok) {
    const auth =
      authResult.error instanceof AuthDumpTooLarge
        ? authNotDone(mode, "too_large")
        : ({ status: "failed", reason: `Auth archive not written: ${shortReason(authResult.error)}` } as AuthSection);
    return { main, auth };
  }
  return { main, auth: includedAuthSection(plan.key, authResult, inspection) };
}

/** 连接名额满了("too many connections"等)稍等再试,最多三次;别的错误照常抛 */
async function retryWhenConnectionsFull<T>(work: () => Promise<T>): Promise<T> {
  const delays = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!connectionsFull(error) || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

function connectionsFull(error: unknown): boolean {
  // 驱动报的错带 SQLSTATE(53300 = too_many_connections,角色上限和全局名额都是它);pg_dump 的报错只有文本。
  // Supabase 的连接池(Supavisor)名额满了报 XX000 "Max client connections reached",只能认文字
  if ((error as { code?: unknown })?.code === "53300") return true;
  // 用完整的报错判断(pg_dump 连多个地址时,名额满的那句可能不在第一行);日志照旧只用 shortReason 的摘要
  const text = String((error as Error)?.message ?? error);
  // Session pooler(5432,README 推荐的连法)名额满了报 EMAXCONNSESSION,旧版报 MaxClientsInSessionMode
  return /too many connections|too many clients|remaining connection slots|connection limit|max client connections reached|emaxconnsession|maxclientsinsessionmode/i.test(text);
}

/**
 * 共享快照那次失败后,按今天的方式重导主 dump。刚放掉的 Auth 连接在服务端要过一小会儿才真正退出,
 * 连接名额紧(角色或连接池上限)时立刻重连可能还会撞上"连接满了":这类错误稍等再试,最多三次。
 * 每次都只在 pg_dump 成功时才结束上传——失败那次的空上传绝不能晚到、盖掉成功的那次。
 */
async function plainDumpAfterAuthReleased(
  config: BackupConfig,
  writer: DumpWriter,
  pgDumpBin: string,
  relationBytes: number | null,
  hooks?: IncrementalHooks,
  /** 退回普通 dump 之前:在快照里读的元数据和授权不再对得上,重读(见 runBackup 的 refreshForPlain);返回重量的体积 */
  beforePlain?: () => Promise<{ relationBytes: number | null }>,
  /** "可以放快照"已经提前发过(快照一开始就用不了):每次尝试只报读完,不再发 onSnapshotReleasable */
  notices: { releasableSent?: boolean } = {}
): Promise<{ bytes: number; sha256: string }> {
  const delays = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    let started = false;
    // 每次尝试前都重读:两次尝试之间(连接名额满了要等几秒)也可能有人改表
    if (beforePlain) ({ relationBytes } = await beforePlain());
    try {
      return await streamPgDump({
        databaseUrl: config.databaseUrl,
        pgDumpBin,
        args: mainDumpArgs(config.schemas),
        upload: (body) => writer.uploadDump(body, relationBytes),
        tap: openTap(hooks),
        onReadEnd: () => (notices.releasableSent ? callHook(() => hooks?.onDumpReadEnd?.()) : notifyDumpReadEnd(hooks)),
        onFirstByte: () => (started = true),
        endOnlyOnSuccess: true,
        boundedCleanup: true,
      });
    } catch (error) {
      if (started || !connectionsFull(error) || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/** 备份结束时把 Auth 段的结果说给人听;warn 的都是不影响数据库备份的事 */
function logAuthOutcome(auth: AuthSection, schemas: string[]): void {
  if (auth.status === "included") {
    log.ok(
      `Auth users backed up (${auth.rows!.users.toLocaleString("en-US")} users, ` +
        `${auth.rows!.identities.toLocaleString("en-US")} sign-in identities, ` +
        `${(auth.dump!.bytes / 1024 / 1024).toFixed(1)} MB)`
    );
    if (auth.passwordHashes!.unrecognized > 0) {
      log.warn(
        `${auth.passwordHashes!.unrecognized} password hash(es) are in a format BackupDrill doesn't recognize; ` +
          `whether those users can sign in with their old password after a restore is unknown.`
      );
    }
    if (auth.passwordHashes!.encrypted > 0) {
      log.warn(
        `${auth.passwordHashes!.encrypted} password hash(es) are encrypted with this project's key; ` +
          `after a restore into a new project those users can't sign in with their old password.`
      );
    }
    // 备份时只提示用户自己能补救的(把缺的 schema 加进备份);其余在 RECOVERY.md 和恢复报告里列成手工步骤
    for (const note of manualAuthObjects({ triggers: auth.triggers!, policies: auth.policies! }, schemas)) {
      if (note.includes("not in this backup")) log.warn(`The ${note}. Add that schema to the backup to keep it.`);
    }
    return;
  }
  // 有的原因本身就是完整的句子(以句号结尾),后面还要接一句,去掉它的句号免得出现 ".."
  const why = (AUTH_SKIP_TEXT[auth.reason ?? ""] ?? auth.reason ?? "unknown reason").replace(/\.$/, "");
  if (auth.status === "skipped") {
    // 不是 Supabase 库时这是正常情况,不该显得像个问题
    if (auth.reason === "no_auth_schema") log.step(`Auth users: skipped (${why}).`);
    else log.warn(`Auth users not backed up: ${why}. The database backup itself is complete.`);
  } else {
    log.warn(`Auth users backup failed: ${why}. The database backup itself is complete.`);
  }
}

const STORAGE_REASON_TEXT: Record<StorageNotCopiedReason, string> = {
  time_budget: "ran out of time",
  read_stalled: "stopped sending data",
  key_too_long: "name too long for the backup location",
};

/**
 * 不备 Auth 时,增量备份的主 dump:导入调用方的快照。一个字节都没写出就失败(多半是导入快照失败)时,
 * 按今天的方式重导一次,并告诉调用方这份全量没有导入快照、不能入链(PRD §3.2"共享快照建不起来时")。
 */
async function dumpUnderCallerSnapshot(
  config: BackupConfig,
  writer: DumpWriter,
  pgDumpBin: string,
  relationBytes: number | null,
  hooks: IncrementalHooks,
  /** 入口核过格式、取成固定字符串的快照号(不再从 hooks 上读:getter 可能每次给不同的值) */
  snapshotId: string,
  beforePlain?: () => Promise<{ relationBytes: number | null }>
): Promise<{ bytes: number; sha256: string }> {
  let started = false;
  try {
    const result = await streamPgDump({
      databaseUrl: config.databaseUrl,
      pgDumpBin,
      args: mainDumpArgs(config.schemas, snapshotId),
      upload: (body) => writer.uploadDump(body, relationBytes),
      tap: openTap(hooks),
      onReadEnd: () => notifyDumpReadEnd(hooks),
      onFirstByte: () => (started = true),
      // 可能重来、写同一个键:失败的这次绝不能正常结束上传,免得晚到的空上传盖掉重来的那份
      endOnlyOnSuccess: true,
      boundedCleanup: true,
    });
    notifyDumpMode(hooks, "snapshot");
    return result;
  } catch (error) {
    if (started) throw error;
    log.warn(`The database dump couldn't import the incremental snapshot (${shortReason(error)}); dumping it the usual way.`);
    // 先说这次是 plain,再开重导那次的副本:调用方不会把它当成快照里的字节、去起旁路读取
    notifyDumpMode(hooks, "plain");
    return await plainDumpAfterAuthReleased(config, writer, pgDumpBin, relationBytes, hooks, beforePlain);
  }
}

/**
 * 记下一种上传每次有没有了结(之后再写同一个键才安全):确认写完了;或者正文没交完就中止、而且中止的清理也做完了。
 * 正文已经整份交出去的,中止了也不算了结:取消不保证请求没到,它可能晚于后一次落桶
 */
function trackUpload(
  upload: (body: Readable) => DumpUpload,
  uploads: Array<{ settled: boolean }>
): (body: Readable) => DumpUpload {
  return (body) => {
    const state = { settled: false };
    uploads.push(state);
    const started = upload(body);
    started.done.then(() => (state.settled = true), () => {});
    // 叫停回调和失败收尾可能各中止一次:只做一遍、都等同一次清理,免得第二次先返回就被当成清理完了
    let aborting: Promise<void> | null = null;
    return {
      done: started.done,
      abort: () =>
        (aborting ??= (async () => {
          await started.abort();
          if (!body.readableEnded) state.settled = true;
        })()),
    };
  };
}

/** pg_export_snapshot() 给出的快照号的样子;调用方传来的快照号先按它核 */
const SNAPSHOT_ID_PATTERN = /^[0-9A-F]+-[0-9A-F]+(?:-[0-9]+)?$/i;

export async function runBackup(
  config: BackupConfig,
  opts: {
    /** 快照写到哪;省略 = config.storage 指的 S3 兼容桶 */
    store?: SnapshotStore;
    /** Storage 文件复制的时间预算、停滞阈值、写请求计数回报(见 StorageSyncOptions);省略 = 不设预算 */
    storage?: StorageSyncOptions;
    /** 增量备份的调用方用(见 IncrementalHooks);不传时与之前逐字节一致 */
    incremental?: IncrementalHooks;
  } = {}
): Promise<Manifest> {
  // 增量钩子:空的或不像快照号的 id 会让主 dump 不带 --snapshot 照常成功,却被报成导入了快照。调用方的错,开工前就拒绝
  // 快照号只读一次、取成字符串:钩子对象上的 getter 每次可能给不同的值,核过的和用的必须是同一个
  // 钩子对象只读一次:回调和快照号都从这同一个对象上取(getter 每次可能给不同的对象)
  const hooks = opts.incremental;
  const callerSnapshotId = hooks ? String(hooks.snapshotId) : undefined;
  if (callerSnapshotId !== undefined && !SNAPSHOT_ID_PATTERN.test(callerSnapshotId)) {
    throw new Error("incremental backup hooks need the exported snapshot ID");
  }
  // 源身份先于一切传输(评审第 12 轮):①连接串不许带 ?host=/user= 覆盖——否则
  // 快照记的 ref 与实际读取对象脱节,恢复端的同源保护随之失真;②库与 Storage
  // 跨项目 = 配置错误,全量 dump+同步之后才发现会白烧 egress 还留下半截快照前缀
  assertNoHostOverride(config.databaseUrl);
  const dbRef = projectRefOf(config.databaseUrl);
  const storageRef = config.supabaseStorage
    ? refFromStorageEndpoint(config.supabaseStorage.endpoint)
    : null;
  if (dbRef && storageRef && dbRef !== storageRef) {
    throw new Error(
      `database points at Supabase project "${dbRef}" but Storage at "${storageRef}" — ` +
        `one BackupDrill project backs up one Supabase project; fix the config before backing up.`
    );
  }
  const sourceProjectRef = dbRef ?? storageRef;

  const pgDumpBin = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

  log.step("Inspecting database…");
  // 增量钩子:元数据和"转储前"那次授权都在调用方的快照里读,和导入同一快照的 pg_dump 是同一刻
  // (快照之后才建的表不能进 manifest,之后才加的授权也不能记下)。快照读不到就整次按普通方式备份
  const pinned = hooks && callerSnapshotId ? await inspectUnderSnapshot(config.databaseUrl, config.schemas, callerSnapshotId) : null;
  // 调用方的快照用不了:马上告诉它这次是 plain,它就能放掉快照和占着的那条连接。读快照常常就是因为连接名额满了才失败,
  // 普通路径接着要连库:名额满了稍等再试(调用方放掉连接要一点时间),和普通重导同一个规矩
  const snapshotRuledOut = hooks !== undefined && pinned === null;
  if (snapshotRuledOut) {
    notifyDumpMode(hooks, "plain");
    // 调用方(worker 的影子期、基线日)等这个通知才放掉协调连接:引擎从这里起不再导入它的快照
    callHook(() => hooks?.onSnapshotReleasable?.());
  }
  let db: DbFacts;
  // 快照用不了时,元数据和"转储前"那次授权作为一组读、一组重试:只重读授权会留下等待之前的旧表清单
  let ruledOutGrants: IdentifiedGrants[] | undefined;
  if (pinned) {
    db = pinned.db;
  } else if (snapshotRuledOut) {
    ({ db, grants: ruledOutGrants } = await retryWhenConnectionsFull(async () => {
      const facts = await inspectDatabase(config.databaseUrl, config.schemas);
      return { db: facts, grants: await readGrants(config.databaseUrl, facts.schemas) };
    }));
  } else {
    db = await inspectDatabase(config.databaseUrl, config.schemas);
  }
  // 授权、Auth 判断、manifest 用解析出来的 schema 名字;pg_dump 拿原样的模式(见 schema-patterns.ts)
  log.ok(
    `Postgres ${db.serverVersion} — schema(s) ${schemaNamesText(db.schemas)}: ` +
      `${db.tables.length} tables, ` +
      `~${db.tables.reduce((n, t) => n + t.estimatedRows, 0).toLocaleString()} rows`
  );

  const pgd = await pgDumpFor(pgDumpBin, db.serverVersionNum);

  const store = opts.store ?? s3SnapshotStore(config);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const writer = await store.createSnapshot(timestamp);
  const storageFiles = writer.storageFiles;
  // 在转储之前拦下:目标放不了 Storage 文件却配了 Storage,转储完才发现等于白跑一遍
  if (config.supabaseStorage && !storageFiles) {
    throw new Error(
      "Storage file backup needs an S3-compatible bucket; this backup destination only holds the database."
    );
  }
  const dumpKey = writer.dumpKey;

  // 授权在转储前后各读一次,只记两次都有的(为什么见 grantsHeldThroughout)。
  // 哪次读不到都让备份失败,不留一份缺授权记录的快照:恢复端把"没有记录"当成 2.9.0 之前的旧快照,
  // 按 Supabase 以前的默认授权开放 public,会把源库关着的表打开。
  // 钩子路径另有一次在调用方快照里读的(pinned.grants):三次都有才记。授权不完全按 MVCC 读,
  // 快照之后收回的权限在快照里还看得见,只信快照那一次会把收回的权限记下、恢复时多开放
  let grantsBeforeDump = ruledOutGrants ?? (await readGrants(config.databaseUrl, db.schemas));
  // 访问规则点名的自建角色(演练沙箱照它建):普通路径转储前后各读一次并起来;dump 来自调用方快照时只认快照里那次
  // (pinned.roles),退回普通 dump 时 refreshMetadata 再读(见 policy-roles.ts rolesSeenThroughout)
  let rolesBeforeDump = pinned ? [] : await readRoleNames(config.databaseUrl, db.schemas);
  // 导入快照的 pg_dump 失败、退回普通 dump 时,快照里读的元数据和授权就和这份 dump 不是同一刻了:
  // 在普通 dump 开始前重读,之后按普通路径前后两次核对
  let underSnapshot = pinned !== null;
  // 钩子路径改用引擎自己的快照、又没另备 auth.dump 时那次 planAuth 的结论(见 ownSnapshotBackup)
  let ownSnapshotAuth: AuthSection | undefined;
  // 只在元数据确实来自调用方快照时才需要;连接名额一时满了(刚放掉的 Auth 连接还没退出)稍等再试,和普通重导同一个规矩
  const refreshMetadata = async (): Promise<{ relationBytes: number | null }> => {
    underSnapshot = false;
    await retryWhenConnectionsFull(async () => {
      db = await inspectDatabase(config.databaseUrl, config.schemas);
      grantsBeforeDump = await readGrants(config.databaseUrl, db.schemas);
      rolesBeforeDump = await readRoleNames(config.databaseUrl, db.schemas);
    });
    // 主 dump 带不带 Auth、要不要提醒 token,都按重读的元数据重算(快照前后 auth 里的表变了,普通 dump 里的就跟着变)。
    // 结论不取决于主 dump 的(目标放不了、名字不普通、库太老),照旧
    if (authPlan.kind !== "dump") {
      const again = authInMainDump(authMode, db, !tokensWarned);
      if (again?.kind === "settled") auth = again.section;
      else if (again?.kind === "none") auth = undefined;
      // 主 dump 之前带着 Auth、这次又不带了:退回另备 auth.dump 的结论(改用引擎自己的快照时是那次 planAuth 的结论)
      else if (authFromMainDump) auth = ownSnapshotAuth ?? authNotDone(authMode, "snapshot_unavailable");
      // 下一次重读按这次的结论比:某次重读时 auth 进了范围、再下一次又出去了,也要改回"没备上"
      authFromMainDump = again?.kind === "settled";
    }
    return { relationBytes: db.relationBytes };
  };
  // 等连接名额的那几秒里表结构可能变了,两条退回路的元数据都会过时:
  // 元数据来自调用方快照时,退回普通 dump 的每次尝试前都重读
  const refreshForPlain = pinned ? refreshMetadata : undefined;
  // 快照一开始就用不了时,元数据刚按普通方式读过:第一次尝试直接用,之后的每次重试前重读(等待期间可能有人改表)
  let firstPlainAttempt = true;
  const refreshBeforeRetry = async (): Promise<{ relationBytes: number | null }> => {
    if (firstPlainAttempt) {
      firstPlainAttempt = false;
      return { relationBytes: db.relationBytes };
    }
    return refreshMetadata();
  };
  // 快照读不到时,主 dump 不导入调用方的快照(钩子只用来送副本和通知)
  const snapshotHooks = pinned ? hooks : undefined;
  // Storage 访问规则(2.16.0 起,见 storage-policies.ts):备份范围已含 storage 时规则在 dump 里,不另记。
  // 转储前读一次、文件复制完再读一次,一样才记
  const recordStoragePolicies = !db.schemas.includes("storage");
  const storagePoliciesBefore = recordStoragePolicies ? await readStoragePolicies(config.databaseUrl) : null;

  // Auth 用户另备一份(2.10.0 起,见 auth-backup.ts)。库调用方没传 = 关闭:不另导 auth.dump、pg_dump 不带 --snapshot,
  // manifest 里没有 auth 段。共享快照在转储前一刻才导出,尽量少占连接
  const authMode: AuthMode = config.auth ?? "off";
  // 这次的 Auth 结论是不是"主 dump 自己带着 Auth"定下的、token 提醒说过没有:退回普通 dump 时按重读的元数据重算
  let authFromMainDump = authInMainDump(authMode, db, false)?.kind === "settled";
  const tokensWarned = db.authTablesDumped.includes("users");
  // 另备 auth.dump 的项目(Auth 不在主 dump 里):钩子路径上 Auth 没能在调用方的快照里做时(快照一开始就用不了、
  // Auth 导入不了它、主 dump 和 Auth 一起起不来),这次就不再用调用方的快照,改用引擎自己的快照,
  // 和不带钩子的备份一样照常出带 auth.dump 的全量(主库和 Auth 还是同一刻)。增量这一天不计数,客户这天的备份不缺 Auth
  const separateAuth = authInMainDump(authMode, db, false) === null;
  // 每次主 dump、auth.dump 上传有没有了结:断线重导要写同一个键,没了结的旧上传会盖掉或删掉新的那份(见 trackUpload)
  const authUploads: Array<{ settled: boolean }> = [];
  const mainUploads: Array<{ settled: boolean }> = [];
  const dumpWriter: DumpWriter = {
    uploadDump: (body, relationBytes) => trackUpload((stream) => writer.uploadDump(stream, relationBytes), mainUploads)(body),
  };
  const planTrackedAuth = async (snapshotId?: string): Promise<AuthPlan> => {
    const plan = await planAuth(writer, authMode, db, config.databaseUrl, snapshotId);
    return plan.kind === "dump" ? { ...plan, upload: trackUpload(plan.upload, authUploads) } : plan;
  };
  const ownSnapshotBackup = async (): Promise<{ main: { bytes: number; sha256: string }; auth?: AuthSection }> => {
    // 按当前元数据重新定(期间 auth 可能进了备份范围):这之后重读元数据、重算 Auth 都按这次的计划
    const plan = await planTrackedAuth();
    authPlan = plan;
    if (plan.kind === "dump") {
      return dumpWithAuth(config, dumpWriter, pgDumpBin, db.relationBytes, authMode, plan, hooks, refreshBeforeRetry, { callerToldPlain: true });
    }
    // 不另备 auth.dump(自己的快照也建不起来、目标放不了、auth 进了主 dump……):主 dump 按普通方式导,
    // Auth 先按这次的结论记;重试前重读元数据时照常重算(refreshMetadata)
    if (plan.kind === "settled") auth = ownSnapshotAuth = plan.section;
    const main = await plainDumpAfterAuthReleased(config, dumpWriter, pgDumpBin, db.relationBytes, hooks, refreshBeforeRetry, { releasableSent: true });
    return { main };
  };
  // 调用方的快照读元数据时就用不了:主 dump 不在那个快照里,Auth 也不去导入它。
  // 另备 auth.dump 的走引擎自己的快照(见上);Auth 在主 dump 里或关着的,只按主 dump 自己带不带 Auth 定结论
  let useOwnSnapshot = Boolean(hooks && !pinned && separateAuth);
  let authPlan: AuthPlan = hooks && !pinned
    ? authInMainDump(authMode, db) ?? { kind: "settled", section: authNotDone(authMode, "snapshot_unavailable") }
    : await planTrackedAuth(callerSnapshotId);
  // 元数据在调用方的快照里读成了,Auth 却导入不了它(或连接一直排不上):同上,改用引擎自己的快照。
  // 先告诉调用方 plain、快照可以放了;元数据和授权按普通方式重读(之后的 dump 不在调用方的快照里)
  // refreshMetadata 会改它(重读元数据后重算 Auth),所以要在下面可能调用 refreshMetadata 之前就有值
  let auth: AuthSection | undefined = authPlan.kind === "settled" ? authPlan.section : undefined;
  if (pinned && separateAuth && authPlan.kind === "settled" && authPlan.section.reason === "snapshot_unavailable") {
    log.warn(
      "The Auth export couldn't use the incremental snapshot; backing up the usual way with a snapshot of its own, " +
        "so the Auth users can be backed up too."
    );
    notifyDumpMode(hooks, "plain");
    callHook(() => hooks?.onSnapshotReleasable?.());
    await refreshMetadata();
    useOwnSnapshot = true;
  }
  // 改用自己的快照:Auth 的结论等那次 planAuth / 导出来定
  if (useOwnSnapshot) auth = undefined;

  log.step(`Dumping → ${writer.describe("dump.pgcustom")}`);
  // 主 dump 的连接中途被断:等一会儿整份重导。断掉的那次用的快照已经没了(或不能再信),所以不管原来走哪条路径,
  // 重导都按普通方式重读元数据,再用引擎自己的快照做(Auth 一起重做,主库和 Auth 还是同一刻)
  const redumpAfterDrop = async (firstError: unknown): Promise<{ bytes: number; sha256: string }> => {
    let error = firstError;
    let retryable = connectionDropped(error);
    for (const waitMs of DROPPED_CONNECTION_RETRY_DELAYS_MS) {
      if (!retryable) break;
      log.warn(
        `Lost the connection to the database (${shortReason(error)}); ` +
          `starting the dump over in ${Math.round(waitMs / 1000)}s.`
      );
      // 还在调用方的快照里:重导不再用它,先说这次是 plain、快照可以放了
      if (underSnapshot) {
        notifyDumpMode(hooks, "plain");
        callHook(() => hooks?.onSnapshotReleasable?.());
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      // 断掉那次的上传还没清理完:它可能晚于重导的那份删掉同一个文件,不能再写,按原来的错误报失败
      if (mainUploads.some((upload) => !upload.settled)) {
        log.warn("The interrupted upload is still being cleaned up, so the dump can't be started over safely.");
        break;
      }
      try {
        await refreshMetadata();
      } catch (next) {
        // 数据库可能正在重启:这次连不上也算一次,剩下的重试照用
        error = next;
        retryable = sourceUnreachable(next);
        continue;
      }
      try {
        if (authUploads.some((upload) => !upload.settled)) {
          // 之前的 auth.dump 可能晚到,或者它的清理还没做完:只重导数据库,Auth 如实记没备上
          auth = {
            status: "failed",
            reason: "the database connection dropped during the dump, and the Auth archive's first upload hadn't settled when the dump was redone",
          };
          return await plainDumpAfterAuthReleased(config, dumpWriter, pgDumpBin, db.relationBytes, hooks, refreshBeforeRetry, { releasableSent: true });
        }
        const again = await ownSnapshotBackup();
        if (again.auth) auth = again.auth;
        return again.main;
      } catch (next) {
        error = next;
        retryable = connectionDropped(next);
      }
    }
    throw error;
  };

  let bytes: number;
  let sha256: string;
  try {
    if (useOwnSnapshot) {
      const result = await ownSnapshotBackup();
      ({ bytes, sha256 } = result.main);
      if (result.auth) auth = result.auth;
    } else if (authPlan.kind === "dump") {
      const result = await dumpWithAuth(config, dumpWriter, pgDumpBin, db.relationBytes, authMode, authPlan, hooks, refreshForPlain, {
        // 用调用方的快照时,主 dump 起不来就改用引擎自己的快照(先按普通方式重读元数据和授权)
        ...(pinned
          ? {
              ownSnapshotFallback: async () => {
                await refreshMetadata();
                const own = await ownSnapshotBackup();
                return { main: own.main, auth: own.auth ?? auth ?? authNotDone(authMode, "snapshot_unavailable") };
              },
            }
          : {}),
      });
      ({ bytes, sha256 } = result.main);
      auth = result.auth;
    } else if (snapshotHooks) {
      ({ bytes, sha256 } = await dumpUnderCallerSnapshot(config, dumpWriter, pgDumpBin, db.relationBytes, snapshotHooks, callerSnapshotId!, refreshForPlain));
    } else if (hooks) {
      // 调用方的快照读不到:按普通方式导,副本和通知照常给调用方(plain 和"可以放快照"在上面读元数据之前就发过了,不再发第二次)
      ({ bytes, sha256 } = await plainDumpAfterAuthReleased(config, dumpWriter, pgDumpBin, db.relationBytes, hooks, refreshBeforeRetry, { releasableSent: true }));
    } else {
      ({ bytes, sha256 } = await streamPgDump({
        databaseUrl: config.databaseUrl,
        pgDumpBin,
        args: mainDumpArgs(config.schemas),
        upload: (body) => dumpWriter.uploadDump(body, db.relationBytes),
        // 断线后会重导、写同一个键:失败这次绝不能正常结束上传,免得半截的转储盖掉重导的那份
        endOnlyOnSuccess: true,
      }));
    }
  } catch (error) {
    ({ bytes, sha256 } = await redumpAfterDrop(error));
  }
  log.ok(`Database dumped (${(bytes / 1024 / 1024).toFixed(1)} MB, sha256 ${sha256.slice(0, 12)}…)`);
  if (auth) logAuthOutcome(auth, db.schemas);

  // 转储前解析的 schema 名字要在转储后还是同一份:中间有人建、删、改名了 schema,pg_dump 按它那一刻的样子导出,
  // manifest 却记着之前的名字,两边对不上。pg_dump 的快照落在这两次解析之间,两次一样就说明它看到的也一样。
  // 钩子路径:pg_dump 也在调用方的快照里解析 schema 模式,dump 和 manifest 本来就是同一刻。照样核一遍,
  // 但快照之后改了 schema(包括改得一个都不匹配了)只记一句,不让客户这次的全量失败,下一次备份按新的样子来
  let schemasAfterDump: string[] | null;
  try {
    schemasAfterDump = await readSchemaNames(config.databaseUrl, config.schemas);
  } catch (error) {
    if (!underSnapshot) throw error;
    schemasAfterDump = null;
  }
  if (schemasAfterDump?.join("\u0000") !== db.schemas.join("\u0000")) {
    if (underSnapshot) {
      log.step(
        `The schemas matching your patterns changed after the backup's snapshot ` +
          `(snapshot: ${schemaNamesText(db.schemas)}; now: ${schemasAfterDump ? schemaNamesText(schemasAfterDump) : "none match"}); ` +
          `this backup is as of the snapshot.`
      );
    } else {
      throw new Error(
        `The schemas matching your patterns changed while the backup ran ` +
          `(before: ${schemaNamesText(db.schemas)}; after: ${schemaNamesText(schemasAfterDump ?? [])}), ` +
          `so this snapshot's manifest might not match its dump. Run the backup again.`
      );
    }
  }
  const grantsAfterDump = await readGrants(config.databaseUrl, db.schemas);
  const roles = underSnapshot && pinned
    ? rolesSeenThroughout(pinned.roles)
    : rolesSeenThroughout(rolesBeforeDump, await readRoleNames(config.databaseUrl, db.schemas));
  const grants = underSnapshot && pinned
    ? grantsHeldThroughout(pinned.grants, grantsBeforeDump, grantsAfterDump)
    : grantsHeldThroughout(grantsBeforeDump, grantsAfterDump);

  // Storage 文件同步(源配置存在才做;否则只备数据库)。2.12.0 起 Storage 失败不拖累数据库:
  // 列不出来、读不了、写不进目标时这份快照照常完成,manifest 记 storageFailure,storage 为 null
  let storageResult: Manifest["storage"] = null;
  let storageFailure: Manifest["storageFailure"];
  if (config.supabaseStorage && storageFiles) {
    log.step("Syncing Storage files…");
    let synced: Awaited<ReturnType<typeof syncStorage>> | null = null;
    try {
      synced = await syncStorage(
        config.supabaseStorage,
        {
          client: storageFiles.s3,
          bucket: storageFiles.bucket,
          base: storageFiles.base, // syncStorage 内部会加 /storage/<bucket>/<key>
        },
        opts.storage
      );
    } catch (error) {
      if (!(error instanceof StorageSyncError)) throw error;
      storageFailure = { reason: error.message };
      log.warn(`Storage files were not backed up this time: ${error.message}. The database backup itself is complete.`);
    }
    if (synced) {
      // v2 bucket 属性采集,通道 = 已有的只读库连接(per-file 元数据已随 GetObject
      // 响应在 syncStorage 内原子捕获)。失败只降级不报错:storage schema 读不到
      // (如收紧的 backup_reader 角色)时,manifest 缺 buckets 字段,恢复端把缺失
      // 如实标 not captured(PRD §5.1.3)。
      let bucketAttrs: BucketAttrs[] | undefined;
      try {
        bucketAttrs = await inspectBucketAttrs(config.databaseUrl, synced.buckets);
      } catch (error) {
        log.warn(
          `Bucket attributes not captured (${(error as Error).message}); ` +
            `this manifest will record them as absent — restore will say so instead of guessing.`
        );
      }
      storageResult = {
        ...(bucketAttrs ? { buckets: bucketAttrs } : {}),
        fileCount: synced.fileCount,
        totalBytes: synced.totalBytes,
        files: synced.files,
        ...(synced.vanished.length ? { vanished: synced.vanished } : {}),
        ...(synced.partial ? { partial: synced.partial } : {}),
      };
      log.ok(
        `Storage synced (${synced.fileCount} files, ` +
          `${(synced.totalBytes / 1024 / 1024).toFixed(1)} MB)`
      );
      if (synced.vanished.length) {
        log.step(`  ${synced.vanished.length} file(s) were deleted in the project while we copied; nothing to back up for those.`);
      }
      if (synced.partial) {
        const why = synced.partial.notCopied.map((n) => `${n.count} ${STORAGE_REASON_TEXT[n.reason]}`).join(", ");
        log.warn(
          `Storage copy is partial: ${synced.partial.copied} of ${synced.partial.total} files (not copied: ${why}). ` +
            `The database backup itself is complete.`
        );
      }
    }
  }

  const storagePolicies = recordStoragePolicies
    ? settleStoragePolicies(storagePoliciesBefore, await readStoragePolicies(config.databaseUrl))
    : undefined;
  if (storagePolicies?.status === "included") {
    log.ok(`Storage access rules recorded (${storagePolicies.policies.length})`);
  } else if (storagePolicies?.status === "skipped") {
    log.warn(`Storage access rules not recorded: ${storagePolicies.reason}. Recreate them by hand after a restore.`);
  }

  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    tool: "backupdrill-cli",
    toolVersion: TOOL_VERSION,
    createdAt: new Date().toISOString(),
    projectName: config.projectName,
    ...(sourceProjectRef ? { sourceProjectRef } : {}),
    database: {
      serverVersion: db.serverVersion,
      pgDumpVersion: pgd.raw,
      schemas: db.schemas,
      tableCount: db.tables.length,
      estimatedRowTotal: db.tables.reduce((n, t) => n + t.estimatedRows, 0),
      tables: db.tables,
      extensions: db.extensions,
      grants,
      // 没有自建角色时不写:manifest 与之前逐字节一致
      ...(roles ? { roles } : {}),
    },
    dump: { key: dumpKey, format: "custom", bytes, sha256 },
    // 关闭时不写这个字段:manifest 与之前逐字节一致
    ...(auth ? { auth } : {}),
    storage: storageResult,
    // 只在失败时写:没失败的 manifest 与之前逐字节一致
    ...(storageFailure ? { storageFailure } : {}),
    ...(storagePolicies ? { storagePolicies } : {}),
  };

  // RECOVERY.md(PRD §5.9.2.1)先于 manifest 落桶:manifest 是快照的"完成标记"
  // (演练/恢复按它找快照)——先写手册再写标记,"快照完成"就蕴含"手册在场";
  // 手册写失败 = 备份失败(同桶同权限,与 manifest 自身的写入风险一致)。
  await writer.writeRecoveryDoc(manifest);
  log.ok(`Recovery runbook written → ${writer.describe("RECOVERY.md")}`);

  await writer.writeManifest(manifest);
  log.ok(`Manifest written → ${writer.describe("manifest.json")}`);

  return manifest;
}

/** 增量点要带的 Auth 用户备份和授权(backupAuthAndGrants)怎么做 */
export interface AuthAndGrantsOptions {
  databaseUrl: string;
  /** 备份范围:和这个点的导出同一份(pg_dump 的 --schema 写法,和 runBackup 的 config.schemas 一样,在快照里解析成名字) */
  schemas: string[];
  /** 和 runBackup 的 config.auth 同义(不给时同样按 "off");"off" 时只读授权、不出 auth.dump、结果里没有 auth */
  auth?: AuthMode;
  /** auth.dump 写到哪:key 原样记进 auth.dump.key;没给时 Auth 记 unsupported_destination(和全量的目标放不了一样) */
  authDump?: { key: string; upload(body: Readable): DumpUpload };
  /** 调用方导出并一直持有的快照(增量点的那一个):Auth 和授权都在它里面读,和点里的数据同一刻 */
  snapshotId?: string;
  /**
   * 不再需要调用方的快照了(Auth 的 pg_dump 已导入它、或者不用导出 Auth):调用方这之后才可以放掉快照,
   * 早放会让 Auth 导入失败。最多一次;回调出错只记一句
   */
  onSnapshotReleasable?: () => void;
  /**
   * 调用方读完源库(点里的数据导完)时兑现。最后那次实时授权读等它之后再读:和全量"快照里 ∩ 转储前 ∩ 转储后"同一个口径,
   * 导出期间收回的权限不记进点里。不给时 Auth 做完就读
   */
  sourceReadDone?: Promise<unknown>;
  /** 叫停:断开连接、停掉 pg_dump 和上传,函数以错误结束 */
  signal?: AbortSignal;
}

export interface AuthAndGrantsResult {
  /** 和全量 manifest 的 auth 段同一种写法、同样的判断;auth 为 "off" 时没有 */
  auth?: AuthSection;
  /** 和全量 manifest 的 database.grants 同一种写法 */
  grants: GrantedObject[];
  /** 在哪个快照里读的:调用方的(和点里的数据同一刻),或调用方的用不了、引擎自己导出的(晚几秒) */
  snapshot: "caller" | "own";
}

const AUTH_MODES: readonly AuthMode[] = ["off", "default", "on"];

/** 调用方的快照导入不了或在里面读不通:换引擎自己的快照再做一遍 */
class CallerSnapshotUnusable extends Error {
  /** 在调用方快照里已经读到的授权(只是 Auth 那一步用不了它时有):换快照重做时仍参与交集 */
  grants?: IdentifiedGrants[];
}

/** 跟着 parent 一起叫停的 AbortController;用完调 dispose 摘掉监听 */
function linkedAbort(parent?: AbortSignal): { controller: AbortController; dispose(): void } {
  const controller = new AbortController();
  const forward = () => controller.abort(parent?.reason);
  if (parent?.aborted) forward();
  else parent?.addEventListener("abort", forward, { once: true });
  return { controller, dispose: () => parent?.removeEventListener("abort", forward) };
}

/**
 * 不跑主 dump,只出 auth.dump 和授权(大库增量的每日增量点用,PRD 增补《大库增量备份》§3.2 第 4 步、§3.5):
 * 增量日不跑全量,点里的数据是调用方在它的快照里导出的,Auth 用户和授权在同一个快照里另外读。
 * 产物和全量里的完全一样:auth.dump 是同一套 pg_dump 参数、同样抹掉待处理的 token(auth-archive.ts),
 * Auth 段和 database.grants 的写法、判断(主库带着 auth、名字不普通、库太老、读不全、自定义约束、超过 2 GiB)都和 runBackup 一致。
 *
 * 调用方的快照用不了(导入不了、在里面读不通、Auth 的 pg_dump 一个字节都没吐就失败)时,和 2.16.3 的全量同一个口径:
 * 先告诉调用方可以放快照,再用引擎自己导出的快照照常做,结果标 snapshot: "own"。自己的快照也建不起来、
 * 读不通时报错(授权读不到就不能给这个点下结论,和全量里授权读不到让备份失败一样)。
 *
 * 授权和全量一样只记"每次读都有"的:快照里读一次,Auth 做完后实时再读一次(快照之后收回的权限在快照里还看得见)
 */
export async function backupAuthAndGrants(input: AuthAndGrantsOptions): Promise<AuthAndGrantsResult> {
  // 调用方的导出可能在我们等它之前就失败了:最先接住(早于任何校验和报错),等它时再把失败原样报出去
  const sourceRead = input.sourceReadDone ? input.sourceReadDone.then(() => null, (error: unknown) => ({ error })) : undefined;
  // 和 runBackup 一样:没给 Auth 设置就是关着
  const opts = { ...input, auth: input.auth ?? "off" };
  if (!AUTH_MODES.includes(opts.auth)) throw new Error(`unknown Auth backup setting: ${String(opts.auth)}`);
  // 快照号只读一次、取成字符串并核格式:空的或不像快照号的值会让 pg_dump 照常成功、却不在调用方的快照里
  const callerSnapshotId = opts.snapshotId === undefined ? undefined : String(opts.snapshotId);
  if (callerSnapshotId !== undefined && !SNAPSHOT_ID_PATTERN.test(callerSnapshotId)) {
    throw new Error("the Auth and grants backup needs the exported snapshot ID");
  }
  assertNoHostOverride(opts.databaseUrl);
  // 空键会让上传照常成功、Auth 段记 included,manifest 校验却不认(全量的目标没给键时同样不写)
  if (opts.authDump && !opts.authDump.key) throw new Error("the Auth archive needs a destination key");
  if (opts.signal?.aborted) throw new Error("stopped by the caller");
  let releasableSent = false;
  const letGo = () => {
    if (releasableSent || callerSnapshotId === undefined) return;
    releasableSent = true;
    callHook(() => opts.onSnapshotReleasable?.());
  };
  let callerGrants: IdentifiedGrants[] | undefined;
  try {
    if (callerSnapshotId !== undefined) {
      try {
        return await authAndGrantsUnder(opts, { id: callerSnapshotId, release: async () => {} }, "caller", letGo, sourceRead);
      } catch (error) {
        if (!(error instanceof CallerSnapshotUnusable)) throw error;
        callerGrants = error.grants;
        log.warn(`Couldn't use the incremental snapshot for the Auth users and grants (${error.message}); using a snapshot of its own.`);
      }
      // 先放调用方的快照,再开自己的:不让两条导出快照的连接同时占着名额
      letGo();
    }
    // 刚叫调用方放快照,它的连接可能还没断:名额满时稍等再试几次
    let own: SharedSnapshot | null = null;
    for (let attempt = 0; attempt < 4 && !own && !opts.signal?.aborted; attempt++) {
      if (attempt > 0) await abortableDelay(2000 * attempt, opts.signal);
      own = await exportSharedSnapshot(opts.databaseUrl, opts.signal);
    }
    if (opts.signal?.aborted) {
      await own?.release();
      throw new Error("stopped by the caller");
    }
    if (!own) throw new Error("Couldn't set up a snapshot to read the Auth users and grants.");
    // 和调用方的快照一样:Auth 的 pg_dump 导入了(或不用导出)就放,不陪着上传和最后那次授权读
    const releaseOwn = () => void own.release().catch(() => {});
    try {
      // 调用方快照里读到过授权的(只是 Auth 用不了它),那次读仍参与交集:不把快照之后才开的权限记进这个点
      return await authAndGrantsUnder(opts, own, "own", releaseOwn, sourceRead, callerGrants);
    } catch (error) {
      if (error instanceof CallerSnapshotUnusable) throw new Error(`Couldn't read the Auth users and grants: ${error.message}`);
      throw error;
    } finally {
      await waitAtMost(own.release(), 5000);
    }
  } finally {
    letGo();
  }
}

/** 在一个快照里读:元数据和授权,再按全量的规则决定、导出 Auth,最后实时再读一次授权 */
async function authAndGrantsUnder(
  opts: AuthAndGrantsOptions & { auth: AuthMode },
  snapshot: SharedSnapshot,
  which: "caller" | "own",
  letGo: () => void,
  sourceRead?: Promise<{ error: unknown } | null>,
  earlierGrants?: IdentifiedGrants[]
): Promise<AuthAndGrantsResult> {
  const stoppedByCaller = () => {
    if (opts.signal?.aborted) throw new Error("stopped by the caller");
  };
  let facts: Awaited<ReturnType<typeof readUnderSnapshot>>;
  try {
    facts = await readUnderSnapshot(opts.databaseUrl, opts.schemas, snapshot.id, opts.signal);
  } catch (error) {
    stoppedByCaller();
    throw new CallerSnapshotUnusable(shortReason(error));
  }

  let auth: AuthSection | undefined;
  if (opts.auth !== "off") {
    const inMainDump = authInMainDump(opts.auth, facts, false);
    if (inMainDump?.kind === "settled") auth = inMainDump.section;
    else if (!facts.schemas.every((name) => plainSchemaName(name) === name)) auth = authNotDone(opts.auth, "schema_names_not_plain");
    else if (!opts.authDump) auth = authNotDone(opts.auth, "unsupported_destination");
    else if (facts.serverVersionNum < MIN_AUTH_SERVER_VERSION_NUM) auth = authNotDone(opts.auth, "server_too_old");
    else {
      try {
        auth = await authDumpUnder(opts, opts.authDump, opts.auth, snapshot.id, which, letGo, facts);
      } catch (error) {
        if (error instanceof CallerSnapshotUnusable) error.grants = facts.grants;
        throw error;
      }
    }
  }
  // Auth 导出已经导入了快照(或者不用导出):调用方的快照可以放了
  letGo();
  stoppedByCaller();
  if (sourceRead) {
    let outcome: { error: unknown } | null = null;
    await untilStopped(sourceRead.then((value) => { outcome = value; }), opts.signal);
    const failed = outcome as { error: unknown } | null;
    if (failed) throw failed.error instanceof Error ? failed.error : new Error(String(failed.error));
  }
  let grantsNow: IdentifiedGrants[];
  try {
    grantsNow = await retryWhenConnectionsFull(() => readGrantsCancellable(opts.databaseUrl, facts.schemas, opts.signal));
  } catch (error) {
    // 被叫停时断开连接会报 "Connection terminated":按叫停报,不当成数据库出错
    stoppedByCaller();
    throw error;
  }
  stoppedByCaller();
  if (auth) logPointAuthOutcome(auth, facts.schemas);
  return { ...(auth ? { auth } : {}), grants: earlierGrants ? grantsHeldThroughout(earlierGrants, facts.grants, grantsNow) : grantsHeldThroughout(facts.grants, grantsNow), snapshot: which };
}

/** 两张 Auth 表的存储文件(OID 和 relfilenode);在快照事务里读到的是快照那一刻的,表不在时为空串 */
async function authTableStorage(client: Client): Promise<string> {
  const { rows } = await client.query<{ entry: string }>(
    `select c.oid::text || ':' || c.relfilenode::text as entry
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'auth' and c.relname in ('users', 'identities') and c.relkind in ('r', 'p')
      order by c.oid`
  );
  return rows.map((row) => row.entry).join(",");
}

async function authTableStorageNow(databaseUrl: string, signal?: AbortSignal): Promise<string> {
  const client = await connectCancellable(databaseUrl, signal);
  try {
    await client.query("set lock_timeout = '5s'");
    await client.query("set statement_timeout = '60s'");
    return await authTableStorage(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** 等 p,调用方叫停时以错误结束 */
async function untilStopped(p: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("stopped by the caller");
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("stopped by the caller"));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([p.then(() => {}, () => {}), stopped]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

async function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await untilStopped(new Promise((resolve) => (timer = setTimeout(resolve, ms))), signal).catch(() => {});
  clearTimeout(timer);
}

/** 实时读授权,调用方叫停时连接随之断开(readGrants 用在全量里,不带叫停) */
async function readGrantsCancellable(databaseUrl: string, schemas: string[], signal?: AbortSignal): Promise<IdentifiedGrants[]> {
  const client = await connectCancellable(databaseUrl, signal);
  try {
    // 系统目录上有别人的锁时不陪着等(和快照里那次读同样的时限)
    await client.query("set lock_timeout = '5s'");
    await client.query("set statement_timeout = '60s'");
    return await captureIdentifiedGrants(client, schemas);
  } finally {
    await client.end().catch(() => {});
  }
}

/** 只说 Auth 这一项的结果:增量点的数据由调用方另外导出、提交,这里不说"数据库已备好" */
function logPointAuthOutcome(auth: AuthSection, schemas: string[]): void {
  if (auth.reason === "schemas_include_auth") {
    log.step("Auth users: no separate Auth archive (the backup scope includes auth, so they are in the point's data).");
    return;
  }
  if (auth.status === "included") {
    logAuthOutcome(auth, schemas);
    return;
  }
  if (auth.status === "skipped" && auth.reason === "no_auth_schema") {
    log.step("Auth users: skipped (this database has no Supabase Auth tables).");
    return;
  }
  const why = (AUTH_SKIP_TEXT[auth.reason ?? ""] ?? auth.reason ?? "unknown reason").replace(/\.$/, "");
  log.warn(auth.status === "skipped" ? `Auth users not backed up: ${why}.` : `Auth users backup failed: ${why}.`);
}

/** 在快照里读:服务端版本、备份范围解析成的 schema 名字、哪几张 Auth 表在范围里、授权 */
async function readUnderSnapshot(databaseUrl: string, patterns: string[], snapshotId: string, signal?: AbortSignal) {
  const client = await connectCancellable(databaseUrl, signal);
  try {
    // 和 inspectAuth 一样:系统目录上有别人的锁时不陪着等
    await client.query("set lock_timeout = '5s'");
    await client.query("set statement_timeout = '60s'");
    await client.query("begin isolation level repeatable read read only");
    await client.query(`set transaction snapshot ${client.escapeLiteral(snapshotId)}`);
    const { rows: [version] } = await client.query<{ num: string; text: string }>(
      "select current_setting('server_version_num') as num, current_setting('server_version') as text"
    );
    const serverVersionNum = Number(version.num);
    if (serverVersionNum < MIN_SERVER_VERSION_NUM) {
      throw new Error(`This database runs PostgreSQL ${version.text}. BackupDrill backs up PostgreSQL 11 or newer.`);
    }
    const schemas = await resolveSchemaPatterns(client, patterns);
    const authTablesDumped = await authTablesIn(client, schemas);
    const authStorage = await authTableStorage(client);
    // 最后读:它在事务里把 search_path 设成空
    const grants = await captureIdentifiedGrantsInTransaction(client, schemas);
    return { serverVersionNum, schemas, authTablesDumped, authStorage, grants };
  } finally {
    await client.query("rollback").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** 统计 Auth 表、导出 auth.dump(和全量 prepareAuthDump + dumpWithAuth 的 Auth 一侧同样的规则和时限) */
async function authDumpUnder(
  opts: AuthAndGrantsOptions & { auth: AuthMode },
  destination: NonNullable<AuthAndGrantsOptions["authDump"]>,
  mode: Exclude<AuthMode, "off">,
  snapshotId: string,
  which: "caller" | "own",
  letGo: () => void,
  facts: { serverVersionNum: number; authStorage: string }
): Promise<AuthSection> {
  const stoppedByCaller = () => {
    if (opts.signal?.aborted) throw new Error("stopped by the caller");
  };
  // 统计有总时限(连接排队、等锁都算):到点按"快照不可用"处理
  const prepare = linkedAbort(opts.signal);
  let prepareTimedOut = false;
  const prepareTimer = setTimeout(() => {
    prepareTimedOut = true;
    prepare.controller.abort();
  }, AUTH_TIMEOUTS.prepareDeadlineMs);
  let inspection: Awaited<ReturnType<typeof inspectAuth>>;
  try {
    inspection = await inspectAuth(opts.databaseUrl, snapshotId, prepare.controller.signal);
  } catch (error) {
    stoppedByCaller();
    const snapshotProblem = prepareTimedOut || /snapshot/i.test(shortReason(error));
    if (snapshotProblem && which === "caller") throw new CallerSnapshotUnusable(prepareTimedOut ? "timed out reading the Auth tables" : shortReason(error));
    return snapshotProblem
      ? authNotDone(mode, "snapshot_unavailable")
      : { status: "failed", reason: `could not inspect the Auth tables: ${shortReason(error)}` };
  } finally {
    clearTimeout(prepareTimer);
    prepare.dispose();
  }
  if (!inspection.readable) return authNotDone(mode, inspection.reason);
  if (inspection.nonStockObject) return nonStockAuthSection(inspection.nonStockObject);

  const pgDumpBin = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
  // 两张表通常几秒就导完;版本探测、导出、导完后的核对合起来最多等这么久(和全量里主 dump 之后还肯等 Auth 的时间一样)
  const run = linkedAbort(opts.signal);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    run.controller.abort();
  }, AUTH_TIMEOUTS.waitAfterMainMs);
  let started = false;
  let bodyEnded = false;
  try {
    await pgDumpFor(pgDumpBin, facts.serverVersionNum, run.controller.signal);
    const written = await streamPgDump({
      databaseUrl: opts.databaseUrl,
      pgDumpBin,
      args: authDumpArgs(snapshotId),
      upload: (body) => destination.upload(body),
      onFirstByte: () => {
        // pg_dump 先导入快照才会吐出第一个字节
        started = true;
        letGo();
      },
      onBodyEnded: () => (bodyEnded = true),
      maxBytes: AUTH_DUMP_MAX_BYTES,
      signal: run.controller.signal,
      endOnlyOnSuccess: true,
      rewrite: scrubPendingAuthTokens,
    });
    // TRUNCATE(和 VACUUM FULL、CLUSTER)换掉表的存储文件,不按快照可见性走:快照之后、pg_dump 锁表之前换过的话,
    // 导入同一个快照的 pg_dump 读到的是换过之后的内容(例如被清空的表),行数统计也一样。
    // 快照里看到的存储文件和导完之后实时看到的不同,这份就不能当作快照那一刻的 Auth
    const storageNow = await retryWhenConnectionsFull(() => authTableStorageNow(opts.databaseUrl, run.controller.signal));
    stoppedByCaller();
    if (storageNow !== facts.authStorage) {
      if (which === "caller") throw new CallerSnapshotUnusable("the Auth tables were rewritten after the snapshot");
      // 文件已经写到了目标,但不记进 manifest(没有 included 的 Auth 段引用它),恢复不会用它
      return { status: "failed", reason: "Auth archive discarded: the Auth tables were rewritten while they were being backed up" };
    }
    return includedAuthSection(destination.key, written, inspection);
  } catch (error) {
    if (error instanceof CallerSnapshotUnusable) throw error;
    stoppedByCaller();
    // 一个字节都没吐就失败(多半是导入不了调用方的快照):换自己的快照重做,写同一个键。
    // 这次的归档已经完整交给上传时不重做:在途的写入可能晚于重做的那份落桶(和全量 dumpWithAuth 同一个规矩)
    if (which === "caller" && !started && !bodyEnded && !timedOut) throw new CallerSnapshotUnusable(shortReason(error));
    if (error instanceof AuthDumpTooLarge) return authNotDone(mode, "too_large");
    const why = timedOut ? `timed out after ${Math.round(AUTH_TIMEOUTS.waitAfterMainMs / 1000)}s` : shortReason(error);
    return { status: "failed", reason: `Auth archive not written: ${why}` };
  } finally {
    clearTimeout(timer);
    run.dispose();
  }
}
