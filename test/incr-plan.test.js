import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChainRefusal, planRestore } from "../dist/lib.js";

const root = "example/demo";
const chainId = "00000000-0000-4000-8000-000000000001";
const identity = {
  source: { projectRef: "abcdefghijklmnopqrst", databaseOid: 1, generation: "example-generation" },
  namespace: { endpoint: "", bucket: "backups", prefix: "example", project: "demo" },
};
const pointName = (i) => `point-${i}`;
const manifestKey = (i) => `${root}/${pointName(i)}/manifest.json`;
const descriptorKey = `${root}/.incr/chains/${chainId}/base.json`;
const catalogKey = (i) => `${root}/.incr/meta/${pointName(i)}/catalog.json.gz`;
const cursor = (i) => String(9007199254740993n + BigInt(i));
const sha = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const file = (key) => ({ key, sha256: sha(key) });
const artifact = (i, name) => file(`${root}/${pointName(i)}/${name}`);

function rows(i, oid, withBig = false) {
  return {
    oid, mode: "rows",
    rows: { ...artifact(i, `${oid}.rows`), count: 1, columns: ["id"] },
    pk: { ...artifact(i, `${oid}.pk`), buckets: ["-1", "0"] },
    ...(withBig ? { big: artifact(i, `${oid}.big`) } : {}),
  };
}

function full(i, oid, reason) {
  return { oid, mode: "full", reason, full: { ...artifact(i, `${oid}.full`), count: 1, columns: ["id"] } };
}

function makeCatalog(oids) {
  return {
    timezone: "UTC", lcMonetary: "C", datcollate: "C", datctype: "C", serverVersionNum: 170006,
    sessionSettings: JSON.stringify({ timezone: "UTC", dateStyle: "ISO, MDY", intervalStyle: "postgres", byteaOutput: "hex" }),
    tables: oids.map((oid) => ({
      oid, schema: "public", name: oid === 10 ? "items" : `items_${oid}`,
      relkind: "r", relpersistence: "p", relfilenode: String(oid), dataBytes: 42,
      pkColumns: ["id"], pkHasGenerated: false, shapeFp: "b".repeat(32),
      pkName: `items_${oid}_pkey`, columns: ["id"],
      bucketing: { kind: "int_shift20" }, rowCount: "1", checks: [],
    })),
  };
}

function makeChain(length, {
  tablesAt = (i) => [rows(i, 10)], baseOids = [10], targetOids, changeManifest, changeBase, staging = false,
  objectRoot = root, renameAtBase,
} = {}) {
  const texts = new Map();
  const locate = (key) => objectRoot + key.slice(root.length);
  const baseCatalog = makeCatalog(baseOids);
  // 表在基线之后改过名、换过 schema:基线目录里还是旧名字
  if (renameAtBase) Object.assign(baseCatalog.tables.find((t) => t.oid === renameAtBase.oid), renameAtBase.as);
  const catalogs = new Map([[locate(catalogKey(0)), baseCatalog]]);
  const status = new Map();
  const statusReads = [];
  const catalogReads = [];
  const manifests = [];
  const binding = structuredClone(identity);
  binding.namespace.prefix = objectRoot.split("/").slice(0, -1).join("/");
  const nameAt = (i) => staging && i > 0 ? `2026-01-0${i}T00-00-00-000Z` : pointName(i);
  const keyAt = (i) => locate(staging && i > 0
    // 和写端一样:staging 下按正常目录的相对路径放
    ? `${root}/.incr/staging/${nameAt(i)}-attempt-1/${nameAt(i)}/manifest.json`
    : manifestKey(i));
  const baseManifest = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "1.0.0",
    createdAt: "2026-01-01T00:00:00.000Z", projectName: "示例",
    sourceProjectRef: identity.source.projectRef,
    database: {
      schemas: ["public"], serverVersion: "17.6", pgDumpVersion: "17.6",
      tableCount: baseOids.length, estimatedRowTotal: baseOids.length,
      tables: makeCatalog(baseOids).tables.map(({ schema, name }) => ({ schema, name, estimatedRows: 1 })),
    },
    dump: { ...artifact(0, "dump.pgcustom"), format: "custom", bytes: 123 },
    storage: null,
  };
  changeBase?.(baseManifest);
  const baseText = `${JSON.stringify(baseManifest, null, 2)}\n`.replaceAll(`"${root}/`, `"${objectRoot}/`);
  const base = { name: pointName(0), manifestKey: keyAt(0), manifestSha256: sha(baseText) };
  // 链上的点记着基线目录(经目标 manifest 的 sha256 核到)
  const baseCatalogRef = file(locate(catalogKey(0)));
  texts.set(base.manifestKey, baseText);
  texts.set(locate(descriptorKey), JSON.stringify({ chainId, base, cursor: cursor(0), ...binding }));
  const last = length - 1;
  let parent = base;
  for (let i = 1; i <= last; i++) {
    const tables = tablesAt(i);
    const manifest = {
      schemaVersion: 3, kind: "incremental",
      chain: {
        chainId, depth: i, cursor: cursor(i), snapshotXmax: cursor(i + 100),
        ...structuredClone(binding), hashVersion: 1,
        // 有大字段文件的点声明按列哈希格式
        formats: { digests: "decimal-string-v1", ...(tables.some((t) => t.big) ? { colhash: 1 } : {}) },
        parent: { ...parent, cursor: cursor(i - 1) }, base: { ...base, catalog: { ...baseCatalogRef } },
        meta: {
          schema: file(`${root}/.incr/meta/${pointName(i)}/schema.pgcustom`),
          catalog: file(locate(catalogKey(i))),
          digests: file(`${root}/.incr/meta/${pointName(i)}/digests.json.gz`),
        },
      },
      // 写端记的是目标点目录里的全部表(包括这一点没有改动条目的表)
      database: { schemas: ["public"], tableCount: (i === last && targetOids ? targetOids : tables.map(({ oid }) => oid)).length, grants: [], extensions: [] },
      tables, sequences: artifact(i, "sequences.sql"),
      auth: null, dump: null, storage: null,
    };
    changeManifest?.(manifest, i);
    manifests[i] = manifest;
    // 换了项目根目录时,manifest 里所有对象键都在新根目录下(和写端一致)
    const text = `${JSON.stringify(manifest, null, 2)}\n`.replaceAll(`"${root}/`, `"${objectRoot}/`);
    texts.set(keyAt(i), text);
    catalogs.set(locate(catalogKey(i)), makeCatalog(i === last && targetOids ? targetOids : tables.map(({ oid }) => oid)));
    parent = { name: nameAt(i), manifestKey: keyAt(i), manifestSha256: sha(text) };
  }
  const manifestReads = [];
  const src = {
    async readManifestText(key) {
      manifestReads.push(key);
      if (!texts.has(key)) throw Object.assign(new Error(key), { name: "NotFound" });
      return texts.get(key);
    },
    async readStatus(key) {
      // 规划器按链绑定的命名空间拼出完整的状态文件键,和 base.json 同一个推导
      const prefix = `${locate(root)}/.incr/status/`;
      assert.ok(key.startsWith(prefix) && key.endsWith(".json"), key);
      const point = key.slice(prefix.length, -".json".length);
      statusReads.push(point);
      return status.get(point) ?? null;
    },
  };
  const catalogOf = async (ref) => {
    catalogReads.push(ref);
    assert.ok(catalogs.has(ref.key), ref.key);
    return catalogs.get(ref.key);
  };
  return {
    manifests, texts, statusReads, catalogReads, manifestReads, src, keyAt, catalogOf, descriptor: locate(descriptorKey),
    trusted: { prefix: binding.namespace.prefix, project: binding.namespace.project },
    plan: (targetSha = parent.manifestSha256, trusted = { prefix: binding.namespace.prefix, project: binding.namespace.project }) =>
      planRestore(src, parent.manifestKey, targetSha, catalogOf, trusted),
    setStatus(i, state, reason, failedObjects = []) {
      const point = nameAt(i);
      status.set(point, { point, state, reason, failedObjects, updatedAt: "2026-01-01T00:00:00.000Z" });
    },
  };
}

function refusal(run, reason, detail) {
  return assert.rejects(run, (error) => error instanceof ChainRefusal &&
    error.reason === reason && (detail === undefined || error.detail.includes(detail)));
}

for (const length of [6, 13]) {
  test(`${length} 份满长链按基线到目标排序,只读取首尾目录和依赖的文件`, async () => {
    const chain = makeChain(length);
    const plan = await chain.plan();
    assert.equal(plan.target, pointName(length - 1));
    assert.equal(plan.base, pointName(0));
    assert.deepEqual(plan.chain, Array.from({ length }, (_, i) => pointName(i)));
    assert.deepEqual(chain.statusReads, plan.chain);
    // 基线目录按链上 chain.base.catalog 记的 sha256 读
    assert.deepEqual(chain.catalogReads, [file(catalogKey(length - 1)), file(catalogKey(0))]);
    assert.deepEqual(plan.tables.map(({ oid }) => oid), [10]);
    assert.deepEqual(plan.tables[0].start, { point: pointName(0), kind: "base", baseSchema: "public", baseName: "items" });
    assert.deepEqual(plan.tables[0].replay.map(({ point }) => point), plan.chain.slice(1));
    const target = chain.manifests[length - 1];
    const expected = [
      artifact(0, "dump.pgcustom").key, ...Object.values(target.chain.meta).map(({ key }) => key), target.sequences.key,
      ...plan.tables[0].replay.flatMap(({ rows, pk }) => [rows.key, pk.key]),
    ];
    assert.deepEqual(plan.dependencies.map(({ key }) => key).sort(), expected.sort());
  });
}

test("空前缀时与现有写端一样以 / 开头拼键,不另做猜测", async () => {
  const chain = makeChain(3, { objectRoot: "/demo" });
  const plan = await chain.plan();
  assert.equal(plan.tables[0].start.kind, "base");
  assert.deepEqual(chain.catalogReads.at(-1), file(`/demo/.incr/meta/${pointName(0)}/catalog.json.gz`));
});

function chainWithFull() {
  return makeChain(6, {
    baseOids: [10, 11, 13],
    tablesAt(i) {
      const tables = [i === 3 ? full(i, 10, "shape_changed") : rows(i, 10, i === 4), rows(i, 13)];
      if (i < 3) tables.push(rows(i, 11));
      if (i >= 2) tables.push(i === 2 ? full(i, 12, "new_table") : rows(i, 12));
      return tables;
    },
    changeManifest(manifest, i) {
      if (i >= 4) {
        manifest.auth = {
          status: "included", dump: { ...artifact(i, "auth.dump"), bytes: 9, format: "custom" },
          rows: { users: 1, identities: 0 }, passwordHashes: { none: 0, portable: 1, encrypted: 0, unrecognized: 0 },
          triggers: [], policies: [], anonymousUsers: 0, ssoUsers: 0, mfaUsers: null,
        };
      }
    },
  });
}

test("中间 full 裁剪旧增量与其辅助文件,新表和删表按目标目录规划", async () => {
  const chain = chainWithFull();
  const plan = await chain.plan(null);
  const byOid = new Map(plan.tables.map((table) => [table.oid, table]));
  assert.deepEqual([...byOid.keys()], [10, 13, 12]);
  assert.deepEqual(byOid.get(10).start, { point: pointName(3), kind: "full", file: full(3, 10, "shape_changed").full });
  assert.deepEqual(byOid.get(10).replay.map(({ point }) => point), [pointName(4), pointName(5)]);
  assert.deepEqual(byOid.get(10).replay[0].big, artifact(4, "10.big"));
  assert.equal(byOid.get(13).start.kind, "base");
  assert.equal(byOid.get(12).start.point, pointName(2));
  assert.equal(byOid.get(12).start.kind, "full");
  assert.deepEqual(byOid.get(12).replay.map(({ point }) => point), [pointName(3), pointName(4), pointName(5)]);

  const keys = plan.dependencies.map(({ key }) => key);
  assert.ok(keys.includes(artifact(4, "10.big").key));
  assert.ok(keys.includes(artifact(5, "auth.dump").key));
  assert.ok(!keys.includes(artifact(4, "auth.dump").key));
  assert.ok(!keys.includes(artifact(1, "10.rows").key));
  assert.ok(!keys.includes(artifact(2, "10.pk").key));
  assert.ok(!keys.includes(artifact(2, "11.rows").key));
  assert.ok(!keys.includes(catalogKey(3)));
});

test("所有表都从 full 起步时不需要基线 dump 和基线目录", async () => {
  const chain = makeChain(3, {
    baseOids: [], tablesAt: (i) => [i === 1 ? full(i, 10, "new_table") : rows(i, 10)],
  });
  const plan = await chain.plan();
  assert.deepEqual(chain.catalogReads, [file(catalogKey(2))]);
  assert.ok(!plan.dependencies.some(({ key }) => key === artifact(0, "dump.pgcustom").key));
});

test("目标目录中没有改动条目的表仍从基线恢复,依赖按 key 去重", async () => {
  const chain = makeChain(2, { baseOids: [10, 11], targetOids: [10, 11], tablesAt: () => [] });
  const plan = await chain.plan();
  assert.deepEqual(plan.tables.map(({ oid, start, replay }) => [oid, start.kind, replay]), [
    [10, "base", []], [11, "base", []],
  ]);
  assert.equal(plan.dependencies.filter(({ key }) => key === artifact(0, "dump.pgcustom").key).length, 1);
});

test("基线目录没有目标 OID 且链上无 full 时拒绝", async () => {
  const chain = makeChain(3, { baseOids: [] });
  await refusal(chain.plan, "missing_start_image", "OID 10");
});

test("目标 manifest 对应的表从目标目录里消失时拒绝规划", async () => {
  const chain = makeChain(2, { targetOids: [] });
  await refusal(chain.plan, "parent_mismatch", catalogKey(1));
});

test("同一依赖键指向两个不同的 SHA-256 时拒绝规划", async () => {
  const chain = makeChain(2, {
    changeManifest(m) {
      m.sequences.key = m.tables[0].rows.key;
    },
  });
  await refusal(chain.plan, "sha_mismatch", artifact(1, "10.rows").key);
});

for (const [label, reason, mutate] of [
  ["父 SHA-256", "sha_mismatch", (m) => { m.chain.parent.manifestSha256 = "0".repeat(64); }],
  ["父游标", "cursor_mismatch", (m) => { m.chain.parent.cursor = "9007199254740992"; }],
  ["深度", "depth_mismatch", (m) => { m.chain.depth += 1; }],
  ["基线 SHA-256", "sha_mismatch", (m) => { m.chain.base.manifestSha256 = "0".repeat(64); }],
  ["父点名称", "parent_mismatch", (m) => { m.chain.parent.name = "wrong-point"; }],
]) {
  test(`${label}篡改时拒绝恢复`, async () => {
    const length = label === "基线 SHA-256" ? 2 : 4;
    const chain = makeChain(length, {
      changeManifest(m, i) { if (i === length - 1) mutate(m); },
    });
    await refusal(chain.plan, reason, manifestKey(length - 2));
  });
}

test("独立核对基线游标并拒绝缺失的链工件", async () => {
  const chain = makeChain(3);
  const original = chain.texts.get(descriptorKey);
  chain.texts.set(descriptorKey, JSON.stringify({ ...JSON.parse(original), cursor: "0" }));
  await refusal(chain.plan, "cursor_mismatch", descriptorKey);
  chain.texts.delete(descriptorKey);
  await refusal(chain.plan, "unavailable_dependency", descriptorKey);
  chain.texts.set(descriptorKey, original);
  chain.texts.delete(manifestKey(1));
  await refusal(chain.plan, "unavailable_dependency", manifestKey(1));
});

test("目标和父 manifest 都按原始 UTF-8 字节比对", async () => {
  const chain = makeChain(3);
  const targetKey = manifestKey(2);
  const targetText = chain.texts.get(targetKey);
  chain.texts.set(targetKey, JSON.stringify(JSON.parse(targetText)));
  await refusal(chain.plan, "sha_mismatch", targetKey);
  await assert.doesNotReject(() => chain.plan(null));
  chain.texts.set(targetKey, targetText);
  chain.texts.set(manifestKey(0), chain.texts.get(manifestKey(0)).replace("示例", "样例"));
  await refusal(chain.plan, "sha_mismatch", manifestKey(0));
});

test("父点的世代不同即使哈希匹配也拒绝", async () => {
  const chain = makeChain(3, {
    changeManifest(m, i) { if (i === 1) m.chain.source.generation = "other-generation"; },
  });
  await refusal(chain.plan, "parent_mismatch", manifestKey(1));
});

test("祖先 manifest 版本错误即使哈希匹配也拒绝", async () => {
  const chain = makeChain(3, {
    changeManifest(m, i) { if (i === 1) m.schemaVersion = 2; },
  });
  await refusal(chain.plan, "parent_mismatch", "schemaVersion");
  // 基线用了这个 CLI 不认识的格式版本:提示升级,而不是说链被篡改
  const wrongBase = makeChain(2, { changeBase(m) { m.schemaVersion = 3; } });
  await refusal(wrongBase.plan, "unsupported_version", manifestKey(0));
});

test("已提交的 staging 父点和目标按 UTC 点名查询状态", async () => {
  const chain = makeChain(3, { staging: true });
  const plan = await chain.plan();
  assert.equal(plan.target, "2026-01-02T00-00-00-000Z");
  assert.deepEqual(plan.chain, [pointName(0), "2026-01-01T00-00-00-000Z", plan.target]);
  assert.deepEqual(chain.statusReads, plan.chain);
  chain.setStatus(2, "verify_failed", "data_mismatch");
  await refusal(chain.plan, "verify_failed_in_chain", plan.target);
});

test("离线状态 unavailable 只拦截实际依赖,回到 ok 后可以重试", async () => {
  const chain = chainWithFull();
  const trimmed = artifact(1, "10.rows").key;
  const required = artifact(1, "13.rows").key;
  chain.setStatus(1, "unavailable", "missing_object", [trimmed]);
  const plan = await chain.plan();
  chain.setStatus(1, "unavailable", "missing_object", [trimmed, required]);
  await refusal(chain.plan, "unavailable_dependency", required);
  chain.setStatus(1, "ok", "", [required]);
  assert.deepEqual(await chain.plan(), plan);
});

test("只有依赖基线起点时,离线状态才拦截基线目录", async () => {
  const catalog = catalogKey(0);
  const chain = makeChain(2);
  chain.setStatus(0, "unavailable", "missing_object", [catalog]);
  await refusal(chain.plan, "unavailable_dependency", catalog);
  const fullChain = makeChain(2, { tablesAt: () => [full(1, 10, "small")] });
  fullChain.setStatus(0, "unavailable", "missing_object", [catalog]);
  assert.equal((await fullChain.plan()).tables[0].start.kind, "full");
});

test("祖先 verify_failed/data_mismatch 整链拒绝;sha256 不符的 verify_failed 只拦依赖集里的文件", async () => {
  const chain = makeChain(3, {
    baseOids: [10, 11],
    tablesAt: (i) => [i === 2 ? full(i, 10, "shape_changed") : rows(i, 10), rows(i, 11)],
  });
  // 10 在第 2 点整表重导,第 1 点的 10.rows 已被裁剪:坏了也不影响
  chain.setStatus(1, "verify_failed", "sha_mismatch", [artifact(1, "10.rows").key]);
  const plan = await chain.plan();
  // 11.rows 在依赖集里:拒绝
  chain.setStatus(1, "verify_failed", "sha_mismatch", [artifact(1, "11.rows").key]);
  await refusal(chain.plan, "unavailable_dependency", artifact(1, "11.rows").key);
  chain.setStatus(1, "verify_failed", "data_mismatch");
  await refusal(chain.plan, "verify_failed_in_chain", pointName(1));
  chain.setStatus(1, "ok", "");
  assert.deepEqual(await chain.plan(), plan);
});

test("先检查祖先数据差异,并保留状态读取器的其他错误", async () => {
  const chain = makeChain(2, { baseOids: [] });
  chain.setStatus(0, "verify_failed", "data_mismatch");
  await refusal(chain.plan, "verify_failed_in_chain", pointName(0));
  assert.deepEqual(chain.catalogReads, []);
  const failure = new Error("state reader timed out");
  chain.src.readStatus = async () => { throw failure; };
  await assert.rejects(chain.plan, (error) => error === failure);
});

test("其他防篡改分支:基线描述绑定、状态文件点名、基线来源与格式、深度与基线交叉条件", async () => {
  // base.json 的 chainId 与链不符
  const wrongDescriptor = makeChain(2);
  const key = `${root}/.incr/chains/${chainId}/base.json`;
  const original = await wrongDescriptor.src.readManifestText(key);
  const descriptor = JSON.parse(original);
  descriptor.namespace.bucket = "elsewhere";
  const readText = wrongDescriptor.src.readManifestText;
  wrongDescriptor.src.readManifestText = async (k) => (k === key ? JSON.stringify(descriptor) : readText(k));
  await refusal(wrongDescriptor.plan, "parent_mismatch", key);

  // 状态文件里的点名与文件名不符
  const wrongStatusPoint = makeChain(2);
  wrongStatusPoint.src.readStatus = async () => ({ point: "someone-else", state: "ok", reason: "", failedObjects: [], updatedAt: "2026-01-01T00:00:00Z" });
  await refusal(wrongStatusPoint.plan, "parent_mismatch", "status for");

  // 基线来自另一个项目,或不是 custom 格式
  await refusal(makeChain(2, { changeBase(m) { m.sourceProjectRef = "zzzzzzzzzzzzzzzzzzzz"; } }).plan, "parent_mismatch", manifestKey(0));
  await refusal(makeChain(2, { changeBase(m) { m.dump.format = "plain"; } }).plan, "parent_mismatch", manifestKey(0));

  // 非基线的父点深度却是 1
  await refusal(makeChain(3, { changeManifest(m, i) { if (i === 2) m.chain.depth = 1; } }).plan, "depth_mismatch", manifestKey(1));

  // 父点名字写成基线的名字、键却不是基线的键
  await refusal(makeChain(3, { changeManifest(m, i) { if (i === 2) m.chain.parent.name = pointName(0); } }).plan, "parent_mismatch", manifestKey(1));
});

test("目录漏掉目标点没有改动条目的表时拒绝,不悄悄少装一张表", async () => {
  // manifest 说目标点有 3 张表,目录只列了 2 张
  const short = makeChain(2, { baseOids: [10, 11], targetOids: [10, 11], tablesAt: () => [], changeManifest(m) { m.database.tableCount = 3; } });
  await refusal(short.plan, "parent_mismatch", "manifest says 3");
});

test("链上工件的对象键必须在链绑定的项目目录下", async () => {
  const chain = makeChain(2, { changeManifest(m) { m.sequences = { key: "other-project/point-1/sequences.sql", sha256: "a".repeat(64) }; } });
  await refusal(chain.plan, "parent_mismatch", "outside");
});

test("增量祖先或目标的格式版本比 CLI 新时提示升级", async () => {
  const ancestor = makeChain(3, { changeManifest(m, i) { if (i === 1) m.schemaVersion = 4; } });
  await refusal(ancestor.plan, "unsupported_version", "Upgrade");
  const target = makeChain(2, { changeManifest(m) { m.schemaVersion = 4; } });
  await refusal(target.plan, "unsupported_version", "Upgrade");
});

test("从基线起步的表带上基线时的 schema 和表名,改名后仍能定位基线 dump 里的条目", async () => {
  const chain = makeChain(2, { baseOids: [10], targetOids: [10], tablesAt: () => [] });
  const plan = await chain.plan();
  assert.deepEqual(plan.tables[0].start, { point: pointName(0), kind: "base", baseSchema: "public", baseName: "items" });
});

test("the caller's project folder is the only one the planner reads from", async () => {
  // 目标不在信任的项目目录下:一个字节都不读
  const chain = makeChain(3);
  await refusal(chain.plan(undefined, { prefix: "example", project: "other" }), "parent_mismatch", "not a point manifest in the trusted project");
  assert.deepEqual(chain.manifestReads, []);
  // 链绑定的是另一个项目(目标键在信任目录下,但 manifest 说自己属于别处)
  const foreign = makeChain(3, { changeManifest: (m) => { m.chain.namespace.project = "other"; } });
  await refusal(foreign.plan(null), "parent_mismatch", "chain bound to another project");
  // 父引用指向别的项目:读之前就拒绝
  const escaping = makeChain(3, { changeManifest: (m, i) => { if (i === 2) m.chain.parent.manifestKey = "example/other/point-1/manifest.json"; } });
  await refusal(escaping.plan(null), "parent_mismatch");
  assert.ok(!escaping.manifestReads.some((key) => key.startsWith("example/other/")));
});

test("a staged target is planned only with its committed sha256", async () => {
  const chain = makeChain(3, { staging: true });
  await refusal(chain.plan(null), "sha_mismatch", "a staged target needs its committed sha256");
  assert.equal((await chain.plan()).chain.length, 3);
});

test("offline status on planning metadata blocks the restore too", async () => {
  for (const pick of [(c) => c.descriptor, (c) => c.keyAt(1), (c) => c.keyAt(0)]) {
    const chain = makeChain(3);
    chain.setStatus(1, "unavailable", "missing_object", [pick(chain)]);
    await refusal(chain.plan(), "unavailable_dependency", pick(chain));
  }
});

test("each replayed entry says whether it is plain changed rows or column-hashed", async () => {
  const chain = makeChain(3, { tablesAt: (i) => [rows(i, 10, i === 2)] });
  const plan = await chain.plan();
  assert.deepEqual(plan.tables[0].replay.map(({ point, format }) => [point, format]), [[pointName(1), "rows"], [pointName(2), "colhash"]]);
});

test("extra fields in base.json are not read, even a malformed catalog", async () => {
  const chain = makeChain(3);
  const descriptor = JSON.parse(chain.texts.get(chain.descriptor));
  chain.texts.set(chain.descriptor, JSON.stringify({ ...descriptor, base: { ...descriptor.base, catalog: null } }));
  assert.equal((await chain.plan()).chain.length, 3);
});

test("the base catalog comes from the chain, must be the base's own, and must agree along the chain", async () => {
  // 目标点把基线目录指到别的点的目录
  const elsewhere = makeChain(3, { changeManifest: (m, i) => { if (i === 2) m.chain.base.catalog = file(catalogKey(1)); } });
  await refusal(elsewhere.plan(), "parent_mismatch");
  // 只有目标点改了基线目录的 sha256:和祖先对不上
  const disagreeing = makeChain(3, { changeManifest: (m, i) => { if (i === 2) m.chain.base.catalog.sha256 = "f".repeat(64); } });
  await refusal(disagreeing.plan(), "parent_mismatch", pointName(1));
  // 链上一致地指向别的目录:不是基线自己的
  const consistent = makeChain(3, { changeManifest: (m) => { m.chain.base.catalog = file(catalogKey(1)); } });
  await refusal(consistent.plan(), "parent_mismatch", "not the base's catalog");
});

test("a v3 Storage location must be the target point's own directory", async () => {
  const storageAt = (base) => (m, i) => {
    if (i === 2) m.storage = { location: { base }, fileCount: 0, totalBytes: 0, files: [] };
  };
  // 目标点自己的发布目录
  assert.equal((await makeChain(3, { changeManifest: storageAt(`${root}/point-2`) }).plan()).chain.length, 3);
  // staging 里的目标也记发布目录:同一份 manifest 发布前后都规划得通;记 staging 目录的拒绝
  const staged = "2026-01-02T00-00-00-000Z";
  assert.equal((await makeChain(3, { staging: true, changeManifest: storageAt(`${root}/${staged}`) }).plan()).chain.length, 3);
  await refusal(makeChain(3, { staging: true, changeManifest: storageAt(`${root}/.incr/staging/${staged}-attempt-1/${staged}`) }).plan(),
    "parent_mismatch", "storage is not in the target point's own directory");
  // 同一份 manifest 字节:在 staging 里规划得通,原样发布到正式目录后也规划得通
  const chain = makeChain(3, { staging: true, changeManifest: storageAt(`${root}/${staged}`) });
  const stagedKey = chain.keyAt(2);
  const text = chain.texts.get(stagedKey);
  const publishedKey = `${root}/${staged}/manifest.json`;
  chain.texts.set(publishedKey, text);
  for (const key of [stagedKey, publishedKey]) {
    assert.equal((await planRestore(chain.src, key, sha(text), chain.catalogOf, chain.trusted)).chain.length, 3, key);
  }
  // 同一项目里别的点、项目目录本身、别的项目:都拒绝
  for (const base of [`${root}/point-1`, root, `${root}/point-2/storage`, "example/other/point-2"]) {
    await refusal(makeChain(3, { changeManifest: storageAt(base) }).plan(), "parent_mismatch", "storage is not in the target point's own directory");
  }
});

test("a published point under a prefix that contains .incr/staging is not mistaken for a staged one", async () => {
  const chain = makeChain(3, { objectRoot: "tenant/.incr/staging/demo" });
  assert.equal((await chain.plan(null)).chain.length, 3);
});

test("a table renamed after the base starts from the base under its old name", async () => {
  const chain = makeChain(3, { renameAtBase: { oid: 10, as: { schema: "legacy", name: "old_items" } } });
  const plan = await chain.plan();
  assert.deepEqual(plan.tables[0].start, { point: pointName(0), kind: "base", baseSchema: "legacy", baseName: "old_items" });
});

test("only the two writer layouts name a point; empty segments, dot segments and stray staging paths are refused before reading", async () => {
  const staged = makeChain(3, { staging: true });
  const good = staged.keyAt(2);
  assert.match(good, /\.incr\/staging\/2026-01-02T00-00-00-000Z-attempt-1\/2026-01-02T00-00-00-000Z\/manifest\.json$/);
  const crafted = [
    good.replace("/.incr/staging/", "/.incr//staging/"),                    // 重复斜杠
    good.replace(`${root}/`, `${root}//`),                                    // 项目目录后空段
    good.replace("/.incr/staging/", "/x/.incr/staging/"),                     // staging 段出现在别处
    good.replace("-attempt-1/2026-01-02T00-00-00-000Z/", "/"),                // 少了尝试令牌那一层
    good.replace("2026-01-02T00-00-00-000Z-attempt-1", "2026-01-09T00-00-00-000Z-attempt-1"), // 令牌目录和点名对不上
    good.replace("2026-01-02T00-00-00-000Z-attempt-1", "2026-01-02T00-00-00-000Z-"),          // 空令牌
    `${root}/./point-2/manifest.json`,
    `${root}/point-1/../point-2/manifest.json`,
    `${root}/point-2/sub/manifest.json`,
  ];
  for (const key of crafted) {
    const reads = [];
    const src = { readManifestText: async (k) => { reads.push(k); throw Object.assign(new Error(k), { name: "NotFound" }); }, readStatus: async () => null };
    await assert.rejects(planRestore(src, key, "a".repeat(64), async () => { throw new Error("no catalog"); }, staged.trusted),
      (error) => error instanceof ChainRefusal && error.reason === "parent_mismatch", key);
    assert.deepEqual(reads, [], `${key} must not be read`);
  }
  // 父引用指向这些位置同样在读之前拒绝
  for (const bad of crafted.slice(0, 3)) {
    const chain = makeChain(3, { staging: true, changeManifest: (m, i) => { if (i === 2) m.chain.parent.manifestKey = bad; } });
    await refusal(chain.plan(), "parent_mismatch", "not a point manifest");
    assert.ok(!chain.manifestReads.includes(bad));
  }
  // 工件 key 里有空段或 .. 也不读
  const dotted = makeChain(3, { changeManifest: (m, i) => { if (i === 2) m.sequences.key = `${root}/point-2//sequences.sql`; } });
  await refusal(dotted.plan(null), "parent_mismatch", "outside");
});

