import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatDecimal,
  parseCatalog,
  parseChainBase,
  parseDecimal,
  parseDigests,
  parseIncrementalManifest,
  parsePointStatus,
  serializeDigests,
} from "../dist/lib.js";

const sha256 = "a".repeat(64);
const chainId = "00000000-0000-4000-8000-000000000001";
const source = { projectRef: "abcdefghijklmnopqrst", databaseOid: 1, generation: "example-generation" };
const namespace = { endpoint: "", bucket: "backups", prefix: "", project: "demo" };
const base = { name: "point-0", manifestKey: "demo/point-0/manifest.json", manifestSha256: sha256 };
const baseCatalogRef = { key: "demo/.incr/meta/point-0/catalog.json.gz", sha256 };
const file = (name) => ({ key: `demo/point-1/${name}`, sha256 });

function manifest() {
  return {
    schemaVersion: 3, kind: "incremental",
    chain: {
      chainId, depth: 1, cursor: "9007199254740993", snapshotXmax: "9007199254740999",
      source, namespace, hashVersion: 1, formats: { digests: "decimal-string-v1", colhash: 1 },
      parent: { ...base, cursor: "9007199254740992" }, base: { ...base, catalog: baseCatalogRef },
      meta: { schema: file("schema"), catalog: file("catalog"), digests: file("digests") },
    },
    database: { schemas: ["public"], tableCount: 2, grants: [], extensions: [{ name: "citext", version: "1.6", schema: "extensions" }] },
    tables: [
      {
        oid: 10, mode: "rows", rows: { ...file("10.rows"), count: 0, columns: ["id"], bytes: 42 },
        pk: { ...file("10.pk"), buckets: ["-9007199254740993", "0"] }, big: file("10.big"),
      },
      { oid: 11, mode: "full", full: { ...file("11.full"), count: 1, columns: ["id"] }, reason: "new_table" },
    ],
    sequences: file("sequences"),
    auth: {
      status: "included", dump: { ...file("auth.dump"), bytes: 9, format: "custom" },
      rows: { users: 1, identities: 1 }, passwordHashes: { none: 0, portable: 1, encrypted: 0, unrecognized: 0 },
      triggers: [{ table: "users", name: "on_auth_user_created", functionSchema: "public", functionName: "handle_new_user", enabled: "O" }],
      policies: [{ table: "users", name: "self", functionSchemas: ["auth"] }],
      anonymousUsers: 0, ssoUsers: 0, mfaUsers: null,
    },
    dump: null,
    storage: { location: { base: "demo/point-1" }, fileCount: 1, totalBytes: 7, files: [{ ...file("storage/example"), bucket: "avatars", bytes: 7 }] },
  };
}

function catalog() {
  return {
    timezone: "UTC", lcMonetary: "C", datcollate: "C", datctype: "C", serverVersionNum: 170006,
    sessionSettings: JSON.stringify({ timezone: "UTC", dateStyle: "ISO, MDY", intervalStyle: "postgres", byteaOutput: "hex" }),
    tables: [{
      oid: 10, schema: "public", name: "items", relkind: "r", relpersistence: "p",
      relfilenode: "42", dataBytes: 1, pkColumns: ["id"], pkHasGenerated: false,
      pkName: "items_pkey", columns: ["id"],
      shapeFp: "b".repeat(32), bucketing: { kind: "int_shift20" }, rowCount: "9007199254740993",
      checks: [{ name: "valid_id", def: "CHECK (id > 0)", validated: true }],
    }],
  };
}

const pointStatus = {
  point: "point-1", state: "unavailable", reason: "missing_object",
  failedObjects: ["demo/point-1/example"], updatedAt: "2026-01-01T00:00:00.000Z",
};
const chainBase = { chainId, base, cursor: "9007199254740992", source, namespace };
const bucketSum = { n: "0", pk1: "-9007199254740993", pk2: "9007199254740993" };
const digests = {
  encoding: "decimal-string-v1",
  tables: { 10: { buckets: { "-1": bucketSum }, delta: { 0: { ...bucketSum } } } },
  truth: { 10: { 4095: { n: "9007199254740993", h: "b".repeat(32) } } },
};

function assertMalformed(parse, input, path) {
  assert.throws(() => parse(JSON.stringify(input)), (error) => error.message.includes(path), path);
}

function assertFields(parse, fixture, optional = []) {
  // 遍历 fixture 里实际出现的字段。数组条目只测错型,删掉条目等同于合法的较短清单。
  function visit(value, segments, path) {
    if (segments.length > 0) {
      const incorrect = structuredClone(fixture);
      const parentOf = (root) => segments.slice(0, -1).reduce((parent, key) => parent[key], root);
      const key = segments.at(-1);
      const parent = parentOf(incorrect);
      parent[key] = typeof value === "boolean" ? "false" : false;
      assertMalformed(parse, incorrect, path);
      if (!Array.isArray(parent) && !/^-?\d+$/.test(key) && !optional.includes(path)) {
        delete parent[key];
        assertMalformed(parse, incorrect, path);
      }
    }
    if (value !== null && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        const nextPath = Array.isArray(value) ? `${path}[${key}]`
          : /^-?\d+$/.test(key) ? `${path}[${JSON.stringify(key)}]`
          : path ? `${path}.${key}` : key;
        visit(entry, [...segments, key], nextPath);
      }
    }
  }
  visit(fixture, [], "");
}

test("十进制整数往返覆盖 0、-1、2^53 两侧和 512 位十进制整数", () => {
  for (const s of ["0", "-1", "9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740993",
    "9".repeat(512), `-${"9".repeat(512)}`]) {
    assert.equal(parseDecimal(s, "value"), BigInt(s));
    assert.equal(formatDecimal(parseDecimal(s, "value")), s);
  }
  for (const s of ["-0", "01", "-01", "1e3", "", "+1", " 1", "1\n", "1.0", "１", 1, null, true]) {
    assert.throws(() => parseDecimal(s, "value"), /value/);
  }
});

test("v3 manifest 的每个必填字段都拒绝缺失和错型", () => {
  const fixture = manifest();
  assert.deepEqual(parseIncrementalManifest(JSON.stringify(fixture)), fixture);
  assertFields(parseIncrementalManifest, fixture, [
    "chain.formats.colhash", "tables[0].rows.bytes", "tables[0].big", "storage.files",
  ]);
  delete fixture.chain.formats.colhash;
  delete fixture.tables[0].rows.bytes;
  delete fixture.tables[0].big;
  fixture.auth = null;
  fixture.storage = null;
  assert.deepEqual(parseIncrementalManifest(JSON.stringify(fixture)), fixture);
});

test("v3 manifest 拒绝未知枚举和重复 OID", () => {
  for (const [path, invalid] of [
    ["kind", "full"], ["chain.hashVersion", 2],
    ["chain.formats.digests", "decimal-string-v2"], ["chain.formats.colhash", 2],
    ["auth.dump.format", "plain"],
  ]) {
    const input = manifest();
    const parts = path.split(".");
    const key = parts.pop();
    parts.reduce((object, part) => object[part], input)[key] = invalid;
    assertMalformed(parseIncrementalManifest, input, path);
  }
  const rows = manifest();
  rows.tables[0].mode = "delta";
  assertMalformed(parseIncrementalManifest, rows, "tables[0].mode");
  const full = manifest();
  full.tables[1].reason = "other";
  assertMalformed(parseIncrementalManifest, full, "tables[1].reason");
  const duplicate = manifest();
  duplicate.tables[1].oid = duplicate.tables[0].oid;
  assertMalformed(parseIncrementalManifest, duplicate, "tables[1].oid");
  // 与 v2 一样放宽:新版本写端加的 Auth 状态和原因,读端当作没有 Auth,不把整个点判坏
  const skipped = manifest();
  skipped.auth = { status: "skipped", reason: "a-reason-from-a-newer-writer" };
  assert.doesNotThrow(() => parseIncrementalManifest(JSON.stringify(skipped)));
  const future = manifest();
  future.auth = { status: "some-future-status" };
  assert.doesNotThrow(() => parseIncrementalManifest(JSON.stringify(future)));
});

test("v3 storage file entries keep the v2 path-traversal guard", () => {
  for (const [field, value] of [["bucket", ".."], ["bucket", "a/b"], ["key", "../etc/passwd"], ["key", "a//b"], ["key", "a\\b"]]) {
    const input = manifest();
    input.storage.files[0][field] = value;
    assertMalformed(parseIncrementalManifest, input, `storage.files[0].${field}`);
  }
});

test("manifest 拒绝十进制字段中的 JSON number 和大小写、长度不对的 SHA-256", () => {
  for (const key of ["cursor", "snapshotXmax"]) {
    const input = manifest();
    input.chain[key] = 1;
    assertMalformed(parseIncrementalManifest, input, `chain.${key}`);
  }
  const input = manifest();
  input.chain.parent.cursor = 1;
  assertMalformed(parseIncrementalManifest, input, "chain.parent.cursor");
  input.chain.parent.cursor = "01";
  assert.throws(
    () => parseIncrementalManifest(JSON.stringify(input)),
    /manifest\.json is malformed: chain\.parent\.cursor \(expected a canonical decimal string\)/,
  );
  const badBucket = manifest();
  badBucket.tables[0].pk.buckets = [1];
  assertMalformed(parseIncrementalManifest, badBucket, "tables[0].pk.buckets[0]");
  for (const invalid of ["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64), `${sha256}\n`]) {
    const badRef = manifest();
    badRef.chain.base = { ...badRef.chain.base, manifestSha256: invalid };
    assertMalformed(parseIncrementalManifest, badRef, "chain.base.manifestSha256");
    badRef.chain.base = { ...base, catalog: baseCatalogRef };
    badRef.sequences.sha256 = invalid;
    assertMalformed(parseIncrementalManifest, badRef, "sequences.sha256");
  }
});

test("目录的每个必填字段拒绝缺失和错型,检查枚举和十进制字符串", () => {
  const fixture = catalog();
  assert.deepEqual(parseCatalog(JSON.stringify(fixture)), fixture);
  assertFields(parseCatalog, fixture);

  for (const [key, value] of [["relkind", "p"], ["relpersistence", "t"], ["rowCount", 2], ["relfilenode", 42]]) {
    const input = catalog();
    input.tables[0][key] = value;
    assertMalformed(parseCatalog, input, `tables[0].${key}`);
  }
  // 会话设置必须是 worker 的 JSON 格式并记下 bytea_output:回放要用它算删除桶号
  for (const sessionSettings of ["DateStyle=ISO;IntervalStyle=postgres", "{}", "[]", JSON.stringify({ byteaOutput: "base64" })]) {
    assertMalformed(parseCatalog, { ...catalog(), sessionSettings }, "sessionSettings");
  }
  const bucketing = fixture.tables[0].bucketing;
  bucketing.kind = "unknown";
  assertMalformed(parseCatalog, fixture, "tables[0].bucketing.kind");
  fixture.tables[0].bucketing = null;
  fixture.tables[0].pkColumns = null;
  assertMalformed(parseCatalog, fixture, "tables[0].pkName");
  fixture.tables[0].pkName = null;
  fixture.tables[0].columns = [];
  assert.deepEqual(parseCatalog(JSON.stringify(fixture)), fixture);

  for (const columns of [["id", "id"], ["id", ""], ["id", "bad\0name"]]) {
    fixture.tables[0].columns = columns;
    assertMalformed(parseCatalog, fixture, "tables[0].columns[1]");
  }
});

test("摘要的 buckets、delta、truth 全部以 BigInt 往返", () => {
  const fixture = structuredClone(digests);
  fixture.tables[10].delta[0].pk1 = `-${"9".repeat(512)}`;
  fixture.tables[10].delta[0].pk2 = "-1";
  const decoded = parseDigests(JSON.stringify(fixture));
  assert.deepEqual(decoded.tables[10].buckets[-1], {
    n: 0n, pk1: -9007199254740993n, pk2: 9007199254740993n,
  });
  assert.equal(decoded.tables[10].delta[0].pk1, BigInt(fixture.tables[10].delta[0].pk1));
  assert.equal(decoded.tables[10].delta[0].pk2, -1n);
  assert.equal(decoded.truth[10][4095].n, 9007199254740993n);
  assert.deepEqual(JSON.parse(serializeDigests(decoded)), fixture);
  assert.deepEqual(parseDigests(serializeDigests(decoded)), decoded);
  assert.deepEqual(parseDigests('{"encoding":"decimal-string-v1","tables":{"10":{"buckets":{}}}}'), {
    encoding: "decimal-string-v1", tables: { 10: { buckets: {} } },
  });
});

test("摘要拒绝缺字段、错型、非法编码、桶号和哈希", () => {
  assertFields(parseDigests, digests, ["truth", 'tables["10"].delta']);
  assertMalformed(parseDigests, { ...digests, encoding: "number" }, "encoding");
  for (const invalid of ["-0", "01", "1e3", "", 1]) {
    const input = structuredClone(digests);
    input.tables[10].buckets[-1].n = invalid;
    assertMalformed(parseDigests, input, 'tables["10"].buckets["-1"].n');
  }
  for (const field of ["pk1", "pk2"]) {
    const input = structuredClone(digests);
    input.tables[10].delta[0][field] = 1;
    assertMalformed(parseDigests, input, `tables["10"].delta["0"].${field}`);
  }
  for (const key of ["-1", "4096", "01"]) {
    const input = { ...digests, truth: { 10: { [key]: digests.truth[10][4095] } } };
    assertMalformed(parseDigests, input, `truth["10"]["${key}"]`);
  }
  const input = structuredClone(digests);
  input.truth[10][4095].n = 0;
  assertMalformed(parseDigests, input, 'truth["10"]["4095"].n');
  input.truth[10][4095] = { n: "0", h: "g".repeat(32) };
  assertMalformed(parseDigests, input, 'truth["10"]["4095"].h');
  assertMalformed(parseDigests, { ...digests, tables: { "01": digests.tables[10] } }, 'tables["01"]');
  assertMalformed(parseDigests, { ...digests, tables: { 10: { buckets: { "-0": bucketSum } } } }, 'buckets["-0"]');
});

test("离线状态与基线描述的每个必填字段拒绝缺失和错型", () => {
  assert.deepEqual(parsePointStatus(JSON.stringify(pointStatus)), pointStatus);
  assert.deepEqual(parseChainBase(JSON.stringify(chainBase)), chainBase);
  assertFields(parsePointStatus, pointStatus);
  assertFields(parseChainBase, chainBase);
  assertMalformed(parsePointStatus, { ...pointStatus, state: "unknown" }, "state");
  assertMalformed(parseChainBase, { ...chainBase, cursor: 2 }, "cursor");
  assertMalformed(parseChainBase, { ...chainBase, base: { ...base, manifestSha256: "x" } }, "base.manifestSha256");
});

test("用于拼元数据键的链 ID 和点名只能占一个路径段", () => {
  for (const invalid of ["..", "../elsewhere", "one/two", "one\\two", "one\0two"]) {
    const input = manifest();
    input.chain.chainId = invalid;
    assertMalformed(parseIncrementalManifest, input, "chain.chainId");
    assertMalformed(parseChainBase, { ...chainBase, base: { ...base, name: invalid } }, "base.name");
    assertMalformed(parsePointStatus, { ...pointStatus, point: invalid }, "point");
  }
});

test("所有工件解析器拒绝坏 JSON 和非对象根节点", () => {
  for (const parse of [parseIncrementalManifest, parseCatalog, parseDigests, parsePointStatus, parseChainBase]) {
    assert.throws(() => parse("{not json"), /is not valid JSON/);
    for (const invalid of ["null", "[]", "1"]) assert.throws(() => parse(invalid), /malformed: root/);
  }
});

test("v3 manifest from a newer writer raises a structured upgrade error", async () => {
  const { UnsupportedManifestVersion } = await import("../dist/incr/format.js");
  const input = manifest();
  input.schemaVersion = 4;
  assert.throws(() => parseIncrementalManifest(JSON.stringify(input)), (e) => e instanceof UnsupportedManifestVersion && e.version === 4);
});

test("v3 storage must list its files and reconcile count and bytes, like v2", () => {
  for (const [mutate, path] of [
    [(m) => { delete m.storage.files; }, "storage.files"],
    [(m) => { m.storage.fileCount = 2; }, "storage.fileCount"],
    [(m) => { m.storage.totalBytes = 8; }, "storage.totalBytes"],
  ]) {
    const input = manifest();
    mutate(input);
    assertMalformed(parseIncrementalManifest, input, path);
  }
});

test("row counts in digests cannot be negative; signed hash sums can", () => {
  const negativeBucketCount = structuredClone(digests);
  negativeBucketCount.tables[10].buckets["-1"].n = "-1";
  assertMalformed(parseDigests, negativeBucketCount, "n");
  const negativeTruthCount = structuredClone(digests);
  negativeTruthCount.truth[10][4095].n = "-5";
  assertMalformed(parseDigests, negativeTruthCount, "n");
  // pk1/pk2 和删除桶号本来就有符号
  assert.doesNotThrow(() => parseDigests(JSON.stringify(digests)));
});

test("OIDs are 32-bit and nonzero in manifests, catalogs and digests alike", () => {
  for (const oid of [0, 2 ** 32]) {
    const m = manifest();
    m.tables[1].oid = oid;
    assertMalformed(parseIncrementalManifest, m, "tables[1].oid");
    const c = catalog();
    c.tables[0].oid = oid;
    assertMalformed(parseCatalog, c, "tables[0].oid");
  }
  assertMalformed(parseDigests, { ...digests, tables: { 0: digests.tables[10] } }, `tables["0"]`);
});

test("a big-column file only appears in points that declare the column-hash format", () => {
  const m = manifest();
  delete m.chain.formats.colhash;
  assertMalformed(parseIncrementalManifest, m, "tables[0].big");
  delete m.tables[0].big;
  assert.equal(parseIncrementalManifest(JSON.stringify(m)).tables[0].big, undefined);
});

test("an included Auth section is checked as strictly as in v2", () => {
  for (const drop of ["rows", "passwordHashes", "triggers", "policies", "anonymousUsers", "ssoUsers", "mfaUsers"]) {
    const m = manifest();
    delete m.auth[drop];
    assertMalformed(parseIncrementalManifest, m, `auth.${drop}`);
  }
  const m = manifest();
  m.auth.dump.format = "plain";
  assertMalformed(parseIncrementalManifest, m, "auth.dump.format");
  const badTrigger = manifest();
  badTrigger.auth.triggers[0].enabled = "X";
  assertMalformed(parseIncrementalManifest, badTrigger, "auth.triggers[0].enabled");
  const badPolicy = manifest();
  badPolicy.auth.policies[0].functionSchemas = [""];
  assertMalformed(parseIncrementalManifest, badPolicy, "auth.policies[0].functionSchemas[0]");
  // MFA 人数:null(没法数)或非负整数都行,别的值拒绝
  for (const count of [0, 3]) {
    const counted = manifest();
    counted.auth.mfaUsers = count;
    assert.equal(parseIncrementalManifest(JSON.stringify(counted)).auth.mfaUsers, count);
  }
  for (const count of [-1, 1.5, "3"]) {
    const bad = manifest();
    bad.auth.mfaUsers = count;
    assertMalformed(parseIncrementalManifest, bad, "auth.mfaUsers");
  }
  // 其他状态照旧宽松:读端当作没有 Auth
  assert.equal(parseIncrementalManifest(JSON.stringify({ ...manifest(), auth: { status: "skipped", reason: "future-reason" } })).auth.status, "skipped");
});

test("every point pins the base catalog in chain.base", () => {
  const m = manifest();
  delete m.chain.base.catalog;
  assertMalformed(parseIncrementalManifest, m, "chain.base.catalog");
  const n = manifest();
  n.chain.base.catalog = { key: "x" };
  assertMalformed(parseIncrementalManifest, n, "chain.base.catalog");
});
