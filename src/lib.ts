// 库入口:把引擎函数暴露给下游复用(产品 worker 直接 import 这些,而不是重写)。
// CLI(bin)是这套引擎的薄封装;worker 在其外加调度、凭据托管、告警、报告。
export { runBackup, backupAuthAndGrants } from "./backup.js";
export type { AuthAndGrantsOptions, AuthAndGrantsResult } from "./backup.js";
// verify-full:只导出**原子** API。刻意不导出裸 SUPABASE_SSL —— 它一旦和 connectionString
// 搭配使用,URL 里的 sslmode=disable 又会把它覆盖掉,等于把这次修掉的绕过再放回去。
export { SUPABASE_ROOT_CA, pgConnectOptions, PG_CLIENT_OPTIONS, normalizeConnectionTarget } from "./supabase-ca.js";
export { runDrill, drillDump, SMALL_DRILL_SANDBOX_VERSION } from "./drill.js";
export { runRestore, restoreStatus, finishRestore } from "./restore.js";
export { fileRestoreRecords, restoreRecordKey } from "./restore-record.js";
export type { RestoreRecord, RestoreRecordStore, RestorePhase } from "./restore-record.js";
// RECOVERY.md:自有桶、托管 worker 的 Google Drive 目标、托管存储的下载三种目标共用 renderRunbook 这一份,
// 只有"文件在哪、怎么拿到"不同。授权 SQL 和 Auth 用户那几段也单独导出(老调用方)
export { recoveryGrantsSql } from "./grants.js";
export { authRecoveryText, renderRunbook, renderRecoveryDoc, renderIncrementalRecoveryDoc, MIN_INCREMENTAL_RESTORE_CLI } from "./recovery-doc.js";
export type { AuthRecoveryText, RecoveryDocPlace, RecoveryDocSource, RecoveryDocDownloadSource, RunbookContext, DownloadRunbookContext, RecoveryDocContext } from "./recovery-doc.js";
// 身份判定三件套对外导出:托管 worker 用它们与 app 侧 shared 的副本做同规则回归(交叉审查)
export { projectRefOf, assertNoHostOverride, libpqChildEnv } from "./restore-engine.js";
export { sameDatabaseTarget } from "./restore.js";
export { runEstimate, project } from "./estimate.js";
export { loadConfig, requireBucket } from "./config.js";
export {
  targetClient,
  resolveSnapshot,
  getObjectText,
  downloadToFile,
  hashObject,
} from "./snapshots.js";
// 快照位置接口:备份、演练、恢复都可以传入自己的实现(托管 worker 的 Google Drive 目标)
export { s3SnapshotStore, s3StorageSource } from "./snapshot-store.js";
export type {
  SnapshotStore,
  SnapshotWriter,
  SnapshotReader,
  DumpUpload,
  StorageFilesLocation,
  StorageObjectSource,
} from "./snapshot-store.js";
// 2.12.0:下载到本地的快照(托管存储下载脚本的产出)与 restore --from-dir
export { prepareDownloadedSnapshot, parseDownloadIndex, DOWNLOAD_INDEX_FILE } from "./dir-store.js";
export type { DownloadIndex, PreparedDownload } from "./dir-store.js";
// 2.12.0:Storage 复制的时间预算、停滞中止、写请求计数(runBackup 的 opts.storage)
export { StorageSyncError, STORAGE_KEY_MAX_BYTES, STORAGE_STALL_MS, describeStorageError } from "./storage.js";
export type { StorageSyncOptions, StorageNotCopiedReason, StoragePartial } from "./storage.js";
export { STORAGE_NOT_COPIED_REASONS } from "./manifest.js";

export type {
  BackupConfig,
  LoadedBackupConfig,
  StorageConfig,
  SupabaseStorageConfig,
} from "./config.js";
export type {
  AuthPolicyInfo,
  AuthSection,
  AuthTriggerInfo,
  BucketAttrs,
  ExtensionInfo,
  Manifest,
  StorageFile,
  TableStat,
} from "./manifest.js";
// 2.10.0:Auth 用户备份。库调用方在 BackupConfig.auth 里显式传值才打开(不传 = 关闭,备份与之前一致)
export type { AuthMode } from "./auth-backup.js";
export type { GrantedObject, GrantRestore } from "./grants.js";
export type { DrillReport, DrillCheck, DrillSupervision, DrillPhase } from "./drill.js";
export type { AuthDrillReport } from "./auth-drill.js";
export type { OrphanedForeignKey } from "./orphaned-foreign-keys.js";
export type { RestoreResult, RestoreAuthResult, RestoreStatus } from "./restore.js";
export type { EgressPricing, EgressProjection } from "./estimate.js";

export { parseDecimal, formatDecimal } from "./incr/digits.js";
export {
  parseIncrementalManifest,
  parseCatalog,
  parseDigests,
  serializeDigests,
  parsePointStatus,
  parseChainBase,
} from "./incr/format.js";
export type {
  IncrementalManifest,
  FileRef,
  ChainRef,
  TableEntry,
  FullReason,
  Catalog,
  CatalogTable,
  Digests,
  BucketSum,
  TruthSum,
  PointStatus,
  ChainBase,
} from "./incr/format.js";
export { planRestore, ChainRefusal } from "./incr/plan.js";
// 全量 manifest 的解析器(规划读基线时用的同一个):worker 回放前先拿它核演练下载的那份,
// 不合的算演练输入问题,不当成链坏了
export { parseManifest } from "./manifest.js";
export type { ChainSource, PlannedTable, RestorePlan } from "./incr/plan.js";
export { deleteBucketSql } from "./incr/bucket-sql.js";
export { replayChain } from "./incr/replay.js";
export type { ReplayAuth, ReplayDatabase, ReplayInputs } from "./incr/replay.js";
// 恢复一个增量点到空的目标库(CLI restore 和托管恢复共用;结果和 runRestore 只恢复数据库时同一个形状)
export { restoreIncrementalPoint, isIncrementalManifestText } from "./incr/restore-point.js";
export type { IncrementalRestoreOptions, IncrementalPointRef } from "./incr/restore-point.js";
export { s3ChainObjects } from "./incr/chain-objects.js";
export type { ChainObjects } from "./incr/chain-objects.js";
// 增量备份给引擎的钩子(主 dump 导入调用方持有的快照、字节流副本)
export type { IncrementalHooks } from "./backup.js";
export { pgDumpConnection } from "./backup.js";
// 增量备份的影子期在 worker 里用 pg_restore 读 dump:和演练、恢复同一道安全版本检查
export { guardArchiveTool } from "./pgbin.js";
