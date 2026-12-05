import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { drainOrExit, firstPsqlError, transactionOutcome, type TargetIdentity } from "../auth-restore.js";
import { MAX_COPY_HEADER, parseCopyHeader, parseCreateSchemas, parseForeignKeys, unquoteIdent } from "../dump-sql.js";
import { onInterrupt, stopOnInterrupt, throwIfInterrupted } from "../interrupt.js";
import { isDeferrableForeignKey, notValidStatement, tableKey } from "../orphaned-foreign-keys.js";
import { credentialSafeDbArgs, firstRestoreError, libpqChildEnv, pgRestoreOutput, quoteIdent, urlSslModeOf, withoutRestrictWrapper } from "../restore-engine.js";
import { dumpUrlFor, isSupabaseHost } from "../supabase-ca.js";
import { deleteBucketSql } from "./bucket-sql.js";
import { parseDecimal } from "./digits.js";
import type { Catalog, FileRef } from "./format.js";
import type { PlannedTable, RestorePlan } from "./plan.js";

export interface ReplayInputs {
  localPath(ref: { key: string; sha256: string | null }): Promise<string>;
}

interface TocEntry {
  line: string;
  id: number;
  oid: number;
  type: string;
  description: string;
}

/** 导出端记下的会话设置(worker readSettings:固定键序的 JSON)里的 bytea_output */
export function sourceByteaOutput(sessionSettings: string): "hex" | "escape" {
  let value: unknown;
  try {
    value = (JSON.parse(sessionSettings) as { byteaOutput?: unknown }).byteaOutput;
  } catch {
    value = undefined;
  }
  if (value !== "hex" && value !== "escape") throw new Error("the catalog does not record the source bytea_output");
  return value;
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
    const prologue = line === "" || line.startsWith("--") || /^SET [a-z_]+ = [^;]*;$/.test(line) ||
      /^SELECT pg_catalog\.set_config\('[a-z_]+', '[^']*', false\);$/.test(line) || /^\\(?:un)?restrict \S+$/.test(line);
    if (!prologue) break;
  }
  return lines.join("\n");
}

// 写端(worker point-data.ts)的格式:名字不含反斜杠和换行时写成 '…',否则写成 E'…' 并只转义 \\、\r、\n;单引号一律双写
const SEQ_LINE = /^SELECT pg_catalog\.setval\((?:'((?:[^'\\\r\n]|'')*)'|E'((?:[^'\\\r\n]|''|\\[\\rn])*)'), (-?\d{1,19}), (true|false)\);$/;
const SEQ_PART = String.raw`(?:"(?:[^"\0]|"")+"|[a-z_][a-z0-9_$]*)`;
const SEQ_NAME = new RegExp(String.raw`^${SEQ_PART}\.${SEQ_PART}$`);

/**
 * 解析工件契约里的 sequences.sql(每行一条 setval,见接口文档)。只接受写端会写出的这一种格式:
 * 名字是 quote_ident(schema).quote_ident(name),值在 bigint 范围内。原文从不送进 psql,
 * 由调用方用解析出的字段重新生成语句;任何一行不符都抛错,回放随之中止。
 */
export function parseSequenceFile(text: string): Array<{ qualified: string; value: string; isCalled: boolean }> {
  const out: Array<{ qualified: string; value: string; isCalled: boolean }> = [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const [i, line] of lines.entries()) {
    const match = SEQ_LINE.exec(line);
    if (!match) throw new Error(`sequences.sql line ${i + 1} is not a plain setval record`);
    const [, plain, escaped, digits, called] = match;
    const name = plain !== undefined
      ? plain.replace(/''/g, "'")
      : escaped.replace(/''|\\[\\rn]/g, (token) => ({ "''": "'", "\\\\": "\\", "\\r": "\r", "\\n": "\n" })[token]!);
    if (!SEQ_NAME.test(name)) throw new Error(`sequences.sql line ${i + 1} does not name a schema-qualified sequence`);
    const value = BigInt(digits);
    if (value < -(2n ** 63n) || value > 2n ** 63n - 1n) throw new Error(`sequences.sql line ${i + 1}: value out of range`);
    out.push({ qualified: name, value: value.toString(), isCalled: called === "true" });
  }
  return out;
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

async function copyPayload(source: AsyncIterable<Buffer>, write: Write, archive: boolean): Promise<void> {
  let atLineStart = true;
  let prefix: Buffer = EMPTY;
  let ended = false;
  for await (const chunk of source) {
    if (ended) continue;
    const data = prefix.length ? Buffer.concat([prefix, chunk]) : chunk;
    prefix = EMPTY;
    const startsLine = (at: number) => at === 0 ? atLineStart : data[at - 1] === LF;
    let end = data.length;
    for (let at = data.indexOf(COPY_END); at !== -1; at = data.indexOf(COPY_END, at + COPY_END.length)) {
      if (!startsLine(at)) continue;
      if (!archive) throw new Error("unexpected COPY terminator in artifact");
      ended = true;
      end = at;
      break;
    }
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
  }
  if (archive && !ended) throw new Error("missing COPY terminator in pg_restore output");
  if (!archive && (prefix.length || !atLineStart)) throw new Error("unterminated COPY data row");
}

export async function extractCopyData(
  source: AsyncIterable<Buffer>,
  start: (header: NonNullable<ReturnType<typeof parseCopyHeader>>) => Promise<void>,
  write: Write,
): Promise<void> {
  async function* afterHeader() {
    let pending: Buffer = EMPTY;
    let header = "";
    let inData = false;
    for await (const chunk of source) {
      if (inData) {
        yield chunk;
        continue;
      }
      const data = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = 0;
      for (let end = data.indexOf(LF); end !== -1; end = data.indexOf(LF, at)) {
        const line = data.toString("utf8", at, end);
        at = end + 1;
        if (!header && !line.startsWith("COPY ")) continue;
        header += line;
        if (header.length > MAX_COPY_HEADER) throw new Error("COPY header is too long");
        if (header.endsWith(" FROM stdin;") && (header.split('"').length - 1) % 2 === 0) {
          const parsed = parseCopyHeader(header);
          if (!parsed) throw new Error("invalid COPY header in pg_restore output");
          await start(parsed);
          inData = true;
          if (at < data.length) yield data.subarray(at);
          break;
        }
        header += "\n";
      }
      pending = inData ? EMPTY : data.subarray(at);
      if (pending.length > MAX_COPY_HEADER) throw new Error("COPY header is too long");
    }
    if (!inData) throw new Error("missing COPY header in pg_restore output");
  }
  await copyPayload(afterHeader(), write, true);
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
    if (!/^[a-z_][a-z0-9_]*$/.test(key) || /^(?:service|password)$/.test(key)) throw new Error("invalid PostgreSQL connection parameter");
    if (key === "ssl" && value === "true") options.set("sslmode", "require");
    else options.set(key, value);
  }
  const lines = [`[${service}]`];
  for (const [key, value] of options) {
    if (/[\r\n\0]/.test(value)) throw new Error(`invalid PostgreSQL connection option ${key}`);
    if (value !== "") lines.push(`${key}=${value}`);
  }
  await writeFile(serviceFile, lines.join("\n") + "\n", { mode: 0o600 });
  throwIfInterrupted();
  const child = spawn(bin, ["-v", "ON_ERROR_STOP=1", "-X", "-q", "-A", "-t", "-w"], {
    env: libpqChildEnv({ ...env, PGSERVICE: service, PGSERVICEFILE: serviceFile, PGCLIENTENCODING: "UTF8" }, process.env, {
      supabaseHost: isSupabaseHost(databaseUrl), urlSslMode: urlSslModeOf(url),
    }),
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
        if (line.startsWith(marker)) reply?.(line.slice(marker.length));
      }
      pending = "";
      skipping = false;
      start = newline + 1;
    }
    if (skipping) return;
    pending += chunk.slice(start);
    const head = pending.slice(0, marker.length);
    if (!marker.startsWith(head) || pending.length > MAX_REPLY_CHARS) {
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
    barrier: () => exchange(`\nselect '${marker}';\n`),
    query: (sql: string) => exchange(`\nselect '${marker}' || (${sql})::text;\n`),
  };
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
  /** 调用方的截止或取消:触发时结束 psql,服务器回滚整笔事务(工件里的 SQL 可以先把 statement_timeout 关掉) */
  signal?: AbortSignal;
}): Promise<{ tablesLoaded: number; rowsReplayed: number }> {
  // 只看计划和目录就能判定的拒绝条件,在连库、下载之前查完,不白装几小时基线
  const byteaOutput = sourceByteaOutput(opts.targetCatalog.sessionSettings);
  const catalogByOid = new Map(opts.targetCatalog.tables.map((table) => [table.oid, table]));
  for (const { oid, replay } of opts.plan.tables) {
    const table = catalogByOid.get(oid);
    if (!table) throw new Error(`OID ${oid} is missing from the target catalog`);
    if (!replay.length) continue;
    if (!table.pkColumns?.length || !table.bucketing || table.pkHasGenerated) {
      throw new Error(`rows replay for ${qualified(table.schema, table.name)} requires a non-generated primary key and bucketing`);
    }
    // 大字段按列哈希拆出去的点(.big)还没有回放实现,不能装作读过
    if (replay.some(({ big }) => big)) throw new Error("points with column-hash (.big) files are not supported by this replay");
  }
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
      const result = await pgRestoreOutput(opts.pgRestoreBin, args, { signal });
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
    async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
      try {
        throwIfInterrupted();
        const result = await run();
        await barrier();
        return result;
      } catch (error) {
        const why = signal.aborted ? await psql.psqlError() : error;
        throw new Error(`${name}: ${(why as Error).message}`);
      }
    }
    async function gzipCopy(ref: FileRef, table: string, columns: string[]): Promise<void> {
      const path = await opts.inputs.localPath(ref);
      await send(copyFrom(table, columns));
      await pipeline(createReadStream(path), createGunzip(), (data) => copyPayload(data, send, false), { signal });
      await send(COPY_END);
    }

    async function baselineCopy(path: string, entry: TocEntry, start: Extract<PlannedTable["start"], { kind: "base" }>, target: string): Promise<void> {
      await listFile([entry]);
      throwIfInterrupted();
      const gen = spawn(opts.pgRestoreBin, ["-a", "-L", listPath, "-f", "-", "--", path], {
        stdio: ["ignore", "pipe", "pipe"], env: libpqChildEnv(),
      });
      const result = childResult(gen);
      const stop = () => { gen.kill("SIGTERM"); };
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      let aborted = false;
      try {
        await extractCopyData(gen.stdout, async ({ table, columns }) => {
          if (table.schema !== start.baseSchema || table.name !== start.baseName) {
            throw new Error(`unexpected baseline COPY table ${qualified(table.schema, table.name)}`);
          }
          await send(copyFrom(target, columns));
        }, send);
      } catch (error) {
        aborted = !gen.stdout.readableEnded;
        if (aborted) stop();
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
        const { code, stderr, spawnError } = await result;
        if (spawnError) throw new Error(`pg_restore failed to start (${spawnError})`);
        if (code !== 0 && !aborted) throw new Error(`pg_restore exited (${code ?? "signal"}): ${firstRestoreError(stderr)}`);
      }
      await send(COPY_END);
    }

    const catalog = new Map(opts.targetCatalog.tables.map((table) => [table.oid, table]));
    let tablesLoaded = 0;
    let rowsReplayed = 0;
    let xid: string | undefined;
    let identity: TargetIdentity | undefined;
    let commitSent = false;
    try {
      const target = await step("opening the replay transaction", async () => {
        await send("BEGIN;\nSET LOCAL search_path = pg_catalog;\nSET client_encoding = 'UTF8';\n");
        const info = JSON.parse(await query(`select json_build_object(
          'databaseOid', (select oid::text from pg_database where datname = current_database()),
          'systemIdentifier', case when has_function_privilege('pg_control_system()', 'EXECUTE')
            then (select system_identifier::text from pg_control_system()) end,
          'version', current_setting('server_version_num')::int, 'encoding', current_setting('server_encoding'),
          'schemas', array(select nspname from pg_namespace),
          'views', array(select oid::int8 from pg_class where relkind = 'm'),
          'sequences', array(select oid::int8 from pg_class where relkind = 'S'))`)) as TargetIdentity & {
          version: number; encoding: string; schemas: string[]; views: number[]; sequences: number[];
        };
        identity = { databaseOid: info.databaseOid, systemIdentifier: info.systemIdentifier };
        olderTarget = info.version < 170000;
        if (Math.floor(info.version / 10000) !== Math.floor(opts.targetCatalog.serverVersionNum / 10000)) {
          throw new Error("the target PostgreSQL major version differs from the source; restore the baseline instead");
        }
        if (info.encoding !== "UTF8") throw new Error("the target PostgreSQL database must use UTF8");
        return info;
      });
      const schema = await step("reading the target schema archive", async () => {
        const path = await opts.inputs.localPath(opts.schemaRef);
        return { path, entries: await list(path), post: await list(path, ["--section=post-data"]) };
      });

      // 内联 CHECK 被重新建立,外键也可能延后。等约束全部就位再还原注释,不用拆 TOC 里的名字。
      const constraintComments = schema.entries.filter(({ type, description }) => type === "COMMENT" && description.includes(" CONSTRAINT "));
      const removed = new Set(constraintComments.map(({ id }) => id));
      await step("restoring pre-data", async () => {
        const entries = schema.entries.filter((entry) => entry.type === "SCHEMA");
        const names = parseCreateSchemas(await ddl(schema.path, entries));
        if (names.length !== entries.length) throw new Error("schema definitions did not match the archive listing");
        const present = new Set(target.schemas);
        // 空库里通常也有 public,跳过已存在的 schema DDL 才能保留目标默认所有权。
        const existing = new Set(entries.filter((_, i) => present.has(names[i])).map(({ id }) => id));
        const pre = schema.entries.filter(({ id }) => !removed.has(id) && !existing.has(id));
        await send(await ddl(schema.path, pre, ["--section=pre-data"]));
        // 删除桶号是对主键文本取哈希,文本格式要和导出端一致:bytea 的文本还取决于源库的 bytea_output
        await send(`\nSET DateStyle = 'ISO';\nSET IntervalStyle = 'postgres';\nSET extra_float_digits = 3;\n` +
          `SET TIME ZONE ${literal(opts.targetCatalog.timezone)};\nSET lc_monetary = ${literal(opts.targetCatalog.lcMonetary)};\n` +
          `SET bytea_output = ${literal(byteaOutput)};\n`);
      });
      // CHECK 在回放期间去掉、最后装回。定义不从目录(工件)的文本里取:直接读目标库里刚由结构快照(受 \restrict 保护)
      // 建出来的约束,存进临时表,删和装都用服务端的动态 SQL,工件文本不进 psql。只有 pre-data 里内联的(已验证的)CHECK;
      // 源库里 NOT VALID 的 CHECK 在 post-data 里,按归档原样以 NOT VALID 装上,不经过这里。
      // CHECK 在回放期间去掉、最后装回。定义不从目录(工件)的文本里取:直接读目标库里刚由结构快照(受 \restrict 保护)
      // 建出来的约束,存进临时表,删和装都用服务端的动态 SQL,目录里的 CHECK 文本从不进 psql。
      // 只处理目录里的表和 pre-data 里内联的已验证 CHECK;NOT VALID 的 CHECK 在 post-data 里,按归档原样装上。
      // 托管恢复的目标库还有 Supabase 自己的表(auth、storage 等),范围必须限定在目录里的表。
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
        await send(await ddl(schema.path, selected));
      });

      let base: { path: string; byOid: Map<number, TocEntry[]> } | undefined;
      for (const { oid, start } of opts.plan.tables) {
        const table = catalog.get(oid);
        if (!table) throw new Error(`loading starting image: OID ${oid} is missing from the target catalog`);
        const relation = qualified(table.schema, table.name);
        await step(`loading ${start.kind} image at ${start.point} for ${relation}`, async () => {
          if (start.kind === "full") {
            await gzipCopy(start.file, relation, start.file.columns);
            return;
          }
          if (!base) {
            const path = await opts.inputs.localPath(opts.baseDumpRef);
            const byOid = new Map<number, TocEntry[]>();
            for (const entry of await list(path)) {
              if (entry.type !== "TABLE DATA") continue;
              const candidates = byOid.get(entry.oid) ?? [];
              candidates.push(entry);
              byOid.set(entry.oid, candidates);
            }
            base = { path, byOid };
          }
          // TABLE DATA 带表 OID,COPY 头再核对基线的旧表名,目标用当前名字,因此改名也能回放。
          const entries = base.byOid.get(oid);
          if (entries?.length !== 1) throw new Error(`expected one TABLE DATA entry for ${qualified(start.baseSchema, start.baseName)} (OID ${oid})`);
          await baselineCopy(base.path, entries[0], start, relation);
        });
        tablesLoaded++;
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
            await send(`DELETE FROM ONLY ${relation} t WHERE ${bucket} = ANY ('{${buckets}}'::bigint[])\n` +
              `  AND NOT EXISTS (SELECT 1 FROM pg_temp._bd_keep k WHERE ${same("k", "t")});\n` +
              `INSERT INTO ${relation} (${cols}) OVERRIDING SYSTEM VALUE SELECT ${cols} FROM pg_temp._bd_rows;\n` +
              "DROP TABLE pg_temp._bd_rows, pg_temp._bd_keep;\n");
          });
          rowsReplayed += rows.count;
        }
      }

      const foreignKeys = await step("restoring remaining post-data", async () => {
        const entries = schema.post.filter((entry) => entry.type === "FK CONSTRAINT");
        const defs = parseForeignKeys(await ddl(schema.path, entries));
        const restored = new Set(opts.targetCatalog.tables.map(tableKey));
        // 只有两端的数据都在链里,23503 才说明源库原有孤儿行。外部引用依旧按归档严格恢复。
        const deferred = defs.length === entries.length ? defs.filter((fk, i) => {
          if (!isDeferrableForeignKey(fk, restored)) return false;
          removed.add(entries[i].id);
          return true;
        }) : [];
        await send(await ddl(schema.path, schema.post.filter(({ id }) => !removed.has(id)), ["--section=post-data"]));
        return deferred;
      });
      for (const fk of foreignKeys) {
        await step(`restoring foreign key ${quoteIdent(fk.constraint)} on ${qualified(fk.table.schema, fk.table.name)}`, () =>
          // 异常块是子事务,加外键失败后仍能在同一个回放事务里降为 NOT VALID。
          send(`DO ${literal(`BEGIN EXECUTE ${literal(fk.statement)}; EXCEPTION WHEN foreign_key_violation THEN EXECUTE ${literal(notValidStatement(fk.statement))}; END;`)};\n`));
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
      await step("restoring constraint comments", async () => {
        await send(await ddl(schema.path, constraintComments));
      });
      await step("restoring sequences", async () => {
        const path = await opts.inputs.localPath(opts.sequencesRef);
        // 序列文件来自客户的桶:不把原文送进 psql,解析成 (序列名, bigint, bool) 后自己生成语句,格式不符就中止
        const records = parseSequenceFile(await readFile(path, "utf8"));
        // setval 不随回滚撤销:只许设置这次回放自己建出来的序列(pg_class 行由本事务写入),目标库原有的序列一个都不碰
        if (records.length) {
          const names = records.map(({ qualified }) => `${literal(qualified)}::pg_catalog.regclass`).join(", ");
          // 开事务时记下的既有序列在本进程里,工件里的 SQL 改不到;既有序列的目录行在回放中被改过(比如 GRANT)也照样排除
          const outside = await query(`select count(*) from unnest(ARRAY[${names}]) r(oid)
            left join pg_catalog.pg_class c on c.oid = r.oid and c.relkind = 'S'
              and c.xmin = pg_catalog.xid(pg_catalog.pg_current_xact_id())
              and not (c.oid = any (${literal(`{${target.sequences.join(",")}}`)}::pg_catalog.oid[]))
            where c.oid is null`);
          if (outside !== "0") throw new Error("sequences.sql names a sequence that this replay did not create");
        }
        for (const record of records) {
          await send(`SELECT pg_catalog.setval(${literal(record.qualified)}::pg_catalog.regclass, ${record.value}, ${record.isCalled});\n`);
        }
      });
      const views = await step("finding materialized views", async () =>
        JSON.parse(await query(materializedViewsSql(target.views))) as Array<{ schema: string; name: string }>);
      for (const view of views) {
        const relation = qualified(view.schema, view.name);
        await step(`refreshing materialized view ${relation}`, () => send(`REFRESH MATERIALIZED VIEW ${relation};\n`));
      }
      await step("checking deferred constraints", () => send("SET CONSTRAINTS ALL IMMEDIATE;\n"));

      if (opts.commit) {
        xid = await step("reading the replay transaction ID", () => query("select pg_current_xact_id()"));
        commitSent = true;
        await step("committing the replay transaction", () => send("COMMIT;\n"));
      } else {
        await step("rolling back the replay transaction", () => send("ROLLBACK;\n"));
      }
      psql.child.stdin.end();
      if ((await psql.closed).code !== 0) throw await psql.psqlError();
      return { tablesLoaded, rowsReplayed };
    } catch (error) {
      // COPY 或 SQL 可能写到一半,此时关闭会话才能确保服务器回滚整笔事务。
      psql.child.kill("SIGTERM");
      psql.child.stdin.end();
      await psql.closed;
      if (commitSent && xid) {
        const outcome = await transactionOutcome(opts.databaseUrl, xid, { identity });
        if (outcome === "committed") return { tablesLoaded, rowsReplayed };
        if (outcome === "unknown") throw new Error(`commit outcome is unknown for replay transaction ${xid}: ${(error as Error).message}`);
      }
      throw error;
    }
  } finally {
    forgetCaller();
    forget();
    await cleanup();
  }
}
