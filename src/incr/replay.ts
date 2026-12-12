import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { connectCancellable } from "../auth-backup.js";
import {
  AUTH_CONSTRAINTS_NOW_SQL,
  AUTH_TABLE_KEYS,
  CLEAR_PENDING_AUTH_SQL,
  RESTORE_LOCK_KEY,
  drainOrExit,
  firstPsqlError,
  transactionOutcome,
  type AuthArchive,
  type TargetIdentity,
} from "../auth-restore.js";
import { MAX_COPY_HEADER, parseCopyHeader, parseCreateSchemas, parseForeignKeys, parsePolicyRoles, unquoteIdent } from "../dump-sql.js";
import { createRolesSql, rolesToCreate } from "../policy-roles.js";
import { onInterrupt, stopOnInterrupt, throwIfInterrupted } from "../interrupt.js";
import type { ExtensionInfo } from "../manifest.js";
import { isDeferrableForeignKey, notValidStatement, tableKey, type OrphanedForeignKey } from "../orphaned-foreign-keys.js";
import {
  assertNoHostOverride,
  credentialSafeDbArgs,
  firstRestoreError,
  libpqChildEnv,
  pgRestoreOutput,
  quoteIdent,
  sandboxManagedError,
  sandboxShimSql,
  urlSslModeOf,
  userObjectCountSql,
  withoutRestrictWrapper,
} from "../restore-engine.js";
import { guardArchiveTool } from "../pgbin.js";
import { dumpUrlFor, isSupabaseHost } from "../supabase-ca.js";
import { deleteBucketSql } from "./bucket-sql.js";
import { parseDecimal } from "./digits.js";
import { sourceByteaOutput, type Catalog, type CatalogTable, type Digests, type FileRef } from "./format.js";
import type { PlannedTable, RestorePlan } from "./plan.js";

export interface ReplayInputs {
  /** signal:回放被取消或截止时触发,下载要随之中止 */
  localPath(ref: { key: string; sha256: string | null }, signal?: AbortSignal): Promise<string>;
}

export interface ReplayDatabase {
  /** 目标点 manifest 的 database.schemas,供沙箱判断哪些托管对象允许缺席 */
  schemas: string[];
  /** 目标点 manifest 的 database.extensions,供沙箱预装扩展 */
  extensions: Array<Pick<ExtensionInfo, "name" | "schema"> & { version?: string }>;
}

/**
 * 往真实目标回放时,和数据库在同一个事务里写进去的 Auth 用户(和 auth-restore.ts 的全量恢复同一套规则:
 * 目标是新项目、两张表是空的;先 users 再 identities,清掉待处理的认证状态,行数核对,最后补建挂在 Auth 表上的触发器)
 */
export interface ReplayAuth {
  /** readAuthArchive 读好的 auth.dump(调用方已核对 sha256,并在目标上做过 authRestorePreflight) */
  archive: Pick<AuthArchive, "path" | "usersData" | "identitiesData" | "triggers">;
  /** 目标点 manifest 的 auth.rows:写完以后两张表的行数必须正好是这些 */
  rows: { users: number; identities: number };
}

interface TocEntry {
  line: string;
  id: number;
  oid: number;
  type: string;
  description: string;
}

/** pg_restore 生成的脚本头里会出现的行:注释、空行、SET、set_config、\restrict 包装 */
// 会话设置的取值可以带引号,引号里可以有分号(SET default_tablespace = 'app;indexes';)。引号后面不许紧跟同一种引号:
// '' 只能算引号里的转义,不能拆成两段,正则就只有一种匹配法,不会因为回溯卡住
const SETTING_LINE = /^SET [a-z_]+ = (?:'(?:[^']|'')*'(?!')|"(?:[^"]|"")*"(?!")|[^;'"])*;$/;

function isPrologueLine(line: string): boolean {
  return line === "" || line.startsWith("--") || SETTING_LINE.test(line) ||
    /^SELECT pg_catalog\.set_config\('[a-z_]+', '[^']*', false\);$/.test(line) || /^\\(?:un)?restrict \S+$/.test(line);
}

/**
 * pg_restore 17 起在脚本开头写 `SET transaction_timeout = 0;`,PG15/16 不认识这个参数;回放的 psql 遇错即停,
 * 往旧版本目标回放就会在第一步失败(2026-12-05 PG15 补测发现)。只对 17 以前的目标去掉,设成 0 等于默认值。
 */
export function withoutUnknownSettings(sql: string): string {
  // 只动 pg_restore 生成的开头那段会话设置(注释、空行、SET、set_config);对象定义、函数体和注释里同样的文本原样保留
  const lines = sql.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "SET transaction_timeout = 0;") {
      lines.splice(i, 1);
      break;
    }
    if (!isPrologueLine(line)) break;
  }
  return lines.join("\n");
}

// 写端(worker point-data.ts)的格式:名字不含反斜杠和换行时写成 '…',否则写成 E'…' 并只转义 \\、\r、\n;单引号一律双写
const SEQ_LINE = /^SELECT pg_catalog\.setval\((?:'((?:[^'\\\r\n]|'')*)'|E'((?:[^'\\\r\n]|''|\\[\\rn])*)'), (-?\d{1,19}), (true|false)\);$/;
const SEQ_PART = String.raw`(?:"(?:[^"\0]|"")+"|[a-z_][a-z0-9_$]*)`;
const SEQ_NAME = new RegExp(String.raw`^(${SEQ_PART})\.(${SEQ_PART})$`);
/** PostgreSQL 的标识符最长 63 字节(NAMEDATALEN - 1);写端写的是真实的名字,不会更长 */
const MAX_IDENTIFIER_BYTES = 63;
const identifierBytes = (part: string) => Buffer.byteLength(unquoteIdent(part), "utf8");

/**
 * 解析工件契约里的 sequences.sql(每行一条 setval,见接口文档)。只接受写端会写出的这一种格式:
 * 名字是 quote_ident(schema).quote_ident(name),值在 bigint 范围内。原文从不送进 psql,
 * 由调用方用解析出的字段重新生成语句;任何一行不符都抛错,回放随之中止。
 */
export function parseSequenceFile(text: string): SequenceRecord[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, i) => parseSequenceLine(line, i + 1));
}

export interface SequenceRecord { qualified: string; value: string; isCalled: boolean }

/** sequences.sql 的一行(行号从 1 起,只用于报错) */
export function parseSequenceLine(line: string, lineNumber: number): SequenceRecord {
  const match = SEQ_LINE.exec(line);
  if (!match) throw new Error(`sequences.sql line ${lineNumber} is not a plain setval record`);
  const [, plain, escaped, digits, called] = match;
  const name = plain !== undefined
    ? plain.replace(/''/g, "'")
    : escaped.replace(/''|\\[\\rn]/g, (token) => ({ "''": "'", "\\\\": "\\", "\\r": "\r", "\\n": "\n" })[token]!);
  const parts = SEQ_NAME.exec(name);
  if (!parts) throw new Error(`sequences.sql line ${lineNumber} does not name a schema-qualified sequence`);
  // 名字每段不超过 63 字节,一行就有上限,一批 5,000 条拼出来的核对查询也就有上限
  if (identifierBytes(parts[1]) > MAX_IDENTIFIER_BYTES || identifierBytes(parts[2]) > MAX_IDENTIFIER_BYTES) {
    throw new Error(`sequences.sql line ${lineNumber} names an identifier longer than ${MAX_IDENTIFIER_BYTES} bytes`);
  }
  const value = BigInt(digits);
  if (value < -(2n ** 63n) || value > 2n ** 63n - 1n) throw new Error(`sequences.sql line ${lineNumber}: value out of range`);
  return { qualified: name, value: value.toString(), isCalled: called === "true" };
}

/**
 * 逐行读一个文件:严格的 UTF-8(坏字节报错),只按 \n 分行,一行超过 maxChars 就报错——
 * 文件来自客户的桶,整份读进内存或一行不封顶都可能把 worker 撑爆
 */
export async function* readLines(path: string, signal: AbortSignal, maxChars: number): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending = "";
  for await (const chunk of createReadStream(path, { signal }) as AsyncIterable<Buffer>) {
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let at = pending.indexOf("\n"); at !== -1; at = pending.indexOf("\n", start)) {
      if (at - start > maxChars) throw new Error(`a line is longer than ${maxChars} characters`);
      yield pending.slice(start, at);
      start = at + 1;
    }
    pending = pending.slice(start);
    if (pending.length > maxChars) throw new Error(`a line is longer than ${maxChars} characters`);
  }
  pending += decoder.decode();
  if (pending.length > maxChars) throw new Error(`a line is longer than ${maxChars} characters`);
  if (pending) yield pending;
}

export function parseTocLine(line: string): TocEntry | null {
  const match = /^(\d+); \d+ (\d+) (TABLE DATA|FK CONSTRAINT|CHECK CONSTRAINT|MATERIALIZED VIEW DATA|MATERIALIZED VIEW|[A-Z]+) (.+)$/.exec(line);
  if (!match) return null;
  // 目录的 schema、对象名和属主之间没有分隔符转义,必须用 OID 或生成的 SQL 核对,不能按空格拆名字。
  return { line, id: Number(match[1]), oid: Number(match[2]), type: match[3], description: match[4] };
}

const COPY_END = Buffer.from("\\.\n");
const EMPTY = Buffer.alloc(0);
const LF = 10;
type Write = (chunk: Buffer) => Promise<void>;

async function copyPayload(source: AsyncIterable<Buffer>, write: Write, archive: boolean): Promise<Buffer> {
  let atLineStart = true;
  let prefix: Buffer = EMPTY;
  for await (const chunk of source) {
    const data = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
    prefix = EMPTY;
    const startsLine = (at: number) => at === 0 ? atLineStart : data[at - 1] === LF;
    let end = data.length;
    for (let at = data.indexOf(COPY_END); at !== -1; at = data.indexOf(COPY_END, at + COPY_END.length)) {
      if (!startsLine(at)) continue;
      if (!archive) throw new Error("unexpected COPY terminator in artifact");
      end = at;
      break;
    }
    const ended = end !== data.length;
    // 行可以很大,块尾只有不完整的结束标记需要留下。COPY 数据的换行和转义按字节原样转发。
    if (!ended) {
      let tail = 0;
      if (data[end - 1] === COPY_END[0]) tail = 1;
      else if (data[end - 2] === COPY_END[0] && data[end - 1] === COPY_END[1]) tail = 2;
      if (tail && startsLine(end - tail)) {
        end -= tail;
        prefix = data.subarray(end);
      }
    }
    if (end) {
      const rows = data.subarray(0, end);
      // COPY TO 会转义 CR。保留这个检查也能阻止带 CRLF 的假结束标记被 psql 当成命令边界。
      if (rows.includes(13)) throw new Error("unexpected carriage return in COPY data");
      await write(rows);
      atLineStart = rows[end - 1] === LF;
    }
    if (ended) return data.subarray(end + COPY_END.length);
  }
  if (archive) throw new Error("missing COPY terminator in pg_restore output");
  if (prefix.length || !atLineStart) throw new Error("unterminated COPY data row");
  return EMPTY;
}

export async function extractCopyBlocks(
  source: AsyncIterable<Buffer>,
  start: (header: NonNullable<ReturnType<typeof parseCopyHeader>>) => Promise<void>,
  write: Write,
  end: () => Promise<void>,
): Promise<number> {
  const iterator = source[Symbol.asyncIterator]();
  let exhausted = false;
  // 头和数据共用一个迭代器,结束一块 COPY 时只停这一轮读取,后面的字节还要交还给读头的循环。
  async function* readChunks(first: Buffer = EMPTY) {
    if (first.length) yield first;
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        exhausted = true;
        return;
      }
      yield next.value;
    }
  }

  let pending: Buffer = EMPTY;
  let header = "";
  let blocks = 0;
  let trailingData = false;
  try {
    for await (const chunk of readChunks()) {
      let data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = 0;
      for (let newline = data.indexOf(LF); newline !== -1; newline = data.indexOf(LF, at)) {
        const line = data.toString("utf8", at, newline);
        at = newline + 1;
        if (!header && !line.startsWith("COPY ")) {
          // 块间照旧跳过非 COPY 行。读到末尾时,只有 pg_restore 的正常脚本收尾可以忽略。
          if (blocks && !isPrologueLine(line)) trailingData = true;
          continue;
        }
        header += line;
        if (header.length > MAX_COPY_HEADER) throw new Error("COPY header is too long");
        if (header.endsWith(" FROM stdin;") && (header.split('"').length - 1) % 2 === 0) {
          const parsed = parseCopyHeader(header);
          if (!parsed) throw new Error("invalid COPY header in pg_restore output");
          await start(parsed);
          data = await copyPayload(readChunks(data.subarray(at)), write, true);
          await end();
          blocks++;
          at = 0;
          header = "";
          trailingData = false;
        } else {
          header += "\n";
        }
      }
      pending = data.subarray(at);
      if (header.length + pending.length > MAX_COPY_HEADER) throw new Error("COPY header is too long");
    }
  } finally {
    if (!exhausted) await iterator.return?.();
  }
  const lastLine = pending.toString("utf8");
  if (header || lastLine.startsWith("COPY ")) throw new Error("incomplete COPY header in pg_restore output");
  if (trailingData || (blocks && !isPrologueLine(lastLine))) {
    throw new Error("unexpected data after the last COPY block in pg_restore output");
  }
  return blocks;
}

function childResult(child: ChildProcess) {
  const forget = stopOnInterrupt(child);
  let stderr = "";
  let spawnError: string | undefined;
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    // 只保留出错附近的信息,长期运行时 NOTICE 不能把内存吃满。
    stderr = (stderr + chunk).slice(-64 * 1024);
  });
  child.on("error", (error: NodeJS.ErrnoException) => { spawnError = error.code ?? "spawn failed"; });
  return new Promise<{ code: number | null; spawnError?: string; stderr: string }>((resolve) => {
    child.once("close", (code) => {
      forget();
      resolve({ code, spawnError, stderr });
    });
  });
}

/**
 * 回放自己发的语句只认系统的函数、运算符和类型。回放要先执行来自客户备份的结构,结构里可以在别的 schema 建同名的函数、聚合、
 * 运算符(public.md5、public.count(*)、public.||),再把那个 schema 排到 pg_catalog 前面,让我们的删除桶、序列核对和标记回复
 * 用上它们:删错行却照样"成功"、放过不该改的序列、伪造回复。所以每一步、每次取回复之前都把 search_path 设回 pg_catalog
 * (临时 schema 排在最后:工件建的临时表、类型不能顶替系统的;临时 schema 本来就不参与函数和运算符的查找),
 * 删除桶和核对的语句里函数、运算符再写全 pg_catalog。不用 SET LOCAL:提交以后还要取一次回复,事务外 SET LOCAL 会报警告
 */
const SYSTEM_SEARCH_PATH = "SET search_path = pg_catalog, pg_temp;\n";

/** 一条查询回复(JSON)的上限:表再多,目录类的回复也远小于它 */
const MAX_REPLY_CHARS = 64 * 1024 * 1024;

async function openPsql(bin: string, databaseUrl: string, serviceFile: string) {
  const { url, env } = credentialSafeDbArgs(dumpUrlFor(databaseUrl));
  const service = "backupdrill-replay";
  // libpq 不会解析 PGDATABASE 环境变量里的 URI。用私有 service 文件传递连接参数,密码仍只进环境变量。
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("expected a PostgreSQL connection URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("expected a PostgreSQL connection URL");
  const options = new Map([
    ["host", decodeURIComponent(parsed.hostname.replace(/^\[(.*)\]$/, "$1"))], ["port", parsed.port],
    ["user", decodeURIComponent(parsed.username)], ["dbname", decodeURIComponent(parsed.pathname.slice(1))],
  ]);
  for (const part of parsed.search.slice(1).split("&").filter(Boolean)) {
    const at = part.indexOf("=");
    if (at < 1) throw new Error("invalid PostgreSQL connection parameter");
    const key = decodeURIComponent(part.slice(0, at));
    const value = decodeURIComponent(part.slice(at + 1));
    // port 也算改目标:libpq 让 ?port= 压过 URL 里的端口(同一台主机上的另一个实例)
    if (!/^[a-z_][a-z0-9_]*$/.test(key) || /^(?:service|password|port)$/.test(key)) throw new Error("invalid PostgreSQL connection parameter");
    if (key === "ssl" && value === "true") options.set("sslmode", "require");
    else options.set(key, value);
  }
  const lines = [`[${service}]`];
  for (const [key, value] of options) {
    if (/[\r\n\0]/.test(value)) throw new Error(`invalid PostgreSQL connection option ${key}`);
    if (value !== "") lines.push(`${key}=${value}`);
  }
  await writeFile(serviceFile, lines.join("\n") + "\n", { mode: 0o600 });
  const childEnv = libpqChildEnv({ ...env, PGSERVICE: service, PGSERVICEFILE: serviceFile, PGCLIENTENCODING: "UTF8" }, process.env, {
    supabaseHost: isSupabaseHost(databaseUrl), urlSslMode: urlSslModeOf(url),
  });
  // 回放的 SQL 来自客户桶里的归档:和其他恢复路径一样,没有 2026 年安全修复的 psql 不启动
  await guardArchiveTool("psql", bin, childEnv);
  throwIfInterrupted();
  // VERBOSITY=terse:只报错误的主消息。归档 SQL 在 EXECUTE 里执行,出错时 CONTEXT / QUERY 会带出整段 SQL,
  // 挤掉真正的错误,也可能把客户的值写进报错
  const child = spawn(bin, ["-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse", "-X", "-q", "-A", "-t", "-w"], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const controller = new AbortController();
  const marker = `backupdrill-${randomUUID()}:`;
  // 整个会话在 \restrict 之下运行(CVE-2025-8714 的防护):工件来自客户的桶,一律不可信;psql 的 \! 等
  // 元命令能在 worker 上执行命令。第一行就进入受限模式,之后除了 \unrestrict <这把随机钥匙> 之外的元命令一律拒绝,
  // 钥匙从不写出,工件里的任何文本都猜不到它。pg_restore 自带的 \restrict 包装不能嵌套(受限模式下再 \restrict 会报错),
  // 所以 ddl() 去掉它们,由这一层统一保护。psql 不支持 \restrict(早于 17.6/16.10/15.14)时这一行就报错、回放中止,不会无保护地跑下去。
  const restrictKey = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  let reply: ((value: string | undefined) => void) | undefined;
  let inputFailed = false;
  // 以标记开头、却超过上限的回复:不能静默丢掉(等回复的那一步会一直挂着),让当前查询直接失败
  let oversized = false;
  const closed = childResult(child).then((result) => {
    controller.abort();
    reply?.(undefined);
    return result;
  });
  // 不用 readline:它把每一行整行缓存,工件里一条 select repeat('x', 600000000) 就能撑爆 worker 进程。
  // 只有以随机标记开头的行才是我们要的回复,其余的行一旦确定不是标记就丢弃,不缓存;回复行也有上限
  let pending = "";
  let skipping = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    for (let newline = chunk.indexOf("\n"); newline !== -1; newline = chunk.indexOf("\n", start)) {
      if (!skipping) {
        const line = pending + chunk.slice(start, newline);
        if (line.startsWith(marker)) {
          // 整行在这一块里收齐时也按上限算
          if (line.length > MAX_REPLY_CHARS) {
            oversized = true;
            reply?.(undefined);
          } else {
            reply?.(line.slice(marker.length));
          }
        }
      }
      pending = "";
      skipping = false;
      start = newline + 1;
    }
    if (skipping) return;
    pending += chunk.slice(start);
    const head = pending.slice(0, marker.length);
    const isReply = marker.startsWith(head);
    if (!isReply || pending.length > MAX_REPLY_CHARS) {
      if (isReply && pending.length >= marker.length) {
        oversized = true;
        reply?.(undefined);
      }
      pending = "";
      skipping = true;
    }
  });
  child.stdin.on("error", () => { inputFailed = true; });
  child.stdin.write(`\\restrict ${restrictKey}\n`);
  const psqlError = async () => {
    const { code, spawnError, stderr } = await closed;
    return new Error(`psql ${spawnError ? `failed to start (${spawnError})` : `exited (${code ?? "signal"}): ${firstPsqlError(stderr)}`}`);
  };
  async function send(sql: string | Buffer): Promise<void> {
    if (child.stdin.destroyed || inputFailed) throw await psqlError();
    if (!child.stdin.write(sql)) await drainOrExit(child.stdin, child);
    if (child.stdin.destroyed || inputFailed || controller.signal.aborted) throw await psqlError();
  }
  async function exchange(sql: string): Promise<string> {
    const received = new Promise<string | undefined>((resolve) => { reply = resolve; });
    try {
      await send(sql);
      const value = await received;
      if (oversized) throw new Error(`a query reply is larger than ${MAX_REPLY_CHARS} characters`);
      if (value === undefined) throw await psqlError();
      return value;
    } finally {
      reply = undefined;
    }
  }
  return {
    child, closed, send, psqlError, signal: controller.signal,
    // 每步等 psql 执行到标记再前进,管道里尚未执行完的 SQL 不能被误认为成功。
    // 用查询而不是 \echo 打标记:会话处于 \restrict 之下,不用任何元命令
    // 回复带上当前事务号(没分配过就是空串):工件里的 COMMIT / ROLLBACK 把回放事务结束掉时,这里就对不上
    barrier: () => exchange(`\n${SYSTEM_SEARCH_PATH}select '${marker}'::pg_catalog.text OPERATOR(pg_catalog.||) ` +
      `coalesce(pg_catalog.txid_current_if_assigned()::pg_catalog.text, ''::pg_catalog.text);\n`),
    query: (sql: string) => exchange(`\n${SYSTEM_SEARCH_PATH}select '${marker}'::pg_catalog.text OPERATOR(pg_catalog.||) (${sql})::pg_catalog.text;\n`),
  };
}

/** 回放会话在服务器上的身份:pid 会被重用,配上会话开始时间(微秒)才认得准 */
interface ServerSession { pid: number; startedUs: string }

/** 取消后等服务器结束回放会话的时间:先取消当前语句,等不到再强制断开 */
const CANCEL_WAIT_MS = 5_000;
const TERMINATE_WAIT_MS = 5_000;

/**
 * 结束本地 psql 不等于服务器上的会话结束了:后端可能还在执行一条长语句、等锁,并一直拿着锁,
 * 直到它下次读写客户端连接才发现客户端已经走了。另开一条连接,先 pg_cancel_backend(当前语句失败、事务回滚,
 * 随后读到连接已断开就退出),等不到就 pg_terminate_backend。只动开事务时记下的那个会话(pid + 开始时间)。
 */
async function endServerSession(databaseUrl: string, session: ServerSession, identity: TargetIdentity | undefined): Promise<void> {
  const giveUp = AbortSignal.timeout(CANCEL_WAIT_MS + TERMINATE_WAIT_MS + 25_000);
  let client;
  try {
    client = await connectCancellable(databaseUrl, giveUp);
  } catch {
    return;
  }
  try {
    if (identity) {
      const { rows: [row] } = await client.query<{ oid: string }>("select oid::text from pg_database where datname = current_database()");
      if (row.oid !== identity.databaseOid) return;
    }
    const ours = `pid = $1 and (extract(epoch from backend_start) * 1000000)::int8::text = $2`;
    const alive = async () =>
      (await client!.query<{ alive: boolean }>(`select exists (select from pg_stat_activity where ${ours}) as alive`,
        [session.pid, session.startedUs])).rows[0].alive;
    const waitGone = async (ms: number) => {
      const until = Date.now() + ms;
      while (await alive()) {
        if (Date.now() >= until || giveUp.aborted) return false;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return true;
    };
    if (!await alive()) return;
    await client.query(`select pg_cancel_backend(pid) from pg_stat_activity where ${ours}`, [session.pid, session.startedUs]);
    if (await waitGone(CANCEL_WAIT_MS)) return;
    // 工件里的 SQL 可以接住取消(异常块里的 query_canceled),只能强制断开
    await client.query(`select pg_terminate_backend(pid) from pg_stat_activity where ${ours}`, [session.pid, session.startedUs]);
    await waitGone(TERMINATE_WAIT_MS);
  } catch {
    // 尽力而为:查不到、连不上时由服务器自己发现客户端已断开
  } finally {
    await client.end().catch(() => {});
  }
}

/** 回放读进内存的结构脚本和目录的上限(字符):归档来自客户的桶,不可信 */
const REPLAY_OUTPUT_LIMIT = 64 * 1024 * 1024;
/** sequences.sql 一行的上限(一条 setval,名字两段各最多 63 字节,加引号和转义也远小于它);每批核对、设置的条数 */
const MAX_SEQUENCE_LINE_CHARS = 4 * 1024;
const SEQUENCE_BATCH = 5_000;

/**
 * 归档生成的 SQL 不直接交给 psql,而是放进一个 DO 块里 EXECUTE:里面的 COMMIT / ROLLBACK / END / PREPARE TRANSACTION
 * 由服务端拒绝("EXECUTE of transaction commands is not implemented"),在回放事务里执行之前就失败,
 * 工件没法把回放事务的一部分提交掉。两层美元引号的标记是随机的,脚本里出现了就拒绝(不让它跳出字符串);
 * psql 也不在引号里认元命令。
 */
function guarded(script: string, postEntryId?: number): string {
  if (!script.trim()) return "";
  // EXECUTE 先把整段解析完再逐条执行:脚本开头的 SET standard_conforming_strings 来不及影响字符串怎么解析
  // (带反斜杠的默认值会被悄悄改写)。照脚本自己声明的值,在 DO 块之前单独设好;只认 on / off
  // 只看 pg_restore 生成的脚本头(开头的注释、空行和会话设置):对象定义、注释正文里同样的文本不算
  const declared: string[] = [];
  for (let start = 0; start <= script.length;) {
    const end = script.indexOf("\n", start);
    const line = script.slice(start, end === -1 ? script.length : end);
    const setting = /^SET standard_conforming_strings = ([^;]*);$/.exec(line);
    if (setting) declared.push(setting[1]);
    else if (!isPrologueLine(line)) break;
    if (end === -1) break;
    start = end + 1;
  }
  if (declared.some((value) => value !== "on" && value !== "off") || new Set(declared).size > 1) {
    throw new Error("the archive SQL sets standard_conforming_strings to something other than one plain on or off");
  }
  const strings = declared[0] ?? "on";
  const outer = `bd${randomUUID().replace(/-/g, "")}`;
  const inner = `bd${randomUUID().replace(/-/g, "")}`;
  const quote = (tag: string) => `$${tag}$`;
  if (script.includes(quote(outer)) || script.includes(quote(inner))) throw new Error("the archive SQL contains the replay's quoting tag");
  const handler = postEntryId === undefined ? "" : `
    EXCEPTION WHEN undefined_table OR undefined_function OR undefined_object OR invalid_schema_name THEN
      INSERT INTO pg_temp._bd_post_skips VALUES (${postEntryId}, SQLSTATE, SQLERRM);`;
  return `\nSET standard_conforming_strings = ${strings};\nDO ${quote(outer)} BEGIN EXECUTE ${quote(inner)}${script}${quote(inner)};${handler} END ${quote(outer)};\n`;
}

const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`;
const columnList = (columns: string[]) => columns.map(quoteIdent).join(", ");
const literal = (text: string) => `E'${text.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
const copyFrom = (table: string, columns: string[]) =>
  `COPY ${table}${columns.length ? ` (${columnList(columns)})` : ""} FROM stdin;\n`;

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_]*)`;
const ADD_CONSTRAINT = new RegExp(
  String.raw`^ALTER (?:TABLE (?:ONLY )?|DOMAIN )(${IDENT})\.(${IDENT})\n    ADD CONSTRAINT (${IDENT}) (PRIMARY KEY|CHECK|UNIQUE|EXCLUDE)\b`, "gm",
);
const CONSTRAINT_COMMENT = new RegExp(
  String.raw`^COMMENT ON CONSTRAINT (${IDENT}) ON (DOMAIN )?(${IDENT})\.(${IDENT}) IS ` +
    String.raw`(?:'[^']*(?:''[^']*)*'|E'[^'\\]*(?:(?:''|\\[\s\S])[^'\\]*)*'|NULL);(?:\n(?:--[^\r\n]*)?)*$`,
);

// 下面几个都只认归档条目最上面那一条语句(statementBody 去掉了 pg_restore 写的开头注释和会话设置):
// 条目里别的语句、函数体、策略里的多行字符串里出现同样的文字都不算
const ADDED_CONSTRAINT = new RegExp(String.raw`^ALTER (TABLE (?:ONLY )?|DOMAIN )(${IDENT})\.(${IDENT})\n    ADD CONSTRAINT (${IDENT}) `);
const CREATED_INDEX = new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX (${IDENT}) ON (?:ONLY )?(${IDENT})\.(${IDENT}) `);
const TRIGGER_HEAD = new RegExp(String.raw`^CREATE (?:CONSTRAINT )?TRIGGER (${IDENT}) `);
const TRIGGER_TARGET = new RegExp(String.raw`(${IDENT})\.(${IDENT}) `, "y");

/**
 * 触发器建在哪张表上:触发器名和 ON 之间是事件清单,带引号的列名、WHEN 里的字符串都可以含分号和" ON "。
 * 一遍扫过去,跳过引号里的内容,找到第一个引号外的" ON <schema>.<表> ";不用带重复记号的正则,工件构造不出让它回溯卡死的输入
 */
function triggerOn(body: string): { name: string; schema: string; table: string } | null {
  const head = TRIGGER_HEAD.exec(body);
  if (!head) return null;
  let quote: string | null = null;
  for (let i = head[0].length; i < body.length; i++) {
    const c = body[i];
    if (quote) {
      if (c === quote) {
        if (body[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === ";") return null;
    else if (body.startsWith(" ON ", i)) {
      TRIGGER_TARGET.lastIndex = i + 4;
      const target = TRIGGER_TARGET.exec(body);
      if (target) return { name: head[1], schema: target[1], table: target[2] };
    }
  }
  return null;
}
const CREATED_POLICY = new RegExp(String.raw`^CREATE POLICY (${IDENT}) ON (${IDENT})\.(${IDENT})[ ;\n]`);
const CREATED_RULE = new RegExp(String.raw`^CREATE RULE (${IDENT}) AS\n    ON [A-Z]+ TO (${IDENT})\.(${IDENT})[ ;\n]`);

/** 归档条目生成的脚本去掉开头的注释、空行和会话设置之后的正文 */
function statementBody(script: string): string {
  const lines = script.split("\n");
  const start = lines.findIndex((line) => line.includes("\r") || !isPrologueLine(line));
  return start === -1 ? "" : lines.slice(start).join("\n");
}

/** 约束在跳过名单里的键:表约束和域约束分开(同一个 schema 里表和域可以同名) */
export function constraintKey(on: "table" | "domain", schema: string, name: string, constraint: string): string {
  return `${on}\0${tableKey({ schema, name })}\0${constraint}`;
}

/** 一条 post-data 条目加的表约束或域约束(任何种类):用来认出跟着它一起跳过的约束注释 */
export function addedConstraints(script: string): string[] {
  const m = ADDED_CONSTRAINT.exec(statementBody(script));
  if (!m) return [];
  const [, kind, schema, name, constraint] = m;
  return [constraintKey(kind.startsWith("DOMAIN") ? "domain" : "table", unquoteIdent(schema), unquoteIdent(name), unquoteIdent(constraint))];
}

/**
 * 一条 post-data 条目建的对象(索引、触发器、策略、规则、表约束、域约束),写成和注释目标同一种键:
 * 这条条目在沙箱里按预期缺席跳过时,它的注释也跟着跳过(注释在 post-data 和约束注释里都可能出现)
 */
export function createdObjects(script: string): string[] {
  const body = statementBody(script);
  const u = unquoteIdent;
  let m: RegExpExecArray | null;
  if ((m = CREATED_INDEX.exec(body))) return [["index", u(m[2]), u(m[1])].join("\0")];
  const trigger = triggerOn(body);
  if (trigger) return [["trigger", u(trigger.schema), u(trigger.table), u(trigger.name)].join("\0")];
  if ((m = CREATED_POLICY.exec(body))) return [["policy", u(m[2]), u(m[3]), u(m[1])].join("\0")];
  if ((m = CREATED_RULE.exec(body))) return [["rule", u(m[2]), u(m[3]), u(m[1])].join("\0")];
  return addedConstraints(script);
}

const LITERAL = String.raw`(?:'[^']*(?:''[^']*)*'|E'[^'\\]*(?:(?:''|\\[\s\S])[^'\\]*)*'|NULL)`;
const COMMENT_TAIL = String.raw` IS ${LITERAL};(?:\n(?:--[^\r\n]*)?)*$`;
const OBJECT_COMMENT = new RegExp(String.raw`^COMMENT ON (?:INDEX (${IDENT})\.(${IDENT})|(TRIGGER|POLICY|RULE) (${IDENT}) ON (${IDENT})\.(${IDENT}))` + COMMENT_TAIL);

/** 一条只含一个对象注释的归档脚本注释的是哪个对象(和 createdObjects 同一种键);认不出就是 null,照常严格执行 */
export function commentTarget(script: string): string | null {
  const lines = script.split("\n");
  const start = lines.findIndex((line) => line.includes("\r") || !isPrologueLine(line));
  if (start === -1) return null;
  const constraint = parseConstraintComment(script);
  if (constraint) return constraintKey(constraint.on, constraint.schema, constraint.name, constraint.constraint);
  const m = OBJECT_COMMENT.exec(lines.slice(start).join("\n"));
  if (!m) return null;
  const u = unquoteIdent;
  if (m[1]) return ["index", u(m[1]), u(m[2])].join("\0");
  return [m[3].toLowerCase(), u(m[5]), u(m[6]), u(m[4])].join("\0");
}

/** 约束注释所属的对象:表约束(on: "table")或域约束(on: "domain") */
export function parseConstraintComment(script: string): { on: "table" | "domain"; schema: string; name: string; constraint: string } | null {
  // 单条归档脚本的正文必须只有这条 COMMENT,否则不能根据一个匹配的行跳过整条目。
  const lines = script.split("\n");
  const start = lines.findIndex((line) => line.includes("\r") || !isPrologueLine(line));
  if (start === -1) return null;
  const match = CONSTRAINT_COMMENT.exec(lines.slice(start).join("\n"));
  if (!match) return null;
  const [, constraint, domain, schema, name] = match;
  return { on: domain ? "domain" : "table", schema: unquoteIdent(schema), name: unquoteIdent(name), constraint: unquoteIdent(constraint) };
}

function validateReplayDatabase(database: ReplayDatabase): void {
  const name = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !value.includes("\0");
  if (!Array.isArray(database?.schemas) || !database.schemas.length || !Array.from(database.schemas).every(name)) {
    throw new Error("database.schemas must be a nonempty array of nonempty strings");
  }
  const extensionName = (value: unknown) => name(value) && Buffer.byteLength(value, "utf8") <= MAX_IDENTIFIER_BYTES;
  if (!Array.isArray(database.extensions) || !Array.from(database.extensions).every(
    (extension) => extensionName(extension?.name) && extensionName(extension?.schema) &&
      (extension.version === undefined || (name(extension.version) && extension.version.length <= 64)),
  )) {
    throw new Error(`database.extensions must contain nonempty names and schemas of at most ${MAX_IDENTIFIER_BYTES} bytes, and short versions`);
  }
}

function validateReplayAuth(auth: ReplayAuth): void {
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const entry = (line: unknown, type: string) => typeof line === "string" && parseTocLine(line)?.type === type;
  if (!auth?.archive || typeof auth.archive.path !== "string" || !auth.archive.path ||
      !entry(auth.archive.usersData, "TABLE DATA") || !entry(auth.archive.identitiesData, "TABLE DATA") ||
      !Array.isArray(auth.archive.triggers) || !auth.archive.triggers.every((t) => entry(t?.entry, "TRIGGER")) ||
      !count(auth.rows?.users) || !count(auth.rows?.identities)) {
    throw new Error("auth must hold an archive read by readAuthArchive and the point's Auth row counts");
  }
}

function validateReconcile(reconcile: Digests, catalog: Map<number, CatalogTable>): void {
  if (reconcile?.encoding !== "decimal-string-v1") throw new Error("reconcile.encoding must be decimal-string-v1");
  const record = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!record(reconcile.tables)) throw new Error("reconcile.tables must be an object");
  for (const [oid, table] of catalog) {
    if (!table.pkColumns?.length) continue;
    if (!Object.hasOwn(reconcile.tables, String(oid))) throw new Error(`reconcile.tables is missing OID ${oid}`);
    if (!table.bucketing) throw new Error(`reconciling ${qualified(table.schema, table.name)} requires bucketing`);
  }
  for (const [oid, entry] of Object.entries(reconcile.tables)) {
    if (!catalog.has(Number(oid)) || String(Number(oid)) !== oid) {
      throw new Error("reconcile.tables contains an OID outside the target catalog");
    }
    if (!record(entry?.buckets)) throw new Error(`reconcile.tables[${oid}].buckets must be an object`);
    for (const [bucket, sum] of Object.entries(entry.buckets)) {
      parseDecimal(bucket, `reconcile.tables[${oid}] bucket`);
      // 必须是 parseDigests 解析出的 bigint:原始 JSON 的字符串会被当成"对不上",报成数据问题而不是传错了参数
      if (!record(sum) || ![sum.n, sum.pk1, sum.pk2].every((value) => typeof value === "bigint")) {
        throw new Error(`reconcile.tables[${oid}].buckets[${bucket}] must hold bigint n, pk1 and pk2 (parse the file with parseDigests)`);
      }
    }
  }
}

/**
 * 一张有主键的表在回放目标上的桶摘要(JSON 数组,每项 [桶号, 行数, pk1 和, pk2 和])。口径和 worker 写端 summarizeTable 相同:
 * 删除桶、主键文本、哈希种子 1 和 3、只看表自身的行(继承子表各自核对)。回放先执行了客户备份里的结构,
 * 别的 schema 里可能有同名、参数更贴合的 hashtextextended / sum / count:函数和运算符都写全 pg_catalog、常量带类型(见 SYSTEM_SEARCH_PATH)
 */
export function reconcileSql(table: Pick<CatalogTable, "schema" | "name" | "pkColumns" | "bucketing">): string {
  const pkColumns = table.pkColumns!.map((column) => `t.${quoteIdent(column)}`);
  const pk = pkColumns.join(", ");
  const bucket = deleteBucketSql(pkColumns, table.bucketing!);
  const hash = (seed: number) => `pg_catalog.hashtextextended(row(${pk})::pg_catalog.text, ${seed}::pg_catalog.int8)`;
  return `select coalesce(pg_catalog.json_agg(pg_catalog.json_build_array(b, n, pk1, pk2)), '[]'::pg_catalog.json) from (
    select (${bucket})::pg_catalog.text as b, pg_catalog.count(*)::pg_catalog.text as n,
      pg_catalog.sum(${hash(1)}::pg_catalog.numeric)::pg_catalog.text as pk1,
      pg_catalog.sum(${hash(3)}::pg_catalog.numeric)::pg_catalog.text as pk2
    from only ${qualified(table.schema, table.name)} t group by ${bucket}
    limit ${MAX_RECONCILE_BUCKETS + 1}
  ) sums`;
}

/** 写端一张表最多 262,144 个删除桶(worker 的 MAX_BUCKET_ROWS;md5 分桶最多 4,096):回放出来的桶比这还多,不必聚合完就知道对不上 */
export const MAX_RECONCILE_BUCKETS = 262_144;

/**
 * 序列核对:sequencesRegclasses 里有几条不是这次回放建的(目录行不由本事务写入、OID 不大于开事务时的下限、或者是开事务时就有的)。
 * 这是安全闸,函数和运算符都写全 pg_catalog(见 SYSTEM_SEARCH_PATH)
 */
export function sequenceGuardSql(sequencesRegclasses: string, oidFloor: number, existing: number[]): string {
  return `select pg_catalog.count(*) from pg_catalog.unnest(ARRAY[${sequencesRegclasses}]) r(oid)
            left join pg_catalog.pg_class c on c.oid OPERATOR(pg_catalog.=) r.oid and c.relkind OPERATOR(pg_catalog.=) 'S'::pg_catalog.char
              and c.xmin OPERATOR(pg_catalog.=) pg_catalog.xid(pg_catalog.pg_current_xact_id())
              and c.oid::pg_catalog.int8 OPERATOR(pg_catalog.>) ${oidFloor}::pg_catalog.int8
              and not (c.oid OPERATOR(pg_catalog.=) any (${literal(`{${existing.join(",")}}`)}::pg_catalog.oid[]))
            where c.oid is null`;
}

async function reconcileTables(
  tables: CatalogTable[], reconcile: Digests, query: (sql: string) => Promise<string>,
): Promise<string | undefined> {
  for (const table of tables) {
    const relation = qualified(table.schema, table.name);
    const context = `reconciling ${relation} with the point's digests`;
    let actualRows = 0n;
    if (table.pkColumns?.length) {
      const buckets = JSON.parse(await query(reconcileSql(table))) as Array<[string, string, string, string]>;
      if (buckets.length > MAX_RECONCILE_BUCKETS) return `${context}: more than ${MAX_RECONCILE_BUCKETS} buckets`;
      const expected = new Map(Object.entries(reconcile.tables[String(table.oid)].buckets));
      let differences = 0;
      for (const [b, n, pk1, pk2] of buckets) {
        const rows = BigInt(n);
        actualRows += rows;
        const sum = expected.get(b);
        if (!sum || sum.n !== rows || sum.pk1 !== BigInt(pk1) || sum.pk2 !== BigInt(pk2)) differences++;
        expected.delete(b);
      }
      differences += expected.size;
      if (differences) return `${context}: ${differences} bucket(s) differ`;
    } else {
      actualRows = BigInt(await query(`select pg_catalog.count(*) from only ${relation}`));
    }
    const expectedRows = BigInt(table.rowCount);
    if (actualRows !== expectedRows) return `${context}: ${actualRows} rows, expected ${expectedRows}`;
  }
}

// 经过普通视图的引用也可能通向另一张物化视图。按传递依赖数从少到多刷新,先有被引用的数据。
function materializedViewsSql(existing: number[]): string {
  return `with recursive views as (
    select c.oid, n.nspname as schema, c.relname as name
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'm' and not (c.oid = any (${literal(`{${existing.join(",")}}`)}::oid[]))
  ), dependencies(root, ref) as (
    select oid, oid from views
    union
    select d.root, p.refobjid from dependencies d
      join pg_rewrite r on r.ev_class = d.ref and r.rulename = '_RETURN'
      join pg_depend p on p.classid = 'pg_rewrite'::regclass and p.objid = r.oid and p.refclassid = 'pg_class'::regclass
      join pg_class c on c.oid = p.refobjid and c.relkind in ('v', 'm')
  ), ordered as (
    select v.*, (select count(*) from dependencies d join views other on other.oid = d.ref where d.root = v.oid) as n
      from views v
  ) select coalesce(json_agg(json_build_object('schema', schema, 'name', name) order by n, oid), '[]') from ordered`;
}

/**
 * replayChain 在连库、下载之前做的全部检查(目标、选项、计划和目录能不能回放)。导出给恢复的 dry run:
 * 预检通过就意味着回放不会因为这些原因一上来就拒绝
 */
export function checkReplayable(opts: Pick<Parameters<typeof replayChain>[0],
  "target" | "reconcile" | "auth" | "onTransactionId" | "revokeSql" | "databaseUrl" | "database" | "targetCatalog" | "plan">,
): { real: boolean; byteaOutput: ReturnType<typeof sourceByteaOutput>; catalog: Map<number, CatalogTable> } {
  if (opts.target !== "sandbox" && opts.target !== "real") {
    throw new Error("incremental replay needs an explicit target: \"sandbox\" (a drill sandbox) or \"real\" (an empty restore target)");
  }
  const real = opts.target === "real";
  // 恢复目标是灾难现场要用的库:没对过账的数据不能提交进去(PRD §3.7 真实目标提交前对账)
  if (real && opts.reconcile === undefined) throw new Error("replaying into a real target needs reconcile: the point's digests are checked before anything is committed");
  if (!real && (opts.auth !== undefined || opts.onTransactionId !== undefined)) {
    throw new Error("auth and onTransactionId are only for a real restore target");
  }
  if (opts.auth !== undefined) validateReplayAuth(opts.auth);
  // 连接串里的 host / dbname / user / options 之类不能把回放带到调用方核对过的目标以外
  assertNoHostOverride(opts.databaseUrl);
  // 只看计划和目录就能判定的拒绝条件,在连库、下载之前查完,不白装几小时基线
  const { database, reconcile } = opts;
  validateReplayDatabase(database);
  if (opts.revokeSql !== undefined && (!real || typeof opts.revokeSql !== "string" || !opts.revokeSql)) {
    throw new Error("revokeSql is only for a real restore target");
  }
  const byteaOutput = sourceByteaOutput(opts.targetCatalog.sessionSettings);
  const catalog = new Map(opts.targetCatalog.tables.map((table) => [table.oid, table]));
  if (reconcile !== undefined) validateReconcile(reconcile, catalog);
  for (const { oid, replay } of opts.plan.tables) {
    const table = catalog.get(oid);
    if (!table) throw new Error(`OID ${oid} is missing from the target catalog`);
    if (!replay.length) continue;
    if (!table.pkColumns?.length || !table.bucketing || table.pkHasGenerated) {
      throw new Error(`rows replay for ${qualified(table.schema, table.name)} requires a non-generated primary key and bucketing`);
    }
    // 大字段按列哈希拆出去的点(.big)还没有回放实现,不能装作读过
    if (replay.some(({ big }) => big)) throw new Error("points with column-hash (.big) files are not supported by this replay");
  }
  return { real, byteaOutput, catalog };
}

export async function replayChain(opts: {
  plan: RestorePlan;
  targetCatalog: Catalog;
  inputs: ReplayInputs;
  schemaRef: FileRef;
  sequencesRef: FileRef;
  baseDumpRef: FileRef;
  databaseUrl: string;
  pgRestoreBin: string;
  psqlBin: string;
  commit: boolean;
  /**
   * 回放目标,必须明确写出:
   * - sandbox:演练沙箱(一次性的库,工件里的 SQL 以恢复角色执行,和今天的全量演练一样)。预装 Supabase 运行面的桩,
   *   托管对象按预期缺席跳过,扩展装不上只记下来。
   * - real:恢复目标(PRD §3.7),必须是空的新项目。不装桩、不跳过任何 post-data 对象,扩展装不上就失败;开事务后在锁里
   *   重查目标仍是空的;必须给 reconcile,对账通过才提交。可以带 auth,和数据库同一个事务写进去
   */
  target: "sandbox" | "real";
  database: ReplayDatabase;
  /** 目标点经 parseDigests 解析的摘要,提供时在结束事务前对账;target 为 real 时必填 */
  reconcile?: Digests;
  /** 只用于 real:Auth 用户和数据库在同一个事务里恢复 */
  auth?: ReplayAuth;
  /**
   * 只用于 real:拿到事务号之后、写 COMMIT 之前调用(调用方记下"这次恢复对应哪个事务",供事后查结果、接着做)。
   * 抛错就不提交,整笔回滚
   */
  onTransactionId?: (xid: string, identity: TargetIdentity) => Promise<void> | void;
  /**
   * 只用于 real:收走 PUBLIC 和 API 角色在恢复出来的对象上全部权限的 SQL(recoveryGrantsSql 给空授权表生成,
   * 对象名全取自目标目录)。对账通过后、COMMIT 之前在同一个事务里执行:提交那一刻目标的默认授权不会把源库关着的
   * 东西开着;按 manifest 补回授权在提交后由调用方做(按目标目录核对,manifest 里的名字不进 SQL 文本)
   */
  revokeSql?: string;
  /** 调用方的截止或取消:触发时结束 psql,服务器回滚整笔事务(工件里的 SQL 可以先把 statement_timeout 关掉) */
  signal?: AbortSignal;
}): Promise<{
  tablesLoaded: number;
  rowsReplayed: number;
  /** 沙箱预期缺席的 post-data 条目数,含相应跳过的外键注释 */
  expectedSkips: number;
  /** 沙箱未能安装的扩展名 */
  unavailableExtensions: string[];
  /** 沙箱里没有源库记的那个版本、装成了默认版本的扩展 */
  extensionsAtOtherVersions: string[];
  /** 提供 reconcile 且对账通过时为 true */
  reconciled: boolean;
  /** 两端都在恢复里、因源库原有孤儿行降成 NOT VALID 的外键 */
  orphanedForeignKeys: OrphanedForeignKey[];
}> {
  const { real, byteaOutput, catalog } = checkReplayable(opts);
  const { database, reconcile } = opts;
  opts.signal?.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "backupdrill-replay-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const forget = onInterrupt(cleanup);
  let forgetCaller = () => {};
  try {
    const psql = await openPsql(opts.psqlBin, opts.databaseUrl, join(dir, "pg_service.conf"));
    const { send, query, barrier, signal } = psql;
    const stopForCaller = () => psql.child.kill("SIGTERM");
    if (opts.signal?.aborted) stopForCaller();
    opts.signal?.addEventListener("abort", stopForCaller, { once: true });
    forgetCaller = () => opts.signal?.removeEventListener("abort", stopForCaller);
    let olderTarget = true;
    const listPath = join(dir, "restore.list");
    const listFile = (entries: TocEntry[]) => writeFile(listPath, entries.map((entry) => entry.line).join("\n") + "\n");
    const offline = async (args: string[]) => {
      const result = await pgRestoreOutput(opts.pgRestoreBin, args, { signal, limit: REPLAY_OUTPUT_LIMIT });
      if (result.code !== 0) throw new Error(`pg_restore exited (${result.code ?? "signal"}): ${firstRestoreError(result.stderr)}`);
      return result.stdout;
    };
    const list = async (path: string, args: string[] = []) => (await offline(["-l", ...args, "--", path]))
      .split("\n").map(parseTocLine).filter((entry) => entry !== null);
    const ddl = async (path: string, entries: TocEntry[], args: string[] = []) => {
      if (!entries.length) return "";
      await listFile(entries);
      const script = withoutRestrictWrapper(await offline(["--no-owner", "--no-privileges", ...args, "-L", listPath, "-f", "-", "--", path]));
      // PG17 起才有 transaction_timeout;17+ 的目标上保留它(=0),角色或库设了非零值时长事务不会被中途杀掉
      return olderTarget ? withoutUnknownSettings(script) : script;
    };
    // 开事务时的事务号:每一步结束都核对还在这笔事务里(工件里的 SQL 不能把它提交或回滚掉)
    let openXid: string | undefined;
    /**
     * endsTransaction:最后的 COMMIT / ROLLBACK 这一步,事务本来就结束了,不核对事务号。
     * privateRows:这一步写的是 Auth 用户,服务端的报错会带出错行的值(邮箱、metadata),只说是哪一步失败、不转述原文
     */
    async function step<T>(name: string, run: () => Promise<T>, flags: { endsTransaction?: boolean; privateRows?: boolean } = {}): Promise<T> {
      try {
        throwIfInterrupted();
        // 上一步执行过归档 SQL,search_path 可能被它改了:这一步里我们自己的语句先回到系统的
        await send(SYSTEM_SEARCH_PATH);
        const result = await run();
        const xidNow = await barrier();
        if (!flags.endsTransaction && openXid !== undefined && xidNow !== openXid) throw new Error("the archive ended the replay transaction");
        return result;
      } catch (error) {
        // 调用方叫停时报它给的原因(截止、取消),不只说 psql 退出了
        const why = opts.signal?.aborted ? opts.signal.reason
          : signal.aborted
            ? flags.privateRows ? new Error("the target rejected the rows (the server's message isn't shown: it can contain user data such as email addresses)")
              : await psql.psqlError()
            : error;
        throw new Error(`${name}: ${why instanceof Error ? why.message : String(why)}`);
      }
    }
    async function gzipCopy(ref: FileRef, table: string, columns: string[]): Promise<void> {
      const path = await opts.inputs.localPath(ref, signal);
      await send(copyFrom(table, columns));
      await pipeline(createReadStream(path), createGunzip(), (data) => copyPayload(data, send, false), { signal });
      await send(COPY_END);
    }

    type BaselineTable = { oid: number; start: Extract<PlannedTable["start"], { kind: "base" }>; relation: string };
    /**
     * 把一份归档里选中的 TABLE DATA 条目一次读完(pg_restore -a -L),按 COPY 头分到各自的目标表。
     * targets:COPY 头里的表(tableKey)→ 写进哪张表;每张表恰好一块,多了少了都报错。
     * onTable:开始装某张表时给出它的名字,装完给 undefined(表与表之间、全部装完后的报错不归到某一张表)
     */
    async function archiveCopy(
      path: string, selected: TocEntry[], targets: Map<string, string>, onTable: (relation: string | undefined) => void,
    ): Promise<void> {
      const remaining = new Map(targets);
      await listFile(selected);
      const env = libpqChildEnv();
      // 归档来自客户的桶:没有安全修复的 pg_restore 不启动(和 pgRestoreOutput 同一道检查)
      await guardArchiveTool("pg_restore", opts.pgRestoreBin, env);
      throwIfInterrupted();
      const gen = spawn(opts.pgRestoreBin, ["-a", "-L", listPath, "-f", "-", "--", path], {
        stdio: ["ignore", "pipe", "pipe"], env,
      });
      const exited = childResult(gen);
      let stopped = false;
      const stop = () => { if (!stopped) stopped = gen.kill("SIGTERM"); };
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      try {
        await extractCopyBlocks(gen.stdout, async ({ table, columns }) => {
          const key = tableKey(table);
          const target = remaining.get(key);
          if (!target) throw new Error(`unexpected COPY table ${qualified(table.schema, table.name)} in the archive`);
          remaining.delete(key);
          onTable(target);
          await send(copyFrom(target, columns));
        }, send, async () => {
          await send(COPY_END);
          // psql 异步执行 COPY,确认这一张装完再换表,出错时才知道是哪一张;顺带核对还在回放事务里(和逐表一步时一样)
          if ((await barrier()) !== openXid) throw new Error("the archive ended the replay transaction");
          onTable(undefined);
        });
        const missing = remaining.keys().next().value;
        if (missing !== undefined) {
          const [schema, name] = missing.split("\0");
          throw new Error(`the archive had no data for ${qualified(schema, name)}`);
        }
      } catch (error) {
        if (!gen.stdout.readableEnded) stop();
        throw error;
      } finally {
        const { code, stderr, spawnError } = await exited;
        signal.removeEventListener("abort", stop);
        if (spawnError) throw new Error(`pg_restore failed to start (${spawnError})`);
        if (code !== 0 && !stopped) throw new Error(`pg_restore exited (${code ?? "signal"}): ${firstRestoreError(stderr)}`);
      }
    }

    async function baselineCopy(tables: BaselineTable[], onTable: (relation: string | undefined) => void): Promise<void> {
      const path = await opts.inputs.localPath(opts.baseDumpRef, signal);
      const byOid = new Map<number, TocEntry[]>();
      // pg_restore -l 按归档里的顺序列条目(dump 编号不代表这个顺序)
      const listing = await list(path);
      for (const entry of listing) {
        if (entry.type !== "TABLE DATA") continue;
        const candidates = byOid.get(entry.oid) ?? [];
        candidates.push(entry);
        byOid.set(entry.oid, candidates);
      }
      const targets = new Map<string, string>();
      const wanted = new Set(tables.map((table) => {
        const { oid, start } = table;
        const entries = byOid.get(oid);
        if (entries?.length !== 1) throw new Error(`expected one TABLE DATA entry for ${qualified(start.baseSchema, start.baseName)} (OID ${oid})`);
        // TABLE DATA 带表 OID,COPY 头再核对基线的旧表名,目标用当前名字,因此改名也能回放。
        targets.set(tableKey({ schema: start.baseSchema, name: start.baseName }), table.relation);
        return entries[0];
      }));
      // 流式上传的基线归档没有数据偏移,逐表起 pg_restore 会反复顺序读同一份归档。清单按 pg_restore -l 列出的原顺序写:
      // pg_restore 按清单顺序输出,顺序和归档不同时它得跳过后面还要的数据块再回头找,读一遍就做不到
      const selected = listing.filter((entry) => wanted.has(entry));
      await archiveCopy(path, selected, targets, (relation) => {
        onTable(relation);
        if (relation === undefined) result.tablesLoaded++;
      });
    }

    const result = {
      tablesLoaded: 0, rowsReplayed: 0, expectedSkips: 0, unavailableExtensions: [] as string[], extensionsAtOtherVersions: [] as string[],
      reconciled: false,
      orphanedForeignKeys: [] as OrphanedForeignKey[],
    };
    let xid: string | undefined;
    let identity: TargetIdentity | undefined;
    let session: ServerSession | undefined;
    let commitSent = false;
    try {
      const target = await step("opening the replay transaction", async () => {
        // 17+ 的目标:角色或库设了非零的 transaction_timeout 时,长回放会在 pg_restore 脚本把它设回 0 之前就被杀掉;
        // 开事务前就设成 0(17 以前没有这个参数,WHERE 不成立时 set_config 不会执行)
        // 语句超时也在开事务前关掉:归档 SQL 在一个 DO 块里执行,块一开始计时器就开了,块里的 SET 关不掉它
        // (角色或库设了非零值时,正常的长回放会被中途杀掉);调用方的截止由它自己结束会话
        await send("SET statement_timeout = 0;\n" +
          "SELECT pg_catalog.set_config('transaction_timeout', '0', false) WHERE pg_catalog.current_setting('server_version_num')::int >= 170000;\n" +
          // 真实目标和全量恢复一样显式 READ COMMITTED:目标默认是 REPEATABLE READ 时,等锁的事务会沿用加锁前的快照,
          // 锁里重查看不到上一笔恢复刚提交的对象
          (real ? "BEGIN ISOLATION LEVEL READ COMMITTED;\n" : "BEGIN;\n") +
          "SET LOCAL search_path = pg_catalog;\nSET client_encoding = 'UTF8';\n" +
          // 真实目标:和全量恢复(auth-restore.ts)同一把互斥锁,两次恢复写同一个目标时后一个排队;等锁最多 60 秒
          (real ? `SET LOCAL lock_timeout = '60s';\nSELECT pg_catalog.pg_advisory_xact_lock(${RESTORE_LOCK_KEY}::pg_catalog.int8);\n` : "") +
          // 这张临时表的 OID 是开事务这一刻分配的:之后本事务建的序列 OID 都比它大,此前分配的(包括别的事务建了还没提交的)都比它小
          "CREATE TEMP TABLE pg_temp._bd_oid_floor () ON COMMIT DROP;\n");
        const info = JSON.parse(await query(`select json_build_object(
          'databaseOid', (select oid::text from pg_database where datname = current_database()),
          'systemIdentifier', case when has_function_privilege('pg_control_system()', 'EXECUTE')
            then (select system_identifier::text from pg_control_system()) end,
          'version', current_setting('server_version_num')::int, 'encoding', current_setting('server_encoding'),
          'views', array(select oid::int8 from pg_class where relkind = 'm'),
          'sequences', array(select oid::int8 from pg_class where relkind = 'S'),
          'oidFloor', 'pg_temp._bd_oid_floor'::regclass::oid::int8,
          'xid', txid_current()::text,
          'session', json_build_object('pid', pg_backend_pid(), 'startedUs',
            (select (extract(epoch from backend_start) * 1000000)::int8::text from pg_stat_activity where pid = pg_backend_pid())))`)) as TargetIdentity & {
          version: number; encoding: string; views: number[]; sequences: number[]; oidFloor: number; xid: string;
          session: { pid: number; startedUs: string | null };
        };
        identity = { databaseOid: info.databaseOid, systemIdentifier: info.systemIdentifier };
        openXid = info.xid;
        if (info.session.startedUs !== null) session = { pid: info.session.pid, startedUs: info.session.startedUs };
        olderTarget = info.version < 170000;
        if (Math.floor(info.version / 10000) !== Math.floor(opts.targetCatalog.serverVersionNum / 10000)) {
          throw new Error("the target PostgreSQL major version differs from the source; restore the baseline instead");
        }
        if (info.encoding !== "UTF8") throw new Error("the target PostgreSQL database must use UTF8");
        return info;
      });
      if (real) {
        // 开事务之前的空目标门和这里之间可能隔着下载工件的时间:拿到锁以后按同一判据重查,事务里看到的才算数
        await step("checking the target is still empty", async () => {
          const schemas = `ARRAY[${database.schemas.map(literal).join(", ")}]::pg_catalog.text[]`;
          const objects = await query(userObjectCountSql(schemas));
          if (objects !== "0") {
            throw new Error(`the target now has ${objects} object(s) in the restored schemas (another restore may have run): restore only into an empty target`);
          }
          if (opts.auth) {
            await send(`LOCK TABLE auth.users, auth.identities IN SHARE ROW EXCLUSIVE MODE;
DO $bd$ BEGIN
  IF EXISTS (SELECT 1 FROM auth.users) THEN
    RAISE EXCEPTION 'auth.users is no longer empty (someone signed up after the checks): restore only into a new project';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid IN ('auth.users'::pg_catalog.regclass, 'auth.identities'::pg_catalog.regclass) AND NOT tgisinternal)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid IN ('auth.users'::pg_catalog.regclass, 'auth.identities'::pg_catalog.regclass)) THEN
    RAISE EXCEPTION 'the Auth tables now have triggers or policies of their own: restore only into a new project';
  END IF;
END $bd$;
`);
          }
        });
        // 扩展和今天的全量恢复一样装默认版本;装不上就失败(真实目标上用户能在控制台开,装了一半的副本才要人工收拾)。
        // 装在恢复事务里:失败时随事务一起回滚,重跑时目标是干净的
        await step("installing extensions on the target", async () => {
          for (const { name, schema } of database.extensions) {
            await send(`DO ${literal(`BEGIN
              EXECUTE pg_catalog.format('CREATE SCHEMA IF NOT EXISTS %I', ${literal(schema)});
              EXECUTE pg_catalog.format('CREATE EXTENSION IF NOT EXISTS %I SCHEMA %I CASCADE', ${literal(name)}, ${literal(schema)});
            END;`)};\n`);
          }
        });
      }
      if (opts.auth) {
        const { archive, rows } = opts.auth;
        // 先 users,identities 的外键指向它;数据行只经 COPY 转进去,归档里的 SQL 不执行
        await step("restoring the Auth users", () => archiveCopy(archive.path,
          [parseTocLine(archive.usersData)!, parseTocLine(archive.identitiesData)!],
          new Map([[AUTH_TABLE_KEYS[0], qualified("auth", "users")], [AUTH_TABLE_KEYS[1], qualified("auth", "identities")]]),
          () => {}), { privateRows: true });
        // 备份时发出去的找回密码、邮箱确认链接在新项目上一律作废;两张表上可以延后的约束现在就检查(报错同样会带行值)
        await step("checking the Auth users", () => send(`${CLEAR_PENDING_AUTH_SQL}\n${AUTH_CONSTRAINTS_NOW_SQL}\n`), { privateRows: true });
        await step("counting the Auth users", () => send(`DO $bd$ BEGIN
  IF (SELECT pg_catalog.count(*) FROM auth.users) OPERATOR(pg_catalog.<>) ${rows.users}::pg_catalog.int8
     OR (SELECT pg_catalog.count(*) FROM auth.identities) OPERATOR(pg_catalog.<>) ${rows.identities}::pg_catalog.int8 THEN
    RAISE EXCEPTION 'the Auth row counts on the target differ from this restore point';
  END IF;
  IF EXISTS (SELECT 1 FROM auth.identities i WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id OPERATOR(pg_catalog.=) i.user_id)) THEN
    RAISE EXCEPTION 'some Auth identities have no user';
  END IF;
END $bd$;
`));
      }
      if (!real) await step("preparing the drill sandbox", async () => {
        if (database.extensions.length) {
          for (const { name, schema, version } of database.extensions) {
            // 扩展各用一个子事务,装不上时外层回放仍可继续。标识符由服务端引用,manifest 里的值只作为字面量传入。
            // 先按源库记的版本装;沙箱没有这个版本时退回默认版本(全量演练也是按名字装默认版本)
            const exact = version === undefined ? "" : `
              BEGIN
                EXECUTE pg_catalog.format('CREATE EXTENSION IF NOT EXISTS %I SCHEMA %I VERSION %L CASCADE', ${literal(name)}, ${literal(schema)}, ${literal(version)});
                RETURN;
              EXCEPTION WHEN others THEN NULL;
              END;`;
            await send(`DO ${literal(`BEGIN
              EXECUTE pg_catalog.format('CREATE SCHEMA IF NOT EXISTS %I', ${literal(schema)});${exact}
              EXECUTE pg_catalog.format('CREATE EXTENSION IF NOT EXISTS %I SCHEMA %I CASCADE', ${literal(name)}, ${literal(schema)});
            EXCEPTION WHEN others THEN NULL;
            END;`)};\n`);
          }
          // 结果按装完以后沙箱里实际有什么来定,不按哪条语句成功:IF NOT EXISTS 遇到已经装着的(比如前一个扩展 CASCADE 带进来的)
          // 也算成功,版本却可能不是源库的。版本差异真影响数据时,调用方的逐行核对会对不上
          const installed = new Map(JSON.parse(await query(`select coalesce(pg_catalog.json_agg(pg_catalog.json_build_array(extname, extversion)), '[]')
            from pg_catalog.pg_extension where extname OPERATOR(pg_catalog.=) any (ARRAY[${database.extensions.map(({ name }) => literal(name)).join(", ")}]::pg_catalog.text[])`)) as Array<[string, string]>);
          result.unavailableExtensions = database.extensions.filter(({ name }) => !installed.has(name)).map(({ name }) => name);
          result.extensionsAtOtherVersions = database.extensions
            .filter(({ name, version }) => installed.has(name) && version !== undefined && installed.get(name) !== version).map(({ name }) => name);
        }
        await send(sandboxShimSql({ authFunctions: !database.schemas.includes("auth") }) + "\n");
      });
      const schema = await step("reading the target schema archive", async () => {
        const path = await opts.inputs.localPath(opts.schemaRef, signal);
        return { path, entries: await list(path), post: await list(path, ["--section=post-data"]) };
      });

      // 访问规则点名的自建角色:同一个事务里先建成空角色(见 policy-roles.ts),事务回滚时一起撤掉
      await step("creating the roles the access rules name", async () => {
        const roles = rolesToCreate(parsePolicyRoles(await ddl(schema.path, schema.entries.filter((entry) => entry.type === "POLICY"))).roles);
        if (roles.length) await send(createRolesSql(roles) + "\n");
      });

      // 内联 CHECK 被重新建立,外键也可能延后。等约束全部就位再还原注释,不用拆 TOC 里的名字。
      const constraintComments = schema.entries.filter(({ type, description }) => type === "COMMENT" && description.includes(" CONSTRAINT "));
      const removed = new Set(constraintComments.map(({ id }) => id));
      await step("restoring pre-data", async () => {
        const entries = schema.entries.filter((entry) => entry.type === "SCHEMA");
        const names = parseCreateSchemas(await ddl(schema.path, entries));
        if (names.length !== entries.length) throw new Error("schema definitions did not match the archive listing");
        const present = new Set<string>(JSON.parse(await query("select json_agg(nspname) from pg_catalog.pg_namespace")));
        // 沙箱准备也会建 schema,这里读现状才能跳过冲突的 DDL 并保留目标所有权。
        const existing = new Set(entries.filter((_, i) => present.has(names[i])).map(({ id }) => id));
        const pre = schema.entries.filter(({ id }) => !removed.has(id) && !existing.has(id));
        await send(guarded(await ddl(schema.path, pre, ["--section=pre-data"])));
        // 删除桶号是对主键文本取哈希,文本格式要和导出端一致:bytea 的文本还取决于源库的 bytea_output
        await send(`\nSET DateStyle = 'ISO';\nSET IntervalStyle = 'postgres';\nSET extra_float_digits = 3;\n` +
          `SET TIME ZONE ${literal(opts.targetCatalog.timezone)};\nSET lc_monetary = ${literal(opts.targetCatalog.lcMonetary)};\n` +
          `SET bytea_output = ${literal(byteaOutput)};\n`);
      });
      // CHECK 在回放期间去掉、最后装回。定义不从目录(工件)的文本里取:直接读目标库里刚由结构快照(受 \restrict 保护)
      // 建出来的约束,存进临时表,删和装都用服务端的动态 SQL,目录里的 CHECK 文本从不进 psql。
      // 只处理目录里的表和 pre-data 里内联的已验证 CHECK(源库里 NOT VALID 的在 post-data 里,按归档原样以 NOT VALID 装上);
      // 目标库里还可能有别的表(托管项目里 Supabase 自己的 auth、storage 等),范围限定在目录里的表。
      await step("setting aside CHECK constraints", async () => {
        const tables = opts.targetCatalog.tables.map((table) => `${literal(qualified(table.schema, table.name))}::pg_catalog.regclass`);
        await send(`CREATE TEMP TABLE pg_temp._bd_checks ON COMMIT DROP AS
  SELECT c.conrelid, c.conname, pg_catalog.pg_get_expr(c.conbin, c.conrelid) AS expr, c.connoinherit
    FROM pg_catalog.pg_constraint c
   WHERE c.contype = 'c' AND c.convalidated AND c.conislocal AND c.coninhcount = 0
     AND c.conrelid = ANY (ARRAY[${tables.join(", ") || "NULL"}]::pg_catalog.regclass[]);
`);
        // 目录和结构快照来自同一个点;两边的已验证 CHECK 对不上,说明工件被改过或不完整,不往下猜
        const restored = JSON.parse(await query(`select coalesce(json_agg(json_build_array(n.nspname, r.relname, k.conname)), '[]')
          from pg_temp._bd_checks k join pg_catalog.pg_class r on r.oid = k.conrelid join pg_catalog.pg_namespace n on n.oid = r.relnamespace`)) as string[][];
        const expected = opts.targetCatalog.tables.flatMap((table) =>
          table.checks.filter(({ validated }) => validated).map(({ name }) => [table.schema, table.name, name]));
        const canonical = (rows: string[][]) => rows.map((row) => JSON.stringify(row)).sort().join("\n");
        if (canonical(restored) !== canonical(expected)) {
          throw new Error("the CHECK constraints in the schema archive do not match the catalog");
        }
        await send(`DO $bd$ DECLARE c record; BEGIN
  FOR c IN SELECT * FROM pg_temp._bd_checks LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ONLY %s DROP CONSTRAINT %I', c.conrelid::pg_catalog.regclass, c.conname);
  END LOOP;
END $bd$;
`);
      });

      await step("restoring primary keys", async () => {
        const entries = schema.post.filter((entry) => entry.type === "CONSTRAINT" || entry.type === "CHECK CONSTRAINT");
        const definitions = [...(await ddl(schema.path, entries)).matchAll(ADD_CONSTRAINT)];
        if (definitions.length !== entries.length) throw new Error("table constraint definitions did not match the archive listing");
        const pks = new Map(opts.targetCatalog.tables.filter((table) => table.pkName !== null).map((table) => [tableKey(table), table.pkName]));
        const selected: TocEntry[] = [];
        for (const [i, [, s, n, c, kind]] of definitions.entries()) {
          const entry = entries[i];
          const table = { schema: unquoteIdent(s), name: unquoteIdent(n) };
          const key = tableKey(table);
          const constraint = unquoteIdent(c);
          if (entry.type === "CONSTRAINT" && kind === "PRIMARY KEY" && pks.get(key) === constraint) {
            selected.push(entry);
            pks.delete(key);
            removed.add(entry.id);
          }
        }
        for (const [key, pk] of pks) {
          const [s, n] = key.split("\0");
          throw new Error(`missing PRIMARY KEY ${quoteIdent(pk!)} on ${qualified(s, n)}`);
        }
        await send(guarded(await ddl(schema.path, selected)));
      });

      const baselineTables: BaselineTable[] = [];
      for (const { oid, start } of opts.plan.tables) {
        const table = catalog.get(oid);
        if (!table) throw new Error(`loading starting image: OID ${oid} is missing from the target catalog`);
        const relation = qualified(table.schema, table.name);
        if (start.kind === "base") {
          baselineTables.push({ oid, start, relation });
          continue;
        }
        await step(`loading ${start.kind} image at ${start.point} for ${relation}`, () => gzipCopy(start.file, relation, start.file.columns));
        result.tablesLoaded++;
      }
      if (baselineTables.length) {
        const name = `loading baseline images for ${baselineTables.length} tables`;
        let loadingRelation: string | undefined;
        try {
          await step(name, () => baselineCopy(baselineTables, (relation) => { loadingRelation = relation; }));
        } catch (error) {
          if (!loadingRelation || !(error instanceof Error)) throw error;
          throw new Error(error.message.replace(`${name}: `, () => `loading baseline image for ${loadingRelation}: `), { cause: error });
        }
      }

      for (const planned of opts.plan.tables) {
        const table = catalog.get(planned.oid)!;
        const relation = qualified(table.schema, table.name);
        for (const { point, rows, pk } of planned.replay) {
          await step(`replaying rows at ${point} for ${relation}`, async () => {
            const pkColumns = table.pkColumns!;
            const bucketing = table.bucketing!;
            const keys = columnList(pkColumns);
            const cols = columnList(rows.columns);
            // 会话的 search_path 只有 pg_catalog,扩展类型(ltree、citext 等)的 = 不在里面。按主键索引的 btree 等号逐列比较,
            // 运算符带上 schema,语义也和主键唯一性一致
            const equality = JSON.parse(await query(`select coalesce(json_agg(json_build_array(a.attname, n.nspname, o.oprname) order by k.ord), '[]')
              from pg_catalog.pg_index i
              cross join lateral unnest(i.indkey::pg_catalog.int2[], i.indclass::pg_catalog.oid[]) with ordinality k(attnum, opclass, ord)
              join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
              join pg_catalog.pg_opclass c on c.oid = k.opclass
              join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
                and m.amopstrategy = 3 and m.amopmethod = (select oid from pg_catalog.pg_am where amname = 'btree')
              join pg_catalog.pg_operator o on o.oid = m.amopopr
              join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
             where i.indrelid = ${literal(relation)}::pg_catalog.regclass and i.indisprimary`)) as Array<[string, string, string]>;
            if (equality.length !== pkColumns.length || equality.some(([name, , op], i) => name !== pkColumns[i] || !/^[+\-*/<>=~!@#%^&|`?]+$/.test(op))) {
              throw new Error("the restored primary key does not match the catalog");
            }
            const same = (a: string, b: string) => equality.map(([name, schema, op]) =>
              `${a}.${quoteIdent(name)} OPERATOR(${quoteIdent(schema)}.${op}) ${b}.${quoteIdent(name)}`).join(" AND ");
            const bucket = deleteBucketSql(pkColumns.map((column) => `t.${quoteIdent(column)}`), bucketing);
            const buckets = pk.buckets.map((value) => parseDecimal(value, "deletion bucket").toString()).join(",");
            let bucketColumn = "_bd_bucket";
            while (pkColumns.includes(bucketColumn)) bucketColumn += "_";
            // 按目标列的类型建临时表,但不带 identity、生成列、约束或默认值。
            await send(`CREATE TEMP TABLE pg_temp._bd_rows AS SELECT ${cols} FROM ONLY ${relation} WITH NO DATA;\n`);
            await gzipCopy(rows, "pg_temp._bd_rows", rows.columns);
            await send(`DELETE FROM ONLY ${relation} t USING pg_temp._bd_rows d WHERE ${same("t", "d")};\n` +
              `CREATE TEMP TABLE pg_temp._bd_keep AS SELECT 0::bigint AS ${quoteIdent(bucketColumn)}, ${keys} FROM ONLY ${relation} WITH NO DATA;\n`);
            await gzipCopy(pk, "pg_temp._bd_keep", [bucketColumn, ...pkColumns]);
            // 不等桶来自 manifest,因为整桶删空时 pk 文件里没有一行能提供这个桶号。
            await send(`DELETE FROM ONLY ${relation} t WHERE ${bucket} OPERATOR(pg_catalog.=) ANY ('{${buckets}}'::pg_catalog.int8[])\n` +
              `  AND NOT EXISTS (SELECT 1 FROM pg_temp._bd_keep k WHERE ${same("k", "t")});\n` +
              `INSERT INTO ${relation} (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM pg_temp._bd_rows;\n` +
              "DROP TABLE pg_temp._bd_rows, pg_temp._bd_keep;\n");
          });
          result.rowsReplayed += rows.count;
        }
      }

      // 沙箱里按预期缺席跳过的 post-data 对象(约束、索引、触发器、策略、规则):它们的注释也跟着跳过
      const skippedObjects = new Set<string>();
      const postComments: TocEntry[] = [];
      const foreignKeys = await step("restoring remaining post-data", async () => {
        const entries = schema.post.filter((entry) => entry.type === "FK CONSTRAINT");
        const defs = parseForeignKeys(await ddl(schema.path, entries));
        // 同一个事务里写进去的 Auth 表也算"两端都在":指向它们的外键和全量恢复一样最后加,源库的孤儿行建成 NOT VALID
        const restored = new Set([...opts.targetCatalog.tables.map(tableKey), ...(opts.auth ? AUTH_TABLE_KEYS : [])]);
        // 只有两端的数据都在链里,23503 才说明源库原有孤儿行。
        const deferred = defs.length === entries.length ? defs.filter((fk, i) => {
          if (!isDeferrableForeignKey(fk, restored)) return false;
          removed.add(entries[i].id);
          return true;
        }) : [];
        await send("CREATE TEMP TABLE pg_temp._bd_post_skips (entry_id integer, state text, message text) ON COMMIT DROP;\n");
        const objectsOf = new Map<number, string[]>();
        // 一条失败会中止同一个 EXECUTE 里的剩余语句,所以像全量演练的 pg_restore 一样逐条目继续。
        // 注释放到最后:注释的对象可能在沙箱里按预期缺席跳过了,要等知道跳过了哪些再执行
        for (const entry of schema.post) {
          if (removed.has(entry.id)) continue;
          if (entry.type === "COMMENT") {
            postComments.push(entry);
            continue;
          }
          const script = await ddl(schema.path, [entry], ["--section=post-data"]);
          objectsOf.set(entry.id, createdObjects(script));
          await send(guarded(script, entry.id));
        }
        const skips = JSON.parse(await query(
          "select coalesce(json_agg(json_build_array(entry_id, message) order by entry_id), '[]') from pg_temp._bd_post_skips",
        )) as Array<[number, string]>;
        // 真实目标上没有"按预期缺席":缺什么都说明这次恢复不完整,不提交
        const allowed = real ? /(?!)/ : sandboxManagedError(database.schemas);
        for (const [id, message] of skips) {
          if (!allowed.test(message)) throw new Error(`post-data: ${message.slice(0, 500)}`);
          result.expectedSkips++;
          for (const key of objectsOf.get(id) ?? []) skippedObjects.add(key);
        }
        return deferred;
      });
      for (const fk of foreignKeys) {
        const table = qualified(fk.table.schema, fk.table.name);
        const valid = await step(`restoring foreign key ${quoteIdent(fk.constraint)} on ${table}`, async () => {
          // 异常块是子事务,加外键失败后仍能在同一个回放事务里降为 NOT VALID。
          await send(`DO ${literal(`BEGIN EXECUTE ${literal(fk.statement)}; EXCEPTION WHEN foreign_key_violation THEN EXECUTE ${literal(notValidStatement(fk.statement))}; END;`)};\n`);
          return query(`select c.convalidated from pg_catalog.pg_constraint c where c.conrelid OPERATOR(pg_catalog.=) ${literal(table)}::pg_catalog.regclass
            and c.conname OPERATOR(pg_catalog.=) ${literal(fk.constraint)}::pg_catalog.name and c.contype OPERATOR(pg_catalog.=) 'f'::pg_catalog.char`);
        });
        // 降成 NOT VALID 的:和全量恢复一样写进结果,让人看见源库原有的孤儿行(数据一行不少)
        if (valid === "false") {
          result.orphanedForeignKeys.push({
            constraint: fk.constraint, table: `${fk.table.schema}.${fk.table.name}`,
            referencedTable: `${fk.references.schema}.${fk.references.name}`,
            columns: fk.columns, referencedColumns: fk.referencedColumns, matchFull: fk.matchFull, orphanRows: null,
          });
        }
      }
      await step("restoring CHECK constraints", () => send(`DO $bd$ DECLARE c record; bad boolean; BEGIN
  FOR c IN SELECT * FROM pg_temp._bd_checks ORDER BY conrelid, conname LOOP
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM ONLY %s WHERE NOT (%s))', c.conrelid::pg_catalog.regclass, c.expr) INTO bad;
    IF bad THEN
      RAISE EXCEPTION 'restored data violates the validated CHECK constraint % on %', c.conname, c.conrelid::pg_catalog.regclass;
    END IF;
    EXECUTE pg_catalog.format('ALTER TABLE ONLY %s ADD CONSTRAINT %I CHECK (%s)%s', c.conrelid::pg_catalog.regclass, c.conname, c.expr,
      CASE WHEN c.connoinherit THEN ' NO INHERIT' ELSE '' END);
  END LOOP;
END $bd$;
`));
      if (opts.auth?.archive.triggers.length) {
        const { archive } = opts.auth;
        // 用户挂在 Auth 表上的触发器(readAuthArchive 按和全量恢复同一套规则挑出来的):函数在 pre-data 里已经建好
        await step("recreating your triggers on the Auth tables", async () =>
          send(guarded(await ddl(archive.path, archive.triggers.map(({ entry }) => parseTocLine(entry)!)))));
      }
      await step("restoring comments on constraints and other post-data objects", async () => {
        for (const entry of [...postComments, ...constraintComments]) {
          const script = await ddl(schema.path, [entry]);
          const target = commentTarget(script);
          if (target !== null && skippedObjects.has(target)) {
            result.expectedSkips++;
            continue;
          }
          await send(guarded(script));
        }
      });
      await step("restoring sequences", async () => {
        const path = await opts.inputs.localPath(opts.sequencesRef, signal);
        // 序列文件来自客户的桶:逐行读、按批处理(不整份进内存);不把原文送进 psql,解析成 (序列名, bigint, bool) 后
        // 自己生成语句,格式不符就中止。
        // setval 不随回滚撤销:只许设置这次回放自己建出来的序列(pg_class 行由本事务写入),目标库原有的序列一个都不碰;
        // 每一批先核对再设。回放目标必须独占(托管恢复的目标是新的空项目,演练沙箱每次一个):回放期间别的会话新建、
        // 又被工件改过目录行的序列,这里分不出来
        const apply = async (records: SequenceRecord[]) => {
          const names = records.map(({ qualified }) => `${literal(qualified)}::pg_catalog.regclass`).join(", ");
          // 开事务时记下的既有序列和 OID 下限在本进程里,工件里的 SQL 改不到:既有序列的目录行在回放中被改过(比如 GRANT)
          // 照样排除;开事务时别的事务已经建了、还没提交(所以不在清单里)的序列,OID 比下限小,也排除
          // (OID 计数器回绕时本次新建的序列也可能比下限小:那就拒绝,不会放过)
          const outside = await query(sequenceGuardSql(names, target.oidFloor, target.sequences));
          if (outside !== "0") throw new Error("sequences.sql names a sequence that this replay did not create");
          for (const record of records) {
            await send(`SELECT pg_catalog.setval(${literal(record.qualified)}::pg_catalog.regclass, ${record.value}, ${record.isCalled});\n`);
          }
        };
        let batch: SequenceRecord[] = [];
        let lineNumber = 0;
        for await (const line of readLines(path, signal, MAX_SEQUENCE_LINE_CHARS)) {
          batch.push(parseSequenceLine(line, ++lineNumber));
          // 一行有上限(名字每段最多 63 字节),一批的核对查询也就有上限
          if (batch.length >= SEQUENCE_BATCH) {
            await apply(batch);
            batch = [];
          }
        }
        if (batch.length) await apply(batch);
      });
      const views = await step("finding materialized views", async () =>
        JSON.parse(await query(materializedViewsSql(target.views))) as Array<{ schema: string; name: string }>);
      for (const view of views) {
        const relation = qualified(view.schema, view.name);
        await step(`refreshing materialized view ${relation}`, () => send(`REFRESH MATERIALIZED VIEW ${relation};\n`));
      }
      await step("checking deferred constraints", () => send("SET CONSTRAINTS ALL IMMEDIATE;\n"));
      if (reconcile !== undefined) {
        const mismatch = await step("reconciling with the point's digests", () =>
          reconcileTables(opts.targetCatalog.tables, reconcile, query));
        if (mismatch) throw new Error(mismatch);
        result.reconciled = true;
      }

      if (opts.commit) {
        if (opts.revokeSql) await step("taking API access off the restored objects until the grants are set", () => send(`${opts.revokeSql}\n`));
        xid = await step("reading the replay transaction ID", () => query("select pg_current_xact_id()"));
        const committing = xid;
        if (opts.onTransactionId) {
          // 记不下就不提交:之后要靠它查结果、接着做
          await step("recording the replay transaction", async () => { await opts.onTransactionId!(committing, identity!); });
        }
        commitSent = true;
        await step("committing the replay transaction", () => send("COMMIT;\n"), { endsTransaction: true });
      } else {
        await step("rolling back the replay transaction", () => send("ROLLBACK;\n"), { endsTransaction: true });
      }
      psql.child.stdin.end();
      if ((await psql.closed).code !== 0) throw await psql.psqlError();
      return result;
    } catch (error) {
      // COPY 或 SQL 可能写到一半,此时关闭会话才能确保服务器回滚整笔事务。
      psql.child.kill("SIGTERM");
      psql.child.stdin.end();
      await psql.closed;
      // 服务器上的会话可能还在执行、还拿着锁:另开连接结束它。已经发出 COMMIT 时不动它,只查提交结果
      if (!commitSent && session) await endServerSession(opts.databaseUrl, session, identity);
      if (commitSent && xid) {
        const outcome = await transactionOutcome(opts.databaseUrl, xid, { identity });
        if (outcome === "committed") return result;
        if (outcome === "unknown") throw new Error(`commit outcome is unknown for replay transaction ${xid}: ${(error as Error).message}`);
      }
      // 沙箱装不上、或只装上了别的版本的扩展,随失败一起交给调用方当诊断信息(挂在原错误上,不改错误本身):
      // 失败是不是因为它,要调用方结合别的证据判断,这里不替它下结论
      if (error instanceof Error && (result.unavailableExtensions.length || result.extensionsAtOtherVersions.length)) {
        Object.assign(error, { unavailableExtensions: result.unavailableExtensions, extensionsAtOtherVersions: result.extensionsAtOtherVersions });
      }
      throw error;
    }
  } finally {
    forgetCaller();
    forget();
    await cleanup();
  }
}
