import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, readdir, lstat } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { BackupConfig } from "./config.js";
import { parseManifest } from "./manifest.js";
import type { Manifest } from "./manifest.js";
import { s3SnapshotStore, s3StorageSource, type SnapshotStore, type StorageObjectSource } from "./snapshot-store.js";
import {
  afterCommit,
  deferredForeignKeysOf,
  restoreDatabaseArtifact,
  userObjectCountSql,
  installExtensions,
  projectRefOf,
  refFromStorageEndpoint,
  assertNoHostOverride,
  normalizeHost,
  libpqChildEnv,
} from "./restore-engine.js";
import { checkExternalReferences, describe, type ExternalReferenceCheck } from "./external-refs.js";
import type { SnapshotReader } from "./snapshot-store.js";
import { verifyRestored, type DrillCheck } from "./drill.js";
import {
  restoreStorage,
  planStorageRestore,
  type StorageRestoreSummary,
  type StorageRestoreTarget,
} from "./storage-restore.js";
import { connectPg } from "./supabase-ca.js";
import { connectCancellable } from "./auth-backup.js";
import { orphanedForeignKeysCheck, type OrphanedForeignKey } from "./orphaned-foreign-keys.js";
import { grantsCheck } from "./grants.js";
import {
  checkStorageTargetForLaterUpload,
  restoreStoragePolicies,
  storagePoliciesCheck,
  storagePoliciesMissingNote,
  type StoragePolicyRestore,
} from "./storage-policies.js";
import { localPgRestoreMajor, pgRestoreProblem, restoreToolTargetBlocker } from "./pgbin.js";
import { missingRoles, missingRolesForArchive, missingRolesMessage, rolesUsedInArchive } from "./policy-roles.js";
import { describeTarget, restoreRecordKey, type RestorePhase, type RestoreRecord, type RestoreRecordStore } from "./restore-record.js";
import { primaryAuthRestoreError,
  AUTH_TABLE_KEYS,
  authRestoreFailureMessage,
  authRestoreNotes,
  targetIdentity,
  transactionOutcome,
  authRestorePreflight,
  largeObjectEntries,
  psqlProblem,
  readAuthArchive,
  restoreWithAuth,
  type AuthArchive,
} from "./auth-restore.js";
import { parsePgDumpMajor } from "./backup.js";
import { log } from "./log.js";
import { schemaNamesText } from "./schema-patterns.js";
import { finishIncrementalPoint, isIncrementalManifestText, restoreIncrementalPoint } from "./incr/restore-point.js";

/** 归档可读性要求:pg_restore 必须 ≥ max(写入工具版本, 源服务端版本)——格式跟随写入工具。 */
export function requiredRestoreToolMajor(manifest: Manifest): number {
  return Math.max(
    parsePgDumpMajor(manifest.database.pgDumpVersion) ?? 0,
    parseInt(manifest.database.serverVersion, 10) || 0
  );
}

export interface RestoreResult {
  snapshot: string;
  /** dry-run:只做只读预检,未发生任何写入 */
  dryRun?: boolean;
  restoredToDatabase: boolean;
  /** 表级验证结果(与演练同一套 verifyRestored);未恢复数据库时不存在 */
  databaseChecks?: DrillCheck[];
  /**
   * 验证总裁决(= databaseChecks 全 pass)。库级调用方(worker)必须看它,
   * 不能只看 restoredToDatabase——"恢复完成"与"恢复通过验证"是两个事实。
   */
  databaseVerified?: boolean;
  /** 因快照自带孤儿行而以 NOT VALID 建成的外键(数据照样全部恢复);没有时不出现 */
  orphanedForeignKeys?: OrphanedForeignKey[];
  /** Storage 回传摘要(提供了目标 Storage 凭据时);本地下载模式不存在 */
  storageSummary?: StorageRestoreSummary;
  storageFilesWritten: number;
  storageDir?: string;
  /**
   * 快照里有 Auth 用户时才有(2.10.0 起):这次恢复有没有把它们写进目标,写了多少,恢复后要注意什么。
   * 不含 Auth 的快照没有这一项,输出和以前一样
   */
  auth?: RestoreAuthResult;
  /**
   * 2.16.0 起,快照记了 Storage 访问规则时:
   *  - 这次连同文件一起恢复进目标:有没有在目标上照原样建好;
   *  - 只恢复数据库(2.16.2 起,含托管恢复)、快照里有文件或桶要以后传:不建规则,只读地查目标。
   *    目标没问题就没有这一项;传进去的文件会被人读到(没开行级安全、已有别的规则)或查不成时,
   *    给 restored:false + targetMismatch:true + reason,调用方要据此先别让人传文件。
   * 没记规则的快照没有这一项。
   * 不算数据库检查,不进 databaseChecks、不改变 databaseVerified(数据是全的,只是文件对 API 角色一律拒绝);
   * restored 为 false 时 CLI 以 1 退出
   */
  storagePolicies?: StoragePolicyRestore;
}

/**
 * 数据库恢复完之后建 Storage 访问规则,结果写进 result.storagePolicies(见 storage-policies.ts)。
 * 快照没记成(skipped,或以后版本的状态)和旧快照一样:不建,只提醒人手重建
 */
async function recreateStoragePolicies(targetUrl: string, manifest: Manifest, result: RestoreResult): Promise<void> {
  const section = manifest.storagePolicies;
  if (section === undefined) return;
  if (section.status !== "included") {
    log.warn(storagePoliciesMissingNote(section) ?? "This snapshot has no usable copy of the Storage access rules; recreate them by hand.");
    return;
  }
  log.step("Recreating Storage access rules…");
  result.storagePolicies = await restoreStoragePolicies(targetUrl, section);
  const check = storagePoliciesCheck(result.storagePolicies, "restore");
  (check.pass ? log.ok : log.warn)(`${check.name}: ${check.detail}`);
}

/** 快照里有没有要传进目标的 Storage 东西(文件,或要建的桶)。Storage 一节在、但空的,不算 */
function hasStorageToRestore(manifest: Manifest): boolean {
  return !!manifest.storage && (manifest.storage.files.length > 0 || (manifest.storage.buckets?.length ?? 0) > 0);
}

/**
 * 数据库恢复完之后的 Storage 访问规则:这次连同文件一起传进目标(uploadsFiles)才建。
 * 只恢复数据库时(托管恢复、--database 不带目标 Storage)不建,免得放开目标里本来关着的文件;
 * 文件以后还要单独传的,只读地看一眼目标,规则不安全时写进结果,让调用方先别传
 */
async function settleStoragePoliciesAfterDatabase(
  targetUrl: string,
  manifest: Manifest,
  result: RestoreResult,
  uploadsFiles: boolean
): Promise<void> {
  if (uploadsFiles) return recreateStoragePolicies(targetUrl, manifest, result);
  const section = manifest.storagePolicies;
  if (section?.status !== "included" || !hasStorageToRestore(manifest)) return;
  log.step(
    "Storage access rules weren't recreated: this run doesn't upload the Storage files into the target, so the target's " +
      "own rules are left as they are. RECOVERY.md has the SQL to add them."
  );
  const unsafe = await checkStorageTargetForLaterUpload(targetUrl, section);
  if (!unsafe) return;
  result.storagePolicies = unsafe;
  log.warn(`Don't upload the Storage files into this target yet: ${unsafe.reason}.`);
}

export interface RestoreAuthResult {
  /** true:Auth 用户、identities 和数据库在同一个事务里写进了目标 */
  restored: boolean;
  /** 没写的原因(--skip-auth、读不到 auth.dump) */
  reason?: string;
  users?: number;
  identities?: number;
  /** 补建了的触发器 */
  triggers?: string[];
  /** 恢复后登录会受影响的用户、要手工加回的授权 */
  notes?: string[];
  /** 没有自动补建、要手工处理的触发器和策略 */
  manual?: string[];
}

/** 恢复后不管快照里有什么都要手工做的事(Auth 配置不在数据库里) */
const AUTH_AFTER_RESTORE =
  "Everyone signs in again: sessions aren't in the snapshot. Reconfigure Auth in the Supabase dashboard before " +
  "switching your app over: sign-in providers (OAuth client IDs and secrets), SMTP, redirect URLs, the site URL and SSO.";

/**
 * restore 无源库配置时的占位连接串(纯 flag 驱动、没有 backupdrill.config.json 的场景)。
 * 同源阻断门对它不生效——没有可比对的源;有真实源配置时阻断门照常工作。
 */
export const NO_SOURCE_DATABASE = "postgresql://unused";

// projectRefOf 上移到引擎层(备份端写 manifest.sourceProjectRef 也要用);此处转出口
export { projectRefOf } from "./restore-engine.js";

/**
 * 两个连接串是否指向同一数据库租户(纯函数,可测)。
 * Supabase 双方以项目 ref 为准(直连/pooler 形态互认);其余退回 host+user 比对
 * ——只比 host 不够:pooler 主机是区域级共享的,租户身份在用户名里。
 * 任一解析失败 → false(pg 侧会给出自己的连接错误,这里不误伤)。
 */
export function sameDatabaseTarget(a: string, b: string): boolean {
  const refA = projectRefOf(a);
  const refB = projectRefOf(b);
  if (refA !== null && refB !== null) return refA === refB;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (!ua.hostname || !ub.hostname) return false;
    // 用户名按驱动语义(解码后)比较,与 projectRefOf 同一口径
    return (
      normalizeHost(ua.hostname) === normalizeHost(ub.hostname) &&
      decodeURIComponent(ua.username) === decodeURIComponent(ub.username)
    );
  } catch {
    return false;
  }
}

/**
 * 从目标 Project URL(https://<ref>.supabase.co)提取 ref。 */
export function refFromSupabaseUrl(supabaseUrl: string): string | null {
  try {
    const match = normalizeHost(new URL(supabaseUrl).hostname).match(/^([a-z0-9]{16,})\.supabase\.co$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * 目标 Storage URL 的严格校验:必须是 https 且恰为 <ref>.supabase.co 源(无路径/查询)。
 * service-role key 会作为请求头发往这个地址——校验必须发生在**第一次 fetch 之前**,
 * 否则任意主机(或明文 http)都能收到 key(评审第 8 轮)。返回规范化 origin。
 */
export function validateStorageTargetOrigin(supabaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(supabaseUrl);
  } catch {
    throw new Error(`--target-supabase-url is not a valid URL: ${supabaseUrl}`);
  }
  const ref = normalizeHost(url.hostname).match(/^([a-z0-9]{16,})\.supabase\.co$/);
  if (url.protocol !== "https:" || !ref || (url.pathname !== "/" && url.pathname !== "") || url.search) {
    throw new Error(
      `--target-supabase-url must be exactly https://<project-ref>.supabase.co — got "${supabaseUrl}". ` +
        `The service-role key is only ever sent to a verified Supabase project origin.`
    );
  }
  return url.origin;
}

// assertNoHostOverride 上移到引擎层(备份侧的源身份自记也要用);此处转出口
export { assertNoHostOverride } from "./restore-engine.js";

/**
 * 备份配置能导出的全部源项目 ref:数据库连接串 + Storage 读取端点
 * (https://<ref>.storage.supabase.co/...)。storage-only 恢复没有目标库连接串,
 * 同源阻断必须同样覆盖"目标 Storage = 源项目"的组合(评审第 8 轮)。
 */
export function sourceProjectRefs(config: BackupConfig, manifest?: Manifest): Set<string> {
  const refs = new Set<string>();
  if (config.databaseUrl !== NO_SOURCE_DATABASE) {
    const ref = projectRefOf(config.databaseUrl);
    if (ref) refs.add(ref);
  }
  const endpoint = config.supabaseStorage?.endpoint;
  if (endpoint) {
    const ref = refFromStorageEndpoint(endpoint);
    if (ref) refs.add(ref);
  }
  // manifest 自记的源 ref(评审第 9 轮):纯 flag 恢复没有 config 可比对,
  // 快照自己就是最后一道源身份来源
  if (manifest?.sourceProjectRef) refs.add(manifest.sourceProjectRef);
  return refs;
}

/**
 * 请求与快照内容必须相交(评审第 15 轮,纯函数可测):什么都不会做的调用
 * 不得走到"Restore complete"——自动化会把 no-op 记成一次成功恢复。
 */
export function assertRequestApplies(
  manifest: Manifest,
  wantsDatabase: boolean,
  wantsStorageUpload: boolean
): void {
  if (wantsStorageUpload && manifest.storage === null) {
    throw new Error(
      "this snapshot is database-only — there is no Storage to upload. Drop --target-supabase-url " +
        "(and pass --database if the database restore is what you want)."
    );
  }
  if (!wantsDatabase && !wantsStorageUpload && manifest.storage === null) {
    throw new Error(
      "nothing to do: no database restore was requested (--database) and this snapshot has no " +
        "Storage files to download."
    );
  }
  // 部分复制、一个文件也没复制进来的快照:本地下载无事可做;上传到目标时,没记下 bucket 设置也无事可做
  // (没文件也能建 bucket)。不能把空操作报成一次成功恢复。Storage 本来就是空的完整快照不在此列
  const nothingCopied = Boolean(manifest.storage?.partial) && manifest.storage!.files.length === 0;
  if (!wantsDatabase && !wantsStorageUpload && nothingCopied) {
    throw new Error(
      "nothing to do: no database restore was requested (--database) and none of this snapshot's " +
        "Storage files were copied when it was taken."
    );
  }
  if (!wantsDatabase && wantsStorageUpload && nothingCopied && !manifest.storage!.buckets?.length) {
    throw new Error(
      "nothing to do: this snapshot has no Storage files or bucket settings to restore. " +
        "To restore its database, add --database."
    );
  }
}

/**
 * 正式执行的确认门(PRD §5.3.3):用户必须键入目标 project ref(或非 Supabase 目标的
 * 主机名)与实际连接目标一致。误把生产源当目标是恢复流程里代价最不对称的失误,
 * 这道门要求人把目标身份亲手打一遍。
 */
export function assertConfirmedTarget(
  confirmTarget: string | undefined,
  targetDatabaseUrl?: string,
  targetSupabaseUrl?: string
): void {
  const dbRef = targetDatabaseUrl ? projectRefOf(targetDatabaseUrl) : null;
  const apiRef = targetSupabaseUrl ? refFromSupabaseUrl(targetSupabaseUrl) : null;
  // 两个入口都给了且指向不同项目 → 直接硬错,和确认无关
  if (dbRef && apiRef && dbRef !== apiRef) {
    throw new Error(
      `the target database URL points at project "${dbRef}" but --target-supabase-url at "${apiRef}" — ` +
        `these are different projects; fix one of them.`
    );
  }
  // 外部(非 Supabase)库目标 + Supabase Storage 目标:一个确认值盖不住两个不相干
  // 的目标(评审第 12 轮)——这种混搭直接拒绝,分两次跑各自确认
  if (targetDatabaseUrl && !dbRef && apiRef) {
    throw new Error(
      "the database target is not a Supabase project while the Storage target is — one confirmation " +
        "cannot cover two unrelated targets. Run the database restore and the Storage restore separately."
    );
  }
  let expected = dbRef ?? apiRef;
  if (!expected && targetDatabaseUrl) {
    try {
      expected = new URL(targetDatabaseUrl).hostname || null;
    } catch {
      expected = null;
    }
  }
  if (!expected) {
    throw new Error(
      "cannot derive the target's identity from the given URLs — refusing to write without a confirmable target."
    );
  }
  if (confirmTarget !== expected) {
    throw new Error(
      `restore writes to target "${expected}" — confirm by re-running with --confirm-target ${expected} ` +
        `(use --dry-run first to preview all checks without writing).`
    );
  }
}

/**
 * 空目标门的拒绝文案。"只重试 Storage"那句只对同时恢复 Storage 的运行有意义:库已写完、
 * Storage 中途断了,重跑时才会在这道门上被拦。纯数据库恢复(托管恢复只做数据库)带上它,
 * 用户会以为自己漏了一步,其实只需要换一个空项目。
 */
export function nonEmptyTargetMessage(
  schemas: string[],
  objectCount: number,
  alsoRestoringStorage: boolean
): string {
  const message =
    `target schema(s) ${schemaNamesText(schemas)} contain ${objectCount} existing object(s) — ` +
    `restore only writes into an empty target. Create a fresh Supabase project ` +
    `(or empty these schemas) and retry.`;
  if (!alsoRestoringStorage) return message;
  return (
    `${message} If a previous run already restored the database and only Storage was ` +
    `interrupted, re-run WITHOUT the database target to retry Storage alone.`
  );
}

/**
 * 空目标门(PRD §5.3.3 / 决策 D5):目标 schema 里存在任何用户对象即拒绝写入。
 * "空"的定义来自 R0 spike:不是"schema 不存在"(Supabase 恒有 public),而是
 * schema 内零用户对象——关系、函数/过程、独立类型(enum/domain/range/composite)
 * 全部计入:只查关系时,"目标里只有函数"会放行,然后在 pre-data 中途撞冲突,
 * 留下半截目标(评审第 7 轮)。
 * 扩展自带的对象不算(pg_depend deptype 'e'):转储不带扩展成员的定义,和恢复内容撞不上;
 * 算进去的话,用户照我们的提示在控制台把扩展开进 public,或者上一次失败的恢复已经装好了扩展,
 * 都会被这道门挡住(2.7.0)。扩展的**配置表和配置序列**(pg_extension.extconfig)除外:pg_dump 会把
 * 它们的数据带上,恢复会往里插重复行,序列的 setval 还不随事务回滚(交叉审查复现),照旧算已有对象。
 */
async function assertEmptyTarget(
  targetUrl: string,
  schemas: string[],
  alsoRestoringStorage: boolean
): Promise<void> {
  const objectCount = await userObjectCount(targetUrl, schemas);
  if (objectCount > 0) {
    throw new Error(nonEmptyTargetMessage(schemas, objectCount, alsoRestoringStorage));
  }
}

/** 空目标门数的那些对象(见 assertEmptyTarget)有多少个。 */
async function userObjectCount(targetUrl: string, schemas: string[]): Promise<number> {
  const client = await connectPg(targetUrl);
  try {
    const res = await client.query<{ n: string }>(
      `select ${userObjectCountSql("$1::text[]")} as n`,
      [schemas]
    );
    return Number(res.rows[0].n);
  } finally {
    await client.end();
  }
}

/**
 * 恢复失败之后目标是什么状态,给报错接的那句话。单事务失败通常就是回滚了,但"通常"不够:
 * COMMIT 发出去、回复在路上丢了,服务端已经提交,pg_restore 照样报错(交叉审查第二轮复现)。
 * 所以不凭推断说"已回滚",而是回头数一遍目标:空的才这么说。
 */
async function targetStateAfterFailure(targetUrl: string, schemas: string[]): Promise<string> {
  let objectCount: number;
  try {
    objectCount = await userObjectCount(targetUrl, schemas);
  } catch (error) {
    return (
      ` The restore runs in one transaction, so a failed run normally leaves nothing behind, but checking ` +
      `the target afterwards failed (${(error as Error).message}). Check it before running restore again.`
    );
  }
  if (objectCount === 0) {
    return (
      " It ran in one transaction and was rolled back, so nothing from the snapshot is on the target and " +
      "you can run restore again on the same project once the cause is fixed."
    );
  }
  return (
    ` The restore runs in one transaction, yet schema(s) ${schemaNamesText(schemas)} now hold ${objectCount} ` +
    `object(s), so it may have committed before pg_restore lost its connection. Check the target before ` +
    `doing anything else; restore won't write into it again while those objects are there.`
  );
}

/** README 里讲怎么先把 Auth 用户搬过去的那一节;报错和 dry-run 都指向它。 */
const AUTH_USERS_GUIDE = "https://github.com/backupdrill/cli#tables-that-reference-authusers";

function referencesHint(schemas: string[]): string {
  return (
    `This backup only holds schema(s) ${schemaNamesText(schemas)}, so those rows have to be on the target before ` +
    `the restore. Copy them over first (Supabase Auth users: ${AUTH_USERS_GUIDE}), then run restore again.`
  );
}

/**
 * 外键检查结果打印成预检行;返回 blocker 句子(空 = 不拦)。dry-run 和正式执行共用同一份判定;
 * 正式执行时问题不在这里打印,由调用方带着提示一起抛出,免得同一句话出现两遍。
 */
function logExternalReferences(check: ExternalReferenceCheck, schemas: string[], printProblems: boolean): string[] {
  for (const note of check.unchecked) {
    log.warn(`references outside the backup: ${note} — not checked; a failed restore is rolled back`);
  }
  if (check.problems.length) {
    if (printProblems) {
      for (const problem of check.problems) log.error(`references outside the backup: ${problem}`);
      log.warn(referencesHint(schemas));
    }
    return check.problems;
  }
  if (check.checked.length) {
    for (const { fk, rows } of check.checked) {
      log.ok(
        `references outside the backup: ${describe(fk)} — ${rows.toLocaleString("en-US")} row(s), ` +
          `all found on the target`
      );
    }
  } else if (!check.unchecked.length) {
    log.ok(`references outside the backup: no foreign key points outside ${schemaNamesText(schemas)}`);
  }
  return [];
}

/**
 * dry-run 只读预检(PRD §5.3.2):零写入,把正式执行会撞的墙全部提前撞一遍。
 * 逐项打印,任何 blocker 汇总后抛出(退出码非零 = "现在执行不会成功")。
 * 有目标库时会把 dump 下载到本地临时目录读一遍(2.7.0 起):归档校验和、指向备份之外的外键,
 * 这两类墙只有看了 dump 才撞得到。下载是读桶,目标库上仍然只有 select。
 */
async function dryRunPreflight(
  config: BackupConfig,
  manifest: Manifest,
  targetUrl: string | undefined,
  storageTarget: StorageRestoreTarget | null,
  alsoRestoringStorage: boolean,
  reader: SnapshotReader,
  skipAuth: boolean
): Promise<void> {
  const blockers: string[] = [];
  const db = manifest.database;
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  log.ok(
    `coverage: schemas ${schemaNamesText(db.schemas)} — ${db.tableCount} tables, ` +
      `~${db.estimatedRowTotal.toLocaleString()} rows, dump ${mb(manifest.dump.bytes)} MB`
  );
  log.ok(
    manifest.storage
      ? `storage: ${manifest.storage.fileCount} files, ${mb(manifest.storage.totalBytes)} MB` +
          (manifest.storage.buckets ? `, ${manifest.storage.buckets.length} bucket(s) with attributes` : ", bucket attributes not captured")
      : "storage: none (database-only snapshot)"
  );
  if (manifest.auth?.status === "included") {
    log.ok(
      `auth: ${manifest.auth.rows!.users.toLocaleString("en-US")} users ` +
        `(${manifest.auth.rows!.identities.toLocaleString("en-US")} identities)` +
        (skipAuth ? " — not restored (--skip-auth)" : "")
    );
  }
  if (manifest.auth?.status === "included" && !skipAuth) {
    log.warn("not covered: Auth sessions and MFA factors, Auth settings, secret values, Edge Functions, most platform settings");
  } else {
    log.warn(
      "not covered: Auth users/sessions, secret values, Edge Functions, most platform settings"
    );
  }

  // 双目标一致性(dry-run 也要查,不能绿灯放行到正式执行才拒):库与 Storage
  // 两个入口指向不同项目 = 配置错了一个
  const dbRef = targetUrl ? projectRefOf(targetUrl) : null;
  const apiRef = storageTarget ? refFromSupabaseUrl(storageTarget.supabaseUrl) : null;
  if (dbRef && apiRef && dbRef !== apiRef) {
    blockers.push(`database URL targets "${dbRef}" but Storage URL targets "${apiRef}"`);
    log.error(`target consistency: database → ${dbRef}, storage → ${apiRef} — different projects`);
  } else if (dbRef || apiRef) {
    log.ok(`target project: ${dbRef ?? apiRef}`);
  }

  if (targetUrl) {
    if (config.databaseUrl !== NO_SOURCE_DATABASE && sameDatabaseTarget(config.databaseUrl, targetUrl)) {
      blockers.push("target database is the backup SOURCE (same project)");
      log.error("target identity: SAME AS SOURCE — would be blocked");
    } else {
      log.ok("target identity: distinct from source");
    }
    try {
      await assertEmptyTarget(targetUrl, db.schemas, alsoRestoringStorage);
      log.ok(`target schemas (${schemaNamesText(db.schemas)}) are empty`);
    } catch (error) {
      blockers.push((error as Error).message);
      log.error(`empty-target check: ${(error as Error).message}`);
    }
    const requiredRoles = db.roles ?? [];
    let rolesMissing: string[] = [];
    let toolReadsArchive = false;
    const client = await connectPg(targetUrl);
    try {
      // SHOW 的结果列名是 server_version;用 current_setting 显式起别名,
      // 否则取错列得 NaN,而 NaN < x 恒 false = 版本降级永远查不出来
      const version = await client.query<{ v: string }>(
        "select current_setting('server_version') as v"
      );
      const targetMajor = parseInt(version.rows[0].v, 10);
      const sourceMajor = parseInt(db.serverVersion, 10);
      if (!Number.isFinite(targetMajor)) {
        blockers.push(`cannot determine target PostgreSQL version (got "${version.rows[0].v}")`);
        log.error("postgres version: undeterminable — refusing to guess");
      } else if (targetMajor < sourceMajor) {
        blockers.push(`target PostgreSQL ${targetMajor} < source ${sourceMajor}`);
        log.error(`postgres version: target ${targetMajor} < source ${sourceMajor} — would fail`);
      } else {
        log.ok(`postgres version: target ${targetMajor} ≥ source ${sourceMajor}`);
      }
      const toolMajor = await localPgRestoreMajor();
      const requiredMajor = requiredRestoreToolMajor(manifest);
      if (toolMajor === null) {
        blockers.push("local pg_restore missing or version unparseable");
        log.error("pg_restore tool: not found / version unparseable — set BACKUPDRILL_PG_RESTORE");
      } else if (toolMajor < requiredMajor) {
        blockers.push(`local pg_restore v${toolMajor} < archive requirement v${requiredMajor}`);
        log.error(`pg_restore tool: local v${toolMajor} cannot read a v${requiredMajor} archive`);
      } else {
        toolReadsArchive = true;
        log.ok(`pg_restore tool: local v${toolMajor} ≥ archive requirement v${requiredMajor}`);
      }
      // 没有 2026-11 安全修复的 pg_restore 打开被篡改的归档会在本机执行代码:和正式恢复同一条闸,
      // 而且 dry-run 也就此不再用它读归档(下面的归档检查都看 toolReadsArchive)。版本读不到的情况上面已经记过
      const unpatched = toolMajor === null ? null : await pgRestoreProblem(libpqChildEnv());
      if (unpatched) {
        toolReadsArchive = false;
        blockers.push(unpatched);
        log.error(`pg_restore tool: ${unpatched}`);
      }
      const toolTargetBlocker =
        toolMajor !== null && Number.isFinite(targetMajor)
          ? restoreToolTargetBlocker(toolMajor, targetMajor, requiredMajor)
          : null;
      if (toolTargetBlocker) {
        blockers.push(`local pg_restore v${toolMajor} cannot restore into PostgreSQL ${targetMajor}`);
        log.error(`pg_restore tool: ${toolTargetBlocker}`);
      }
      const extensions = db.extensions ?? [];
      if (extensions.length) {
        const available = await client.query<{ name: string }>(
          `select name from pg_available_extensions where name = any($1::text[])`,
          [extensions.map((e) => e.name)]
        );
        const availableNames = new Set(available.rows.map((r) => r.name));
        const missing = extensions.filter((e) => !availableNames.has(e.name)).map((e) => e.name);
        if (missing.length) {
          blockers.push(`extensions unavailable on target: ${missing.join(", ")}`);
          log.error(`extensions: ${missing.join(", ")} unavailable — enable in dashboard first`);
        } else {
          log.ok(`extensions: all ${extensions.length} available on target`);
        }
      }
      // 访问规则点名的自建角色:目标上要先有(见 policy-roles.ts)。缺的再拿归档核对是不是真用到(下面读归档时)
      rolesMissing = await missingRoles(client, requiredRoles);
      if (!rolesMissing.length && requiredRoles.length) {
        log.ok(`roles: all ${requiredRoles.length} role(s) named in the access rules exist on target`);
      }
    } finally {
      await client.end();
    }
    if (toolReadsArchive) {
      blockers.push(...(await inspectDumpForTarget(manifest, targetUrl, reader, skipAuth, rolesMissing)));
    } else {
      blockers.push(...rolesBlocker(rolesMissing));
      log.warn("dump not inspected (archive checksum, references outside the backup) — needs a working pg_restore");
    }
  } else {
    log.warn("no target database URL — database restore would be skipped");
  }

  if (storageTarget) {
    // 完整的 Storage 只读计划(评审第 16 轮):dry-run 不止测可达性,把桶校验、
    // 残留净度、残留哈希全部提前撞一遍
    try {
      const plan = await planStorageRestore(storageTarget, manifest);
      log.ok(
        `storage plan: ${plan.bucketsToCreate.length} bucket(s) to create, ` +
          `${plan.verifiedResidue} verified residue file(s)`
      );
      for (const warning of plan.warnings) log.warn(warning);
    } catch (error) {
      blockers.push(`storage plan: ${(error as Error).message}`);
      log.error(`storage plan: ${(error as Error).message}`);
    }
  } else if (manifest.storage) {
    log.warn("no Storage target credentials — files would be downloaded locally, not uploaded");
  }

  if (blockers.length) {
    throw new Error(
      `dry run found ${blockers.length} blocker(s):\n  - ${blockers.join("\n  - ")}`
    );
  }
  log.ok("dry run passed — nothing was written; re-run with --confirm-target to execute");
}

/**
 * 单事务恢复特有的失败:每张表连同它的索引、序列、TOAST 表在提交前都占着一个锁槽。槽数 =
 * max_locks_per_transaction × (max_connections + …),Supabase 最小规格(max_connections 60)实测
 * 900 张表能过、1200 张表报 out of shared memory(2026-10-23,PG 17)。分区多的库会撞上。
 * Supabase 只能用 CLI 调这个参数(会重启数据库),照官方文档的命令给出来。
 */
export function restoreFailureAdvice(failures: string[]): string {
  // 2026-11 安全更新(CVE-2026-6460)后:更新前的 pg_dump 导出已更新的源库,会写出
  // `SET (pg_attver=…)`;已更新的目标会忽略它,没更新的目标直接拒绝。
  // 传进来的每一项都以服务端主错误开头(firstRestoreError / 去掉阶段前缀的 psql 错误),
  // 只看开头:语句正文或 DETAIL 里出现这个词不算
  if (failures.some((failure) => /^unrecognized parameter "pg_attver"(?:\s|$)/.test(failure))) {
    return (
      ' The target rejected "SET (pg_attver=…)" from the snapshot. Older pg_dump versions can write this ' +
      "line when the source has the November 2026 PostgreSQL security fix. Update the target to the latest " +
      "minor release for its current PostgreSQL major version and retry."
    );
  }
  if (!failures.some((failure) => /max_locks_per_transaction/.test(failure))) return "";
  return (
    " The target ran out of lock slots: a single-transaction restore holds a lock on every table, index " +
    "and sequence until it commits. Raise max_locks_per_transaction on the target and retry. On Supabase " +
    "that takes the Supabase CLI and restarts the database: supabase postgres-config update " +
    "--config max_locks_per_transaction=256 --project-ref <target-ref> --experimental"
  );
}

/** dry-run 里缺角色的那一条阻断 */
function rolesBlocker(missing: string[]): string[] {
  if (!missing.length) return [];
  log.error(`roles: ${missing.length} role(s) named in the access rules missing on target`);
  return [missingRolesMessage(missing)];
}

/** dry-run 的读 dump 部分:下载到临时目录,对校验和,查指向备份之外的外键。返回 blocker。 */
async function inspectDumpForTarget(
  manifest: Manifest,
  targetUrl: string,
  reader: SnapshotReader,
  skipAuth: boolean,
  rolesMissing: string[]
): Promise<string[]> {
  // 正式恢复先装扩展再查外键;dry-run 不装,被引用的表可能要等扩展装上才有
  const installed = await installedExtensions(targetUrl);
  const pendingExtensions = (manifest.database.extensions ?? [])
    .filter((ext) => !installed.has(ext.name))
    .map((ext) => ext.name);
  const workdir = await mkdtemp(join(tmpdir(), "backupdrill-dryrun-"));
  try {
    log.step("Downloading dump to inspect it (read-only)…");
    const dumpPath = join(workdir, "dump.pgcustom");
    let sha256: string;
    try {
      ({ sha256 } = await reader.downloadDump(manifest, dumpPath));
    } catch (error) {
      log.error(`dump download: ${(error as Error).message}`);
      return [`dump download failed: ${(error as Error).message}`, ...rolesBlocker(rolesMissing)];
    }
    if (sha256 !== manifest.dump.sha256) {
      log.error(`archive integrity: sha256 ${sha256.slice(0, 12)}… does not match manifest ${manifest.dump.sha256.slice(0, 12)}…`);
      return ["archive checksum does not match the manifest", ...rolesBlocker(rolesMissing)];
    }
    log.ok(`archive integrity: sha256 matches (${sha256.slice(0, 12)}…)`);
    // 记录的角色可能多出转储之后才加的规则用到的:只为归档里确实用到的拦
    const used = rolesMissing.length ? await rolesUsedInArchive(dumpPath, workdir) : null;
    const roleBlockers = rolesBlocker(used ? rolesMissing.filter((role) => used.has(role)) : rolesMissing);
    if (rolesMissing.length && !roleBlockers.length) log.ok("roles: the ones missing on target aren't used by the rules in this dump");
    let withAuth = false;
    try {
      const plan = await planAuthRestore(manifest, reader, targetUrl, dumpPath, workdir, skipAuth);
      withAuth = !!plan.archive;
      if (withAuth) log.ok("auth: the target can take the Auth users; they'd be restored with the database in one transaction");
    } catch (error) {
      log.error(`auth: ${(error as Error).message}`);
      return [...roleBlockers, (error as Error).message];
    }
    try {
      const check = await checkExternalReferences({
        dumpPath,
        dumpedSchemas: manifest.database.schemas,
        targetUrl,
        pendingExtensions,
        restoredTables: withAuth ? AUTH_TABLES : [],
      });
      return [...roleBlockers, ...logExternalReferences(check, manifest.database.schemas, true)];
    } catch (error) {
      log.error(`references outside the backup: could not read the dump — ${(error as Error).message}`);
      return [...roleBlockers, `could not read the dump: ${(error as Error).message}`];
    }
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 和数据库在同一个事务里写进去的两张 Auth 表 */
const AUTH_TABLES = [
  { schema: "auth", name: "users" },
  { schema: "auth", name: "identities" },
];

/**
 * 决定这次恢复写不写 Auth 用户,要写就把 auth.dump 下载、校验、读好,并在目标上做完只读预检。
 * 任何一项过不了就抛错(写入之前);dry-run 和正式执行共用。快照里没有 Auth 用户时什么都不做
 */
async function planAuthRestore(
  manifest: Manifest,
  reader: SnapshotReader,
  targetUrl: string,
  dumpPath: string,
  workdir: string,
  skipAuth: boolean
): Promise<{ archive?: AuthArchive; result?: RestoreAuthResult }> {
  const auth = manifest.auth;
  if (auth?.status !== "included") return {};
  if (skipAuth) {
    log.warn("The snapshot's Auth users are not restored (--skip-auth); the database is restored the way 2.9 did.");
    return { result: { restored: false, reason: "--skip-auth" } };
  }
  if (!reader.downloadAuthDump) {
    const reason = "this snapshot location can't read the Auth archive";
    log.warn(`The snapshot's Auth users are not restored: ${reason}; the database is restored the way 2.9 did.`);
    return { result: { restored: false, reason } };
  }
  const problem = await psqlProblem();
  if (problem) {
    throw new Error(`restoring the Auth users needs psql: ${problem}. Or pass --skip-auth to restore the database without them.`);
  }
  log.step("Downloading the Auth archive…");
  const authPath = join(workdir, "auth.dump");
  const { sha256 } = await reader.downloadAuthDump(manifest, authPath);
  if (sha256 !== auth.dump!.sha256) {
    throw new Error(
      `the Auth archive's sha256 ${sha256.slice(0, 12)}… does not match the manifest's ${auth.dump!.sha256.slice(0, 12)}… — ` +
        "refusing to restore a corrupted archive"
    );
  }
  const archive = await readAuthArchive(authPath, manifest, workdir);
  const blockers = await authRestorePreflight(targetUrl, archive);
  // pg_restore 写 SQL 时在大对象前后自带 BEGIN/COMMIT,会把这个事务提前提交
  const largeObjects = await largeObjectEntries(dumpPath);
  if (largeObjects) {
    blockers.push(
      "the snapshot has large objects, which can't be restored in the same transaction as the Auth users yet; " +
        "pass --skip-auth to restore the database alone, then copy the Auth users by hand (see RECOVERY.md)"
    );
  }
  if (blockers.length) {
    throw new Error(`the Auth users can't be restored into this target:\n  - ${blockers.join("\n  - ")}`);
  }
  return { archive };
}

/** 目标上已经装了哪些扩展。 */
async function installedExtensions(targetUrl: string): Promise<Set<string>> {
  const client = await connectPg(targetUrl);
  try {
    const res = await client.query<{ extname: string }>("select extname from pg_extension");
    return new Set(res.rows.map((row) => row.extname));
  } finally {
    await client.end();
  }
}

/**
 * 把一份快照恢复出来:数据库经统一引擎还原进目标(与演练同一条 pg_restore 路径与
 * 错误分类),恢复后跑同一套表级验证;Storage 提供目标凭据时回传+对账(P0-D),
 * 否则下载到本地目录。这是 US-5 恢复向导的 CLI 形态。
 */
export async function runRestore(
  config: BackupConfig,
  opts: {
    targetDatabaseUrl?: string;
    targetSupabaseUrl?: string;
    targetServiceRoleKey?: string;
    confirmTarget?: string;
    dryRun?: boolean;
    /** 源身份不可考(v1 快照 + 无配置)时的显式风险认知——没有它一律拒绝写入 */
    acknowledgeUnverifiedSource?: boolean;
    /**
     * 跳过 Storage 阶段(既不回传也不本地下载)。用于把恢复拆成可独立重跑的两段
     * (hosted 检查点重试):DB 阶段传此=true 只恢复库;Storage 阶段单独用
     * targetSupabaseUrl 跑。不影响 CLI 默认行为。
     */
    skipStorage?: boolean;
    snapshot?: string;
    storageDir?: string;
    /** 快照从哪读;省略 = config.storage 指的 S3 兼容桶 */
    store?: SnapshotStore;
    /**
     * 不写快照里的 Auth 用户,数据库按 2.9 的方式恢复(逃生口:新路径在某个目标上出问题时照样能恢复;
     * 也用于用户已经自己把 Auth 用户复制到目标上的情况)
     */
    skipAuth?: boolean;
    /**
     * 带 Auth 的恢复把事务号、目标、进度记在这里(写 COMMIT 之前先记),供 restore --status / --finish 用。
     * CLI 传本机文件(fileRestoreRecords);托管恢复传自己的实现。不传就不记
     */
    restoreRecords?: RestoreRecordStore;
  }
): Promise<RestoreResult> {
  // 任何 I/O 之前先把源与目标的连接串过一遍覆盖/别名守卫:源串带集群别名或租户覆盖时
  // 身份判定为空,同源阻断会失效——不能只查目标(交叉审查)。备份端 runBackup 对源做同样的事。
  // 源守卫只在**有远端目标**时才需要:纯本地下载(无目标库、无目标 Storage)不写任何远端,
  // 老快照的源配置哪怕不可考也应能下载出来(交叉审查)。
  const hasRemoteTarget = Boolean(opts.targetDatabaseUrl || opts.targetSupabaseUrl);
  if (hasRemoteTarget && config.databaseUrl !== NO_SOURCE_DATABASE) assertNoHostOverride(config.databaseUrl);
  if (opts.targetDatabaseUrl) assertNoHostOverride(opts.targetDatabaseUrl);

  const store = opts.store ?? s3SnapshotStore(config);
  const reader = await store.openSnapshot(opts.snapshot);
  const snapshot = reader.name;
  const rawManifest = await reader.readManifest();
  // 增量点(manifest v3):从链的基线起回放到这个点(incr/restore-point.ts)。全量快照和基线照旧往下走,行为不变
  if (isIncrementalManifestText(rawManifest)) return restoreIncrementalSnapshot(config, reader, rawManifest, opts);
  const manifest = parseManifest(rawManifest);

  // Storage 目标构造即校验(https + 恰为 <ref>.supabase.co):service key 只发往
  // 已验证的 Supabase 项目源;目标库连接串拒绝 host 覆盖(身份判定=实际写入目标)
  // 两个字段必须成对:只给其一时静默退回"本地下载"会让库级调用方把受保护文件
  // 写进 worker 本地目录还以为回传成功了(评审第 9 轮)
  if (!!opts.targetSupabaseUrl !== !!opts.targetServiceRoleKey) {
    throw new Error(
      "targetSupabaseUrl and targetServiceRoleKey must be provided together — " +
        "refusing to silently fall back to a local download."
    );
  }
  const storageTarget: StorageRestoreTarget | null =
    opts.targetSupabaseUrl && opts.targetServiceRoleKey
      ? {
          supabaseUrl: validateStorageTargetOrigin(opts.targetSupabaseUrl),
          serviceRoleKey: opts.targetServiceRoleKey,
        }
      : null;
  // 同源阻断(统一收口):目标(库或 Storage)的 ref 命中任何源项目 ref → 拒绝。
  // 覆盖 storage-only 组合:目标 Storage = 备份读取源的项目时,upsert 会改写源。
  const sourceRefs = sourceProjectRefs(config, manifest);
  const targetRefs = [
    opts.targetDatabaseUrl ? projectRefOf(opts.targetDatabaseUrl) : null,
    opts.targetSupabaseUrl ? refFromSupabaseUrl(opts.targetSupabaseUrl) : null,
  ].filter((r): r is string => r !== null);
  for (const ref of targetRefs) {
    if (sourceRefs.has(ref)) {
      throw new Error(
        `target project "${ref}" is the backup SOURCE — restoring onto the source is blocked. ` +
          `Point the restore at a fresh Supabase project.`
      );
    }
  }
  // 源身份必须**对每类目标可比**才算已知(评审第 10/14 轮):
  //  - 库目标:有真实源连接串即可(host+user 逐一可比),或有 ref;
  //  - Storage 目标:只有 ref 能比(无关的外部 DATABASE_URL 不构成 Storage 侧身份)。
  // 不可比 + 未显式认知风险 = 拒绝,不 fail-open。
  const refIdentityKnown = sourceRefs.size > 0;
  const dbIdentityComparable = config.databaseUrl !== NO_SOURCE_DATABASE || refIdentityKnown;
  const unverifiable =
    (opts.targetDatabaseUrl && !dbIdentityComparable) || (storageTarget && !refIdentityKnown);
  if (unverifiable && !opts.acknowledgeUnverifiedSource) {
    throw new Error(
      "source identity cannot be verified for every requested target (legacy snapshot without a " +
        "comparable source record) — same-source protection would be inert. Restore with the original " +
        "backup config (-c backupdrill.config.json), or pass --acknowledge-unverified-source after " +
        "double-checking the target is NOT the original project."
    );
  }

  const result: RestoreResult = {
    snapshot,
    restoredToDatabase: false,
    storageFilesWritten: 0,
  };

  assertRequestApplies(manifest, !!opts.targetDatabaseUrl, !!storageTarget);
  // 2.12.0:这份快照里 Storage 只复制了一部分,或这次没备上 —— 恢复前说清楚,别让人以为文件齐了
  if (manifest.storage?.partial) {
    const p = manifest.storage.partial;
    log.warn(`This snapshot holds ${p.copied} of ${p.total} Storage files; the others were not copied when it was taken.`);
  } else if (manifest.storageFailure) {
    log.warn(`Storage files are not in this snapshot (copying them failed: ${manifest.storageFailure.reason}).`);
  }
  // 这次运行会不会碰 Storage(回传到目标,或下载到本地)。只有会碰时,空目标门才该
  // 提示"库已恢复、只重试 Storage";skipStorage 的纯数据库运行(托管恢复)不该看到这句。
  const alsoRestoringStorage = !!manifest.storage && !opts.skipStorage;
  // 这次会不会把 Storage 文件(或桶)传进目标项目:只有这时才建 Storage 访问规则
  const uploadsFiles = !opts.skipStorage && !!storageTarget && hasStorageToRestore(manifest);
  // 本地目录(restore --from-dir)只提供 storageSource;桶里的快照按 storageFiles 的位置读
  const storageLocation = manifest.storage && !reader.storageSource ? reader.storageFiles(manifest) : null;
  const storageSource: StorageObjectSource | null = manifest.storage
    ? (reader.storageSource?.(manifest) ?? (storageLocation ? s3StorageSource(storageLocation) : null))
    : null;
  if (alsoRestoringStorage && !storageSource) {
    throw new Error(
      "the manifest lists Storage files, but this snapshot location cannot hold them — " +
        "restore the database only (skip Storage)."
    );
  }

  // dry-run:只读预检后直接返回,零写入(PRD §5.3.2)
  if (opts.dryRun) {
    log.step(`Dry run for snapshot ${snapshot} — nothing will be written`);
    await dryRunPreflight(config, manifest, opts.targetDatabaseUrl, storageTarget, alsoRestoringStorage, reader, !!opts.skipAuth);
    result.dryRun = true;
    return result;
  }

  // 正式执行的确认门(PRD §5.3.3):任何目标写入(库或 Storage)之前
  if (opts.targetDatabaseUrl || storageTarget) {
    assertConfirmedTarget(opts.confirmTarget, opts.targetDatabaseUrl, opts.targetSupabaseUrl);
  }

  const workdir = await mkdtemp(join(tmpdir(), "backupdrill-restore-"));
  try {
    // 0. Storage 只读计划先行(评审第 16 轮):可预见的 Storage 冲突必须在数据库
    // 写入之前发现——"库好了、Storage 拒了"的半截目标是本序修掉的形态。
    // 执行阶段(下方 2a)会重新计划:库恢复耗时内目标可能变化,复验是正确成本。
    if (storageTarget && manifest.storage) {
      log.step("Planning Storage restore (read-only, before any database write)…");
      await planStorageRestore(storageTarget, manifest);
    }

    // 1. 数据库(写入前依次过安全门:同源阻断 → 空目标 → 归档校验 → 扩展预装)
    if (opts.targetDatabaseUrl) {
      const targetUrl = opts.targetDatabaseUrl;
      // 同源阻断(PRD §9.3):恢复绝不写回备份的源库。误把生产源当目标是
      // 恢复流程里代价最不对称的失误。
      if (
        config.databaseUrl !== NO_SOURCE_DATABASE &&
        sameDatabaseTarget(config.databaseUrl, targetUrl)
      ) {
        throw new Error(
          "target database resolves to the same host and user as the backup source — " +
            "restoring onto the source project is blocked. Point BACKUPDRILL_TARGET_DATABASE_URL " +
            "at a fresh Supabase project."
        );
      }

      log.step("Checking target is empty…");
      await assertEmptyTarget(targetUrl, manifest.database.schemas, alsoRestoringStorage);

      // 版本预检不只属于 dry-run:跳过 dry-run 直接执行时,目标比源旧照样会
      // 半途炸掉或部分恢复(评审第 8 轮)——写入前必须拦住
      const versionClient = await connectPg(targetUrl);
      let targetMajor: number;
      try {
        const res = await versionClient.query<{ v: string }>(
          "select current_setting('server_version') as v"
        );
        targetMajor = parseInt(res.rows[0].v, 10);
      } finally {
        await versionClient.end();
      }
      const sourceMajor = parseInt(manifest.database.serverVersion, 10);
      if (!Number.isFinite(targetMajor) || targetMajor < sourceMajor) {
        throw new Error(
          `target PostgreSQL (${Number.isFinite(targetMajor) ? targetMajor : "undeterminable"}) is older ` +
            `than the source (${sourceMajor}) — pg_restore would fail or partially restore. ` +
            `Create the target on PostgreSQL ${sourceMajor} or newer.`
        );
      }

      // 本地工具闸(评审第 10 轮):dump 归档格式跟随写入工具版本,老 pg_restore
      // 读不了新归档——不查的话会先装完扩展再在恢复中途才炸
      const toolMajor = await localPgRestoreMajor();
      const requiredMajor = requiredRestoreToolMajor(manifest);
      // 查不到版本(pg_restore 缺失/输出不可解析)= fail-closed:不能先装扩展改了目标,
      // 才发现根本没有可用的恢复工具(评审第 11 轮)
      if (toolMajor === null) {
        throw new Error(
          `cannot determine the local pg_restore version — install postgresql client ${requiredMajor}+ ` +
            `and/or point BACKUPDRILL_PG_RESTORE at it before restoring.`
        );
      }
      if (toolMajor < requiredMajor) {
        throw new Error(
          `local pg_restore is v${toolMajor} but this archive needs v${requiredMajor}+ ` +
            `(archive format follows the writing tool). Install postgresql client ${requiredMajor}+ ` +
            `and/or point BACKUPDRILL_PG_RESTORE at it.`
        );
      }
      // 工具/目标版本闸:pg_restore 17+ 恢复进 ≤16 的目标第一句就失败。在下载与装扩展
      // 之前拦下,别等恢复到一半才炸;旧 pg_restore 又读不了新归档,所以唯一出路是新目标
      const toolTargetBlocker = restoreToolTargetBlocker(toolMajor, targetMajor, requiredMajor);
      if (toolTargetBlocker) throw new Error(toolTargetBlocker);
      // 下载和打开归档之前:没有安全修复的 pg_restore 打开被篡改的归档会在本机执行代码
      const unpatched = await pgRestoreProblem(libpqChildEnv());
      if (unpatched) throw new Error(unpatched);

      log.step("Downloading dump…");
      const dumpPath = join(workdir, "dump.pgcustom");
      const { sha256 } = await reader.downloadDump(manifest, dumpPath);
      // 归档完整性是恢复的前提:哈希不符还继续,只会把"备份坏了"变成一堆误导性
      // 恢复错误(演练侧同一裁决:integrity FAIL 即短路)
      if (sha256 !== manifest.dump.sha256) {
        throw new Error(
          `archive integrity check failed: downloaded sha256 ${sha256.slice(0, 12)}… ` +
            `does not match manifest ${manifest.dump.sha256.slice(0, 12)}… — refusing to restore a corrupted dump`
        );
      }

      // 访问规则点名的自建角色:目标上没有、归档里的规则又确实用到就停,什么都还没写(不替用户建,见 policy-roles.ts)
      const requiredRoles = manifest.database.roles ?? [];
      if (requiredRoles.length) {
        const client = await connectPg(targetUrl);
        try {
          const rolesMissing = await missingRolesForArchive(client, requiredRoles, { dumpPath, workdir });
          if (rolesMissing.length) throw new Error(`${missingRolesMessage(rolesMissing)}. Nothing was written.`);
        } finally {
          await client.end();
        }
      }

      // 快照里有 Auth 用户:默认和数据库在同一个事务里写进去(auth-restore.ts)。写任何东西之前把 Auth 的
      // 只读检查全部做完,过不了就停;读端不支持 auth.dump、或显式 --skip-auth 时按 2.9 的方式只恢复数据库
      const authPlan = await planAuthRestore(manifest, reader, targetUrl, dumpPath, workdir, !!opts.skipAuth);
      if (authPlan.result) result.auth = authPlan.result;
      const authArchive = authPlan.archive;

      // 指向备份之外的外键(典型:profiles.id → auth.users),目标上缺被引用的行,恢复必然失败。
      // 和 dry-run 同一份检查,在往目标写任何东西(连扩展都还没装)之前拦下,报错直接说缺什么、去哪补。
      // 被引用的表也可能是待装的扩展建的:这种先记下,装完扩展再查一遍。
      // (先装扩展再查的话,查不过时扩展已经留在目标上,带配置表的扩展会让修好之后的重跑被空目标门拦下)
      const extensions = manifest.database.extensions ?? [];
      const installed = extensions.length ? await installedExtensions(targetUrl) : new Set<string>();
      const pendingExtensions = extensions.filter((ext) => !installed.has(ext.name)).map((ext) => ext.name);
      const checkReferences = async (
        pending: string[],
        opts: { inTransaction?: Awaited<ReturnType<typeof connectPg>>; final: boolean }
      ) => {
        log.step("Checking foreign keys that point outside the backup…");
        const references = await checkExternalReferences({
          dumpPath,
          dumpedSchemas: manifest.database.schemas,
          targetUrl,
          pendingExtensions: pending,
          inTransaction: opts.inTransaction,
          // 和数据库一起写进去的 Auth 表:指向它们的外键不再算"指向备份之外"
          restoredTables: authArchive ? AUTH_TABLES : [],
        });
        const referenceProblems = logExternalReferences(references, manifest.database.schemas, false);
        if (referenceProblems.length && opts.final) {
          throw new Error(
            `the restore would fail on foreign keys, so nothing from the snapshot was written:\n  - ` +
              `${referenceProblems.join("\n  - ")}\n${referencesHint(manifest.database.schemas)}`
          );
        }
        return references;
      };
      // 还有扩展没装时,第一遍查出的问题(缺行、缺列、缺唯一索引)先不下结论:扩展装上可能补上它们
      // (交叉审查复现过往已有表里写种子数据、建唯一索引的扩展)。交给下面"装扩展 + 复查"的事务去定,
      // 复查不过照样拦、连扩展一起回滚。
      // dry-run 装不了扩展,这些照旧报成 blocker:新建的 Supabase 项目通常还没装源库用过的扩展,
      // 要是 dry-run 也先不下结论,最常见的"auth.users 是空的"就只剩一条警告了。代价是那种往别人的表里
      // 补数据的扩展,dry-run 会比正式恢复更严
      const firstCheck = await checkReferences(pendingExtensions, { final: pendingExtensions.length === 0 });

      // 扩展预装:沙箱装不上只能记录(环境局限),真实目标装不上必须阻断——
      // 用户在 dashboard 一键可开,恢复残缺副本则要人工收拾(引擎头注的裁决分工)。
      // 有外键要等扩展装上才查得了时,装扩展和复查放在同一个事务里,复查过了才提交:复查不过就连扩展
      // 一起回滚,目标原样不动(否则带配置表的扩展留下来,修好之后的重跑会被空目标门拦下,交叉审查复现)。
      // 正式恢复(pg_restore)失败时装上的扩展留着:下一次运行照样要它们,空目标门也不数扩展自带的对象
      // (配置表除外)。曾经在失败后删掉"本次新装的"扩展,交叉审查复现了它会误删别的连接同时装上的扩展。
      const unavailableMessage = (unavailable: string[]) =>
        `target cannot install extension(s): ${unavailable.join(", ")} — enable them in ` +
        `the Supabase dashboard (Database → Extensions) and retry.`;
      if (extensions.length && authArchive) {
        // 带 Auth 的恢复把扩展装在恢复事务里(失败时一起回滚,重跑时目标是干净的)。这里先在一个最后回滚掉的
        // 事务里试装一遍:装不上的、要等扩展装上才查得了的外键,在写任何东西之前拦下,目标原样不动
        log.step(`Checking ${extensions.length} extension(s) can be installed on target…`);
        const client = await connectPg(targetUrl);
        try {
          await client.query("begin");
          const unavailable = await installExtensions(targetUrl, extensions, client);
          if (unavailable.length) throw new Error(unavailableMessage(unavailable));
          if (firstCheck.waitingForExtensions || firstCheck.problems.length) {
            await checkReferences([], { inTransaction: client, final: true });
          }
        } finally {
          await client.query("rollback").catch(() => {});
          await client.end();
        }
      } else if (extensions.length) {
        log.step(`Installing ${extensions.length} extension(s) on target…`);
        if (firstCheck.waitingForExtensions || firstCheck.problems.length) {
          const client = await connectPg(targetUrl);
          try {
            await client.query("begin");
            const unavailable = await installExtensions(targetUrl, extensions, client);
            if (unavailable.length) throw new Error(unavailableMessage(unavailable));
            await checkReferences([], { inTransaction: client, final: true });
            await client.query("commit");
          } catch (error) {
            await client.query("rollback").catch(() => {});
            throw error;
          } finally {
            await client.end();
          }
        } else {
          const unavailable = await installExtensions(targetUrl, extensions);
          if (unavailable.length) throw new Error(unavailableMessage(unavailable));
        }
      }

      const grantsToRestore = { schemas: manifest.database.schemas, recorded: manifest.database.grants };
      let engine: Awaited<ReturnType<typeof restoreDatabaseArtifact>>;
      let markRecordDone: (() => Promise<void>) | undefined;
      if (authArchive) {
        log.step("Restoring the Auth users and the database into target in one transaction…");
        const records = opts.restoreRecords;
        const recordKey = restoreRecordKey(targetUrl);
        let record: RestoreRecord | null = null;
        // 提交之后再记进度:记不下只提醒,不能让已经提交的恢复因此报失败
        const advance = async (phase: RestorePhase) => {
          if (!records || !record) return;
          record = { ...record, phase, updatedAt: new Date().toISOString() };
          await records.save(recordKey, record).catch((error) => {
            log.warn(`couldn't update the restore record (${(error as Error).message}); restore --status may be out of date`);
          });
        };
        const run = await restoreWithAuth({
          dumpPath,
          archive: authArchive,
          connString: targetUrl,
          auth: manifest.auth!,
          schemas: manifest.database.schemas,
          grants: grantsToRestore,
          listDir: workdir,
          extensions,
          // 写 COMMIT 之前先记下来;记不下就不提交(抛错 → 回滚)
          onTransactionId: async (xid, identity) => {
            if (!records) return;
            const now = new Date().toISOString();
            record = {
              version: 1,
              snapshot,
              projectName: manifest.projectName,
              dumpSha256: manifest.dump.sha256,
              manifestSha256: createHash("sha256").update(rawManifest).digest("hex"),
              target: describeTarget(targetUrl),
              identity,
              xid,
              ...(uploadsFiles ? { restoresStorage: true } : {}),
              phase: "transaction",
              startedAt: now,
              updatedAt: now,
            };
            await records.save(recordKey, record);
          },
          onOutcome: (transaction) =>
            transaction === "committed" ? advance("committed") : transaction === "rolled_back" ? advance("rolled_back") : undefined,
          onGrantsApplied: () => advance("grants"),
        });
        // 记"做完了"要等访问规则也建过之后(见下):中途断了,restore --finish 还能接着把规则建上
        if (run.transaction === "committed" && run.afterCommit!.pass.failures.length === 0) markRecordDone = () => advance("done");
        if (run.transaction !== "committed") {
          // 结果由事务本身说了算(没写 COMMIT,或 pg_xact_status 的回答),不再数 schema 里的对象去推断
          throw new Error(authRestoreFailureMessage(run) + restoreFailureAdvice(run.failure ? [primaryAuthRestoreError(run.failure)] : []));
        }
        const committed = run.transaction === "committed";
        const pass = committed ? run.afterCommit!.pass : { expectedSkips: 0, failures: [run.failure!] };
        engine = {
          preData: pass,
          postData: { expectedSkips: 0, failures: [] },
          ok: committed && pass.failures.length === 0,
          orphanedForeignKeys: run.afterCommit?.orphaned,
          grants: run.afterCommit?.grants,
          // 和老路径一样,committed 只在提交之后的步骤出错时带上
          ...(pass.failures.length ? { committed: true } : {}),
        };
        if (committed) {
          const { notes, manual } = authRestoreNotes(manifest.auth!, manifest.database.schemas);
          result.auth = {
            restored: true,
            users: manifest.auth!.rows!.users,
            identities: manifest.auth!.rows!.identities,
            triggers: run.triggers,
            notes,
            manual,
          };
        }
      } else {
        log.step("Restoring database into target…");
        engine = await restoreDatabaseArtifact({
          dumpPath,
          connString: targetUrl,
          target: "supabase",
          grants: grantsToRestore,
        });
      }
      if (!engine.ok) {
        const failures = [...engine.preData.failures, ...engine.postData.failures];
        throw new Error(
          `database restore failed: ${failures.join(" | ")}.` +
            (engine.committed
              ? " The tables and data were already committed to the target, but the step after that failed" +
                (engine.grants
                  ? ": some or all of the foreign keys between the tables may be missing."
                  : ": the grants for anon, authenticated and service_role weren't set, and the foreign keys " +
                    "between the tables that are added after them may be missing too.") +
                " Check the target before doing anything else; restore won't write into it again while those " +
                "objects are there."
              : await targetStateAfterFailure(targetUrl, manifest.database.schemas)) +
            restoreFailureAdvice(failures)
        );
      }
      result.restoredToDatabase = true;
      const orphaned = engine.orphanedForeignKeys ?? [];

      // 与演练同一套表级验证:两条路径对同一快照必须同一结论(PRD §5.2 验收)
      log.step("Verifying restored tables…");
      const verified = await verifyRestored(targetUrl, manifest, dumpPath);
      result.databaseChecks = verified.checks;
      if (engine.grants) result.databaseChecks.push(grantsCheck(engine.grants, "restore"));
      result.databaseVerified = verified.checks.every((c) => c.pass);
      if (orphaned.length) {
        result.orphanedForeignKeys = orphaned;
        // 数据一行不少,外键也在(只是不回头查已有的行):算通过,但写进报告让人看见
        result.databaseChecks.push(orphanedForeignKeysCheck(orphaned));
      }
      for (const check of verified.checks) {
        (check.pass ? log.ok : log.warn)(`${check.name}: ${check.detail}`);
      }
      await settleStoragePoliciesAfterDatabase(targetUrl, manifest, result, uploadsFiles);
      // 规则是因为出错(断线之类)没建成的:记录停在上一步,修好后 restore --finish 接着建
      if (!result.storagePolicies?.retryable) await markRecordDone?.();
      log.ok(
        `Database restored (${verified.tableCount} tables, ` +
          `${verified.rowTotal.toLocaleString()} rows)`
      );
      if (result.auth?.restored) {
        const a = result.auth;
        log.ok(
          `Auth users restored: ${a.users!.toLocaleString("en-US")} users (${a.identities!.toLocaleString("en-US")} identities)` +
            (a.triggers!.length ? `; trigger(s) recreated: ${a.triggers!.join(", ")}` : "")
        );
        for (const note of [...a.notes!, ...a.manual!.map((m) => `The ${m}.`), AUTH_AFTER_RESTORE]) log.warn(note);
      }
    } else {
      log.warn("No database target (--database + BACKUPDRILL_TARGET_DATABASE_URL); skipping database restore.");
    }

    // 2a. Storage → 目标项目回传(P0-D:给了目标 Storage 凭据时)
    if (opts.skipStorage) {
      // DB-only 阶段(hosted 检查点重试):既不回传也不本地下载,Storage 单独一段跑
    } else if (manifest.storage && storageTarget && (result.storagePolicies?.targetMismatch || result.storagePolicies?.retryable)) {
      // 目标的访问控制和备份对不上(已有别的规则、没开行级安全),或没核对成:这时传进去的私有文件可能马上被人读到
      throw new Error(
        `the database was restored, but the files weren't uploaded: ${result.storagePolicies.reason}. ` +
          `Fix the access rules on the target's Storage tables, then run restore again without --database to upload the files.`
      );
    } else if (manifest.storage && storageTarget) {
      const summary = await restoreStorage(storageSource!, storageTarget, manifest);
      result.storageSummary = summary;
      result.storageFilesWritten = summary.filesUploaded;
      log.ok(
        `Storage restored: ${summary.filesUploaded}/${manifest.storage.files.length} files uploaded` +
          (summary.filesSkippedIdentical
            ? `, ${summary.filesSkippedIdentical} already present (identical size)`
            : "") +
          ` (${(summary.bytesUploaded / 1024 / 1024).toFixed(1)} MB), ` +
          `buckets created ${summary.bucketsCreated.length} / existing ${summary.bucketsExisting.length}`
      );
      if (summary.bucketsWithoutAttrs.length) {
        log.warn(
          `bucket attributes not captured for: ${summary.bucketsWithoutAttrs.join(", ")} — ` +
            `created with defaults; review public/size/MIME settings by hand`
        );
      }
      for (const failed of summary.filesFailed.slice(0, 5)) {
        log.warn(`file failed: ${failed.file} — ${failed.reason}`);
      }
      if (summary.filesFailed.length > 5) {
        log.warn(`…and ${summary.filesFailed.length - 5} more file failure(s)`);
      }
      for (const drift of summary.bucketAttrDrift) {
        log.warn(`bucket attribute drift: ${drift}`);
      }
      for (const note of summary.metadataNotes) {
        log.warn(`metadata: ${note}`);
      }
      if (summary.retries) log.warn(`transient failures retried: ${summary.retries}`);
      const rec = summary.reconcile;
      (rec.matches ? log.ok : log.error)(
        `reconcile: ${rec.verified}/${manifest.storage.files.length} file(s) present with matching size` +
          (rec.missing.length ? `; MISSING: ${rec.missing.slice(0, 5).join(", ")}` : "") +
          (rec.sizeMismatched.length ? `; SIZE MISMATCH: ${rec.sizeMismatched.slice(0, 5).join(", ")}` : "") +
          (rec.extras ? `; ${rec.extras} extra object(s) on target not in this snapshot` : "")
      );
      if (summary.checksumSample.checked) {
        (summary.checksumSample.mismatched.length === 0 ? log.ok : log.error)(
          `checksum sample: ${summary.checksumSample.checked} file(s) re-hashed from target` +
            (summary.checksumSample.mismatched.length
              ? `, MISMATCH: ${summary.checksumSample.mismatched.join(", ")}`
              : ", all match")
        );
      }
      log.warn(summary.ownerNote);
    } else if (manifest.storage && manifest.storage.files.length) {
      const outDir = opts.storageDir ?? join(process.cwd(), `restored-storage-${snapshot}`);
      // 输出目录必须是新的/空的:路径锚定检查是词法层面的,防不住目录里**已有**的
      // 符号链接把写入引到别处;保证目录从空开始 = 所有子路径都由本进程创建,无链接可循
      // 根路径若已存在,必须是真目录:mkdir/readdir/词法锚定都会跟随根上的符号链接,
      // 一条预置的 link 就能把"新目录"指到别处(评审第 12 轮)
      const rootStat = await lstat(outDir).catch(() => null);
      if (rootStat && !rootStat.isDirectory()) {
        throw new Error(`storage output path exists and is not a real directory: ${outDir}`);
      }
      await mkdir(outDir, { recursive: true });
      if ((await readdir(outDir)).length > 0) {
        throw new Error(
          `storage output directory is not empty: ${outDir} — restore only writes into a fresh directory`
        );
      }
      log.step(`Downloading ${manifest.storage.files.length} Storage files → ${outDir}`);
      for (const f of manifest.storage.files) {
        const dest = join(outDir, f.bucket, f.key);
        // 纵深防御:parseManifest 已拒绝穿越段,这里仍锚定最终路径必须落在 outDir 内
        // ——两道防线独立失效才会发生"篡改的 manifest 写穿输出目录"
        if (!resolve(dest).startsWith(resolve(outDir) + sep)) {
          throw new Error(`unsafe storage path escapes output directory: ${f.bucket}/${f.key}`);
        }
        await mkdir(dirname(dest), { recursive: true });
        await pipeline(await storageSource!.open(f.bucket, f.key), createWriteStream(dest));
        result.storageFilesWritten += 1;
      }
      result.storageDir = outDir;
      log.ok(`Storage files written to ${outDir}`);
    }

    return result;
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * runRestore 打开的是一个增量点:只恢复数据库(增量点不带 Storage 文件)。目标的准入和全量快照同一套:
 * 同源阻断、确认目标、空目标、工具版本;实际的检查和恢复在 restoreIncrementalPoint 里
 */
async function restoreIncrementalSnapshot(
  config: BackupConfig,
  reader: SnapshotReader,
  rawManifest: string,
  opts: Parameters<typeof runRestore>[1]
): Promise<RestoreResult> {
  if (opts.targetSupabaseUrl) {
    throw new Error(
      "this is an incremental restore point: it holds the database only, so there are no Storage files to upload. " +
        "Drop --target-supabase-url (and pass --database)."
    );
  }
  if (!opts.targetDatabaseUrl) {
    throw new Error("nothing to do: this is an incremental restore point, which holds the database only; pass --database to restore it.");
  }
  const chain = reader.chainObjects?.();
  if (!chain) throw new Error("this snapshot location can't hold incremental restore points, so this one can't be read from here.");
  // 配置里的源(连接串、Storage 端点)能导出的项目 ref:目标是其中之一就拒绝。链自己记的源 ref 由 restoreIncrementalPoint 再比一次
  const targetRef = projectRefOf(opts.targetDatabaseUrl);
  if (targetRef !== null && sourceProjectRefs(config).has(targetRef)) {
    throw new Error(
      `target project "${targetRef}" is the backup SOURCE — restoring onto the source is blocked. Point the restore at a fresh Supabase project.`
    );
  }
  log.step(`${opts.dryRun ? "Dry run for" : "Restoring"} incremental restore point ${reader.name}${opts.dryRun ? " — nothing will be written" : ""}`);
  return restoreIncrementalPoint({
    objects: chain.objects,
    location: chain.location,
    // 用读 manifest 的那个键,不按点名重拼:--snapshot 指到暂存区时,规划器要知道它是暂存的(没有提交时的 sha256 就拒绝)
    point: { manifestKey: chain.manifestKey, manifestSha256: null },
    manifestText: rawManifest,
    targetDatabaseUrl: opts.targetDatabaseUrl,
    confirmTarget: opts.confirmTarget,
    dryRun: opts.dryRun,
    skipAuth: opts.skipAuth,
    sourceDatabaseUrl: config.databaseUrl !== NO_SOURCE_DATABASE ? config.databaseUrl : undefined,
    restoreRecords: opts.restoreRecords,
  });
}

export interface RestoreStatus {
  /** 给人看的目标说明 */
  target: string;
  /** 没有记录时为 false,其余字段都没有 */
  recorded: boolean;
  snapshot?: string;
  xid?: string;
  phase?: RestorePhase;
  /** 目标对这个事务的回答;目标不是记录里那个库、或者查不了时是 unknown */
  transaction?: "committed" | "aborted" | "in progress" | "unknown";
  /** 下一步该做什么,一句话 */
  next: string;
}

/**
 * restore --status:只读。读这台机器上对这个目标的恢复记录,核对目标还是那个库,再用事务号问它提交了没有
 */
export async function restoreStatus(opts: {
  targetDatabaseUrl: string;
  restoreRecords: RestoreRecordStore;
  /** 连接加查询的总时限:目标不回应时到点断开,答"查不清",不一直挂着 */
  timeoutMs?: number;
}): Promise<RestoreStatus> {
  assertNoHostOverride(opts.targetDatabaseUrl);
  const target = describeTarget(opts.targetDatabaseUrl);
  const record = await opts.restoreRecords.load(restoreRecordKey(opts.targetDatabaseUrl));
  if (!record) {
    return { target, recorded: false, next: "There's no record on this machine of a restore with Auth users into this target." };
  }
  const base = { target, recorded: true, snapshot: record.snapshot, xid: record.xid, phase: record.phase };
  let transaction: NonNullable<RestoreStatus["transaction"]> = "unknown";
  let sameTarget = true;
  try {
    const client = await connectCancellable(opts.targetDatabaseUrl, AbortSignal.timeout(opts.timeoutMs ?? 20_000));
    try {
      const now = await targetIdentity(client);
      sameTarget =
        now.databaseOid === record.identity.databaseOid &&
        (now.systemIdentifier === null || record.identity.systemIdentifier === null || now.systemIdentifier === record.identity.systemIdentifier);
      if (sameTarget) {
        const res = await client.query<{ status: string | null }>("select pg_xact_status($1::xid8) as status", [record.xid]);
        const status = res.rows[0].status;
        if (status === "committed" || status === "aborted" || status === "in progress") transaction = status;
      }
    } finally {
      await client.end().catch(() => {});
    }
  } catch {
    transaction = "unknown";
  }
  const next = !sameTarget
    ? "This target isn't the database the record was written for (it was recreated, or the connection points elsewhere). Check it by hand."
    : transaction === "committed"
      ? record.phase === "done"
        ? "Nothing to do: the restore committed and every step after it finished."
        : "The restore committed, but the grants and foreign keys added after the commit may be missing. Run `backupdrill restore --finish` with the same settings."
      : transaction === "aborted"
        ? "The restore was rolled back, so nothing from the snapshot is on the target. Run restore again."
        : transaction === "in progress"
          ? "The restore transaction is still open on the target. Wait, then check again."
          : "The target can't say what happened to this transaction (it couldn't be reached, or the id is too old). Check whether auth.users holds the snapshot's users and the restored schemas hold its tables.";
  return { ...base, transaction, next };
}

/**
 * restore --finish:只做提交之后的步骤(补授权、补外键),和一次正常恢复用同一段代码、同一套规则(孤儿行建成
 * NOT VALID 等)。只对记录里"已提交、后面的步骤没做完"的那次恢复做;目标不是那个库就拒绝。可以重复执行:
 * 授权本来就是幂等的,已经加上的外键定义一样就跳过,不一样就停下报告
 */
export async function finishRestore(
  config: BackupConfig,
  opts: {
    targetDatabaseUrl: string;
    confirmTarget?: string;
    restoreRecords: RestoreRecordStore;
    snapshot?: string;
    store?: SnapshotStore;
  }
): Promise<RestoreResult> {
  const targetUrl = opts.targetDatabaseUrl;
  assertNoHostOverride(targetUrl);
  const recordKey = restoreRecordKey(targetUrl);
  let record = await opts.restoreRecords.load(recordKey);
  if (!record) throw new Error("there's no record on this machine of a restore with Auth users into this target, so there's nothing to finish.");
  if (opts.snapshot && opts.snapshot !== record.snapshot) {
    throw new Error(`the restore on record is of snapshot ${record.snapshot}, not ${opts.snapshot}.`);
  }
  if (record.phase === "done") {
    throw new Error("nothing to finish: that restore committed and every step after it already finished.");
  }
  if (!record.manifestSha256) {
    throw new Error(
      "this restore record was written by a pre-release build and doesn't say which manifest it used, so --finish " +
        "won't use it. Run restore --status to see whether that restore committed."
    );
  }
  const outcome = await transactionOutcome(targetUrl, record.xid, { identity: record.identity, waitMs: 5000 });
  if (outcome !== "committed") {
    throw new Error(
      outcome === "rolled_back"
        ? "that restore was rolled back, so there's nothing to finish: run restore again."
        : "the target can't confirm that restore committed (it may be a different database now, or the transaction is still open); run restore --status."
    );
  }
  assertConfirmedTarget(opts.confirmTarget, targetUrl);

  const store = opts.store ?? s3SnapshotStore(config);
  const reader = await store.openSnapshot(record.snapshot);
  const rawManifest = await reader.readManifest();
  if (isIncrementalManifestText(rawManifest)) {
    // 增量点:外键在恢复事务里就加好了,提交之后只剩补授权
    log.step("Finishing the steps after the commit: grants…");
    const save = async (phase: RestorePhase) => {
      record = { ...record!, phase, updatedAt: new Date().toISOString() };
      await opts.restoreRecords.save(recordKey, record).catch((error) => {
        log.warn(`couldn't update the restore record (${(error as Error).message})`);
      });
    };
    const finished = await finishIncrementalPoint({
      targetDatabaseUrl: targetUrl,
      manifestText: rawManifest,
      record,
      onGrantsApplied: () => save("grants"),
    });
    await save("done");
    log.ok("The restore is finished.");
    return finished;
  }
  const manifest = parseManifest(rawManifest);
  // 快照名只是时间戳:核对这就是当初恢复的那一份(同一个项目、同一个 dump、一字不差的 manifest),
  // 不然授权和外键会照别的快照、或被改过的 manifest 改
  if (
    manifest.projectName !== record.projectName ||
    manifest.dump.sha256 !== record.dumpSha256 ||
    createHash("sha256").update(rawManifest).digest("hex") !== record.manifestSha256
  ) {
    throw new Error(
      `snapshot ${record.snapshot} here isn't the one that was restored (project ${record.projectName}, dump ` +
        `${record.dumpSha256.slice(0, 12)}…): point restore --finish at the same bucket and project as the restore.`
    );
  }
  const workdir = await mkdtemp(join(tmpdir(), "backupdrill-finish-"));
  const save = async (phase: RestorePhase) => {
    record = { ...record!, phase, updatedAt: new Date().toISOString() };
    await opts.restoreRecords.save(recordKey, record).catch((error) => {
      log.warn(`couldn't update the restore record (${(error as Error).message})`);
    });
  };
  try {
    // --finish 也要重新打开归档读外键定义:先过同一道安全版本闸
    const unpatched = await pgRestoreProblem(libpqChildEnv());
    if (unpatched) throw new Error(unpatched);
    log.step("Downloading dump…");
    const dumpPath = join(workdir, "dump.pgcustom");
    const { sha256 } = await reader.downloadDump(manifest, dumpPath);
    if (sha256 !== manifest.dump.sha256) {
      throw new Error(`archive integrity check failed: downloaded sha256 ${sha256.slice(0, 12)}… does not match the manifest`);
    }
    log.step("Finishing the steps after the commit: grants, then foreign keys…");
    const deferred = await deferredForeignKeysOf(dumpPath, workdir, AUTH_TABLE_KEYS);
    const after = await afterCommit(
      targetUrl,
      { schemas: manifest.database.schemas, recorded: manifest.database.grants },
      deferred,
      { resume: true, onGrantsApplied: () => save("grants") }
    );
    if (after.pass.failures.length) {
      throw new Error(`finishing the restore failed: ${after.pass.failures.join(" | ")}. Run restore --finish again once the cause is fixed.`);
    }
    const result: RestoreResult = { snapshot: record.snapshot, restoredToDatabase: true, storageFilesWritten: 0 };
    log.step("Verifying restored tables…");
    const verified = await verifyRestored(targetUrl, manifest, dumpPath);
    result.databaseChecks = verified.checks;
    if (after.grants) result.databaseChecks.push(grantsCheck(after.grants, "restore"));
    if (after.orphaned?.length) {
      result.orphanedForeignKeys = after.orphaned;
      result.databaseChecks.push(orphanedForeignKeysCheck(after.orphaned));
    }
    result.databaseVerified = result.databaseChecks.every((c) => c.pass);
    for (const check of result.databaseChecks) (check.pass ? log.ok : log.warn)(`${check.name}: ${check.detail}`);
    // 原来那次恢复连同文件一起传进目标时才补建规则(记在恢复记录里;--finish 命令本身不带目标 Storage)
    await settleStoragePoliciesAfterDatabase(targetUrl, manifest, result, record.restoresStorage === true && hasStorageToRestore(manifest));
    // 访问规则也建过了才记做完:在这之前断了,或规则因为出错没建成,再跑一次 --finish
    // 授权和外键都是幂等的,规则一样的会认出来
    if (!result.storagePolicies?.retryable) await save("done");
    // 只有带 Auth 的单事务恢复才写恢复记录:能接着做,就说明 Auth 用户已经随那次提交写进了目标。
    // 结果里照实带上(和一次做完的恢复一样),调用方的报告才不会说"Auth 用户没恢复"
    if (manifest.auth?.status === "included" && manifest.auth.rows) {
      const { notes, manual } = authRestoreNotes(manifest.auth, manifest.database.schemas);
      result.auth = {
        restored: true,
        users: manifest.auth.rows.users,
        identities: manifest.auth.rows.identities,
        notes,
        manual,
      };
    }
    log.ok("The restore is finished.");
    return result;
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
