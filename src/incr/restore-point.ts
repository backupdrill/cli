/**
 * 恢复一个增量点(PRD 增补「大库增量备份」§3.7):CLI `restore` 和托管恢复共用这一条路。
 *
 * 和全量快照的恢复(restore.ts runRestore)的区别只在"数据从哪来":全量用一份 dump,增量点要从链的基线出发,
 * 按顺序回放之后每一份增量(C2 planRestore 规划、C3 replayChain 回放)。目标的准入(同源阻断、确认目标、空目标、
 * 工具版本)、和 Auth 用户同一个事务、提交之后补授权、恢复记录,都沿用全量恢复的规则和说法。
 * 增量点只恢复到和源库同一主版本、UTF8 的目标;对不上就提示改为恢复它的基线(基线是一份普通全量,走 runRestore)。
 *
 * 工件都来自客户的桶,一律不可信:每个文件下载后核对 manifest 链上记的 sha256,目录和摘要解压有上限,
 * 回放在 \restrict 下执行(见 replay.ts)。
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { AuthSection, Manifest } from "../manifest.js";
import { assertGrantedObjects } from "../manifest.js";
import type { GrantedObject } from "../grants.js";
import { grantsCheck } from "../grants.js";
import { orphanedForeignKeysCheck } from "../orphaned-foreign-keys.js";
import {
  authRestoreNotes,
  authRestorePreflight,
  psqlProblem,
  readAuthArchive,
  type AuthArchive,
} from "../auth-restore.js";
import {
  afterCommit,
  assertNoHostOverride,
  libpqChildEnv,
  projectRefOf,
  userObjectCountSql,
} from "../restore-engine.js";
import { localPgRestoreMajor, pgRestoreProblem, resolvePgRestoreBin, resolvePsqlBin } from "../pgbin.js";
import { connectPg } from "../supabase-ca.js";
import { describeTarget, restoreRecordKey, type RestorePhase, type RestoreRecord, type RestoreRecordStore } from "../restore-record.js";
import type { DrillCheck } from "../drill.js";
import type { RestoreAuthResult, RestoreResult } from "../restore.js";
import { log } from "../log.js";
import { schemaNamesText } from "../schema-patterns.js";
import { manifestVersionOf, parseCatalog, parseDigests, parseIncrementalManifest, parsePointStatus, type Catalog, type FileRef, type IncrementalManifest } from "./format.js";
import { ChainRefusal, locatePoint, planRestore, type ChainSource, type RestorePlan } from "./plan.js";
import { checkReplayable, replayChain } from "./replay.js";
import { assertConfirmedTarget, sameDatabaseTarget } from "../restore.js";
import { MAX_CATALOG_BYTES, MAX_DIGESTS_BYTES, MAX_TEXT_BYTES, type ChainObjects } from "./chain-objects.js";

/** manifest 原文是不是增量点(v3)。全量快照和基线是 v2(及更早),照旧走 runRestore 的全量路径 */
export function isIncrementalManifestText(text: string): boolean {
  if (manifestVersionOf(text) !== 3) return false;
  try {
    return (JSON.parse(text) as { kind?: unknown }).kind === "incremental";
  } catch {
    return false;
  }
}

const sha256Of = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** 恢复的是哪个点:按点名(已发布的 `<prefix>/<project>/<点名>/manifest.json`),或按 manifest 的键和提交时记下的 sha256 */
export type IncrementalPointRef =
  | { name: string }
  | {
      manifestKey: string;
      /** 提交时记下的 sha256(托管端从自己的库里给);staging 里还没发布的点必须给 */
      manifestSha256: string | null;
    };

export interface IncrementalRestoreOptions {
  objects: ChainObjects;
  /** 调用方自己的配置里这个项目在桶里的位置:链绑定的命名空间必须和它一致,只读这个项目目录下的对象 */
  location: { prefix: string; project: string };
  point: IncrementalPointRef;
  targetDatabaseUrl: string;
  /** 正式执行时必填:目标的项目 ref(非 Supabase 目标是主机名),和全量恢复同一道确认 */
  confirmTarget?: string;
  /** 只做只读预检(下载并核对全部工件、查目标),什么都不写 */
  dryRun?: boolean;
  /** 不写快照里的 Auth 用户(和全量恢复的 --skip-auth 一样) */
  skipAuth?: boolean;
  /**
   * 备份源的连接串:目标和它是同一个库就拒绝。没有时只按链记的源项目 ref 比(和全量恢复的占位连接串一样处理)
   */
  sourceDatabaseUrl?: string;
  /** 事务号、目标、进度记在这里(写 COMMIT 之前先记),供 restore --status / --finish 用。不传就不记 */
  restoreRecords?: RestoreRecordStore;
  /** 已经读到的目标 manifest 原文(runRestore 打开快照时读过):规划绑定这一份,不再按点名重读一份可能被换掉的 */
  manifestText?: string;
  /** 取消或截止:下载和回放随之停下,目标整笔回滚 */
  signal?: AbortSignal;
}

/** 这个点从链上拒绝恢复时给人看的说法 */
function refusalMessage(error: ChainRefusal, base: string | null): string {
  const fallback = base ? ` You can still restore its baseline, ${base}, which is a regular full snapshot.` : "";
  switch (error.reason) {
    case "unsupported_version":
      return `${error.detail}`;
    case "verify_failed_in_chain":
      return `this restore point can't be restored: a point it depends on (${error.detail}) failed verification.${fallback}`;
    case "unavailable_dependency":
      return `this restore point can't be restored: a file it needs is missing or can't be read (${error.detail}).${fallback}`;
    default:
      return `this restore point can't be restored: its chain doesn't check out (${error.message}).${fallback}`;
  }
}

/** v3 manifest 里 Auth 段和 v2 相同(format.ts 只校验定位和校验工件所需的字段);这里当 v2 的 AuthSection 用 */
function authSectionOf(manifest: IncrementalManifest): AuthSection | null {
  const auth = manifest.auth as AuthSection | null;
  return auth?.status === "included" ? auth : null;
}

/**
 * 恢复一个增量点到一个空的目标库(PRD §3.7)。结果和全量恢复(runRestore 只恢复数据库时)同一个形状:
 * restoredToDatabase、databaseVerified、databaseChecks、auth;dry-run 时只有 dryRun: true。
 * Storage 文件不在这里传(增量点不带 Storage,带的点规划会拒绝之前先在这里拦下)。
 */
export async function restoreIncrementalPoint(opts: IncrementalRestoreOptions): Promise<RestoreResult> {
  const targetUrl = opts.targetDatabaseUrl;
  assertNoHostOverride(targetUrl);
  if (opts.sourceDatabaseUrl) assertNoHostOverride(opts.sourceDatabaseUrl);
  const projectRoot = `${opts.location.prefix}/${opts.location.project}`;
  const manifestKey = "name" in opts.point ? `${projectRoot}/${opts.point.name}/manifest.json` : opts.point.manifestKey;
  const expectedSha = "name" in opts.point ? null : opts.point.manifestSha256;

  // 读之前先核对:键必须是这个项目目录里一个点的 manifest(和规划器同一个判定),不借调用方的凭据读别处的对象;
  // 暂存区里的点还没发布,只认提交时记下的 sha256
  const located = locatePoint(manifestKey, projectRoot);
  if (!located) throw new Error(`${manifestKey} isn't a restore point of project ${opts.location.project}; refusing to read it`);
  if (located.staged && expectedSha === null) {
    throw new Error(`${manifestKey} is a staged point: restoring it needs the checksum recorded when it was committed`);
  }
  const pointName = located.name;
  // 目标 manifest 只读一次:之后规划按这份的 sha256 绑定,桶里的文件中途被换掉,规划会对不上
  const manifestText = opts.manifestText ?? (await opts.objects.readText(manifestKey, MAX_TEXT_BYTES, opts.signal));
  const manifestSha = sha256Of(manifestText);
  if (expectedSha !== null && manifestSha !== expectedSha) {
    throw new Error(`${manifestKey} doesn't match the checksum recorded when it was committed; refusing to restore it`);
  }
  const manifest = parseIncrementalManifest(manifestText);
  const baseName = manifest.chain.base.name;
  const sourceRef = manifest.chain.source.projectRef;

  // 同源阻断:恢复绝不写回备份的源库(和全量恢复同一条规则)
  const targetRef = projectRefOf(targetUrl);
  if ((targetRef !== null && targetRef === sourceRef) || (opts.sourceDatabaseUrl && sameDatabaseTarget(opts.sourceDatabaseUrl, targetUrl))) {
    throw new Error(
      `target project "${targetRef ?? describeTarget(targetUrl)}" is the backup SOURCE — restoring onto the source is blocked. ` +
        "Point the restore at a fresh Supabase project."
    );
  }
  if (storageListed(manifest)) {
    throw new Error(
      "this restore point lists Storage files, which this version of the CLI can't restore from an incremental point yet. " +
        `Restore its baseline, ${baseName}, to get the Storage files.`
    );
  }
  const grants = grantsOf(manifest);

  const workdir = await mkdtemp(join(tmpdir(), "backupdrill-incr-restore-"));
  try {
    // ── 规划:读链、核对父引用和状态文件、定每张表从哪个点起、要下载哪些文件 ─────────────────
    const downloaded = new Map<string, Promise<{ path: string; sha256: string }>>();
    /**
     * 下载并核对 sha256,同一个键只下一次。规划已经核过依赖集里同一个键的 sha256 处处一样;
     * 这里再拿缓存的结果比一次(不重算:基线 dump 可能有几十 GB)
     */
    const localPath = async (ref: { key: string; sha256: string | null }, signal?: AbortSignal): Promise<string> => {
      let pending = downloaded.get(ref.key);
      if (!pending) {
        const path = join(workdir, `artifact-${downloaded.size + 1}`);
        pending = opts.objects.download(ref.key, path, signal ?? opts.signal).then(({ sha256 }) => ({ path, sha256 }));
        // 失败的下载不留在缓存里
        pending.catch(() => downloaded.delete(ref.key));
        downloaded.set(ref.key, pending);
      }
      const file = await pending;
      if (ref.sha256 !== null && file.sha256 !== ref.sha256) {
        throw new ChainRefusal("sha_mismatch", `${ref.key}: downloaded sha256 ${file.sha256.slice(0, 12)}… doesn't match ${ref.sha256.slice(0, 12)}…`);
      }
      return file.path;
    };
    const gunzipped = async (ref: { key: string; sha256: string }, maxBytes: number) => {
      const path = await localPath(ref);
      // 压缩文件本身也有上限:读进内存之前先看大小
      if ((await stat(path)).size > maxBytes) throw new Error(`${ref.key} is larger than ${maxBytes} bytes`);
      const data = await readFile(path);
      try {
        return gunzipSync(data, { maxOutputLength: maxBytes }).toString("utf8");
      } catch (error) {
        throw new Error(`${ref.key} couldn't be unpacked: ${(error as Error).message}`);
      }
    };
    // 按键和 sha256 一起缓存:同一个键被两处引用却记着不同的 sha256,第二处照样下载核对(核对时报出来)
    const catalogs = new Map<string, Promise<Catalog>>();
    const catalogOf = (ref: { key: string; sha256: string }) => {
      const cacheKey = `${ref.sha256}\0${ref.key}`;
      let catalog = catalogs.get(cacheKey);
      if (!catalog) {
        catalog = gunzipped(ref, MAX_CATALOG_BYTES).then(parseCatalog);
        catalogs.set(cacheKey, catalog);
      }
      return catalog;
    };
    const source: ChainSource = {
      readManifestText: (key) => (key === manifestKey ? Promise.resolve(manifestText) : opts.objects.readText(key, MAX_TEXT_BYTES, opts.signal)),
      async readStatus(key) {
        try {
          return parsePointStatus(await opts.objects.readText(key, MAX_TEXT_BYTES, opts.signal));
        } catch (error) {
          if ((error as { name?: string }).name === "NotFound") return null;
          throw error;
        }
      },
    };
    log.step(`Checking the chain of incremental restore point ${pointName} (baseline ${baseName})…`);
    let plan: RestorePlan;
    try {
      plan = await planRestore(source, manifestKey, manifestSha, catalogOf, opts.location);
    } catch (error) {
      if (error instanceof ChainRefusal) throw new Error(refusalMessage(error, baseName), { cause: error });
      throw error;
    }
    const catalog = await catalogOf(manifest.chain.meta.catalog);
    const sourceMajor = Math.floor(catalog.serverVersionNum / 10000);
    log.ok(
      `restore point ${pointName}: baseline ${baseName} and ${plan.chain.length - 1} incremental point(s) — ` +
        `${catalog.tables.length} tables in schema(s) ${schemaNamesText(manifest.database.schemas)}`
    );

    // ── 目标准入:只读的检查,dry-run 和正式执行共用 ─────────────────────────────────
    const blockers: string[] = [];
    const block = (message: string) => {
      blockers.push(message);
      log.error(message);
    };
    opts.signal?.throwIfAborted();
    const target = await describeRestoreTarget(targetUrl, manifest.database.schemas, manifest.database.extensions.map((e) => e.name));
    if (target.major !== sourceMajor) {
      // 主版本不同不能逐桶对账(PRD §3.7 目标环境):不往下查,直接给出路
      throw new Error(
        `the target runs PostgreSQL ${target.major ?? "of an unknown version"} but this restore point was taken from ` +
          `PostgreSQL ${sourceMajor}: an incremental point only restores into the same major version. ` +
          `Restore its baseline, ${baseName}, instead (a full snapshot, which restores into PostgreSQL ${sourceMajor} or newer).`
      );
    }
    if (target.encoding !== "UTF8") block(`the target database uses ${target.encoding} encoding; an incremental point only restores into a UTF8 database`);
    if (target.objects > 0) {
      block(
        `target schema(s) ${schemaNamesText(manifest.database.schemas)} contain ${target.objects} existing object(s) — ` +
          "restore only writes into an empty target. Create a fresh Supabase project (or empty these schemas) and retry."
      );
    } else {
      log.ok(`target schemas (${schemaNamesText(manifest.database.schemas)}) are empty`);
    }
    if (target.missingExtensions.length) {
      block(`extensions unavailable on target: ${target.missingExtensions.join(", ")} — enable them in the Supabase dashboard first`);
    }
    // 回放用 pg_restore 读结构快照和基线、用 psql 执行:两个都要有安全修复,pg_restore 要读得了源库版本写的归档
    const toolMajor = await localPgRestoreMajor();
    if (toolMajor === null) {
      block("local pg_restore missing or version unparseable — set BACKUPDRILL_PG_RESTORE");
    } else if (toolMajor < sourceMajor) {
      block(`local pg_restore v${toolMajor} can't read archives from PostgreSQL ${sourceMajor} — install postgresql client ${sourceMajor}+`);
    }
    // 全量恢复的"客户端比目标新"闸(restoreToolTargetBlocker)这里不用:回放只用 pg_restore 把归档转成 SQL,
    // 旧目标不认识的 SET transaction_timeout 由回放自己去掉,其余语句都经 psql 在目标上执行
    const unpatched = toolMajor === null ? null : await pgRestoreProblem(libpqChildEnv());
    if (unpatched) block(unpatched);
    const psqlIssue = await psqlProblem();
    if (psqlIssue) block(`restoring an incremental point needs psql: ${psqlIssue}`);
    if (blockers.length) throw blockerError(blockers, !!opts.dryRun);

    // 回放在连库之前就会拒绝的情形(带 .big 的点、目录和计划对不上……):dry run 也要报出来
    const authSection = authSectionOf(manifest);
    const restoreAuth = !!authSection && !opts.skipAuth;
    // 摘要很小,先下:静态检查要拿它核对每张表(基线这类大文件在检查通过之后才下)
    const digests = parseDigests(await gunzipped(manifest.chain.meta.digests, MAX_DIGESTS_BYTES));
    try {
      checkReplayable({
        target: "real", plan, targetCatalog: catalog, reconcile: digests, databaseUrl: targetUrl,
        database: { schemas: manifest.database.schemas, extensions: manifest.database.extensions },
      });
    } catch (error) {
      throw blockerError([`this restore point can't be replayed: ${(error as Error).message}`], !!opts.dryRun);
    }
    // 全部依赖下载并核对 sha256:dry-run 也做,预检要回答"这条链能不能用"。--skip-auth 时不下载 auth.dump,
    // 它坏了、丢了也不挡数据库的恢复
    const needed = plan.dependencies.filter((ref) => restoreAuth || ref.key !== authSection?.dump?.key);
    log.step(`Downloading ${needed.length} file(s) of the chain and checking their checksums…`);
    for (const ref of needed) await localPath(ref);
    log.ok(`chain files: all ${needed.length} match their checksums`);
    let archive: AuthArchive | undefined;
    let authResult: RestoreAuthResult | undefined;
    if (authSection && opts.skipAuth) {
      log.warn("The restore point's Auth users are not restored (--skip-auth).");
      authResult = { restored: false, reason: "--skip-auth" };
    } else if (authSection) {
      const authPath = await localPath(authSection.dump!);
      archive = await readAuthArchive(authPath, { auth: authSection, database: { schemas: manifest.database.schemas } } as unknown as Manifest, workdir);
      opts.signal?.throwIfAborted();
      const authBlockers = await authRestorePreflight(targetUrl, archive);
      opts.signal?.throwIfAborted();
      if (authBlockers.length) throw blockerError(authBlockers.map((b) => `auth: ${b}`), !!opts.dryRun);
      log.ok("auth: the target can take the Auth users; they'd be restored with the database in one transaction");
    }

    if (opts.dryRun) {
      log.ok("dry run passed — nothing was written; re-run with --confirm-target to execute");
      return { snapshot: pointName, dryRun: true, restoredToDatabase: false, storageFilesWritten: 0, ...(authResult ? { auth: authResult } : {}) };
    }

    // ── 正式执行 ─────────────────────────────────────────────────────────────────
    assertConfirmedTarget(opts.confirmTarget, targetUrl);
    const records = opts.restoreRecords;
    const recordKey = restoreRecordKey(targetUrl);
    let record: RestoreRecord | null = null;
    const advance = async (phase: RestorePhase) => {
      if (!records || !record) return;
      record = { ...record, phase, updatedAt: new Date().toISOString() };
      await records.save(recordKey, record).catch((error) => {
        log.warn(`couldn't update the restore record (${(error as Error).message}); restore --status may be out of date`);
      });
    };

    log.step(
      `Restoring baseline ${baseName} and replaying ${plan.chain.length - 1} incremental point(s) into the target in one transaction` +
        (archive ? ", with the Auth users…" : "…")
    );
    let replayed: Awaited<ReturnType<typeof replayChain>>;
    try {
      replayed = await replayChain({
        plan,
        targetCatalog: catalog,
        inputs: { localPath },
        schemaRef: manifest.chain.meta.schema,
        sequencesRef: manifest.sequences,
        baseDumpRef: baseDumpOf(plan),
        databaseUrl: targetUrl,
        pgRestoreBin: resolvePgRestoreBin(),
        psqlBin: resolvePsqlBin(),
        commit: true,
        target: "real",
        database: { schemas: manifest.database.schemas, extensions: manifest.database.extensions },
        reconcile: digests,
        // 提交前在同一个事务里先把 API 角色的权限全收走(名字取自目标目录),提交后 afterCommit 按目标目录核对着补回:
        // 中途断掉时目标是"全关着",不是"目标默认授权全开着"
        revokeSql: revokeApiAccessSql(manifest.database.schemas),
        ...(archive && authSection ? { auth: { archive, rows: authSection.rows! } } : {}),
        // 写 COMMIT 之前先记下来;记不下就不提交(抛错 → 回滚)
        onTransactionId: async (xid, identity) => {
          if (!records) return;
          const now = new Date().toISOString();
          record = {
            version: 1,
            snapshot: pointName,
            projectName: opts.location.project,
            // 增量点没有一份自己的 dump:这里记目标 manifest 的 sha256(manifest 里经父引用绑着整条链的每个文件)
            dumpSha256: manifestSha,
            manifestSha256: manifestSha,
            target: describeTarget(targetUrl),
            identity,
            xid,
            phase: "transaction",
            startedAt: now,
            updatedAt: now,
          };
          await records.save(recordKey, record);
        },
        signal: opts.signal,
      });
    } catch (error) {
      const message = (error as Error).message;
      // 提交结果查不清:如实说,不推断(replayChain 已经拿事务号问过目标)
      if (/^commit outcome is unknown/.test(message)) {
        throw new Error(
          `database restore failed: ${message}. The restore and the Auth users are either all on the target or not there at all; ` +
            "check before doing anything else (restore --status says which), and if it committed, the grants still need to be set (restore --finish)."
        );
      }
      await advance("rolled_back");
      throw new Error(
        `database restore failed: ${message}. It ran in one transaction and was rolled back, so nothing from the restore point is ` +
          "on the target and you can run restore again on the same project once the cause is fixed." +
          (/violates foreign key constraint/.test(message)
            ? ` Rows on the target must already exist for foreign keys that point outside the backup (schema(s) ${schemaNamesText(manifest.database.schemas)}), such as Supabase Auth users.`
            : "")
      );
    }
    await advance("committed");
    log.ok(`restore point ${pointName}: every table matches the point's row counts and key digests; committed`);

    // 提交之后补授权(和全量恢复一样:转储不带授权,按 manifest 记的重建)。外键已经在恢复事务里加好了
    const after = await afterCommit(targetUrl, { schemas: manifest.database.schemas, recorded: grants }, { fks: [] }, {
      onGrantsApplied: () => advance("grants"),
    });
    if (after.pass.failures.length) {
      throw new Error(
        `database restore failed: ${after.pass.failures.join(" | ")}. The tables and data were already committed to the target, but ` +
          "the grants for anon, authenticated and service_role weren't set. Check the target before doing anything else; " +
          "restore won't write into it again while those objects are there."
      );
    }
    const checks: DrillCheck[] = [
      {
        name: "restore point reconciled",
        pass: true,
        detail:
          `${catalog.tables.length} table(s): row counts and per-bucket key digests on the target match restore point ${pointName} ` +
          "(checked inside the restore transaction, before it committed)",
      },
    ];
    if (after.grants) checks.push(grantsCheck(after.grants, "restore"));
    // 数据一行不少,外键也在(只是不回头查源库原有的孤儿行):算通过,写进报告让人看见(和全量恢复一样)
    if (replayed.orphanedForeignKeys.length) checks.push(orphanedForeignKeysCheck(replayed.orphanedForeignKeys));
    for (const check of checks) (check.pass ? log.ok : log.warn)(`${check.name}: ${check.detail}`);
    await advance("done");
    const result: RestoreResult = {
      snapshot: pointName,
      restoredToDatabase: true,
      databaseChecks: checks,
      databaseVerified: checks.every((check) => check.pass),
      storageFilesWritten: 0,
      ...(replayed.orphanedForeignKeys.length ? { orphanedForeignKeys: replayed.orphanedForeignKeys } : {}),
    };
    if (authResult) result.auth = authResult;
    if (archive && authSection) {
      const { notes, manual } = authRestoreNotes(authSection, manifest.database.schemas);
      result.auth = {
        restored: true,
        users: authSection.rows!.users,
        identities: authSection.rows!.identities,
        triggers: archive.triggers.map((t) => t.name),
        notes,
        manual,
      };
      log.ok(`Auth users restored: ${authSection.rows!.users.toLocaleString("en-US")} users (${authSection.rows!.identities.toLocaleString("en-US")} identities)`);
      for (const note of [...notes, ...manual.map((m) => `The ${m}.`)]) log.warn(note);
    }
    return result;
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * restore --finish 对增量点:提交之后只剩补授权(外键在恢复事务里加好了)。recordSha 是恢复记录里的 manifest sha256,
 * 必须和现在读到的这一份一字不差,不然授权会照别的点改
 */
export async function finishIncrementalPoint(opts: {
  targetDatabaseUrl: string;
  manifestText: string;
  record: RestoreRecord;
  onGrantsApplied?: () => Promise<void> | void;
}): Promise<RestoreResult> {
  const manifest = parseIncrementalManifest(opts.manifestText);
  if (sha256Of(opts.manifestText) !== opts.record.manifestSha256) {
    throw new Error(`restore point ${opts.record.snapshot} here isn't the one that was restored: point restore --finish at the same bucket and project as the restore.`);
  }
  const after = await afterCommit(
    opts.targetDatabaseUrl,
    { schemas: manifest.database.schemas, recorded: grantsOf(manifest) },
    { fks: [] },
    { resume: true, onGrantsApplied: opts.onGrantsApplied }
  );
  if (after.pass.failures.length) {
    throw new Error(`finishing the restore failed: ${after.pass.failures.join(" | ")}. Run restore --finish again once the cause is fixed.`);
  }
  const checks = after.grants ? [grantsCheck(after.grants, "restore")] : [];
  for (const check of checks) (check.pass ? log.ok : log.warn)(`${check.name}: ${check.detail}`);
  const result: RestoreResult = {
    snapshot: opts.record.snapshot,
    restoredToDatabase: true,
    databaseChecks: checks,
    databaseVerified: checks.every((check) => check.pass),
    storageFilesWritten: 0,
  };
  // Auth 用户在恢复事务里就写完了;这里只补授权,不重复报告(恢复时可能用了 --skip-auth,manifest 看不出来)
  return result;
}

/**
 * 提交前在恢复事务里执行:把 PUBLIC 和目标上**实际存在**的 anon / authenticated / service_role 在恢复出来的
 * schema、表、序列、函数上的权限全部收走(扩展自带的对象不动)。对象名和函数签名全取自目标目录,
 * manifest 里只有 schema 名,以十六进制字面量进来。按 manifest 补回授权在提交后由 afterCommit 按目标目录做
 */
export function revokeApiAccessSql(schemas: string[]): string {
  // schema 名来自桶里的 manifest:按十六进制带进来再在库里解码,任何名字(含 $bd_revoke$ 或引号)都拼不出 SQL
  const list = `ARRAY[${schemas.map((schema) =>
    `pg_catalog.convert_from(pg_catalog.decode('${Buffer.from(schema, "utf8").toString("hex")}', 'hex'), 'UTF8')`).join(", ")}]::pg_catalog.text[]`;
  const notFromExtension = (catalog: string, alias: string) =>
    `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid OPERATOR(pg_catalog.=) '${catalog}'::pg_catalog.regclass ` +
    `AND d.objid OPERATOR(pg_catalog.=) ${alias}.oid AND d.deptype OPERATOR(pg_catalog.=) 'e')`;
  return `DO $bd_revoke$
DECLARE roles text; target text;
BEGIN
  PERFORM pg_catalog.set_config('search_path', '', true);
  SELECT pg_catalog.string_agg(pg_catalog.quote_ident(r.rolname::pg_catalog.text), ', ') INTO roles
    FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) ANY (ARRAY['anon', 'authenticated', 'service_role']::pg_catalog.name[]);
  roles := 'PUBLIC' OPERATOR(pg_catalog.||) coalesce(', ' OPERATOR(pg_catalog.||) roles, '');
  FOR target IN
    SELECT pg_catalog.format('SCHEMA %I', n.nspname) FROM pg_catalog.pg_namespace n
     WHERE n.nspname OPERATOR(pg_catalog.=) ANY (${list})
    UNION ALL
    SELECT pg_catalog.format('%s %I.%I', CASE WHEN c.relkind OPERATOR(pg_catalog.=) 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, n.nspname, c.relname)
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
     WHERE n.nspname OPERATOR(pg_catalog.=) ANY (${list}) AND c.relkind OPERATOR(pg_catalog.=) ANY (ARRAY['r', 'p', 'v', 'm', 'f', 'S']::pg_catalog.char[])
       AND ${notFromExtension("pg_catalog.pg_class", "c")}
    UNION ALL
    SELECT pg_catalog.format('ROUTINE %I.%I(%s)', n.nspname, p.proname,
             CASE WHEN p.prokind OPERATOR(pg_catalog.=) 'a' THEN pg_catalog.oidvectortypes(p.proargtypes)
                  ELSE pg_catalog.pg_get_function_identity_arguments(p.oid) END)
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
     WHERE n.nspname OPERATOR(pg_catalog.=) ANY (${list}) AND ${notFromExtension("pg_catalog.pg_proc", "p")}
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON %s FROM %s', target, roles);
  END LOOP;
END
$bd_revoke$;`;
}

function baseDumpOf(plan: RestorePlan): FileRef {
  if (!plan.baseDump) throw new Error("the restore plan doesn't name the baseline dump");
  return plan.baseDump;
}

function storageListed(manifest: IncrementalManifest): boolean {
  const storage = manifest.storage as { files?: unknown[] } | null;
  return !!storage && Array.isArray(storage.files) && storage.files.length > 0;
}

/** v3 的 database.grants 和 v2 同一种写法(格式解析只要求是数组):逐项按全量 manifest 的规则校验,名字会拼进 GRANT */
function grantsOf(manifest: IncrementalManifest): GrantedObject[] {
  const grants = manifest.database.grants as GrantedObject[];
  assertGrantedObjects(grants);
  return grants;
}

function blockerError(blockers: string[], dryRun: boolean): Error {
  return new Error(
    dryRun
      ? `dry run found ${blockers.length} blocker(s):\n  - ${blockers.join("\n  - ")}`
      : `nothing was written to the target:\n  - ${blockers.join("\n  - ")}`
  );
}

async function describeRestoreTarget(
  targetUrl: string,
  schemas: string[],
  extensions: string[]
): Promise<{ major: number; encoding: string; objects: number; missingExtensions: string[] }> {
  const client = await connectPg(targetUrl);
  try {
    const { rows: [row] } = await client.query<{ version: number; encoding: string; objects: string; available: string[] }>(
      `select current_setting('server_version_num')::int as version, current_setting('server_encoding') as encoding,
              ${userObjectCountSql("$1::text[]")} as objects,
              array(select name from pg_available_extensions where name = any($2::text[])) as available`,
      [schemas, extensions]
    );
    const available = new Set(row.available);
    return {
      major: Math.floor(row.version / 10000),
      encoding: row.encoding,
      objects: Number(row.objects),
      missingExtensions: extensions.filter((name) => !available.has(name)),
    };
  } finally {
    await client.end();
  }
}
