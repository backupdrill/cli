#!/usr/bin/env node
import { Command } from "commander";
import { loadConfig, resolvePingUrl, type LoadedBackupConfig } from "./config.js";
import { backupSummary, createPinger, drillOutcome, incompleteBackupSummary, pingMessageOf, sensitiveValuesOf } from "./ping.js";
import { runBackup } from "./backup.js";
import { runEstimate, type EgressPricing } from "./estimate.js";
import { runDrill } from "./drill.js";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { runRestore, NO_SOURCE_DATABASE, restoreStatus, finishRestore } from "./restore.js";
import { fileRestoreRecords } from "./restore-record.js";
import { prepareDownloadedSnapshot, type PreparedDownload } from "./dir-store.js";
import { recordDrillOutcome } from "./drill-record.js";
import { DEFAULT_EXPORTER_PORT, startExporter } from "./exporter.js";
import { exitCleanlyOnSignals, interrupted } from "./interrupt.js";

/** 隐藏式秘密输入(PRD §5.3.1):终端不回显;无 TTY(CI/脚本)时明确要求走环境变量。 */
async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      `${label} is required — set the environment variable (no TTY available for a prompt).`
    );
  }
  const muted = new Writable({ write: (_chunk, _enc, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  process.stderr.write(`${label} (hidden): `);
  try {
    const value = (await rl.question("")).trim();
    process.stderr.write("\n");
    if (!value) throw new Error(`${label} was empty.`);
    return value;
  } finally {
    rl.close();
  }
}
import { log } from "./log.js";
import { TOOL_VERSION } from "./version.js";

// Supabase egress 定价表(2026-07-10 核实,来源见 README「Egress & cost」)。
// 备份流量 100% 未缓存,故用 uncached 单价 $0.09/GB;included 用 uncached 额度。
// Free 永不计费:超额走 Fair Use 流程(通知 → 宽限期 → 限制),持续大备份不可行;
// 只有 Pro 有 Spend Cap(默认开,超额不计费、持续超额被限,关掉才计费);Team 没有 Spend Cap,超额直接计费。
const EGRESS_PRICING: Record<"free" | "pro" | "team", EgressPricing> = {
  free: { planLabel: "Free", includedGb: 5, pricePerGb: 0.09, hardCap: true },
  pro: { planLabel: "Pro", includedGb: 250, pricePerGb: 0.09, hardCap: false, spendCap: true },
  team: { planLabel: "Team", includedGb: 250, pricePerGb: 0.09, hardCap: false, spendCap: false },
};

// backup 和 drill 共用:按 Healthchecks.io 的约定报告开始、成功、失败
const PING_FLAG = "--ping-url <url>";
const PING_HELP =
  "Healthchecks.io ping URL (or BACKUPDRILL_PING_URL): pings <url>/start, then <url> on " +
  "success or <url>/fail on failure. A ping that fails only prints a warning";

const program = new Command();

program
  .name("backupdrill")
  .description(
    "Back up a Supabase project — Postgres database and Storage files — " +
      "to your own S3/R2/B2 bucket, with a checksummed manifest.\n\n" +
      "Want scheduling, restore drills, and alerts? → https://backupdrill.com"
  )
  .version(TOOL_VERSION);

program
  .command("backup")
  .description("Run a one-off backup to your own bucket")
  .option("-c, --config <path>", "path to a JSON config file", "backupdrill.config.json")
  .option("--database-url <url>", "Supabase Session Pooler connection string")
  .option("--project-name <name>", "readable name for this project (used in the object key)")
  .option(
    "--schema <name...>",
    "schema patterns to back up (default: public only). Unquoted ASCII letters fold to lowercase; " +
      "use * and ? as wildcards, or '\"Sales\"' for an exact match. Leave out the database name"
  )
  .option("--bucket <name>", "target S3/R2/B2 bucket")
  .option("--endpoint <url>", "S3-compatible endpoint (required for R2/B2; omit for AWS S3)")
  .option("--region <region>", "bucket region (default: auto)")
  .option("--prefix <prefix>", "key prefix inside the bucket (default: backupdrill)")
  // 先定义 --auth 再定义 --no-auth:两个都不传时值是 undefined(= 默认行为),而不是 true
  .option(
    "--auth",
    "require the Supabase Auth users (auth.users + auth.identities) in the backup, or BACKUPDRILL_AUTH=on; " +
      "if they can't be included the database backup still completes and the command exits with code 3. " +
      "By default they're included when possible; BACKUPDRILL_AUTH or the config file can change that"
  )
  .option("--no-auth", "don't back up the Supabase Auth users (emails, password hashes, sign-in methods), or BACKUPDRILL_AUTH=off")
  .option(PING_FLAG, PING_HELP)
  .action(async (opts) => {
    const ping = createPinger(await resolvePingUrl({ flag: opts.pingUrl, configPath: opts.config }));
    await ping.start();
    let config: LoadedBackupConfig | undefined;
    try {
      config = await loadConfig({
        configPath: opts.config,
        overrides: {
          databaseUrl: opts.databaseUrl,
          projectName: opts.projectName,
          schemas: opts.schema,
          auth: opts.auth,
          storage: {
            bucket: opts.bucket,
            endpoint: opts.endpoint,
            region: opts.region,
            prefix: opts.prefix,
          },
        },
      });
      const manifest = await runBackup(config);
      const tables = `${manifest.database.tableCount} tables`;
      const partial = manifest.storage?.partial;
      // Storage 没备全时不说 "Backup complete":先说 Storage 的问题,再说数据库存好了
      if (manifest.storageFailure) {
        log.warn(`Storage backup failed. Database saved (${tables}).`);
      } else if (partial) {
        log.warn(`Storage backup incomplete. Copied ${partial.copied} of ${partial.total} Storage files. Database saved (${tables}).`);
      } else {
        log.ok(`Backup complete — ${tables}${manifest.storage ? ` + ${manifest.storage.fileCount} Storage files` : " (database only)"}.`);
      }
      // 只有显式要求 Auth(--auth / BACKUPDRILL_AUTH=on)而它没备上,才让这次运行报失败:
      // 数据库备份照样完成;退出码 3 与"整个备份失败"的 1 区分开。默认情况下做不了只打警告,
      // 升级到这个版本的定时任务不会因此变红
      // (显式要求时 planAuth 把所有"做不了"都记成 failed;只有主 dump 已经带上两张 Auth 表时记 skipped——数据就在主 dump 里)
      const authRequiredButMissing = config.auth === "on" && manifest.auth?.status === "failed";
      // 2.12.0 起 Storage 失败或只复制了一部分时数据库照样备完;同样用退出码 3 区分,定时任务能看见
      const storageIncomplete = Boolean(manifest.storageFailure || manifest.storage?.partial);
      // stdout 输出机器可读结果,便于在 CI / GitHub Action 里消费
      process.stdout.write(
        JSON.stringify(
          authRequiredButMissing || storageIncomplete
            ? {
                ok: false,
                database: { ok: true },
                ...(authRequiredButMissing ? { auth: manifest.auth } : {}),
                ...(storageIncomplete
                  ? { storage: manifest.storageFailure ? { failed: manifest.storageFailure } : { partial: manifest.storage?.partial } }
                  : {}),
                manifest,
              }
            : { ok: true, manifest }
        ) + "\n"
      );
      if (authRequiredButMissing || storageIncomplete) {
        process.exitCode = 3;
        await ping.fail(
          incompleteBackupSummary(manifest, authRequiredButMissing),
          sensitiveValuesOf(config, opts.databaseUrl)
        );
      } else {
        await ping.success(backupSummary(manifest));
      }
    } catch (error) {
      const message = (error as Error).message;
      log.error(message);
      process.exitCode = 1;
      await ping.fail(
        `backupdrill ${TOOL_VERSION}: backup failed. ${pingMessageOf(error)}`,
        sensitiveValuesOf(config, opts.databaseUrl)
      );
    }
  });

program
  .command("drill")
  .description(
    "Restore a snapshot into an ephemeral Postgres and prove it comes back (needs Docker)"
  )
  .option("-c, --config <path>", "path to a JSON config file", "backupdrill.config.json")
  .option("--snapshot <timestamp>", "which snapshot to drill (default: latest)")
  .option("--bucket <name>", "bucket the backups live in")
  .option("--endpoint <url>", "S3-compatible endpoint (for R2/B2)")
  .option("--region <region>", "bucket region")
  .option("--prefix <prefix>", "key prefix inside the bucket (default: backupdrill)")
  .option("--project-name <name>", "project name used in the object key")
  .option("--verify-all-files", "checksum every Storage file, not just a sample")
  .option(
    "--check-cmd <command>",
    "after structural checks pass, run your own smoke test against the restored sandbox " +
      "(connection string in BACKUPDRILL_SANDBOX_URL; exit 0 = pass, reported as 'app checks'). " +
      "Note: connects as the sandbox superuser, so RLS policies are NOT enforced — " +
      "verify data and business invariants here, not RLS behavior"
  )
  .option("--keep", "if the drill fails, keep the sandbox container running for inspection")
  .option(PING_FLAG, PING_HELP)
  .option(
    "--record",
    "write the outcome as a small JSON file in <prefix>/<project>.drills/, where " +
      "`backupdrill exporter` reads it. Needs write access to the bucket"
  )
  .action(async (opts) => {
    // Ctrl+C / SIGTERM:删掉沙箱容器、停掉 --check-cmd 和 pg_restore、删下载的 dump,再以 130/143 退出
    const stopHandlingSignals = exitCleanlyOnSignals("drill");
    const ping = createPinger(await resolvePingUrl({ flag: opts.pingUrl, configPath: opts.config }));
    await ping.start();
    // config 放在 try 外面:出错时 /fail 要用它抹敏感值,--record 要用它记一笔"没通过"
    let config: LoadedBackupConfig | undefined;
    try {
      if (opts.checkCmd !== undefined && !String(opts.checkCmd).trim()) {
        throw new Error(
          "--check-cmd is empty (did an env var fail to expand?) — refusing to run a drill " +
            "that would report a check that never executes"
        );
      }
      config = await loadConfig({
        configPath: opts.config,
        overrides: {
          projectName: opts.projectName,
          // drill 只读桶,不连源库;给 databaseUrl 占位以通过校验
          databaseUrl: "postgresql://unused",
          storage: {
            bucket: opts.bucket,
            endpoint: opts.endpoint,
            region: opts.region,
            prefix: opts.prefix,
          },
        },
      });
      const report = await runDrill(config, {
        snapshot: opts.snapshot,
        verifyAllFiles: opts.verifyAllFiles,
        appCheckCommand: opts.checkCmd,
        keepSandboxOnFailure: opts.keep,
      });
      // 被打断的演练不出报告、不 ping、不记录:信号处理在收尾,完了会以 130/143 退出
      if (interrupted()) return;
      console.error("");
      for (const c of report.checks) {
        console.error(`  ${c.pass ? "✓" : "✗"} ${c.name} — ${c.detail}`);
      }
      console.error("");
      log[report.pass ? "ok" : "error"](
        `Drill ${report.pass ? "PASSED" : "FAILED"} — snapshot ${report.snapshot}, ` +
          `${report.restoredTableCount} tables / ${report.restoredRowTotal.toLocaleString()} rows ` +
          `restored in ${report.restoreSeconds}s`
      );
      process.stdout.write(JSON.stringify({ ok: report.pass, report }) + "\n");
      if (opts.record) await recordDrillOutcome(config, report);
      const outcome = drillOutcome(report);
      if (outcome.pass) {
        await ping.success(outcome.text);
      } else {
        process.exitCode = 1;
        await ping.fail(outcome.text, sensitiveValuesOf(config));
      }
    } catch (error) {
      if (interrupted()) return;
      const message = (error as Error).message;
      log.error(message);
      process.exitCode = 1;
      // 没装 Docker、桶里没快照这类中途失败也算一次没通过的演练;配置都没读成就无处可记
      if (opts.record && config) await recordDrillOutcome(config, null);
      await ping.fail(
        `backupdrill ${TOOL_VERSION}: drill failed. ${pingMessageOf(error)}`,
        sensitiveValuesOf(config)
      );
    } finally {
      stopHandlingSignals();
    }
  });

program
  .command("restore")
  .description(
    "Recover a snapshot into a FRESH Supabase project: database via the drill-grade engine, " +
      "Storage files uploaded back (or downloaded locally). Start with --dry-run."
  )
  .option("-c, --config <path>", "path to a JSON config file", "backupdrill.config.json")
  .option(
    "--database",
    "restore the database — connection string via env BACKUPDRILL_TARGET_DATABASE_URL or a hidden prompt " +
      "(2.0: the credential-bearing --target-database-url flag was removed; argv is visible to every process)"
  )
  .option(
    "--target-supabase-url <url>",
    "target project URL (https://<ref>.supabase.co) to upload Storage files into; " +
      "service-role key via env BACKUPDRILL_TARGET_SERVICE_ROLE_KEY or a hidden prompt"
  )
  .option("--confirm-target <ref>", "type the TARGET project ref to confirm writing to it")
  .option(
    "--dry-run",
    "run every read-only preflight check and write nothing (downloads the dump to check it, " +
      "including foreign keys that point outside the backup)"
  )
  .option(
    "--acknowledge-unverified-source",
    "proceed although the source identity cannot be verified (legacy snapshot without config) — " +
      "same-source protection is inert; double-check the target first"
  )
  .option(
    "--status",
    "read-only: for a restore with Auth users into this target, say whether it committed and what's left to do"
  )
  .option(
    "--finish",
    "for a restore with Auth users that committed, do the steps after the commit that didn't finish (grants, foreign keys); safe to run again"
  )
  .option(
    "--skip-auth",
    "don't restore the snapshot's Auth users; restore the database the way 2.9 did (for example when you " +
      "copied the users into the target yourself)"
  )
  .option("--storage-dir <path>", "local directory to write Storage files to (when not uploading)")
  .option(
    "--from-dir <path>",
    "restore from a BackupDrill download folder instead of from a bucket. Files are checked against the manifest " +
      "before anything is written to the target; with --finish, only the manifest and the database dump"
  )
  .option("--snapshot <timestamp>", "which snapshot to restore (default: latest)")
  .option("--bucket <name>", "bucket the backups live in")
  .option("--endpoint <url>", "S3-compatible endpoint (for R2/B2)")
  .option("--region <region>", "bucket region")
  .option("--prefix <prefix>", "key prefix inside the bucket (default: backupdrill)")
  .option("--project-name <name>", "project name used in the object key")
  .action(async (opts) => {
    let prepared: PreparedDownload | null = null;
    try {
      // restore --status / --finish:只针对带 Auth 的恢复,按这台机器上的恢复记录查结果、接着做。
      // --status 只读、只要目标连接串,放在读配置之前:不需要桶的凭据
      if (opts.status || opts.finish) {
        if (opts.status && opts.finish) throw new Error("use --status or --finish, not both");
        if (opts.finish && opts.dryRun) {
          throw new Error("--finish writes to the target; for a read-only look use --status instead of --dry-run");
        }
      }
      let statusTarget: string | undefined;
      if (opts.status || opts.finish) {
        statusTarget =
          process.env.BACKUPDRILL_TARGET_DATABASE_URL?.trim() ||
          (await promptSecret("Target database connection string (BACKUPDRILL_TARGET_DATABASE_URL)"));
      }
      if (opts.status) {
        const status = await restoreStatus({ targetDatabaseUrl: statusTarget!, restoreRecords: fileRestoreRecords() });
        console.log(JSON.stringify(status));
        const finished = status.transaction === "committed" && status.phase === "done";
        (finished ? log.ok : log.warn)(
          status.recorded
            ? `${status.target}: snapshot ${status.snapshot}, transaction ${status.xid} ${status.transaction} — ${status.next}`
            : `${status.target}: ${status.next}`
        );
        return;
      }
      // --from-dir:快照在本地目录里,不连任何桶。桶参数一并给出说明用法混了,直接拒绝
      if (opts.fromDir && (opts.bucket || opts.endpoint || opts.region || opts.prefix)) {
        throw new Error("--from-dir restores from a downloaded folder; drop --bucket/--endpoint/--region/--prefix");
      }
      // 源库连接串不再无条件屏蔽:配置/环境里有真实源时,runRestore 的同源阻断门
      // 要拿它比对;纯 flag 驱动(无任何源配置)才退回占位符
      const overrides = {
        projectName: opts.projectName,
        // --from-dir 不读桶:给 loadConfig 填上不会被用到的桶字段,一台什么都没配的机器也能恢复
        storage: opts.fromDir
          ? { bucket: "from-dir", accessKeyId: "from-dir", secretAccessKey: "from-dir" }
          : {
              bucket: opts.bucket,
              endpoint: opts.endpoint,
              region: opts.region,
              prefix: opts.prefix,
            },
      };
      let config;
      try {
        config = await loadConfig({ configPath: opts.config, overrides });
      } catch (error) {
        if (!/databaseUrl/.test((error as Error).message)) throw error;
        config = await loadConfig({
          configPath: opts.config,
          overrides: { ...overrides, databaseUrl: NO_SOURCE_DATABASE },
        });
      }
      // --from-dir:写任何东西之前把下载的文件固定下来、逐个核对(dry-run 也核对:预检要回答"这份下载能不能用")。
      // 不为删暂存目录接管 Ctrl+C / SIGTERM:清理期间恢复流程还活着,会接着往目标写(第 5 轮审查);
      // 收到信号就照 Node 默认立即退出,暂存副本留在系统临时目录(0700)
      prepared = opts.fromDir
        ? await prepareDownloadedSnapshot(opts.fromDir, { scope: opts.finish ? "database" : "all" })
        : null;
      if (prepared) {
        log.ok(`Downloaded snapshot ${prepared.snapshot}: ${prepared.files} file(s) match the backup's checksums`);
      }
      const store = prepared?.store;
      if (opts.finish) {
        const finished = await finishRestore(config, {
          targetDatabaseUrl: statusTarget!,
          confirmTarget: opts.confirmTarget,
          restoreRecords: fileRestoreRecords(),
          snapshot: opts.snapshot,
          store,
          // 给了目标 Storage 才是连同文件一起恢复,这时才建 Storage 访问规则(和 restore 同一个规矩)
          restoresStorage: Boolean(opts.targetSupabaseUrl),
        });
        console.log(JSON.stringify(finished));
        if ((finished.databaseChecks ?? []).some((c) => !c.pass) || finished.storagePolicies?.restored === false) process.exitCode = 1;
        return;
      }
      // 凭据形态(决策 D6,2.0 起):env 或隐藏式交互输入,绝不经 argv。
      // --database 只表达意图,秘密自身不上命令行
      // 秘密只随各自的意图旗标读取(评审第 9/10 轮):环境变量残留不能把 storage-only
      // 变成意外的数据库恢复,也不能把无 Storage 目标的运行拖进凭据配对检查;
      // 空串按缺失处理(误 export 空值不许静默吞掉一个显式请求)
      let targetDatabaseUrl: string | undefined;
      if (opts.database) {
        targetDatabaseUrl =
          process.env.BACKUPDRILL_TARGET_DATABASE_URL?.trim() ||
          (await promptSecret("Target database connection string (BACKUPDRILL_TARGET_DATABASE_URL)"));
      }
      let targetServiceRoleKey: string | undefined;
      if (opts.targetSupabaseUrl) {
        targetServiceRoleKey =
          process.env.BACKUPDRILL_TARGET_SERVICE_ROLE_KEY?.trim() ||
          (await promptSecret("Target service-role key (BACKUPDRILL_TARGET_SERVICE_ROLE_KEY)"));
      }
      const result = await runRestore(config, {
        store,
        targetDatabaseUrl,
        targetSupabaseUrl: opts.targetSupabaseUrl,
        targetServiceRoleKey,
        confirmTarget: opts.confirmTarget,
        dryRun: opts.dryRun,
        acknowledgeUnverifiedSource: opts.acknowledgeUnverifiedSource,
        storageDir: opts.storageDir,
        snapshot: opts.snapshot,
        skipAuth: opts.skipAuth,
        // 带 Auth 的恢复把事务号和进度记在本机,供 --status / --finish 用
        restoreRecords: fileRestoreRecords(),
      });
      // stdout = 机器可读通道(人读日志全在 stderr):完整结构化结果供脚本/报告消费
      console.log(JSON.stringify(result));
      if (result.dryRun) return; // 预检自行打印结论;走到这里 = 零 blocker
      const failedChecks = (result.databaseChecks ?? []).filter((c) => !c.pass);
      const rec = result.storageSummary?.reconcile;
      const storageProblems =
        (result.storageSummary?.filesFailed.length ?? 0) +
        (result.storageSummary?.checksumSample.mismatched.length ?? 0) +
        // 属性漂移进裁决(评审第 10 轮):访问行为与快照不一致不算干净恢复
        (result.storageSummary?.bucketAttrDrift.length ?? 0) +
        (rec ? rec.missing.length + rec.sizeMismatched.length + rec.extras : 0) +
        // 快照记了访问规则却没建上:文件回来了,应用里却谁都打不开
        (result.storagePolicies?.restored === false ? 1 : 0);
      const summary =
        `snapshot ${result.snapshot}: ` +
        `database ${result.restoredToDatabase ? "restored" : "skipped"}, ` +
        `${result.storageFilesWritten} Storage files ${result.storageSummary ? "uploaded to target" : "written"}` +
        (result.storageDir ? ` to ${result.storageDir}` : "");
      if (failedChecks.length || storageProblems) {
        log.error(
          `Restore finished with issues (${failedChecks.length} failed check(s), ` +
            `${storageProblems} storage problem(s)) — ${summary}`
        );
        process.exitCode = 1;
      } else {
        log.ok(`Restore complete — ${summary}`);
      }
    } catch (error) {
      log.error((error as Error).message);
      process.exitCode = 1;
    } finally {
      // 核对过的暂存副本在系统临时目录里,恢复结束就删
      await prepared?.cleanup();
    }
  });

program
  .command("estimate")
  .description("Measure your DB + Storage size and project monthly Supabase egress cost")
  .option("-c, --config <path>", "path to a JSON config file", "backupdrill.config.json")
  .option("--database-url <url>", "Supabase Session Pooler connection string")
  .option("--schema <name...>", "schema patterns to measure, same rules as backup --schema (default: public only)")
  .option("--plan <plan>", "your Supabase plan for the cost estimate: free | pro | team", "pro")
  .action(async (opts) => {
    try {
      const config = await loadConfig({
        configPath: opts.config,
        overrides: {
          databaseUrl: opts.databaseUrl,
          schemas: opts.schema,
          // estimate 不写数据,给目标桶占位以通过校验(仅用 databaseUrl + 源)
          storage: { bucket: "estimate", accessKeyId: "estimate", secretAccessKey: "estimate" },
        },
      });
      const pricing = EGRESS_PRICING[opts.plan as keyof typeof EGRESS_PRICING];
      if (!pricing) throw new Error(`Unknown plan "${opts.plan}". Use free | pro | team.`);
      await runEstimate(config, pricing);
    } catch (error) {
      log.error((error as Error).message);
      process.exitCode = 1;
    }
  });

program
  .command("exporter")
  .description(
    "Serve Prometheus metrics about the backups (and drills run with --record) in your bucket"
  )
  .option("-c, --config <path>", "path to a JSON config file", "backupdrill.config.json")
  .option("--bucket <name>", "bucket the backups live in")
  .option("--endpoint <url>", "S3-compatible endpoint (for R2/B2)")
  .option("--region <region>", "bucket region")
  .option("--prefix <prefix>", "key prefix inside the bucket (default: backupdrill)")
  .option("--project-name <name>", "project name used in the object key")
  .option(
    "--host <address>",
    "address to listen on; use 0.0.0.0 when Prometheus runs on another machine",
    "127.0.0.1"
  )
  .option("--port <port>", "port to listen on", String(DEFAULT_EXPORTER_PORT))
  .action(async (opts) => {
    try {
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`--port must be a whole number from 1 to 65535, got "${opts.port}"`);
      }
      const config = await loadConfig({
        configPath: opts.config,
        overrides: {
          projectName: opts.projectName,
          // exporter 只读桶,不连源库;给 databaseUrl 占位以通过校验
          databaseUrl: "postgresql://unused",
          storage: {
            bucket: opts.bucket,
            endpoint: opts.endpoint,
            region: opts.region,
            prefix: opts.prefix,
          },
        },
      });
      await startExporter(config, { host: opts.host, port });
    } catch (error) {
      log.error((error as Error).message);
      process.exitCode = 1;
    }
  });

program.parseAsync().catch((error) => {
  log.error((error as Error).message);
  process.exitCode = 1;
});
