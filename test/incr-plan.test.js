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
    tables: oids.map((oid) => ({
      oid, schema: "public", name: oid === 10 ? "items" : `items_${oid}`,
      relkind: "r", relpersistence: "p", relfilenode: String(oid), dataBytes: 42,
      pkColumns: ["id"], pkHasGenerated: false, shapeFp: "b".repeat(32),
      bucketing: { kind: "int_shift20" }, rowCount: "1", checks: [],
    })),
  };
}

function makeChain(length, {
  tablesAt = (i) => [rows(i, 10)], baseOids = [10], targetOids, changeManifest, changeBase, staging = false,
  objectRoot = root,
} = {}) {
  const texts = new Map();
  const locate = (key) => objectRoot + key.slice(root.length);
  const catalogs = new Map([[locate(catalogKey(0)), makeCatalog(baseOids)]]);
  const status = new Map();
  const statusReads = [];
  const catalogReads = [];
  const manifests = [];
  const binding = structuredClone(identity);
  binding.namespace.prefix = objectRoot.split("/").slice(0, -1).join("/");
  const nameAt = (i) => staging && i > 0 ? `2026-01-0${i}T00-00-00-000Z` : pointName(i);
  const keyAt = (i) => locate(staging && i > 0
    ? `${root}/.incr/staging/${nameAt(i)}-attempt-1/manifest.pending.json`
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
  const baseText = `${JSON.stringify(baseManifest, null, 2)}\n`;
  const base = { name: pointName(0), manifestKey: keyAt(0), manifestSha256: sha(baseText) };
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
        ...structuredClone(binding), hashVersion: 1, formats: { digests: "decimal-string-v1" },
        parent: { ...parent, cursor: cursor(i - 1) }, base: { ...base },
        meta: {
          schema: file(`${root}/.incr/meta/${pointName(i)}/schema.pgcustom`),
          catalog: file(locate(catalogKey(i))),
          digests: file(`${root}/.incr/meta/${pointName(i)}/digests.json.gz`),
        },
      },
      database: { schemas: ["public"], tableCount: tables.length, grants: [], extensions: [] },
      tables, sequences: artifact(i, "sequences.sql"),
      auth: null, dump: null, storage: null,
    };
    changeManifest?.(manifest, i);
    manifests[i] = manifest;
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    texts.set(keyAt(i), text);
    catalogs.set(locate(catalogKey(i)), makeCatalog(i === last && targetOids ? targetOids : tables.map(({ oid }) => oid)));
    parent = { name: nameAt(i), manifestKey: keyAt(i), manifestSha256: sha(text) };
  }
  const src = {
    async readManifestText(key) {
      if (!texts.has(key)) throw Object.assign(new Error(key), { name: "NotFound" });
      return texts.get(key);
    },
    async readStatus(point) {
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
    manifests, texts, statusReads, catalogReads, src,
    plan: (targetSha = parent.manifestSha256) => planRestore(src, parent.manifestKey, targetSha, catalogOf),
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
    assert.deepEqual(chain.catalogReads, [file(catalogKey(length - 1)), { key: catalogKey(0), sha256: "" }]);
    assert.deepEqual(plan.tables.map(({ oid }) => oid), [10]);
    assert.deepEqual(plan.tables[0].start, { point: pointName(0), kind: "base", file: null });
    assert.deepEqual(plan.tables[0].replay.map(({ point }) => point), plan.chain.slice(1));
    const target = chain.manifests[length - 1];
    const expected = [
      artifact(0, "dump.pgcustom").key, ...Object.values(target.chain.meta).map(({ key }) => key), target.sequences.key,
      ...plan.tables[0].replay.flatMap(({ rows, pk }) => [rows.key, pk.key]),
    ];
    assert.deepEqual(plan.dependencies.map(({ key }) => key).sort(), expected.sort());
  });
}

test("空前缀同时支持项目根目录和旧全量带前导斜杠的对象键", async () => {
  for (const objectRoot of ["demo", "/demo"]) {
    const chain = makeChain(3, { objectRoot });
    const plan = await chain.plan();
    assert.equal(plan.tables[0].start.kind, "base");
    const key = `${objectRoot}/.incr/meta/${pointName(0)}/catalog.json.gz`;
    assert.deepEqual(chain.catalogReads.at(-1), { key, sha256: "" });
  }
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
      if (i >= 4) manifest.auth = { status: "included", dump: artifact(i, "auth.dump") };
    },
  });
}

test("中间 full 裁剪旧增量与其辅助文件,新表和删表按目标目录规划", async () => {
  const chain = chainWithFull();
  const plan = await chain.plan(null);
  const byOid = new Map(plan.tables.map((table) => [table.oid, table]));
  assert.deepEqual([...byOid.keys()], [10, 13, 12]);
  assert.deepEqual(plan.dropped, [11]);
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
  const wrongBase = makeChain(2, { changeBase(m) { m.schemaVersion = 3; } });
  await refusal(wrongBase.plan, "parent_mismatch", manifestKey(0));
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

test("祖先 verify_failed/data_mismatch 即使数据文件已被裁剪也拒绝,其他原因放行", async () => {
  const chain = makeChain(3, {
    baseOids: [10, 11],
    tablesAt: (i) => [i === 2 ? full(i, 10, "shape_changed") : rows(i, 10), rows(i, 11)],
  });
  chain.setStatus(1, "verify_failed", "check_failed", [artifact(1, "11.rows").key]);
  const plan = await chain.plan();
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
