import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertConfirmedTarget,
  refFromSupabaseUrl,
  validateStorageTargetOrigin,
  assertNoHostOverride,
  sourceProjectRefs,
  NO_SOURCE_DATABASE,
} from "../dist/restore.js";
import { bucketsToRestore, reconcileFiles, tusThresholdBytes, STANDARD_UPLOAD_LIMIT_BYTES, targetResidueViolations } from "../dist/storage-restore.js";

const REF = "abcdefghij0123456789";
const POOLER = `postgresql://postgres.${REF}:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres`;
const API = `https://${REF}.supabase.co`;

test("refFromSupabaseUrl:项目 URL 提取 ref;非 Supabase 域名返回 null", () => {
  assert.equal(refFromSupabaseUrl(API), REF);
  assert.equal(refFromSupabaseUrl("https://example.com"), null);
});

test("确认门:ref 一致放行;缺失/不符拒绝并给出正确的 ref 提示", () => {
  assert.doesNotThrow(() => assertConfirmedTarget(REF, POOLER, API));
  assert.throws(() => assertConfirmedTarget(undefined, POOLER, API), new RegExp(`--confirm-target ${REF}`));
  assert.throws(() => assertConfirmedTarget("wrong-ref", POOLER, API), new RegExp(`--confirm-target ${REF}`));
});

test("确认门:DB 与 API URL 指向不同项目 → 硬错(与确认无关)", () => {
  assert.throws(
    () => assertConfirmedTarget(REF, POOLER, "https://zzzzzzzzzz9876543210.supabase.co"),
    /different projects/
  );
});

test("确认门:非 Supabase 目标退回主机名确认;身份完全不可导出时拒绝", () => {
  const external = "postgresql://user:pw@db.internal.example:5432/app";
  assert.doesNotThrow(() => assertConfirmedTarget("db.internal.example", external, undefined));
  assert.throws(() => assertConfirmedTarget("wrong", external, undefined), /db\.internal\.example/);
  assert.throws(() => assertConfirmedTarget("x", undefined, "https://example.com"), /confirmable target/);
});

test("bucketsToRestore:manifest.buckets(含空桶)∪ files 里的桶;v1 无 buckets 也能推出", () => {
  const withAttrs = {
    storage: {
      buckets: [{ name: "avatars" }, { name: "empty-bucket" }],
      fileCount: 1,
      totalBytes: 1,
      files: [{ bucket: "legacy", key: "k", bytes: 1, sha256: "x" }],
    },
  };
  assert.deepEqual(bucketsToRestore(withAttrs), [
    { name: "avatars", attrs: true },
    { name: "empty-bucket", attrs: true },
    { name: "legacy", attrs: false },
  ]);
  const v1 = { storage: { fileCount: 1, totalBytes: 1, files: [{ bucket: "b", key: "k", bytes: 1, sha256: "x" }] } };
  assert.deepEqual(bucketsToRestore(v1), [{ name: "b", attrs: false }]);
});

test("Storage 目标 URL:只接受 https://<ref>.supabase.co 精确源(key 发出前校验)", () => {
  assert.equal(validateStorageTargetOrigin(`https://${REF}.supabase.co`), `https://${REF}.supabase.co`);
  assert.equal(validateStorageTargetOrigin(`https://${REF}.supabase.co/`), `https://${REF}.supabase.co`);
  for (const bad of [
    `http://${REF}.supabase.co`, // 明文
    "https://evil.example.com", // 任意主机
    `https://${REF}.supabase.co/path`, // 带路径
    `https://${REF}.supabase.co?x=1`, // 带查询
    `https://${REF}.supabase.co.evil.com`, // 后缀伪装
  ]) {
    assert.throws(() => validateStorageTargetOrigin(bad), /must be exactly https/, bad);
  }
});

test("目标连接串拒绝 ?host=/hostaddr= 覆盖(身份判定必须=实际写入目标)", () => {
  assert.doesNotThrow(() => assertNoHostOverride(POOLER));
  assert.throws(() => assertNoHostOverride(`${POOLER}?host=db.other.internal`), /override/);
  assert.throws(() => assertNoHostOverride(`${POOLER}?hostaddr=10.0.0.1`), /override/);
});

test("sourceProjectRefs:库连接串与 Storage 端点都能出 ref;占位符不出", () => {
  const config = {
    databaseUrl: POOLER,
    supabaseStorage: { endpoint: `https://zzzzzzzzzz9876543210.storage.supabase.co/storage/v1/s3` },
  };
  assert.deepEqual([...sourceProjectRefs(config)].sort(), [REF, "zzzzzzzzzz9876543210"].sort());
  assert.equal(sourceProjectRefs({ databaseUrl: NO_SOURCE_DATABASE }).size, 0);
});

test("reconcileFiles:逐键对账——缺失/尺寸不符/多余对象都破坏 matches", () => {
  const files = [
    { bucket: "a", key: "x.txt", bytes: 10, sha256: "h1" },
    { bucket: "a", key: "y.txt", bytes: 20, sha256: "h2" },
    { bucket: "b", key: "z.txt", bytes: 5, sha256: "h3" },
  ];
  const good = new Map([
    ["a", new Map([["x.txt", 10], ["y.txt", 20]])],
    ["b", new Map([["z.txt", 5]])],
  ]);
  assert.deepEqual(reconcileFiles(files, good), {
    verified: 3, missing: [], sizeMismatched: [], extras: 0, matches: true,
  });
  // 多余对象绝不能掩蔽缺失(聚合 >= 比较的老毛病)
  const masked = new Map([
    ["a", new Map([["x.txt", 10], ["stray-1", 99], ["stray-2", 99]])],
    ["b", new Map([["z.txt", 7]])],
  ]);
  const r = reconcileFiles(files, masked);
  assert.equal(r.matches, false);
  assert.deepEqual(r.missing, ["a/y.txt"]);
  assert.match(r.sizeMismatched[0], /b\/z\.txt/);
  assert.equal(r.extras, 2);
});

test("?user= 覆盖同样拒绝(pooler 租户在用户名里,覆盖 user = 换项目)", () => {
  assert.throws(() => assertNoHostOverride(`${POOLER}?user=postgres.zzzzzzzzzz9876543210`), /override/);
});

test("sourceProjectRefs:manifest 自记的源 ref 是纯 flag 恢复的最后防线", () => {
  const bare = { databaseUrl: NO_SOURCE_DATABASE };
  assert.equal(sourceProjectRefs(bare).size, 0);
  const withManifest = sourceProjectRefs(bare, { sourceProjectRef: REF });
  assert.deepEqual([...withManifest], [REF]);
});

test("TUS 阈值:默认 6MB(Supabase 建议线);env 覆盖被钳制在 5GB 硬上限内", () => {
  delete process.env.BACKUPDRILL_TUS_THRESHOLD;
  assert.equal(tusThresholdBytes(), 6 * 1024 * 1024, "默认 6MB(Supabase resumable 建议线)");
  assert.ok(STANDARD_UPLOAD_LIMIT_BYTES === 5 * 1024 ** 3, "5GB 常量仍是标准上传的硬上限");
  process.env.BACKUPDRILL_TUS_THRESHOLD = "1";
  assert.equal(tusThresholdBytes(), 1);
  // 调高不许越过标准上传硬上限:>5GB 文件绝不能被送进必败的标准上传
  process.env.BACKUPDRILL_TUS_THRESHOLD = String(10 * 1024 ** 3);
  assert.equal(tusThresholdBytes(), STANDARD_UPLOAD_LIMIT_BYTES);
  delete process.env.BACKUPDRILL_TUS_THRESHOLD;
});

test("projectRefOf:百分号编码的用户名按驱动语义解码后判定(编码不得绕过身份检查)", async () => {
  const { projectRefOf } = await import("../dist/restore.js");
  assert.equal(
    projectRefOf(`postgresql://postgres%2E${REF}:pw@aws-0-us-east-1.pooler.supabase.com:5432/postgres`),
    REF
  );
});

test("credentialSafeDbArgs:authority 与 ?password= 两种形态都出 argv;keyword 内联密码拒绝", async () => {
  const { credentialSafeDbArgs } = await import("../dist/restore-engine.js");
  const auth = credentialSafeDbArgs("postgresql://u:sec%40ret@h:5432/db");
  assert.equal(auth.env.PGPASSWORD, "sec@ret");
  assert.ok(!auth.url.includes("sec"));
  const query = credentialSafeDbArgs("postgresql://u@h:5432/db?password=qsecret&sslmode=require");
  assert.equal(query.env.PGPASSWORD, "qsecret");
  assert.ok(!query.url.includes("qsecret"));
  assert.ok(query.url.includes("sslmode=require"), "其余查询参数保留");
  assert.throws(
    () => credentialSafeDbArgs("host=h user=u password=ksecret dbname=db"),
    /keyword-style.*not accepted/s
  );
});

test("确认门:外部库目标 + Supabase Storage 目标的混搭直接拒绝(一个确认盖不住两个目标)", () => {
  assert.throws(
    () => assertConfirmedTarget("whatever", "postgresql://u:p@db.internal.example:5432/app", API),
    /separately/
  );
});

test("reconcileFiles:extras 也判不匹配(恢复目标应当只含快照内容)", () => {
  const files = [{ bucket: "a", key: "x.txt", bytes: 10, sha256: "h1" }];
  const withExtra = new Map([["a", new Map([["x.txt", 10], ["foreign.bin", 5]])]]);
  const r = reconcileFiles(files, withExtra);
  assert.equal(r.verified, 1);
  assert.equal(r.extras, 1);
  assert.equal(r.matches, false);
});

test("末尾 DNS 根点不绕身份判定:db.<ref>.supabase.co. 与无点形态同一租户", async () => {
  const { projectRefOf, sameDatabaseTarget } = await import("../dist/restore.js");
  const dotted = `postgresql://postgres:pw@db.${REF}.supabase.co.:5432/postgres`;
  assert.equal(projectRefOf(dotted), REF);
  assert.equal(refFromSupabaseUrl(`https://${REF}.supabase.co.`), REF);
  assert.equal(sameDatabaseTarget(dotted, POOLER), true);
});

test("credentialSafeDbArgs:坏的百分号编码 fail-closed;剥 ?password= 不重编码其余参数", async () => {
  const { credentialSafeDbArgs } = await import("../dist/restore-engine.js");
  assert.throws(
    () => credentialSafeDbArgs("postgresql://u:bad%zz@h:5432/db"),
    /malformed percent-encoding/
  );
  const surgical = credentialSafeDbArgs(
    "postgresql://u@h:5432/db?options=-c%20statement_timeout%3D0&password=s3c"
  );
  assert.equal(surgical.env.PGPASSWORD, "s3c");
  assert.ok(surgical.url.includes("options=-c%20statement_timeout%3D0"), "%20 不得变成 +");
  assert.ok(!surgical.url.includes("password="));
});

test("manifest sourceProjectRef 必须是合法 ref 形态:malformed 值拒读,不得当'身份已知'", async () => {
  const { parseManifest } = await import("../dist/manifest.js");
  const base = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "2.0.0",
    createdAt: "2026-07-25T00:00:00.000Z", projectName: "d",
    database: { serverVersion: "17.6", pgDumpVersion: "pg_dump (PostgreSQL) 18.4", schemas: ["public"], tableCount: 0, estimatedRowTotal: 0, tables: [] },
    dump: { key: "k/dump.pgcustom", format: "custom", bytes: 1, sha256: "x" },
    storage: null,
  };
  assert.doesNotThrow(() => parseManifest(JSON.stringify({ ...base, sourceProjectRef: REF })));
  assert.throws(
    () => parseManifest(JSON.stringify({ ...base, sourceProjectRef: "not a ref!" })),
    /malformed: sourceProjectRef/
  );
});

test("credentialSafeDbArgs:authority 与 ?password= 两处不同密码 → 拒绝(不赌 libpq 优先级)", async () => {
  const { credentialSafeDbArgs } = await import("../dist/restore-engine.js");
  assert.throws(
    () => credentialSafeDbArgs("postgresql://u:one@h:5432/db?password=two"),
    /two different passwords/
  );
  const same = credentialSafeDbArgs("postgresql://u:same@h:5432/db?password=same");
  assert.equal(same.env.PGPASSWORD, "same");
});

test("credentialSafeDbArgs:空的 ?password= 也参与比对——和别的密码并存即拒绝,单独出现才回落 .pgpass", async () => {
  const { credentialSafeDbArgs } = await import("../dist/restore-engine.js");
  // libpq 取最后一个(空 = 走 .pgpass);只记非空会把 stale 当成密码,预检和 pg_dump 分叉
  assert.throws(
    () => credentialSafeDbArgs("postgresql://u@h:5432/db?password=stale&password="),
    /two different passwords/
  );
  assert.throws(
    () => credentialSafeDbArgs("postgresql://u:one@h:5432/db?password="),
    /two different passwords/
  );
  const empty = credentialSafeDbArgs("postgresql://u@h:5432/db?password=&sslmode=require");
  assert.equal(empty.env.PGPASSWORD, undefined, "空密码不设 PGPASSWORD,交给 .pgpass");
  assert.equal(empty.url, "postgresql://u@h:5432/db?sslmode=require");
});

test("字面 # 一律拒绝:剥掉 ?password= 后 `#?host=` 会被 libpq 读成查询参数、改写连接目标;编码成 %23 照常", async () => {
  const { credentialSafeDbArgs, assertNoHostOverride } = await import("../dist/restore-engine.js");
  const crafted = "postgresql://u@trusted.example.com:5432/db?password=pw#?host=evil.example.com";
  assert.throws(() => assertNoHostOverride(crafted), /literal '#'/);
  assert.throws(() => credentialSafeDbArgs(crafted), /literal '#'/);
  const encoded = credentialSafeDbArgs("postgresql://u:p%23w@h:5432/db");
  assert.equal(encoded.env.PGPASSWORD, "p#w");
  assert.ok(!encoded.url.includes("#"), "输出里不能留片段");
});

test("写前净度门:既有桶只许本快照的同尺寸残留,外来对象/尺寸冲突全部列出", () => {
  const files = [{ bucket: "a", key: "x.txt", bytes: 10, sha256: "h" }];
  const clean = new Map([["a", new Map([["x.txt", 10]])]]);
  assert.deepEqual(targetResidueViolations(files, clean), []);
  const dirty = new Map([["a", new Map([["x.txt", 7], ["foreign.bin", 3]])]]);
  const v = targetResidueViolations(files, dirty);
  assert.equal(v.length, 2);
  assert.ok(v.some((x) => x.includes("foreign.bin")));
  assert.ok(v.some((x) => x.includes("size 7")));
});

test("credentialSafeDbArgs:编码过的键名(pass%77ord=)同样剥离;重复同值密码放行", async () => {
  const { credentialSafeDbArgs } = await import("../dist/restore-engine.js");
  const sneaky = credentialSafeDbArgs("postgresql://u@h:5432/db?pass%77ord=s3c&sslmode=require");
  assert.equal(sneaky.env.PGPASSWORD, "s3c");
  assert.ok(!/pass/i.test(new URL(sneaky.url).search), "编码键形态的密码参数必须剥掉");
  assert.ok(sneaky.url.includes("sslmode=require"));
  const dupes = credentialSafeDbArgs("postgresql://u@h/db?password=same&password=same");
  assert.equal(dupes.env.PGPASSWORD, "same");
  assert.throws(
    () => credentialSafeDbArgs("postgresql://u@h/db?password=one&password=two"),
    /two different passwords/
  );
});

test("no-op 恢复拒绝:请求与快照内容必须相交", async () => {
  const { assertRequestApplies } = await import("../dist/restore.js");
  const dbOnly = { storage: null };
  const withStorage = { storage: { fileCount: 0, totalBytes: 0, files: [] } };
  assert.throws(() => assertRequestApplies(dbOnly, false, true), /database-only/);
  assert.throws(() => assertRequestApplies(dbOnly, false, false), /nothing to do/);
  assert.doesNotThrow(() => assertRequestApplies(dbOnly, true, false));
  assert.doesNotThrow(() => assertRequestApplies(withStorage, false, false)); // 本地下载模式
  // 部分复制、0 个文件进了快照:本地下载无事可做;上传时只有记下了 bucket 设置才有事可做
  const partial = { copied: 0, total: 4, notCopied: [{ reason: "read_stalled", count: 4 }] };
  const emptyPartial = { storage: { fileCount: 0, totalBytes: 0, files: [], partial } };
  const emptyPartialWithBuckets = {
    storage: { fileCount: 0, totalBytes: 0, files: [], partial, buckets: [{ id: "avatars", public: false }] },
  };
  assert.throws(() => assertRequestApplies(emptyPartial, false, false), /nothing to do/);
  assert.throws(() => assertRequestApplies(emptyPartial, false, true), /no Storage files or bucket settings to restore/);
  assert.doesNotThrow(() => assertRequestApplies(emptyPartialWithBuckets, false, true));
  assert.doesNotThrow(() => assertRequestApplies(emptyPartial, true, true));
});

test("空目标门文案:只重试 Storage 的提示只给同时恢复 Storage 的运行;纯数据库恢复只说换空项目", async () => {
  const { nonEmptyTargetMessage } = await import("../dist/restore.js");
  const dbOnly = nonEmptyTargetMessage(["public"], 19, false);
  assert.match(dbOnly, /public contain 19 existing object\(s\)/);
  assert.match(dbOnly, /Create a fresh Supabase project \(or empty these schemas\) and retry\.$/);
  assert.doesNotMatch(dbOnly, /Storage/);
  const withStorage = nonEmptyTargetMessage(["public", "app"], 3, true);
  assert.match(withStorage, /public, app contain 3 existing object\(s\)/);
  assert.match(withStorage, /re-run WITHOUT the database target to retry Storage alone\.$/);
});
