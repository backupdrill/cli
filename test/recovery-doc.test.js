import { test } from "node:test";
import assert from "node:assert/strict";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";

const manifest = {
  schemaVersion: 2,
  tool: "backupdrill-cli",
  toolVersion: "1.1.0",
  createdAt: "2026-07-25T00:00:00.000Z",
  projectName: "demo",
  database: {
    serverVersion: "17.6",
    pgDumpVersion: "pg_dump (PostgreSQL) 18.4",
    schemas: ["public"],
    tableCount: 7,
    estimatedRowTotal: 398,
    tables: [{ schema: "public", name: "customers", estimatedRows: 50 }],
    extensions: [{ name: "pg_trgm", version: "1.6", schema: "extensions" }],
  },
  dump: {
    key: "backupdrill/demo/2026-07-25T00-00-00-000Z/dump.pgcustom",
    format: "custom",
    bytes: 19111,
    sha256: "abc123def456",
  },
  storage: {
    buckets: [{ name: "avatars", public: false, fileSizeLimit: null, allowedMimeTypes: null }],
    fileCount: 3,
    totalBytes: 4096,
    files: [],
  },
};
const ctx = {
  snapshot: "2026-07-25T00-00-00-000Z",
  bucket: "my-backups",
  endpoint: "https://acct.r2.cloudflarestorage.com",
  region: "auto",
  prefix: "backupdrill",
  projectName: "demo",
};

test("手册与 manifest 一致:对象键、校验和、扩展、快照坐标全部出现", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  assert.ok(doc.includes(manifest.dump.key), "dump 对象键");
  assert.ok(doc.includes(manifest.dump.sha256), "归档校验和(供 shasum 对照)");
  assert.ok(doc.includes('create extension if not exists "pg_trgm" schema "extensions" cascade;'), "扩展预装 SQL");
  assert.ok(doc.includes("--snapshot 2026-07-25T00-00-00-000Z"), "CLI 命令带快照坐标");
  assert.ok(doc.includes("--confirm-target <target-ref>"), "命令含确认门(2.0 必填)");
  assert.ok(doc.includes("--database"), "命令用意图旗标而非凭据 flag");
  assert.ok(!doc.includes("--target-database-url"), "凭据 flag 已移除,手册不得再教");
  assert.ok(doc.includes("read -rs BACKUPDRILL_TARGET_DATABASE_URL"), "凭据经隐藏输入,不进历史");
  assert.ok(doc.includes("--endpoint https://acct.r2.cloudflarestorage.com"), "CLI 命令带端点");
  assert.ok(doc.includes("storage/<bucket>/<key>"), "Storage 布局说明");
});

const TARGET = "postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt";

test("手动恢复是单事务:先拿掉目标已有 schema 的 CREATE SCHEMA,再整体恢复;出错回滚;无 --clean", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  const restoreLine = "pg_restore --single-transaction --exit-on-error --no-owner --no-privileges -L database.list";
  assert.ok(doc.includes(restoreLine));
  assert.ok(!doc.slice(doc.indexOf(restoreLine), doc.indexOf(restoreLine) + 300).includes("--clean"), "手动命令不得含 --clean");
  assert.ok(!doc.includes('schema "public" already exists'), "单事务下不再有可忽略的报错");
  // 和 CLI 一样问目标库已有哪些 schema:按 pg_restore 写出的 CREATE SCHEMA 语句比(目录行里名字和属主都可能带空格,拆不准)
  assert.ok(doc.includes(`create=$(pg_restore -O -L "$work/entry.list" -f - dump.pgcustom | sed -n '/^CREATE SCHEMA /,$p')`));
  assert.ok(doc.includes("where starts_with(:'create', c.s || E'\\n'));"));
  // 中间文件都在 mktemp -d 的目录里,退出时整个删掉;写完才改名:失败时没有 database.list
  assert.ok(doc.includes(`  work=$(mktemp -d backupdrill-restore.XXXXXX)\n  trap 'rm -rf "$work"' EXIT\n  rm -f database.list\n`));
  assert.ok(doc.includes('mv "$work/database.list" database.list'));
  // 恢复在 set -e 的子 shell 里:失败时不打印 committed,退出码也不被后面的命令盖掉;密码随子 shell 消失
  assert.ok(doc.includes(`    --dbname "${TARGET}" dump.pgcustom\n  echo "restore committed"\n)`));
  assert.ok(doc.includes("An error before the commit rolls the restore back: the snapshot's tables aren't\nleft on the target, but the extensions from step 2 stay installed, and a sequence"));
  assert.match(doc, /connection drops during the commit,\s+reconnect and check for one of the snapshot's tables that\s+wasn't on the target\s+before\./);
  assert.ok(doc.includes('fails with `is not present in table "users"`'), "按报错原文判断缺用户");
  assert.ok(doc.includes("42501"), "不补授权的后果说明");
});

test("手动连接都校验证书:verify-full + Supabase 根证书,证书只写一次,在第一个连目标的块之前", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  assert.ok(doc.includes(`"${TARGET}"`));
  assert.ok(!/postgres"/.test(doc), "没有不校验证书的连接串");
  // 和 CLI 一样不走 GSSAPI 加密绕开 TLS;用环境变量,12 之前的客户端不认连接串里的 gssencmode
  assert.equal(doc.split("export PGGSSENCMODE=disable").length, 3, "列清单和恢复两个块都设");
  assert.equal(doc.split("cat > supabase-ca.crt <<'PEM'\n-----BEGIN CERTIFICATE-----").length, 2);
  assert.ok(doc.indexOf("cat > supabase-ca.crt") > doc.indexOf("4. Restore the database"));
  assert.ok(doc.indexOf("cat > supabase-ca.crt") < doc.indexOf("read -rs PGPASSWORD"));
});

test("备份范围里有新项目自带、已经有表的 schema(auth、storage、realtime):如实说照做会回滚,给联系方式", () => {
  const plain = renderRecoveryDoc(manifest, ctx);
  assert.doesNotMatch(plain, /A new Supabase project already\s+has th/);
  const withStorage = renderRecoveryDoc({ ...manifest, database: { ...manifest.database, schemas: ["public", "storage", "realtime"] } }, ctx);
  assert.ok(withStorage.includes("This snapshot's schema list includes `storage` and `realtime`. A new Supabase project already\n   has those schemas, with tables of its own: if the dump creates any of those\n   tables again, the restore rolls back there."));
  assert.ok(withStorage.includes("If that happens, email\n   support@backupdrill.com with the project name and the snapshot time."));
});

test("授权那一步:有记录照记录给语句,旧快照给 Supabase 以前的默认授权并提醒收回", () => {
  const legacy = renderRecoveryDoc(manifest, ctx);
  assert.ok(legacy.includes("grant all on all tables in schema public to anon, authenticated, service_role;"));
  assert.ok(legacy.includes("revoke it on any table you had kept private"));
  const recorded = renderRecoveryDoc(
    {
      ...manifest,
      database: {
        ...manifest.database,
        grants: [{ kind: "table", schema: "public", name: "customers", privileges: { authenticated: ["SELECT"] } }],
      },
    },
    ctx
  );
  // 先按恢复后的目录收权,再逐条授回;整段是一个 DO 块(SQL 编辑器里一条出错不至于整段回滚)
  assert.ok(recorded.includes("revoke all on %s %I.%I from public, anon, authenticated, service_role"));
  assert.ok(recorded.includes('$g$grant select on table "public"."customers" to "authenticated"$g$'));
  assert.ok(recorded.includes("array['public']::text[]"));
  assert.ok(!recorded.includes("grant all on all tables"), "有记录时不给笼统授权");
});

test("诚实边界:未覆盖项明示;零秘密(占位符而非真实连接串)", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  assert.ok(/Auth users\/sessions, secret values, Edge Function/.test(doc), "未覆盖清单");
  assert.ok(!/BACKUPDRILL_TARGET_DATABASE_URL="/.test(doc), "不再教用户把连接串写进 export 行");
  assert.ok(!/postgresql:\/\/[^<\s]+:[^<\s]+@/.test(doc), "不得出现带凭据形态的连接串");
});

test("DB-only 快照与无端点(AWS)形态:对应行如实变化", () => {
  const dbOnly = renderRecoveryDoc(
    { ...manifest, storage: null },
    { ...ctx, endpoint: undefined }
  );
  assert.ok(dbOnly.includes("database-only snapshot"));
  assert.ok(!dbOnly.includes("--endpoint"), "无端点时 CLI 命令不带 --endpoint");
});

test("命令带 region;含空格的项目名被安全引用(不拆参、不改写命令)", () => {
  const doc = renderRecoveryDoc(manifest, { ...ctx, projectName: "My Cool App; rm -rf /" });
  assert.ok(doc.includes("--region auto"));
  assert.ok(doc.includes("--project-name 'My Cool App; rm -rf /'"), "空格与元字符必须单引号包裹");
});

test("DB-only 快照:不索要 service-role key、不出现 Storage 旗标", () => {
  const doc = renderRecoveryDoc({ ...manifest, storage: null }, ctx);
  assert.ok(!doc.includes("BACKUPDRILL_TARGET_SERVICE_ROLE_KEY"));
  assert.ok(!doc.includes("--target-supabase-url"));
  assert.ok(doc.includes("--database"));
});

test("pg_restore 版本口径跟随归档写入工具:dump 工具比服务端新时取较大值", () => {
  const doc = renderRecoveryDoc(manifest, ctx); // server 17.6, pg_dump 18.4
  assert.ok(doc.includes("restore with pg_restore 18 or newer"), "须按 max(dump 工具, 服务端) 指引");
});

test("手动 pg_restore 命令经 PGPASSWORD:URL 无密码、密码不进 argv", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  assert.ok(doc.includes("IFS= read -rs PGPASSWORD || exit; export PGPASSWORD"), "隐藏式输入,不进历史");
  assert.ok(doc.includes('postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full'));
});

test("手册:只备 public 时写明先搬 auth.users;转储自带 auth 时不写", () => {
  const doc = renderRecoveryDoc(manifest, ctx);
  assert.match(doc, /foreign key into `auth\.users`/);
  assert.match(doc, /\*\*before\*\* restoring/);
  assert.ok(doc.includes("copy the Auth users into the new project,\nkeeping their original IDs, **before** restoring"));
  assert.ok(doc.includes("it skips keys marked `NOT VALID` and, from\nPostgreSQL 18, `NOT ENFORCED`"));
  // 预检要带 --database 才查数据库:指向带 --database 的那条 CLI 命令,不再写一条不带的
  assert.ok(doc.includes("run with `--dry-run` added (it needs\n`--database` and the target connection string)"));
  assert.doesNotMatch(doc, /backupdrill restore --dry-run/);
  assert.ok(doc.includes("look for `references outside the backup` in its output"), "指给读者 dry-run 输出里该看哪一行");
  // 只认 auth.users 本身(带不带引号都认),不会连 auth.users_archive 一起找出来;-B1 带出表名
  assert.ok(doc.includes(`pg_restore --section=post-data -f - dump.pgcustom | grep -B1 -E 'REFERENCES "?auth"?\\."?users"?\\('`));
  // 旧项目和用户都没了:删掉对应的 FK CONSTRAINT 行也能把数据恢复出来
  assert.ok(doc.includes("`FK CONSTRAINT <schema> <table> <name>` lines from it, and the\n`COMMENT <schema> CONSTRAINT <name> ON <table>` line of any key that has a comment,\nbefore running the restore"));
  const withAuth = renderRecoveryDoc(
    { ...manifest, database: { ...manifest.database, schemas: ["public", "auth"] } },
    ctx
  );
  assert.doesNotMatch(withAuth, /\*\*before\*\* restoring/);
});

test("renderRunbook:桶的手册和 renderRecoveryDoc 逐字相同;Google Drive 版只换文件位置、不给 CLI", async () => {
  const { renderRunbook } = await import("../dist/recovery-doc.js");
  const bucketSource = { kind: "bucket", bucket: ctx.bucket, endpoint: ctx.endpoint, region: ctx.region, prefix: ctx.prefix };
  assert.equal(
    renderRunbook(manifest, { snapshot: ctx.snapshot, projectName: ctx.projectName, source: bucketSource }),
    renderRecoveryDoc(manifest, ctx)
  );
  const dbOnly = { ...manifest, storage: null };
  const drive = renderRunbook(dbOnly, { snapshot: ctx.snapshot, projectName: "demo", source: { kind: "drive", folderPath: "BackupDrill/a`b (1a2b)/x" } });
  // 文件夹路径是用户起的项目名拼出来的,带反引号也不能把格式弄断
  assert.ok(drive.includes("This file sits in the same Google Drive folder as the backup it describes:\n`` BackupDrill/a`b (1a2b)/x ``."));
  assert.ok(drive.includes("- **Database dump**: `dump.pgcustom` in this folder"));
  assert.ok(drive.includes("- **Storage files**: none. Google Drive backups contain the database only."));
  assert.ok(drive.includes("- **Machine-readable inventory**: `manifest.json` in this folder"));
  assert.ok(drive.includes("3. Download `dump.pgcustom` from this Google Drive folder, then verify it:"));
  // 开源 CLI 读不了 Drive:不给 CLI 一节、不给 backupdrill restore,也没有 Storage 一节
  assert.ok(!drive.includes("## Easiest path") && !drive.includes("## The BackupDrill CLI"));
  assert.doesNotMatch(drive, /backupdrill restore/);
  assert.ok(!drive.includes("## Restore Storage files"));
  // 第 4 步和桶的一样(单事务、证书、清单),只少了 CLI 那一句
  const step4 = (doc) => doc.slice(doc.indexOf("4. Restore the database"), doc.indexOf("\n5. Set the grants"));
  const bucketStep4 = step4(renderRecoveryDoc(dbOnly, ctx));
  assert.ok(bucketStep4.includes(" `backupdrill restore` can add such a\nkey as `NOT VALID`"));
  assert.equal(
    step4(drive),
    bucketStep4.replace(/ `backupdrill restore` can add such a\nkey as `NOT VALID`[\s\S]*?and keys it can't match to the archive's list\./, "")
  );
});

test("renderRunbook:带 Auth 的快照在 Google Drive 里写文件夹里的文件名,单事务脚本和桶的同一份", async () => {
  const { renderRunbook, authRecoveryText } = await import("../dist/recovery-doc.js");
  const withAuth = {
    ...manifest,
    storage: null,
    auth: {
      status: "included",
      dump: { key: "backupdrill/demo/s/auth.dump", format: "custom", bytes: 10, sha256: "y" },
      rows: { users: 1, identities: 1 },
      passwordHashes: { none: 1, portable: 0, encrypted: 0, unrecognized: 0 },
      anonymousUsers: 0,
      ssoUsers: 0,
      mfaUsers: 0,
      triggers: [],
      policies: [],
    },
  };
  const drive = renderRunbook(withAuth, { snapshot: ctx.snapshot, projectName: "demo", source: { kind: "drive", folderPath: "f" } });
  const folder = authRecoveryText(withAuth, { kind: "folder", name: "Google Drive folder" });
  assert.ok(drive.includes(folder.included.restoreSteps));
  assert.ok(drive.includes("3. Download `dump.pgcustom` and `auth.dump` from this\n   Google Drive folder"));
  assert.doesNotMatch(drive, /backupdrill restore/);
});
