import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * pg_restore 二进制解析:显式 BACKUPDRILL_PG_RESTORE 最高优先;否则从
 * BACKUPDRILL_PG_DUMP 同目录推导。推导未命中(结果仍含 pg_dump 或与原值相同,
 * 如指向包装脚本/带版本后缀的路径)时回退到 PATH 上的 pg_restore——
 * 绝不能把 pg_dump 当恢复器执行。
 */
export function resolvePgRestoreBin(): string {
  if (process.env.BACKUPDRILL_PG_RESTORE) return process.env.BACKUPDRILL_PG_RESTORE;
  const pgDump = process.env.BACKUPDRILL_PG_DUMP;
  if (pgDump) {
    const derived = pgDump.replace(/pg_dump$/, "pg_restore");
    if (derived !== pgDump && !derived.includes("pg_dump")) return derived;
  }
  return "pg_restore";
}

/**
 * psql 二进制(带 Auth 的恢复由它执行单事务):显式 BACKUPDRILL_PSQL 最高优先;否则和 pg_restore 同目录
 * (resolvePgRestoreBin 以 pg_restore 结尾时换成 psql),它们是同一个客户端包;推不出来就用 PATH 上的 psql
 */
export function resolvePsqlBin(): string {
  if (process.env.BACKUPDRILL_PSQL) return process.env.BACKUPDRILL_PSQL;
  const pgRestore = resolvePgRestoreBin();
  if (/(^|\/)pg_restore$/.test(pgRestore)) return pgRestore.replace(/pg_restore$/, "psql");
  return "psql";
}

/** `<工具> --version` 里的完整版本号(17.6 → [17, 6]);拿不到 → null */
export async function localToolVersion(bin: string, env?: NodeJS.ProcessEnv): Promise<[number, number] | null> {
  try {
    // 有上限:包装脚本之类的东西卡住时,不能把恢复挂在这里。env 和真正读归档时一致:Debian 的 pg_wrapper
    // 按环境变量选版本,查版本和读归档必须是同一个二进制
    const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 10_000, ...(env ? { env } : {}) });
    return parseToolVersion(stdout);
  } catch {
    return null;
  }
}

/**
 * `<工具> --version` 的输出里取完整版本号:"pg_restore (PostgreSQL) 17.12 (Ubuntu 17.12-1.pgdg24.04+1)" → [17, 12]。
 * 锚在 "(PostgreSQL)" 上,发行版后缀不影响;取不到 → null
 */
export function parseToolVersion(stdout: string): [number, number] | null {
  const match = stdout.match(/\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?([a-z]+\d*)?/);
  if (!match) return null;
  // 19rc1、19beta2、19devel 这类预发布版:小版本记成 -1,安全检查一律不放行(CVE-2026-116314 的修复到 19 RC2 才有)
  if (match[3]) return [Number(match[1]), -1];
  return [Number(match[1]), Number(match[2] ?? 0)];
}

/** 报错里怎么写一个版本:预发布版写 "19 (prerelease)" */
export function versionText([major, minor]: [number, number]): string {
  return minor < 0 ? `${major} (prerelease)` : `${major}.${minor}`;
}

/**
 * 带 2026 年 11 月安全修复的 PostgreSQL 客户端:每个系列的最低小版本。两个公告合起来取较高的那一版:
 *  - CVE-2026-116314(2026-11-12 修复):pg_restore 打开特制的非纯文本归档时,能以运行它的系统用户执行任意代码;
 *  - CVE-2026-18408(2026-08-13 修复):psql 的 \unrestrict 能让归档来源方在本机执行代码。
 * 19 起全部带修复;13 已停更,没有修复版本。恢复、演练、手册和 README 都用这一份,不各写各的
 */
export const PATCHED_CLIENT_MINIMUMS: Readonly<Record<number, number>> = { 14: 25, 15: 20, 16: 16, 17: 12, 18: 7 };
const PATCHED_FROM_MAJOR = 19;

/** 手册和报错里写的最低版本清单,由常量生成:"14.25, 15.20, 16.16, 17.12 or 18.7" */
export const PATCHED_CLIENT_LIST = (() => {
  const versions = Object.entries(PATCHED_CLIENT_MINIMUMS).map(([major, minor]) => `${major}.${minor}`);
  return `${versions.slice(0, -1).join(", ")} or ${versions[versions.length - 1]}`;
})();

export function clientIsPatched([major, minor]: [number, number]): boolean {
  if (minor < 0) return false;
  if (major >= PATCHED_FROM_MAJOR) return true;
  const minimum = PATCHED_CLIENT_MINIMUMS[major];
  return minimum !== undefined && minor >= minimum;
}

/** 版本已读到、但没有安全修复时的拒绝理由;有修复 → null */
export function unpatchedClientProblem(tool: "pg_restore" | "psql", version: [number, number]): string | null {
  if (clientIsPatched(version)) return null;
  const oldestFixed = Math.min(...Object.keys(PATCHED_CLIENT_MINIMUMS).map(Number));
  return (
    `${tool} ${versionText(version)} is older than the PostgreSQL client BackupDrill needs to open a backup: ` +
    `at least ${PATCHED_CLIENT_LIST} in its series, or a ${PATCHED_FROM_MAJOR}+ release. Before the November 2026 ` +
    `fix (CVE-2026-116314), a crafted archive could run code on this machine through pg_restore; the August 2026 ` +
    `fix (CVE-2026-18408) closed a separate way to run code through psql during a restore` +
    (version[1] < 0 ? "; prereleases don't count" : version[0] < oldestFixed ? `; PostgreSQL ${version[0]} gets no fix` : "")
  );
}

/**
 * 恢复和演练打开归档之前查本机的 pg_restore:读不到版本,或读到了却没有安全修复,都拒绝(返回原因)。
 * env 传真正读归档时用的环境(libpqChildEnv),查的和用的是同一个二进制
 */
export async function pgRestoreProblem(env?: NodeJS.ProcessEnv): Promise<string | null> {
  const bin = resolvePgRestoreBin();
  const version = await localToolVersion(bin, env);
  if (!version) {
    return `BackupDrill couldn't read the version from \`${bin} --version\`. Set BACKUPDRILL_PG_RESTORE to a pg_restore that meets the PostgreSQL client version requirements, then try again`;
  }
  return unpatchedClientProblem("pg_restore", version);
}

/**
 * Parse the major version out of `pg_dump --version` output.
 *
 * MUST tolerate a trailing vendor suffix: Homebrew/macOS prints `pg_dump (PostgreSQL) 17.2`, but
 * Debian/PGDG (what the deployed worker image uses) prints
 * `pg_dump (PostgreSQL) 17.10 (Debian 17.10-1.pgdg120+1)`. Anchoring the match to end-of-string
 * therefore breaks in production while passing on a dev Mac. Anchor on the `(PostgreSQL)` marker
 * instead, falling back to the first dotted version token for non-standard builds.
 */
export function parsePgDumpMajor(raw: string): number | null {
  const match = raw.match(/\(PostgreSQL\)\s+(\d+)/) ?? raw.match(/(\d+)(?:\.\d+)+/);
  return match ? Number(match[1]) : null;
}

/** 本地 pg_restore 主版本(拿不到 → null,由调用方决定 fail-open 还是 fail-closed)。 */
export async function localPgRestoreMajor(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(resolvePgRestoreBin(), ["--version"]);
    return parsePgDumpMajor(stdout.trim());
  } catch {
    return null;
  }
}

/**
 * pg_restore 17 起每次恢复都先发 `SET transaction_timeout = 0`,这个参数 PostgreSQL 17
 * 才有,恢复进 16 及更老的服务端第一句就报 unrecognized configuration parameter。
 * 上游定性为设计如此(pgsql-bugs 2024-10),不会修,只能绕开。
 */
export function restoreToolBreaksOnTarget(toolMajor: number, targetMajor: number): boolean {
  return toolMajor >= 17 && targetMajor < 17;
}

/**
 * 恢复前的工具/目标版本闸:返回拒绝理由,可放行时返回 null。dry-run 与正式恢复共用,
 * 保证两条路径的判定和给用户的出路一字不差。出路有两条:目标升到 17+;或当归档
 * 本身只需要 ≤16 的 pg_restore(旧版 pg_dump 写的)时,换一个与目标同版本的旧客户端。
 */
export function restoreToolTargetBlocker(
  toolMajor: number,
  targetMajor: number,
  requiredMajor: number
): string | null {
  if (!restoreToolBreaksOnTarget(toolMajor, targetMajor)) return null;
  // 退路只给带安全修复的旧客户端:目标是 14–16 时用同主版本的修复版;目标是 13 及更早(这些客户端没有修复)时,
  // 用读得了这份归档的修复版 16(PostgreSQL 11 目标的恢复测试就是用 16.16 跑的)
  const fallbackMajor = targetMajor >= 14 ? targetMajor : 16;
  const patchedMinor = PATCHED_CLIENT_MINIMUMS[fallbackMajor];
  const olderClient =
    requiredMajor <= fallbackMajor && patchedMinor !== undefined
      ? ` or point BACKUPDRILL_PG_RESTORE at a pg_restore ${fallbackMajor}.${patchedMinor} or newer in that series (this archive only needs v${requiredMajor})`
      : "";
  return (
    `local pg_restore is v${toolMajor}, which sends SET transaction_timeout — a setting PostgreSQL ` +
    `${targetMajor} does not have, so the restore would fail on its first statement. ` +
    `Create the target on PostgreSQL 17 or newer${olderClient}.`
  );
}

/**
 * 演练沙箱的主版本:源库与本机 pg_restore 取大者。pg_dump/pg_restore 的输出只保证能进
 * 与工具同版本或更新的服务端(官方文档原话:不保证能载入更老的主版本)——除了
 * restoreToolBreaksOnTarget 这条已知的,还有新版 pg_dump 生成旧服务端不认识的语法
 * (交叉审查实测:pg_dump 18 导 PG17 的继承表)。往更新的主版本恢复是官方支持的方向,
 * 反过来要求用户装与源库同版本的旧工具行不通(旧 pg_restore 读不了新 pg_dump 的归档)。
 * 拿不到工具版本时退回源版本。
 */
export function sandboxMajorFor(sourceMajor: number, toolMajor: number | null): number {
  return toolMajor === null ? sourceMajor : Math.max(sourceMajor, toolMajor);
}

/**
 * 每次启动 pg_restore / psql 去读归档之前都过这一道:读到版本且没有安全修复,或者读不到版本,都不启动。
 * 放在最底层(pgRestoreOutput、spawnPgRestore、psql 执行恢复脚本……),入口处的检查漏了某条路径时也挡得住。
 * 只起一次 `--version`,不打开归档;不缓存(BACKUPDRILL_PG_RESTORE 换了二进制要重新查)
 */
export async function guardArchiveTool(tool: "pg_restore" | "psql", bin: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const version = await localToolVersion(bin, env);
  if (!version) {
    throw new Error(
      `BackupDrill couldn't read the version from \`${bin} --version\`. Set ${tool === "psql" ? "BACKUPDRILL_PSQL" : "BACKUPDRILL_PG_RESTORE"} ` +
        `to a ${tool} that meets the PostgreSQL client version requirements, then try again`
    );
  }
  const problem = unpatchedClientProblem(tool, version);
  if (problem) throw new Error(problem);
}
