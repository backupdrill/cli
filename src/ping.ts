import { randomUUID } from "node:crypto";
import type { BackupConfig } from "./config.js";
import type { DrillReport } from "./drill.js";
import type { Manifest } from "./manifest.js";
import { log } from "./log.js";
import { projectRefOf, refFromStorageEndpoint } from "./restore-engine.js";
import { TOOL_VERSION } from "./version.js";

// 按 Healthchecks.io 的 ping 约定报告一次 backup / drill(https://healthchecks.io/docs/http_api/):
// 开始 <url>/start,成功 <url>,失败 <url>/fail,失败原因放请求体。三次请求带同一个 rid,
// Healthchecks 才能把开始和结束配成一对算耗时,同一个检查并发跑两次也不会串。
// 监控是旁路:ping 出任何问题只打警告,绝不改变备份/演练本身的结果和退出码。

/** 每次请求的上限:Healthchecks 建议必须设超时,卡住的 /start 不能拖住备份本身 */
const TIMEOUT_MS = 10_000;
/** 网络错误和 5xx 重试;4xx(404 = 网址写错)重试也没用 */
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
/** 失败原因只给个梗概:Healthchecks 会把请求体原样放进告警邮件和事件日志 */
const BODY_LIMIT = 1_000;

export interface Pinger {
  start(): Promise<void>;
  success(summary: string): Promise<void>;
  /** sensitive:这次运行用到的连接串、密钥等,发出去之前从 reason 里抹掉 */
  fail(reason: string, sensitive?: string[]): Promise<void>;
}

const NO_PING: Pinger = {
  start: async () => {},
  success: async () => {},
  fail: async () => {},
};

export function createPinger(
  rawUrl: string | undefined,
  opts: { timeoutMs?: number; attempts?: number; retryDelayMs?: number } = {}
): Pinger {
  if (!rawUrl) return NO_PING;
  let base: URL;
  try {
    base = new URL(rawUrl);
    if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("not http(s)");
  } catch {
    // 网址本身不对也只是监控没接上:备份照跑,Healthchecks 那边会因为收不到 ping 报警
    log.warn("The ping URL is not a valid http(s) URL, so no pings will be sent. The run carries on.");
    return NO_PING;
  }
  // fetch 拒绝带用户名密码的网址,而且拒绝时的报错里有整条网址;在这里先拦下,警告里不复述它
  if (base.username || base.password) {
    log.warn("The ping URL contains a username or password, which pings can't send, so no pings will be sent. The run carries on.");
    return NO_PING;
  }
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const attempts = opts.attempts ?? ATTEMPTS;
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const rid = randomUUID();

  const endpoint = (suffix: "" | "/start" | "/fail"): string => {
    const url = new URL(base.href);
    // 改 pathname 而不是拼字符串:slug 网址可能带 ?create=1,后缀要落在问号前面。
    // 结尾的斜杠三种 ping 都去掉:Healthchecks 的 ping 路由不认带斜杠的网址
    url.pathname = url.pathname.replace(/\/+$/, "") + suffix;
    url.searchParams.set("rid", rid);
    return url.href;
  };

  // 日志里只写 start/success/fail,不写网址:网址里的 UUID 谁拿到都能替你报平安
  const send = async (kind: "start" | "success" | "fail", url: string, body?: string) => {
    let lastProblem = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          body,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "user-agent": `backupdrill/${TOOL_VERSION}`,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const answer = await readStart(res);
        if (res.ok) {
          // Healthchecks.io 对查无此检查、超频的 ping 也回 200,正文是 "OK (not found)" /
          // "OK (rate limited)"(https://healthchecks.io/docs/http_api/);这类 ping 没记上,要提醒
          if (!/^OK \(/.test(answer)) return;
          lastProblem = `Healthchecks answered "${answer.replace(/[^\x20-\x7e]/g, "").slice(0, 60)}"`;
          break;
        }
        lastProblem = `HTTP ${res.status}`;
        if (res.status < 500) break;
      } catch (error) {
        // 只报超时或错误码,不报原始报错:有些报错会把整条网址带出来
        const err = error as Error & { cause?: { code?: unknown } };
        lastProblem =
          err.name === "TimeoutError"
            ? `no response within ${Math.round(timeoutMs / 1000)}s`
            : typeof err.cause?.code === "string"
              ? err.cause.code
              : "network error";
      }
      if (attempt < attempts) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
    }
    log.warn(`Could not send the ${kind} ping (${lastProblem}). The run carries on.`);
  };

  return {
    start: () => send("start", endpoint("/start")),
    success: (summary) => send("success", endpoint(""), truncate(summary)),
    fail: (reason, sensitive = []) => send("fail", endpoint("/fail"), truncate(scrubForPing(reason, sensitive))),
  };
}

/** 只读响应开头一小段:Healthchecks 的回答就几个字节,网址填错指到大页面时也不整页下载 */
async function readStart(res: Response, limit = 256): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8").trim();
}

function truncate(text: string): string {
  return text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT - 1)}…` : text;
}

/** backup 成功时发给监控的一行。快照名取对象键里的目录名(和 drill --snapshot 认的是同一个) */
export function backupSummary(manifest: Manifest): string {
  return (
    `backupdrill ${TOOL_VERSION}: backup complete, ${manifest.database.tableCount} tables` +
    (manifest.storage ? ` + ${manifest.storage.fileCount} Storage files` : " (database only)") +
    (manifest.auth?.status === "included" ? ` + ${manifest.auth.rows!.users} Auth users` : "") +
    `, snapshot ${manifest.dump.key.split("/").at(-2) ?? manifest.createdAt}`
  );
}

/**
 * 备份完成、但有要处理的部分没备全时(退出码 3)的通知:先说哪部分出了问题、为什么,再说数据库存在了哪个快照。
 * Storage 和 Auth 同时出问题时两样都写。
 */
export function incompleteBackupSummary(manifest: Manifest, authRequiredButMissing: boolean): string {
  const problems: string[] = [];
  const partial = manifest.storage?.partial;
  if (manifest.storageFailure) problems.push(`Storage backup failed (${manifest.storageFailure.reason}).`);
  else if (partial) problems.push(`Storage backup incomplete. Copied ${partial.copied} of ${partial.total} files.`);
  if (authRequiredButMissing) {
    problems.push(`Auth users were required but not backed up (${manifest.auth?.reason ?? "unknown reason"}).`);
  }
  const saved =
    `Database saved in snapshot ${manifest.dump.key.split("/").at(-2) ?? manifest.createdAt} ` +
    `(${manifest.database.tableCount} tables` +
    (manifest.auth?.status === "included" ? `, ${manifest.auth.rows!.users} Auth users` : "") +
    `).`;
  return `backupdrill ${TOOL_VERSION}. ${problems.join(" ")} ${saved}`;
}

/** drill 跑完(没抛错)后发哪种 ping、带什么:通过 = 成功;没通过 = 失败,列出没过的检查 */
export function drillOutcome(report: DrillReport): { pass: boolean; text: string } {
  const outcome =
    `snapshot ${report.snapshot}, ${report.restoredTableCount} tables / ` +
    `${report.restoredRowTotal.toLocaleString()} rows restored in ${report.restoreSeconds}s`;
  if (report.pass) return { pass: true, text: `backupdrill ${TOOL_VERSION}: drill passed, ${outcome}` };
  const failed = report.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`);
  return {
    pass: false,
    text: `backupdrill ${TOOL_VERSION}: drill failed, ${outcome}. Failed checks:\n${failed.join("\n")}`,
  };
}

/** 报错可以自带一句发给监控用的说法(pingMessage),比如不能复述配置文件原文的那种 */
export function pingMessageOf(error: unknown): string {
  const err = error as Error & { pingMessage?: unknown };
  return typeof err?.pingMessage === "string" ? err.pingMessage : String(err?.message ?? error);
}

/**
 * 失败原因发出去之前抹掉连接信息。先按值抹(这次运行确实用到的连接串、密码、主机、密钥),
 * 再按形状兜底:pg / S3 的报错会带主机名、IP、整条连接串,配置文件解析失败时 JSON.parse
 * 的报错还会带一截文件原文,这些都不是事先知道的值。
 */
export function scrubForPing(text: string, sensitive: string[]): string {
  let out = text;
  // 长的先换:密码可能是连接串的一部分,先换短的会把长的打散,长的就匹配不上了
  for (const value of [...new Set(sensitive)].sort((a, b) => b.length - a.length)) {
    if (value.length >= 4) out = out.split(value).join("[redacted]");
  }
  return out
    // Postgres 把具体的值放在 DETAIL / CONTEXT 这类附加字段里(唯一键冲突的键值、COPY 出错的整行),
    // pg_restore 还会回显出错的 SQL。从第一个这类字段起把这一行剩下的全部去掉:值里什么字符都可能有,
    // 包括多条报错之间的拼接符 " | ",所以不能指望找到字段的结尾。引擎上报的恢复错误块已经压成一行
    .replace(/\b(DETAIL|CONTEXT|HINT|QUERY|STATEMENT|LINE \d+|Command was):[^\n]*/g, "$1: [removed]")
    // 主报错里偶尔也带值:键值对 (col)=(value),以及 invalid input syntax for type x: "value"
    .replace(/\(([^()]*)\)=\((?:[^()]|\([^()]*\))*\)/g, "($1)=([removed])")
    .replace(/(invalid input (?:syntax|value) for [^:"\n]*: )"[^"\n]*"/gi, '$1"[removed]"')
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi, "[url]")
    .replace(/[^\s"'<>`/@]*:[^\s"'<>`/@]*@/g, "[redacted]@")
    // Supabase pooler 的用户名是 postgres.<项目 ref>
    .replace(/\bpostgres\.[a-z0-9]{16,}\b/gi, "postgres.[ref]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip]")
    .replace(/\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){3,7}\b/gi, "[ip]")
    // 至少两个点的主机名;常见文件扩展名放过,免得把 backupdrill.config.json 也抹了
    .replace(/\b(?:[a-z0-9-]+\.){2,}(?!(?:json|md|ya?ml|js|ts|txt|log|sql|pgcustom)\b)[a-z]{2,}\b/gi, "[host]");
}

/** 这次运行里不该出现在 ping 里的值:连接串、密码、主机、项目 ref、桶和 Storage 的密钥。 */
export function sensitiveValuesOf(config: BackupConfig | undefined, extraDatabaseUrl?: string): string[] {
  const env = process.env;
  const values: (string | undefined)[] = [
    // Storage 端点里有项目 ref(<ref>.storage.supabase.co),库与 Storage 不是同一项目的报错会带出它
    ...[config?.supabaseStorage?.endpoint, env.BACKUPDRILL_SUPABASE_STORAGE_ENDPOINT].flatMap((endpoint) =>
      endpoint ? [refFromStorageEndpoint(endpoint) ?? undefined, hostOf(endpoint)] : []
    ),
    ...[config?.storage?.endpoint, env.BACKUPDRILL_S3_ENDPOINT].map(hostOf),
    env.BACKUPDRILL_S3_ACCESS_KEY_ID,
    env.BACKUPDRILL_S3_SECRET_ACCESS_KEY,
    env.BACKUPDRILL_SUPABASE_STORAGE_ACCESS_KEY_ID,
    env.BACKUPDRILL_SUPABASE_STORAGE_SECRET_ACCESS_KEY,
    config?.storage?.accessKeyId,
    config?.storage?.secretAccessKey,
    config?.supabaseStorage?.accessKeyId,
    config?.supabaseStorage?.secretAccessKey,
  ];
  for (const conn of [config?.databaseUrl, extraDatabaseUrl, env.BACKUPDRILL_DATABASE_URL, env.DATABASE_URL]) {
    if (!conn) continue;
    values.push(conn, projectRefOf(conn) ?? undefined);
    // 用户名不进列表:常见的就是 postgres,按值抹会把报错里每个 postgres 都换掉;
    // pooler 用户名里真正要藏的项目 ref 上面已经单独抹了
    try {
      const url = new URL(conn);
      values.push(url.hostname, url.password, decodeURIComponent(url.password));
    } catch {
      // 解析不了的连接串整条已经在列表里了
    }
  }
  return values.filter((v): v is string => Boolean(v));
}

function hostOf(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  try {
    return new URL(endpoint).hostname;
  } catch {
    return undefined;
  }
}
