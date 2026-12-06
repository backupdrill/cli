// Auth 用户备份(2.10.0)。头一条要求是不打扰现有备份:
//  - 库调用方不传 auth(= 关闭)时,pg_dump 的参数、上传的文件、manifest 都和之前逐字一致;
//  - 主 dump 永远不被 Auth 拖累:读不到、存储不支持、schemas 已含 auth、auth dump 失败、快照导入失败,
//    数据库备份都照常完成,Auth 段只记 skipped/failed。
// 真实 Postgres 上跑:auth 两张表照 Supabase 开着 RLS,只有 BYPASSRLS 的角色能读到行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { runBackup, mainDumpArgs, AUTH_TIMEOUTS } from "../dist/backup.js";
import { restorableAuthObjects, manualAuthObjects, redactValues, quotedName } from "../dist/auth-backup.js";
import { parseManifest } from "../dist/manifest.js";
import { authRecoveryText, markdownCode, renderRecoveryDoc, renderRunbook } from "../dist/recovery-doc.js";
import { AUTH_DDL, SETUP, sql, startPostgres } from "./auth-fixtures.js";

const x = promisify(execFile);
const realPgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}
const canRun = (await available("docker", ["version"])) && (await available(realPgDump, ["--version"]));
const canRunPsql = canRun && (await available("psql", ["--version"]));

test("mainDumpArgs: without a snapshot the arguments are exactly the pre-2.10 ones", () => {
  assert.deepEqual(mainDumpArgs(["public"]), ["--format=custom", "--no-owner", "--no-privileges", "--schema=public"]);
  assert.deepEqual(mainDumpArgs(["public", "audit"], "00000003-1"), [
    "--format=custom", "--no-owner", "--no-privileges", "--snapshot=00000003-1", "--schema=public", "--schema=audit",
  ]);
  // 用户写的模式原样交给 pg_dump(解析出的名字只给 manifest、授权和 Auth 判断用)
  assert.deepEqual(mainDumpArgs(['"Sales"', "a$b", "app_*"]), [
    "--format=custom", "--no-owner", "--no-privileges", '--schema="Sales"', "--schema=a$b", "--schema=app_*",
  ]);
});

test("restorable Auth objects: only enabled triggers with plain names whose function schema is backed up; never policies", () => {
  const trig = (name, enabled, functionSchema = "public") => ({ table: "users", name, enabled, functionSchema, functionName: "f" });
  const auth = {
    triggers: [
      trig("ok", "O"), trig("always", "A"), trig("off", "D"), trig("replica", "R"), trig("priv", "O", "private"), trig("it's", "O"),
      trig("ext", "O", "extensions"), // 平台 schema 里的函数可能是用户自己建的,新项目里没有
      { ...trig("when_private", "O"), dependencySchemas: ["public", "private"] }, // WHEN 里调了 private 的函数
    ],
    policies: [{ table: "users", name: "p", functionSchemas: [] }],
  };
  assert.deepEqual(restorableAuthObjects(auth, ["public"]).triggers.map((t) => t.name), ["ok"]);
  // 不加引号的名字按 pg_dump 的规则折成小写
  assert.deepEqual(restorableAuthObjects(auth, ["Public"]).triggers.map((t) => t.name), ["ok"]);
  // private 也备了:触发函数在 private 的、WHEN 里调 private 函数的,都能建了
  assert.deepEqual(restorableAuthObjects(auth, ["public", "private"]).triggers.map((t) => t.name), ["ok", "priv", "when_private"]);
  const notes = manualAuthObjects(auth, ["public"]).join("\n");
  for (const name of ["always", "off", "replica", "priv", "it's", "ext", "when_private"]) {
    assert.ok(notes.includes(JSON.stringify(name)), name);
  }
  assert.match(notes, /policy "p" on auth\.users isn't recreated automatically/);
});

test("RECOVERY.md never puts an object name into a shell command unless it is a plain identifier", () => {
  const evil = "x' ; touch /tmp/pwned ; '";
  const auth = {
    ...includedAuth(),
    triggers: [
      { table: "users", name: "on_signup", enabled: "O", functionSchema: "public", functionName: "f" },
      { table: "users", name: evil, enabled: "O", functionSchema: "public", functionName: "f" },
    ],
  };
  const doc = renderRecoveryDoc({ ...baseManifest(), auth }, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  const bash = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
  assert.ok(bash.includes("TRIGGER auth users on_signup"));
  assert.equal(bash.includes("pwned"), false);
  assert.ok(doc.includes(JSON.stringify(evil)), "the odd name is listed as a manual step instead");
  // 2.10.0 起 CLI 也恢复 Auth 用户:配方回来了,也有 --status / --finish 的说明
  assert.ok(doc.includes("backupdrill restore \\"), "the CLI restore recipe is there");
  assert.match(doc, /backupdrill restore --status/);
  assert.match(doc, /backupdrill restore --finish --confirm-target <target-ref>/);
});

test("the Auth CLI section names 2.14.1 as the minimum for buckets and BackupDrill downloads, like the download script", () => {
  const manifest = { ...baseManifest(), auth: includedAuth() };
  const bucket = renderRecoveryDoc(manifest, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  const download = renderRunbook(manifest, { snapshot: "s", projectName: "p", source: { kind: "download" } });
  for (const doc of [bucket, download]) {
    assert.match(doc, /`backupdrill restore` 2\.14\.1 and newer does step 4 for you/);
    assert.doesNotMatch(doc, /2\.1[02]\.0 and newer/);
  }
});

test("names from the catalog are shown safely: control characters escaped, Markdown never interpreted", () => {
  assert.equal(quotedName("plain"), '"plain"');
  assert.equal(quotedName('a"b\\c'), '"a\\"b\\\\c"');
  assert.equal(quotedName("x\ny\rz\tw\u0007\u009b\u2028"), '"x\\ny\\rz\\tw\\u0007\\u009b\\u2028"');
  // RECOVERY.md 里放进代码段:包住它的反引号比里面最长的一串多一个,两边各留一个空格
  const reason = `has ${quotedName("evil\n[click](https://example.com) <b>*x*</b> `code` ``x``")}`;
  const shown = markdownCode(reason);
  assert.equal(shown, `\`\`\` ${reason} \`\`\``);
  assert.equal(shown.includes("\n"), false);
  assert.equal(markdownCode("plain https://example.com"), "` plain https://example.com `");
  assert.equal(markdownCode("bell\u0007"), "` bell\\u0007 `");
});

test("redactValues: values that may be user data go, identifiers stay", () => {
  assert.equal(
    redactValues('ERROR:  invalid input syntax for type uuid: "bob@example.com"'),
    'ERROR:  invalid input syntax for type uuid: "…"'
  );
  assert.equal(
    redactValues('ERROR:  duplicate key value violates unique constraint "users_pkey"'),
    'ERROR:  duplicate key value violates unique constraint "users_pkey"'
  );
  assert.equal(redactValues("value 'secret-token' for user 0b1c2d3e-0000-4000-8000-123456789abc at a@b.io"), "value '…' for user … at …");
  // 没闭合的引号:后面整段都当成值
  assert.equal(redactValues('ERROR:  invalid input syntax for type uuid: "$2a$10$abcdefghij'), 'ERROR:  invalid input syntax for type uuid: "…"');
});

const baseManifest = () => ({
  schemaVersion: 2,
  tool: "backupdrill-cli",
  toolVersion: "2.10.0",
  createdAt: "2026-11-04T00:00:00.000Z",
  projectName: "p",
  database: { serverVersion: "17.6", pgDumpVersion: "pg_dump (PostgreSQL) 17.6", schemas: ["public"], tableCount: 0, estimatedRowTotal: 0, tables: [] },
  dump: { key: "backupdrill/p/s/dump.pgcustom", format: "custom", bytes: 1, sha256: "x" },
  storage: null,
});
const includedAuth = () => ({
  status: "included",
  dump: { key: "backupdrill/p/s/auth.dump", format: "custom", bytes: 10, sha256: "y" },
  rows: { users: 2, identities: 3 },
  passwordHashes: { none: 1, portable: 1, encrypted: 0, unrecognized: 0 },
  anonymousUsers: 0,
  ssoUsers: 0,
  mfaUsers: null,
  triggers: [{ table: "users", name: "t", enabled: "O", functionSchema: "public", functionName: "f" }],
  policies: [],
});

test("RECOVERY.md: an Auth backup skipped for a non-plain schema name doesn't claim the users are in the dump; unrecognized hashes are called out", () => {
  const ctx = { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" };
  const notPlain = renderRecoveryDoc({ ...baseManifest(), auth: { status: "skipped", reason: "schemas_not_plain" } }, ctx);
  // 2.12.1 之前的快照:用了模式写法,主 dump 里可能有 auth,说法照旧
  assert.match(notPlain, /only if one of those patterns matched auth/);
  const notPlainName = renderRecoveryDoc({ ...baseManifest(), auth: { status: "skipped", reason: "schema_names_not_plain" } }, ctx);
  assert.match(notPlainName, /one of the selected schema names blocks `auth.dump`. Each name must start with `a`–`z` or `_`/);
  assert.doesNotMatch(notPlain, /the auth schema is part of the database dump/);
  // 备份范围选了 auth:手册只告诉读者怎么查 Auth 用户在不在主 dump 里,不担保;"Not covered"只列缺的,不再说 Auth 用户不在快照里
  const authTables = [
    { schema: "auth", name: "identities", estimatedRows: 1 },
    { schema: "auth", name: "users", estimatedRows: 1 },
  ];
  for (const inDump of [
    renderRecoveryDoc(
      { ...baseManifest(), database: { ...baseManifest().database, schemas: ["auth", "public"], tables: authTables }, auth: { status: "skipped", reason: "schemas_include_auth" } },
      ctx
    ),
    // --no-auth 的快照没有 auth 段
    renderRecoveryDoc({ ...baseManifest(), database: { ...baseManifest().database, schemas: ["auth", "public"], tables: authTables } }, ctx),
    // 2.12.1 之前的快照:schema 列表写的是 AUTH,表清单是空的
    renderRecoveryDoc(
      { ...baseManifest(), database: { ...baseManifest().database, schemas: ["AUTH", "public"] }, auth: { status: "skipped", reason: "schemas_include_auth" } },
      ctx
    ),
  ]) {
    assert.match(inDump, /this snapshot has no separate `auth.dump`\. The schema list selected `auth`, so the database dump may hold them\. To check, run `pg_restore --list dump.pgcustom` and look for `TABLE DATA` entries for `auth.users` and `auth.identities`\./);
    assert.match(inDump, /## Not covered — plan for these separately\n\nSupabase \*\*Auth settings \(sign-in providers, SMTP, redirect URLs, email templates\),\nStorage access policies, secret values, Edge Function code and most platform settings aren't\nin this snapshot\*\*\. In the new project, re-enter your secrets and redeploy your Edge\nFunctions from your copies\. Reapply any other project settings your app depends on,\nand set up your sign-in providers, SMTP, redirect URLs and email templates again\. Recreate your policies on `storage\.objects`\.\n\n/);
    // 主 dump 带 auth schema:步骤照给,第 4 步开头如实说新项目自带 auth、撞表就回滚、CLI 会停,给联系方式
    assert.match(inDump, /This snapshot's schema list includes `auth`\. A new Supabase project already\n   has that schema, with tables of its own: if the dump creates any of those\n   tables again, the restore rolls back there\./);
    assert.match(inDump, /email\n   support@backupdrill\.com with the project name and the snapshot time\./);
    assert.doesNotMatch(inDump, /backupdrill restore \\/, "CLI 命令照做必然被空目标检查拦下,不给");
    assert.doesNotMatch(inDump, /Auth users\/sessions/);
    assert.doesNotMatch(inDump, /the database dump contains/);
    assert.equal(inDump.match(/pg_restore --list dump.pgcustom/g).length, 1, "one check, not two");
  }
  const included = renderRecoveryDoc(
    { ...baseManifest(), auth: { ...includedAuth(), passwordHashes: { none: 1, portable: 1, encrypted: 0, unrecognized: 2 } } },
    ctx
  );
  assert.match(included, /2 user\(s\) have password hashes in a format BackupDrill doesn't recognize/);
});

test("manifest: a valid included auth section parses; a broken one is rejected before anything is written", () => {
  const ok = parseManifest(JSON.stringify({ ...baseManifest(), auth: includedAuth() }));
  assert.equal(ok.auth.status, "included");
  const noRows = includedAuth();
  delete noRows.rows;
  assert.throws(() => parseManifest(JSON.stringify({ ...baseManifest(), auth: noRows })), /auth\.rows/);
  const badTrigger = includedAuth();
  badTrigger.triggers[0].enabled = "X";
  assert.throws(() => parseManifest(JSON.stringify({ ...baseManifest(), auth: badTrigger })), /auth\.triggers/);
});

test("manifest: statuses and reasons this version doesn't know are accepted, so a newer writer never breaks this reader", () => {
  for (const auth of [
    { status: "skipped", reason: "some_future_reason" },
    { status: "deferred" },
    { status: "failed", reason: "Auth archive not written: whatever" },
  ]) {
    assert.doesNotThrow(() => parseManifest(JSON.stringify({ ...baseManifest(), auth })), JSON.stringify(auth));
  }
  // 旧快照没有这个字段,照旧通过
  assert.equal(parseManifest(JSON.stringify(baseManifest())).auth, undefined);
});

// ---------- 真实 Postgres ----------

/** 记下每次 pg_dump 的参数(--dbname 后面的连接串去掉),按环境变量注入失败,然后交给真的 pg_dump */
function writeWrapper(dir) {
  const log = join(dir, "argv.log");
  const wrapper = join(dir, "pg_dump");
  writeFileSync(
    wrapper,
    `#!/bin/sh
args=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  if [ "$a" = "--dbname" ]; then skip=1; continue; fi
  args="$args $a"
done
echo "$args" >> "${log}"
case "$args" in
  *--table=auth.users*)
    if [ -n "$BD_TEST_FAIL_AUTH" ]; then echo "pg_dump: error: injected auth failure" >&2; exit 1; fi
    # 0 退出却只写出半份归档
    if [ -n "$BD_TEST_MALFORMED_AUTH" ]; then "${realPgDump}" "$@" | head -c 300; exit 0; fi ;;
  *--snapshot=*--schema=*) if [ -n "$BD_TEST_FAIL_MAIN_SNAPSHOT" ]; then echo "pg_dump: error: query failed: ERROR:  invalid snapshot identifier" >&2; exit 1; fi ;;
esac
case "$args" in
  *--schema=*) if [ -n "$BD_TEST_FAIL_MAIN" ]; then echo "pg_dump: error: connection lost" >&2; exit 1; fi ;;
esac
case "$args" in
  *--snapshot=*--schema=*) if [ -n "$BD_TEST_MAIN_QUEUED_SECONDS" ]; then sleep "$BD_TEST_MAIN_QUEUED_SECONDS"; fi ;;
esac
exec "${realPgDump}" "$@"
`
  );
  chmodSync(wrapper, 0o755);
  return { wrapper, log };
}

/** 内存快照存储:记下写了哪些文件;authCapable=false 模拟还没适配 auth.dump 的存储;stallAuth=上传永远完不成 */
function memoryStore({ authCapable = true, stallAuth = false, lateWrites = false, hangAuthAbort = false, hangMainAbort = false } = {}) {
  const files = new Map();
  let manifest;
  const stalled = () => ({ done: new Promise(() => {}), abort: async () => {} });
  const collect = (name) => (body) => ({
    done: (async () => {
      const chunks = [];
      for await (const chunk of body) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (lateWrites) setTimeout(() => files.set(name, data), 300); // 晚到的写入会盖掉之前的
      else files.set(name, data);
    })(),
    abort: async () => {},
  });
  return {
    files,
    manifest: () => manifest,
    store: {
      createSnapshot: async () => ({
        dumpKey: "backupdrill/t/snap/dump.pgcustom",
        storageFiles: null,
        describe: (file) => file,
        uploadDump: hangMainAbort
          ? (body) => ({ ...collect("dump.pgcustom")(body), abort: () => new Promise(() => {}) }) // 中止永远不返回
          : collect("dump.pgcustom"),
        ...(authCapable
          ? {
              authDumpKey: "backupdrill/t/snap/auth.dump",
              uploadAuthDump: stallAuth
                ? stalled
                : hangAuthAbort
                  ? (body) => ({ ...collect("auth.dump")(body), abort: () => new Promise(() => {}) }) // 中止永远不返回
                  : collect("auth.dump"),
            }
          : {}),
        writeRecoveryDoc: async () => {},
        writeManifest: async (written) => {
          manifest = written;
        },
      }),
      openSnapshot: async () => {
        throw new Error("write-only test store");
      },
    },
  };
}

async function withEnv(vars, fn) {
  const previous = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test(
  "Auth users backup: off is byte-for-byte the old backup; default backs up what it can and never touches the main dump",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async (t) => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-auth-backup-"));
    try {
      const port = await startPostgres(ids);
      const admin = `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(admin, SETUP);
      await sql(admin, "create database plain"); // 不能和别的语句同在一个事务里
      await sql(admin, "create database authless");
      const authlessUrl = `postgresql://postgres:pw@127.0.0.1:${port}/authless`;
      await sql(authlessUrl, "create schema auth");
      await sql(admin, "create database extowned");
      const extOwnedUrl = `postgresql://postgres:pw@127.0.0.1:${port}/extowned`;
      await sql(extOwnedUrl, `${AUTH_DDL}; create extension citext; alter extension citext add table auth.identities;`);
      await sql(admin, "create database partitioned");
      const partitionedUrl = `postgresql://postgres:pw@127.0.0.1:${port}/partitioned`;
      await sql(
        partitionedUrl,
        `create schema auth; create schema elsewhere;
         create table auth.users (id uuid not null) partition by hash (id);
         create table elsewhere.users_p0 partition of auth.users for values with (modulus 1, remainder 0);
         create table auth.identities (id uuid);`
      );
      const okUrl = `postgresql://reader_ok:r@127.0.0.1:${port}/postgres`;
      const noRlsUrl = `postgresql://reader_norls:r@127.0.0.1:${port}/postgres`;
      const plainUrl = `postgresql://postgres:pw@127.0.0.1:${port}/plain`;
      const { wrapper, log } = writeWrapper(work);
      const LEGACY = " --format=custom --no-owner --no-privileges --schema=public";

      const run = async (
        name, config, { env = {}, authCapable = true, stallAuth = false, lateWrites = false, hangAuthAbort = false, hangMainAbort = false } = {}
      ) => {
        writeFileSync(log, "");
        const mem = memoryStore({ authCapable, stallAuth, lateWrites, hangAuthAbort, hangMainAbort });
        const manifest = await withEnv({ BACKUPDRILL_PG_DUMP: wrapper, ...env }, () =>
          runBackup({ projectName: name, schemas: ["public"], ...config }, { store: mem.store })
        );
        return { manifest, files: mem.files, argv: readFileSync(log, "utf8").trim().split("\n").filter((l) => l && l.trim() !== "--version") };
      };

      await t.test("off (library default): same pg_dump call, no extra file, no auth field", async () => {
        const r = await run("off", { databaseUrl: okUrl });
        assert.deepEqual(r.argv, [LEGACY]);
        assert.deepEqual([...r.files.keys()], ["dump.pgcustom"]);
        assert.equal("auth" in r.manifest, false);
      });

      await t.test("default + a role that can read everything: Auth archive included, counts right", async () => {
        const r = await run("ok", { databaseUrl: okUrl, auth: "default" });
        const a = r.manifest.auth;
        assert.equal(a.status, "included", JSON.stringify(a));
        assert.deepEqual(a.rows, { users: 4, identities: 4 });
        assert.deepEqual(a.passwordHashes, { none: 2, portable: 1, encrypted: 1, unrecognized: 0 });
        assert.equal(a.anonymousUsers, 1);
        assert.equal(a.ssoUsers, 0);
        assert.equal(a.mfaUsers, null, "no auth.mfa_factors table → unknown, not a failure");
        assert.deepEqual(a.triggers, [
          {
            table: "users", name: "on_auth_user_created", enabled: "O",
            functionSchema: "public", functionName: "handle_new_user", dependencySchemas: ["public"],
          },
        ]);
        assert.deepEqual(a.policies, [{ table: "users", name: "self_read", functionSchemas: ["private"] }]);
        assert.ok(a.grants.some((g) => g.table === "users" && g.grantee === "authenticated" && g.privilege === "SELECT"), JSON.stringify(a.grants));
        assert.ok(r.files.get("auth.dump").length > 0);
        assert.equal(a.dump.bytes, r.files.get("auth.dump").length);
        // 两份 dump 用的是同一个快照
        const snap = (line) => line.match(/--snapshot=(\S+)/)?.[1];
        const mainLine = r.argv.find((l) => l.includes("--schema=public"));
        const authLine = r.argv.find((l) => l.includes("--table=auth.users"));
        assert.ok(snap(mainLine) && snap(mainLine) === snap(authLine), r.argv.join("\n"));
        // auth.dump 里有两张表的数据,也带着触发器和策略(恢复时据此补建)
        const archive = join(work, "auth.dump");
        writeFileSync(archive, r.files.get("auth.dump"));
        const listing = (await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["--list", archive])).stdout;
        assert.match(listing, /TABLE DATA auth users/);
        assert.match(listing, /TABLE DATA auth identities/);
        assert.match(listing, /TRIGGER auth users on_auth_user_created/);
        assert.match(listing, /POLICY auth users self_read/);
        // 2.11.1 起:待处理的找回密码 token 和发送时间不进桶(源库里 pw@ 那个用户有一个没用掉的)
        const usersData = (
          await x(process.env.BACKUPDRILL_PG_RESTORE || "pg_restore", ["--data-only", "-t", "users", "-f", "-", archive])
        ).stdout.split("\n");
        const header = usersData.find((l) => l.startsWith("COPY auth.users "));
        const columns = header.slice(header.indexOf("(") + 1, header.indexOf(")")).split(", ");
        const row = usersData.map((l) => l.split("\t")).find((f) => f[columns.indexOf("id")] === "11111111-1111-1111-1111-111111111111");
        assert.equal(row[columns.indexOf("recovery_token")], "");
        assert.equal(row[columns.indexOf("recovery_sent_at")], "\\N");
        assert.equal(row[columns.indexOf("email")], "pw@example.test", "everything else is still there");
        assert.ok(!r.files.get("auth.dump").includes("pending-reset"));
        // 主 dump 不受影响:就是一份正常的 public 备份
        assert.ok(r.files.get("dump.pgcustom").length > 0);
        assert.equal(r.manifest.dump.bytes, r.files.get("dump.pgcustom").length);
      });

      await t.test("the RECOVERY.md steps restore Auth users and data in one transaction, as written", { skip: canRunPsql ? false : "requires psql" }, async () => {
        const r = await run("runbook", { databaseUrl: okUrl, auth: "default" });
        const doc = renderRecoveryDoc(r.manifest, {
          snapshot: "snap", bucket: "b", region: "auto", prefix: "backupdrill", projectName: "runbook",
        });
        // 第 4 步的三段 bash:存证书、生成 restore.sql(会问目标库已有哪些 schema)、用一个事务执行
        const step4 = doc.slice(doc.indexOf("4. Restore the Auth users"));
        const blocks = [...step4.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
        const certBlock = blocks.find((b) => b.includes("cat > supabase-ca.crt <<'PEM'"));
        const generateBlock = blocks.find((b) => b.includes('echo "restore.sql is complete"'));
        const restoreBlock = blocks.find((b) => b.includes("psql -X --single-transaction -v ON_ERROR_STOP=1"));
        assert.ok(certBlock && generateBlock && restoreBlock, step4);
        assert.ok(step4.indexOf(certBlock) < step4.indexOf(generateBlock), "证书在第一个连目标的块之前");
        assert.doesNotMatch(generateBlock, /(?<!\/)database\.list/, "Auth 流程只用临时目录里的清单,不碰当前目录的 database.list");
        assert.ok(generateBlock.includes('-L "$work/database.list"'));
        // 目标 = 一个新项目:平台建好的空 auth 两张表,public 是空的
        await sql(admin, "create database target");
        const targetUrl = `postgresql://postgres:pw@127.0.0.1:${port}/target`;
        await sql(targetUrl, AUTH_DDL);
        // 照手册原样执行,只把连接串换成本地 Docker(本地没有 Supabase 的证书),隐藏输入换成空操作
        const asWritten = (block, url) =>
          block
            .replace("IFS= read -rs PGPASSWORD || exit; export PGPASSWORD   # hidden prompt", "true")
            .replaceAll("postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt", url);
        const dir = mkdtempSync(join(work, "runbook-"));
        writeFileSync(join(dir, "dump.pgcustom"), r.files.get("dump.pgcustom"));
        writeFileSync(join(dir, "auth.dump"), r.files.get("auth.dump"));
        await x("bash", ["-c", certBlock], { cwd: dir });
        assert.match(readFileSync(join(dir, "supabase-ca.crt"), "utf8"), /^-----BEGIN CERTIFICATE-----/);
        // 先拿一个坏掉的 auth.dump 试:任何一步失败都不能打印 complete,也不留下 restore.sql
        const broken = mkdtempSync(join(work, "runbook-broken-"));
        writeFileSync(join(broken, "dump.pgcustom"), r.files.get("dump.pgcustom"));
        writeFileSync(join(broken, "auth.dump"), r.files.get("auth.dump").subarray(0, 64));
        const bad = await x("bash", ["-c", asWritten(generateBlock, targetUrl)], { cwd: broken }).catch((e) => e);
        assert.equal(/restore\.sql is complete/.test(bad.stdout ?? ""), false, "a failed generation must not say complete");
        assert.equal(existsSync(join(broken, "restore.sql")), false, "a failed generation leaves no restore.sql");
        // 先把 umask 放宽成常见的 022:文件仍是 0600 才说明是手册里的 umask 077 起的作用,不是继承了测试进程的设置
        const generated = await x("bash", ["-c", `umask 022\n${asWritten(generateBlock, targetUrl)}`], { cwd: dir });
        assert.match(generated.stdout, /restore\.sql is complete/);
        // restore.sql 里有密码哈希和数据:只有自己能读,不随系统默认 umask 变成 0644
        assert.equal(statSync(join(dir, "restore.sql")).mode & 0o777, 0o600);

        const restoreOnce = async () => {
          const run = await x("bash", ["-c", asWritten(restoreBlock, targetUrl)], { cwd: dir });
          if (!/restore committed/.test(run.stdout)) throw new Error(run.stderr);
          return run;
        };
        await restoreOnce();

        const after = await sql(
          targetUrl,
          `select (select count(*)::int from auth.users) as users,
                  (select count(*)::int from auth.identities) as identities,
                  (select count(*)::int from public.profiles) as profiles,
                  (select count(*)::int from auth.users where recovery_token <> '' or recovery_sent_at is not null) as pending,
                  (select count(*)::int from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created') as trig,
                  (select count(*)::int from pg_policy where polrelid = 'auth.users'::regclass) as policies,
                  (select bool_and(convalidated) from pg_constraint where conrelid = 'public.profiles'::regclass and contype = 'f') as fk_valid,
                  (select count(*)::int from public."archived SCHEMA - public data") as odd_table`
        );
        assert.deepEqual(after.rows[0], {
          users: 4, identities: 4, profiles: 4, pending: 0, trig: 1, policies: 0, fk_valid: true,
          odd_table: 1, // 名字里恰好带 "SCHEMA - public" 的表不能被筛掉
        });
        assert.match(doc, /policy "self_read" on auth\.users isn't recreated automatically/);
        assert.match(doc, /SELECT on auth\.users to authenticated/);

        // 再跑一次:目标里已经有 Auth 用户,脚本在写任何东西之前就拒绝,整个事务回滚,目标原样不动
        await assert.rejects(restoreOnce(), /auth\.users is not empty/);
        // 没有 Auth 用户、但已有应用表的目标也拒绝,不把快照合并进去
        await sql(admin, "create database target2");
        const target2 = `postgresql://postgres:pw@127.0.0.1:${port}/target2`;
        await sql(target2, AUTH_DDL + "create table public.existing (x int);");
        await assert.rejects(
          x("psql", ["-X", "--single-transaction", "-v", "ON_ERROR_STOP=1", "--dbname", target2, "-f", "restore.sql"], { cwd: dir }),
          /the target already has tables in the restored schemas/
        );
        const t2 = await sql(target2, "select (select count(*)::int from auth.users) as users");
        assert.equal(t2.rows[0].users, 0);
        // Auth 表上已有触发器(会悄悄改掉恢复进去的数据)的目标也拒绝
        await sql(admin, "create database target3");
        const target3 = `postgresql://postgres:pw@127.0.0.1:${port}/target3`;
        await sql(
          target3,
          AUTH_DDL +
            `create function public.touch() returns trigger language plpgsql as 'begin return new; end';
             create trigger touch before insert on auth.users for each row execute function public.touch();`
        );
        await assert.rejects(
          x("psql", ["-X", "--single-transaction", "-v", "ON_ERROR_STOP=1", "--dbname", target3, "-f", "restore.sql"], { cwd: dir }),
          /already have triggers or policies/
        );
        const again = await sql(targetUrl, "select (select count(*)::int from auth.users) as users, (select count(*)::int from public.profiles) as profiles");
        assert.deepEqual(again.rows[0], { users: 4, profiles: 4 });
      });

      await t.test("default + a role without BYPASSRLS: skipped, nothing extra, main dump exactly as before", async () => {
        const r = await run("norls", { databaseUrl: noRlsUrl, auth: "default" });
        assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "no_permission" });
        assert.deepEqual(r.argv, [LEGACY]);
        assert.deepEqual([...r.files.keys()], ["dump.pgcustom"]);
      });

      await t.test("default + a role that can't even see the auth schema: skipped (no permission), not failed", async () => {
        const r = await run("nousage", { databaseUrl: `postgresql://reader_nousage:r@127.0.0.1:${port}/postgres`, auth: "default" });
        assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "no_permission" });
        assert.deepEqual(r.argv, [LEGACY]);
      });

      await t.test("on + a role without BYPASSRLS: failed, but the database backup still completes", async () => {
        const r = await run("norls-on", { databaseUrl: noRlsUrl, auth: "on" });
        assert.deepEqual(r.manifest.auth, { status: "failed", reason: "no_permission" });
        assert.ok(r.files.get("dump.pgcustom").length > 0);
      });

      await t.test("default + not a Supabase database: skipped quietly", async () => {
        const r = await run("plain", { databaseUrl: plainUrl, auth: "default" });
        assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "no_auth_schema" });
        assert.deepEqual(r.argv, [LEGACY]);
      });

      await t.test("default + schemas that include auth: skipped, main dump untouched", async () => {
        for (const schemas of [["public", "auth"], ["AUTH", "public"], ["a*", "public"]]) {
          const r = await run("in-schemas", { databaseUrl: okUrl, auth: "default", schemas });
          assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "schemas_include_auth" });
          assert.ok(r.manifest.database.schemas.includes("auth"), JSON.stringify(r.manifest.database.schemas));
          assert.ok(r.manifest.database.tables.some((tbl) => tbl.schema === "auth" && tbl.name === "users"));
          assert.deepEqual(r.argv, [" --format=custom --no-owner --no-privileges" + schemas.map((s) => ` --schema=${s}`).join("")]);
          assert.deepEqual([...r.files.keys()], ["dump.pgcustom"]);
        }
      });

      await t.test("a wildcard that selects PostgreSQL's own schemas: refused before anything is written", async () => {
        writeFileSync(log, "");
        const mem = memoryStore();
        await assert.rejects(
          withEnv({ BACKUPDRILL_PG_DUMP: wrapper }, () =>
            runBackup({ projectName: "star", schemas: ["*"], databaseUrl: okUrl, auth: "default" }, { store: mem.store })
          ),
          /Your schema patterns match PostgreSQL system schemas \(.*pg_catalog.*\)\. List the schemas you want by name/
        );
        assert.deepEqual([...mem.files.keys()], []);
      });

      await t.test("on + auth in the schema list but no Auth tables to dump: failed (exit 3), never a silent success", async () => {
        // 库里根本没有 auth schema:pg_dump 忽略没匹配上的 auth,主 dump 里没有 Auth 用户
        const none = await run("no-auth-on", { databaseUrl: plainUrl, auth: "on", schemas: ["public", "auth"] });
        assert.deepEqual(none.manifest.auth, { status: "failed", reason: "no_auth_schema" });
        assert.deepEqual(none.manifest.database.schemas, ["public"]);
        assert.ok(none.files.get("dump.pgcustom").length > 0, "the database backup still completes");
        // 有个叫 auth 的 schema,但没有 auth.users / auth.identities
        const empty = await run("empty-auth-on", { databaseUrl: authlessUrl, auth: "on", schemas: ["public", "auth"] });
        assert.deepEqual(empty.manifest.auth, { status: "failed", reason: "no_auth_schema" });
        assert.deepEqual(empty.manifest.database.schemas, ["public", "auth"]);
        const quiet = await run("empty-auth-default", { databaseUrl: authlessUrl, auth: "default", schemas: ["public", "auth"] });
        assert.deepEqual(quiet.manifest.auth, { status: "skipped", reason: "no_auth_schema" });
        // auth.identities 归扩展所有:pg_dump 不导出它,主 dump 里的 Auth 用户不全
        const owned = await run("ext-owned-on", { databaseUrl: extOwnedUrl, auth: "on", schemas: ["public", "auth"] });
        assert.deepEqual(owned.manifest.auth, { status: "failed", reason: "no_auth_schema" });
        // auth.users 是分区表:行在分区里,分区不一定在备份范围里,不算备上
        const parted = await run("partitioned-on", { databaseUrl: partitionedUrl, auth: "on", schemas: ["public", "auth"] });
        assert.deepEqual(parted.manifest.auth, { status: "failed", reason: "no_auth_schema" });
        // 两张表都在主 dump 里:Auth 用户备上了,不算失败
        const sure = await run("auth-on", { databaseUrl: okUrl, auth: "on", schemas: ["public", "auth"] });
        assert.deepEqual(sure.manifest.auth, { status: "skipped", reason: "schemas_include_auth" }, "auth is in the main dump");
      });

      await t.test("on + a schema whose name isn't a plain lowercase identifier: failed (exit 3), never a silent success", async () => {
        await sql(admin, `create schema "Billing"; create table "Billing".invoices (x int);`);
        try {
          const r = await run("not-plain-on", { databaseUrl: okUrl, auth: "on", schemas: ["public", '"Billing"'] });
          assert.deepEqual(r.manifest.database.schemas, ["public", "Billing"]);
          assert.deepEqual(r.manifest.auth, { status: "failed", reason: "schema_names_not_plain" });
          const d = await run("not-plain-default", { databaseUrl: okUrl, auth: "default", schemas: ["public", '"Billing"'] });
          assert.deepEqual(d.manifest.auth, { status: "skipped", reason: "schema_names_not_plain" });
          assert.deepEqual(d.argv, [' --format=custom --no-owner --no-privileges --schema=public --schema="Billing"']);
        } finally {
          await sql(admin, `drop schema "Billing" cascade`);
        }
      });

      await t.test("default + a destination that can't hold auth.dump: skipped, behaves as before", async () => {
        const r = await run("no-dest", { databaseUrl: okUrl, auth: "default" }, { authCapable: false });
        assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "unsupported_destination" });
        assert.deepEqual(r.argv, [LEGACY]);
      });

      await t.test("the Auth dump failing doesn't affect the main dump", async () => {
        const r = await run("auth-fails", { databaseUrl: okUrl, auth: "default" }, { env: { BD_TEST_FAIL_AUTH: "1" } });
        assert.equal(r.manifest.auth.status, "failed");
        assert.match(r.manifest.auth.reason, /^Auth archive not written: pg_dump exited with code 1/);
        assert.ok(r.files.get("dump.pgcustom").length > 0);
        assert.equal(r.files.has("auth.dump"), false);
      });

      await t.test("pg_dump exits 0 but writes a broken Auth archive: no auth.dump, Auth failed, database backed up", async () => {
        const r = await run("auth-malformed", { databaseUrl: okUrl, auth: "default" }, { env: { BD_TEST_MALFORMED_AUTH: "1" } });
        assert.equal(r.manifest.auth.status, "failed");
        assert.match(r.manifest.auth.reason, /^Auth archive not written: the archive ended early/);
        assert.equal(r.files.has("auth.dump"), false);
        assert.ok(r.files.get("dump.pgcustom").length > 0);
        assert.equal(r.manifest.dump.bytes, r.files.get("dump.pgcustom").length);
      });

      await t.test("anything on auth.users beyond Supabase's own: no auth.dump, Auth failed naming it, database backed up", async () => {
        const reasonFor = (what) => `BackupDrill stopped before writing auth.dump. Clearing pending Auth tokens could cause a restore to fail because of ${what} on auth.users.`;
        const expectRefused = async (name, what) => {
          const r = await run(name, { databaseUrl: okUrl, auth: "default" });
          assert.equal(r.manifest.auth.status, "failed", JSON.stringify(r.manifest.auth));
          assert.equal(r.manifest.auth.reason, reasonFor(what));
          assert.equal(r.files.has("auth.dump"), false);
          assert.ok(r.files.get("dump.pgcustom").length > 0);
          assert.equal(r.manifest.dump.bytes, r.files.get("dump.pgcustom").length);
          return r;
        };
        // 每个用户都有 recovery_token,下面这些约束和索引才建得出来;抹成 '' 之后它们可能不接受
        await sql(admin, "update auth.users set recovery_token = 'r-' || id where recovery_token = ''");
        const cases = [
          ["custom-check", "alter table auth.users add constraint recovery_token_set check (recovery_token <> '')",
            'a custom check constraint "recovery_token_set"', "alter table auth.users drop constraint recovery_token_set"],
          // 约束里调用了用户函数:备份只读系统目录里的定义,绝不在源库上执行它。函数一旦被调用就抛错,
          // 那样这里就会变成"检查 Auth 表失败",而不是点名这条约束
          ["function-check", `create function public.never_call_me(t text) returns boolean language plpgsql as $$
              begin raise exception 'called on the source database'; end $$;
              alter table auth.users add constraint token_checked_by_function check (public.never_call_me(recovery_token)) not valid`,
            'a custom check constraint "token_checked_by_function"',
            "alter table auth.users drop constraint token_checked_by_function; drop function public.never_call_me(text)"],
          // 被抹成 NULL 的发送时间列是 NOT NULL
          ["not-null", `update auth.users set reauthentication_sent_at = now() where reauthentication_sent_at is null;
              alter table auth.users alter column reauthentication_sent_at set not null`,
            'a NOT NULL column "reauthentication_sent_at"',
            "alter table auth.users alter column reauthentication_sent_at drop not null; update auth.users set reauthentication_sent_at = null"],
          // token 列上不带条件的唯一索引:抹过之后所有行都是 '',撞在一起
          ["unique", "create unique index recovery_token_unique on auth.users (recovery_token)",
            'a custom unique index "recovery_token_unique"', "drop index auth.recovery_token_unique"],
          // 从 token 算出来的生成列,再在生成列上加 CHECK(约束本身不提 token 列)
          ["generated", `alter table auth.users add column token_length int generated always as (length(recovery_token)) stored;
              alter table auth.users add constraint token_length_positive check (token_length > 0)`,
            'a custom generated column "token_length"', "alter table auth.users drop column token_length"],
          // 表达式上的排他约束(conkey 是 {0},按它背后索引的表达式树认出用到了 recovery_token)
          ["exclusion", "alter table auth.users add constraint token_exclusive exclude using btree (lower(recovery_token) with =)",
            'a custom exclusion constraint "token_exclusive"', "alter table auth.users drop constraint token_exclusive"],
          // token 上的表达式唯一索引
          ["expression-unique", "create unique index token_lower_unique on auth.users (lower(recovery_token))",
            'a custom unique index "token_lower_unique"', "drop index auth.token_lower_unique"],
          // 普通索引,但表达式会在恢复重建时算:抹成 '' 之后 1 / length(recovery_token) 除零
          ["expression-index", "create index token_ratio on auth.users ((1 / length(recovery_token)))",
            'a custom index "token_ratio"', "drop index auth.token_ratio"],
        ];
        try {
          for (const [name, add, what, drop] of cases) {
            await sql(admin, add);
            try {
              await expectRefused(`scrub-${name}`, what);
            } finally {
              await sql(admin, drop);
            }
          }
          // 名字里带换行和 Markdown 链接:日志、manifest 里转义成可见的文字,RECOVERY.md 里不会变成链接或多出一行
          const evil = 'evil\n[click](https://example.com)';
          await sql(admin, `alter table auth.users add constraint "${evil.replace(/"/g, '""')}" check (recovery_token is not null)`);
          try {
            const r = await expectRefused("scrub-evil-name", 'a custom check constraint "evil\\n[click](https://example.com)"');
            assert.equal(r.manifest.auth.reason.includes("\n"), false, "no raw newline in the reason");
            const doc = renderRecoveryDoc(r.manifest, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
            const line = doc.split("\n").find((l) => l.startsWith("- **Supabase Auth users**: not in this snapshot"));
            assert.ok(line, doc);
            // 整段原因在代码段里:名字里的链接和裸网址都只是文字
            assert.ok(line.includes(`(\` ${r.manifest.auth.reason} \`)`), line);
            assert.ok(r.manifest.auth.reason.includes("https://example.com"));
          } finally {
            await sql(admin, `alter table auth.users drop constraint "${evil.replace(/"/g, '""')}"`);
          }
        } finally {
          await sql(admin, "update auth.users set recovery_token = '' where recovery_token like 'r-%'");
        }
        // 都去掉之后照常:Supabase 自带的那些(fixture 里有)不挡
        const ok = await run("scrub-stock", { databaseUrl: okUrl, auth: "default" });
        assert.equal(ok.manifest.auth.status, "included", JSON.stringify(ok.manifest.auth));

        // 比对不受角色级设置影响:quote_all_identifiers 会给名字加引号,search_path 决定名字前带不带 schema
        await sql(admin, "alter role reader_ok set quote_all_identifiers = on; alter role reader_ok set search_path = auth, public");
        try {
          const quoted = await run("scrub-quoted", { databaseUrl: okUrl, auth: "default" });
          assert.equal(quoted.manifest.auth.status, "included", JSON.stringify(quoted.manifest.auth));
        } finally {
          await sql(admin, "alter role reader_ok reset quote_all_identifiers; alter role reader_ok reset search_path");
        }

        // CONCURRENTLY 建失败留下的无效索引 pg_dump 不导出,也就不挡(这里有重复的 '',唯一索引一定建不成)
        await assert.rejects(sql(admin, "create unique index concurrently token_left_invalid on auth.users (recovery_token)"));
        try {
          const invalid = await sql(admin, "select indisvalid from pg_index where indexrelid = 'auth.token_left_invalid'::regclass");
          assert.equal(invalid.rows[0].indisvalid, false);
          const r = await run("scrub-invalid-index", { databaseUrl: okUrl, auth: "default" });
          assert.equal(r.manifest.auth.status, "included", JSON.stringify(r.manifest.auth));
        } finally {
          await sql(admin, "drop index if exists auth.token_left_invalid");
        }

        // 碰不到被抹的列的,不在白名单上也放过:和 token 无关的改动、GoTrue 以后新加的索引不能让 Auth 备份停掉
        await sql(admin, `
          alter table auth.users add constraint users_email_key unique (email);
          alter table auth.users add column extra text unique;
          create unique index users_lower_email on auth.users (lower(email));
          create table public.instances (id uuid primary key);
          alter table auth.users add constraint users_instance_fk foreign key (instance_id) references public.instances (id);`);
        try {
          const unrelated = await run("scrub-unrelated", { databaseUrl: okUrl, auth: "default" });
          assert.equal(unrelated.manifest.auth.status, "included", JSON.stringify(unrelated.manifest.auth));
          assert.ok(unrelated.files.get("auth.dump").length > 0);
        } finally {
          await sql(admin, `alter table auth.users drop constraint users_instance_fk, drop constraint users_email_key, drop column extra;
            drop index auth.users_lower_email; drop table public.instances`);
        }
      });

      await t.test("the main dump can't import the snapshot: it is redone the old way, Auth marked unavailable", async () => {
        const r = await run("snap-fails", { databaseUrl: okUrl, auth: "default" }, { env: { BD_TEST_FAIL_MAIN_SNAPSHOT: "1" } });
        assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "snapshot_unavailable" });
        assert.ok(r.argv.includes(LEGACY), r.argv.join("\n"));
        assert.ok(r.files.get("dump.pgcustom").length > 0);
        assert.equal(r.manifest.dump.bytes, r.files.get("dump.pgcustom").length);
      });

      await t.test("the failed snapshot attempt never writes the dump, so it can't overwrite the redone one", async () => {
        const r = await run("late", { databaseUrl: okUrl, auth: "default" }, {
          env: { BD_TEST_FAIL_MAIN_SNAPSHOT: "1" },
          lateWrites: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 800)); // 等所有晚到的写入落定
        assert.ok(r.manifest.dump.bytes > 0);
        assert.equal(r.files.get("dump.pgcustom").length, r.manifest.dump.bytes);
      });

      await t.test("a connection limit the Auth export exhausts: the database backup still succeeds the usual way", async () => {
        const r = await run("limited", { databaseUrl: `postgresql://reader_limited:r@127.0.0.1:${port}/postgres`, auth: "default" }, {
          stallAuth: true,
        });
        // 谁先拿到名额看时机:主 dump 抢到就照共享快照导完,没抢到就按今天的方式重导。
        // 两种都必须是一份完整的数据库备份,Auth 都不能报成已备上
        assert.ok(r.manifest.dump.bytes > 0);
        assert.equal(r.files.get("dump.pgcustom").length, r.manifest.dump.bytes);
        assert.notEqual(r.manifest.auth.status, "included");
      });

      await t.test("a main dump stuck behind the Auth connections: Auth makes way, the backup finishes within seconds", async () => {
        // 模拟连接池排队:带共享快照的主 dump 要"排"3 秒才轮到;Auth 的上传卡住、占着名额不放
        const previous = AUTH_TIMEOUTS.mainStartGraceMs;
        AUTH_TIMEOUTS.mainStartGraceMs = 500;
        try {
          const started = Date.now();
          const r = await run("queued", { databaseUrl: okUrl, auth: "default" }, {
            env: { BD_TEST_MAIN_QUEUED_SECONDS: "3" },
            stallAuth: true,
          });
          assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
          assert.ok(r.manifest.dump.bytes > 0);
          assert.equal(r.files.get("dump.pgcustom").length, r.manifest.dump.bytes);
          assert.notEqual(r.manifest.auth.status, "included");
        } finally {
          AUTH_TIMEOUTS.mainStartGraceMs = previous;
        }
      });

      await t.test("an Auth cleanup that never returns can't keep the fallback dump from running", async () => {
        const started = Date.now();
        const r = await run("hung-abort", { databaseUrl: okUrl, auth: "default" }, {
          env: { BD_TEST_FAIL_AUTH: "1", BD_TEST_FAIL_MAIN_SNAPSHOT: "1" },
          hangAuthAbort: true,
        });
        assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
        assert.ok(r.manifest.dump.bytes > 0);
        assert.equal(r.files.get("dump.pgcustom").length, r.manifest.dump.bytes);
      });

      await t.test("a stuck upload abort after the shared-snapshot attempt fails can't keep the fallback from running", async () => {
        const started = Date.now();
        const r = await run("hung-main-abort", { databaseUrl: okUrl, auth: "default" }, {
          env: { BD_TEST_FAIL_MAIN_SNAPSHOT: "1" },
          hangMainAbort: true,
        });
        assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
        assert.ok(r.manifest.dump.bytes > 0);
        assert.equal(r.files.get("dump.pgcustom").length, r.manifest.dump.bytes);
      });

      await t.test("a schema pattern is resolved first: one that only matches plain names still gets the Auth archive", async () => {
        for (const schemas of [["pub*"], ["public", "[p]ublic"], ["PUBLIC"]]) {
          const r = await run("pattern", { databaseUrl: okUrl, auth: "on", schemas });
          assert.deepEqual(r.manifest.database.schemas, ["public"]);
          assert.equal(r.manifest.auth.status, "included", JSON.stringify(r.manifest.auth));
          const mainLine = r.argv.find((l) => !l.includes("--table=auth."));
          assert.ok(mainLine.endsWith(schemas.map((s) => ` --schema=${s}`).join("")), mainLine);
        }
      });

      await t.test("someone else holding a lock on auth.users: Auth gives up within seconds, database backup completes", async () => {
        const locker = new pg.Client({ connectionString: admin });
        await locker.connect();
        try {
          await locker.query("begin; lock table auth.users in access exclusive mode");
          const started = Date.now();
          const r = await run("locked", { databaseUrl: okUrl, auth: "default" });
          assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
          assert.equal(r.manifest.auth.status, "failed");
          assert.match(r.manifest.auth.reason, /lock timeout/);
          assert.ok(r.files.get("dump.pgcustom").length > 0);
        } finally {
          await locker.query("rollback").catch(() => {});
          await locker.end();
        }
      });

      await t.test("an Auth upload that never finishes doesn't hold up the backup", async () => {
        const previous = AUTH_TIMEOUTS.waitAfterMainMs;
        AUTH_TIMEOUTS.waitAfterMainMs = 1500;
        try {
          const r = await run("stall", { databaseUrl: okUrl, auth: "default" }, { stallAuth: true });
          assert.equal(r.manifest.auth.status, "failed");
          assert.match(r.manifest.auth.reason, /timed out/);
          assert.ok(r.files.get("dump.pgcustom").length > 0);
        } finally {
          AUTH_TIMEOUTS.waitAfterMainMs = previous;
        }
      });

      await t.test("the preparation deadline drops the Auth connections at once and lets the database backup go ahead", async () => {
        const locker = new pg.Client({ connectionString: admin });
        await locker.connect();
        const previous = AUTH_TIMEOUTS.prepareDeadlineMs;
        AUTH_TIMEOUTS.prepareDeadlineMs = 500;
        try {
          await locker.query("begin; lock table auth.users in access exclusive mode");
          const started = Date.now();
          const r = await run("deadline", { databaseUrl: okUrl, auth: "default" });
          // 走的是"到点放弃"这条路(而不是 5 秒后的锁超时):原因是 snapshot_unavailable。
          // 时间只做宽松的上限,整套测试并行、机器很忙时也不误报
          assert.deepEqual(r.manifest.auth, { status: "skipped", reason: "snapshot_unavailable" });
          assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
          assert.ok(r.files.get("dump.pgcustom").length > 0);
          // 客户端已断开;服务端在等锁的那个进程每秒检查一次,很快就会收手
          let left = 1;
          for (let i = 0; i < 45 && left > 0; i++) {
            left = (await sql(admin, "select count(*)::int as n from pg_stat_activity where usename = 'reader_ok'")).rows[0].n;
            if (left > 0) await new Promise((r) => setTimeout(r, 100));
          }
          assert.equal(left, 0, "no Auth connection is left behind (well before the 5 s lock timeout)");
        } finally {
          AUTH_TIMEOUTS.prepareDeadlineMs = previous;
          await locker.query("rollback").catch(() => {});
          await locker.end();
        }
      });

      await t.test("the main dump failing while the Auth upload is stuck reports the failure promptly", async () => {
        const started = Date.now();
        await assert.rejects(
          run("main-fails", { databaseUrl: okUrl, auth: "default" }, { env: { BD_TEST_FAIL_MAIN: "1" }, stallAuth: true }),
          /connection lost/
        );
        assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
      });

      await t.test("the snapshot connection is gone once both dumps have started", async () => {
        await run("released", { databaseUrl: okUrl, auth: "default" });
        const idle = await sql(
          admin,
          `select count(*)::int as n from pg_stat_activity where usename = 'reader_ok' and state like 'idle in transaction%'`
        );
        assert.equal(idle.rows[0].n, 0);
      });
    } finally {
      for (const id of ids) await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
      if (existsSync(work)) rmSync(work, { recursive: true, force: true });
    }
  }
);

test("authRecoveryText: the Drive runbook gets the same Auth steps, naming files in its folder instead of bucket keys", () => {
  const manifest = { ...baseManifest(), auth: includedAuth() };
  const folder = authRecoveryText(manifest, { kind: "folder", name: "Google Drive folder" });
  const bucket = authRecoveryText(manifest, { kind: "bucket" });
  assert.match(folder.contentsLine, /^- \*\*Supabase Auth users\*\*: `auth\.dump` in this folder\n/);
  assert.match(folder.included.restoreSteps, /^3\. Download `dump\.pgcustom` and `auth\.dump` from this\n   Google Drive folder, then verify them:/);
  assert.match(bucket.included.restoreSteps, /^3\. Download `backupdrill\/p\/s\/dump\.pgcustom` and `backupdrill\/p\/s\/auth\.dump` from this\n   bucket,/);
  // 下载那一句之后逐字相同:单事务脚本、空目标检查、清理待处理链接只有一份。唯一的不同是孤儿外键那句的去处:
  // Drive 用户用不了 CLI,指向 support;桶的用户指向 backupdrill restore
  const afterDownload = (text) =>
    text
      .slice(text.indexOf("\n\n"))
      .replace("email support@backupdrill.com with the snapshot time and the constraint name from the error.", "<orphan-hint>")
      .replace(
        "`backupdrill restore` can add such a key as `NOT VALID` after the commit when the snapshot has both tables and their data. That excludes keys involving partitioned tables, extension tables or generated columns, and if the CLI can't match the foreign key definitions to the archive's list, it keeps all of them in the main transaction.",
        "<orphan-hint>"
      );
  assert.equal(afterDownload(folder.included.restoreSteps), afterDownload(bucket.included.restoreSteps));
  assert.match(folder.included.restoreSteps, /email support@backupdrill\.com/);
  assert.match(bucket.included.restoreSteps, /`backupdrill restore` can add such a key as `NOT VALID` after the commit/);
  assert.equal(folder.included.notCovered, bucket.included.notCovered);
  // S3 版手册里用的就是 bucket 这一份
  const doc = renderRecoveryDoc(manifest, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  assert.ok(doc.includes(bucket.contentsLine) && doc.includes(bucket.included.restoreSteps) && doc.includes(bucket.included.notCovered));

  // 没备上的快照只有一行说明;没有 auth 字段的快照什么都不加
  const skipped = authRecoveryText({ ...baseManifest(), auth: { status: "skipped", reason: "no_permission" } }, { kind: "folder", name: "x" });
  assert.equal(skipped.included, null);
  assert.match(skipped.contentsLine, /not in this snapshot \(the backup role couldn't read every row of the Auth tables\)/);
  assert.deepEqual(authRecoveryText(baseManifest(), { kind: "folder", name: "x" }), { contentsLine: "", included: null });
});
