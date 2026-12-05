import { AUTH_SKIP_REASONS, AUTH_STATUSES } from "../manifest.js";
import { formatDecimal, parseDecimal } from "./digits.js";

export interface IncrementalManifest {
  schemaVersion: 3;
  kind: "incremental";
  chain: ChainRef;
  database: { schemas: string[]; tableCount: number; grants: unknown[]; extensions: unknown[] };
  tables: TableEntry[];
  sequences: FileRef;
  auth: unknown;
  dump: null;
  storage: unknown;
}

export interface FileRef { key: string; sha256: string; bytes?: number }

export interface ChainRef {
  chainId: string;
  depth: number;
  cursor: string;
  snapshotXmax: string;
  source: { projectRef: string; databaseOid: number; generation: string };
  namespace: { endpoint: string; bucket: string; prefix: string; project: string };
  hashVersion: 1;
  formats: { digests: "decimal-string-v1"; colhash?: 1 };
  parent: { name: string; manifestKey: string; manifestSha256: string; cursor: string };
  base: { name: string; manifestKey: string; manifestSha256: string };
  meta: { schema: FileRef; catalog: FileRef; digests: FileRef };
}

export type TableEntry =
  | { oid: number; mode: "rows"; rows: FileRef & { count: number; columns: string[] }; pk: FileRef & { buckets: string[] }; big?: FileRef }
  | { oid: number; mode: "full"; full: FileRef & { count: number; columns: string[] }; reason: FullReason };

const FULL_REASONS = [
  "small", "no_parent_digest", "no_pk", "pk_generated", "unlogged",
  "shape_changed", "pk_changed", "relfilenode_changed", "new_table",
] as const;
export type FullReason = (typeof FULL_REASONS)[number];

export interface Catalog {
  timezone: string;
  lcMonetary: string;
  datcollate: string;
  datctype: string;
  serverVersionNum: number;
  tables: CatalogTable[];
}

export interface CatalogTable {
  oid: number;
  schema: string;
  name: string;
  relkind: "r";
  relpersistence: "p" | "u";
  relfilenode: string;
  dataBytes: number;
  pkColumns: string[] | null;
  pkHasGenerated: boolean;
  shapeFp: string;
  bucketing: { kind: "int_shift20" } | { kind: "hash4096" } | null;
  rowCount: string;
  checks: Array<{ name: string; def: string; validated: boolean }>;
}

export interface Digests {
  encoding: "decimal-string-v1";
  tables: Record<string, { buckets: Record<string, BucketSum>; delta?: Record<string, BucketSum> }>;
  truth?: Record<string, Record<string, TruthSum>>;
}
export interface BucketSum { n: bigint; pk1: bigint; pk2: bigint }
export interface TruthSum { n: bigint; h: string }

export interface PointStatus {
  point: string;
  state: "ok" | "unavailable" | "verify_failed";
  reason: string;
  failedObjects: string[];
  updatedAt: string;
}

export interface ChainBase {
  chainId: string;
  base: { name: string; manifestKey: string; manifestSha256: string };
  cursor: string;
  source: ChainRef["source"];
  namespace: ChainRef["namespace"];
}

class MalformedField extends Error {}

function malformed(path: string, expected: string): never {
  throw new MalformedField(`${path} (expected ${expected})`);
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) malformed(path, "an object");
  return value as Record<string, unknown>;
}

function readJson<T>(json: string, artifact: string, validate: (value: Record<string, unknown>) => T): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new Error(`${artifact} is not valid JSON: ${(error as Error).message}`);
  }
  // 多种工件共享字段路径(如 tables[0].oid),报错需要同时指出是哪份文件。
  try {
    return validate(object(value, "root"));
  } catch (error) {
    if (error instanceof MalformedField) throw new Error(`${artifact} is malformed: ${error.message}`);
    throw error;
  }
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) malformed(path, "an array");
  return value;
}

function name(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !value) malformed(path, "a nonempty string");
}

function pathSegment(value: unknown, path: string): void {
  // 点名和链 ID 要放进对象键的一个路径段,否则拼出的元数据键会改变层级。
  name(value, path);
  if (value === "." || value === ".." || /[/\\\0]/.test(value)) {
    malformed(path, "a single path segment");
  }
}

function names(value: unknown, path: string): void {
  array(value, path).forEach((entry, i) => name(entry, `${path}[${i}]`));
}

function string(value: unknown, path: string): void {
  if (typeof value !== "string") malformed(path, "a string");
}

function count(value: unknown, path: string): number {
  // JSON number 只给计数和标识符的小整数用,否则读到的值可能已经被舍入。
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    malformed(path, "a nonnegative safe integer");
  }
  return value;
}

function boolean(value: unknown, path: string): void {
  if (typeof value !== "boolean") malformed(path, "a boolean");
}

function oneOf(value: unknown, path: string, allowed: readonly unknown[]): void {
  if (!allowed.includes(value)) malformed(path, allowed.map((v) => JSON.stringify(v)).join(" or "));
}

function decimal(value: unknown, path: string): bigint {
  if (typeof value !== "string") malformed(path, "a canonical decimal string");
  try {
    return parseDecimal(value, path);
  } catch {
    malformed(path, "a canonical decimal string");
  }
}

function sha256(value: unknown, path: string): void {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    malformed(path, "64 lowercase hexadecimal digits");
  }
}

function file(value: unknown, path: string): Record<string, unknown> {
  const ref = object(value, path);
  name(ref.key, `${path}.key`);
  sha256(ref.sha256, `${path}.sha256`);
  if (ref.bytes !== undefined) count(ref.bytes, `${path}.bytes`);
  return ref;
}

function manifestRef(value: unknown, path: string): Record<string, unknown> {
  const ref = object(value, path);
  pathSegment(ref.name, `${path}.name`);
  name(ref.manifestKey, `${path}.manifestKey`);
  sha256(ref.manifestSha256, `${path}.manifestSha256`);
  return ref;
}

function sourceAndNamespace(ref: Record<string, unknown>, prefix: string): void {
  const source = object(ref.source, `${prefix}source`);
  if (typeof source.projectRef !== "string" || !/^[a-z0-9]{16,}$/.test(source.projectRef)) {
    malformed(`${prefix}source.projectRef`, "a Supabase project ref");
  }
  count(source.databaseOid, `${prefix}source.databaseOid`);
  name(source.generation, `${prefix}source.generation`);

  const namespace = object(ref.namespace, `${prefix}namespace`);
  // AWS 默认端点和根前缀可用空字符串表示,链上仍要逐字比对。
  string(namespace.endpoint, `${prefix}namespace.endpoint`);
  name(namespace.bucket, `${prefix}namespace.bucket`);
  string(namespace.prefix, `${prefix}namespace.prefix`);
  name(namespace.project, `${prefix}namespace.project`);
}

function checkChain(value: unknown): void {
  const chain = object(value, "chain");
  pathSegment(chain.chainId, "chain.chainId");
  count(chain.depth, "chain.depth");
  decimal(chain.cursor, "chain.cursor");
  decimal(chain.snapshotXmax, "chain.snapshotXmax");
  sourceAndNamespace(chain, "chain.");
  oneOf(chain.hashVersion, "chain.hashVersion", [1]);
  const formats = object(chain.formats, "chain.formats");
  oneOf(formats.digests, "chain.formats.digests", ["decimal-string-v1"]);
  if (formats.colhash !== undefined) oneOf(formats.colhash, "chain.formats.colhash", [1]);
  const parent = manifestRef(chain.parent, "chain.parent");
  decimal(parent.cursor, "chain.parent.cursor");
  manifestRef(chain.base, "chain.base");
  const meta = object(chain.meta, "chain.meta");
  file(meta.schema, "chain.meta.schema");
  file(meta.catalog, "chain.meta.catalog");
  file(meta.digests, "chain.meta.digests");
}

function dataFile(value: unknown, path: string): void {
  const ref = file(value, path);
  count(ref.count, `${path}.count`);
  names(ref.columns, `${path}.columns`);
}

function uniqueOid(value: unknown, path: string, seen: Set<number>): void {
  const oid = count(value, path);
  // 规划按 OID 查找,重复条目会让其中一个镜像被静默覆盖。
  if (seen.has(oid)) malformed(path, "a unique OID");
  seen.add(oid);
}

function checkTable(value: unknown, path: string, seen: Set<number>): void {
  const table = object(value, path);
  uniqueOid(table.oid, `${path}.oid`, seen);
  oneOf(table.mode, `${path}.mode`, ["rows", "full"]);
  if (table.mode === "rows") {
    dataFile(table.rows, `${path}.rows`);
    const pk = file(table.pk, `${path}.pk`);
    array(pk.buckets, `${path}.pk.buckets`).forEach((bucket, i) => decimal(bucket, `${path}.pk.buckets[${i}]`));
    if (table.big !== undefined) file(table.big, `${path}.big`);
  } else {
    dataFile(table.full, `${path}.full`);
    oneOf(table.reason, `${path}.reason`, FULL_REASONS);
  }
}

export function parseIncrementalManifest(json: string): IncrementalManifest {
  return readJson(json, "manifest.json", checkIncrementalManifest);
}

function checkIncrementalManifest(m: Record<string, unknown>): IncrementalManifest {
  oneOf(m.schemaVersion, "schemaVersion", [3]);
  oneOf(m.kind, "kind", ["incremental"]);
  checkChain(m.chain);
  const db = object(m.database, "database");
  names(db.schemas, "database.schemas");
  count(db.tableCount, "database.tableCount");
  array(db.grants, "database.grants");
  array(db.extensions, "database.extensions");
  const seen = new Set<number>();
  array(m.tables, "tables").forEach((table, i) => checkTable(table, `tables[${i}]`, seen));
  file(m.sequences, "sequences");
  oneOf(m.dump, "dump", [null]);

  // Auth 和 Storage 的附加元数据留给对应恢复模块;这里验证定位和校验工件所需的字段。
  if (m.auth !== null) {
    const auth = object(m.auth, "auth");
    oneOf(auth.status, "auth.status", AUTH_STATUSES);
    if (auth.status === "skipped" && auth.reason !== undefined) {
      oneOf(auth.reason, "auth.reason", AUTH_SKIP_REASONS);
    } else if (auth.reason !== undefined) {
      string(auth.reason, "auth.reason");
    }
    if (auth.status === "included" || auth.dump !== undefined) {
      const dump = file(auth.dump, "auth.dump");
      if (dump.format !== undefined) oneOf(dump.format, "auth.dump.format", ["custom"]);
    }
  }
  if (m.storage !== null) {
    const storage = object(m.storage, "storage");
    name(object(storage.location, "storage.location").base, "storage.location.base");
    if (storage.files !== undefined) {
      array(storage.files, "storage.files").forEach((entry, i) => {
        file(entry, `storage.files[${i}]`);
      });
    }
  }
  return m as unknown as IncrementalManifest;
}

export function parseCatalog(json: string): Catalog {
  return readJson(json, "catalog.json.gz", checkCatalog);
}

function checkCatalog(c: Record<string, unknown>): Catalog {
  name(c.timezone, "timezone");
  name(c.lcMonetary, "lcMonetary");
  name(c.datcollate, "datcollate");
  name(c.datctype, "datctype");
  count(c.serverVersionNum, "serverVersionNum");
  const seen = new Set<number>();
  array(c.tables, "tables").forEach((entry, i) => {
    const path = `tables[${i}]`;
    const table = object(entry, path);
    uniqueOid(table.oid, `${path}.oid`, seen);
    name(table.schema, `${path}.schema`);
    name(table.name, `${path}.name`);
    oneOf(table.relkind, `${path}.relkind`, ["r"]);
    oneOf(table.relpersistence, `${path}.relpersistence`, ["p", "u"]);
    decimal(table.relfilenode, `${path}.relfilenode`);
    count(table.dataBytes, `${path}.dataBytes`);
    if (table.pkColumns !== null) names(table.pkColumns, `${path}.pkColumns`);
    boolean(table.pkHasGenerated, `${path}.pkHasGenerated`);
    name(table.shapeFp, `${path}.shapeFp`);
    if (table.bucketing !== null) {
      const bucket = object(table.bucketing, `${path}.bucketing`);
      oneOf(bucket.kind, `${path}.bucketing.kind`, ["int_shift20", "hash4096"]);
    }
    decimal(table.rowCount, `${path}.rowCount`);
    array(table.checks, `${path}.checks`).forEach((entry, j) => {
      const checkPath = `${path}.checks[${j}]`;
      const check = object(entry, checkPath);
      name(check.name, `${checkPath}.name`);
      name(check.def, `${checkPath}.def`);
      boolean(check.validated, `${checkPath}.validated`);
    });
  });
  return c as unknown as Catalog;
}

function record<T>(
  value: unknown, path: string, parseEntry: (entry: unknown, key: string, path: string) => T,
): Record<string, T> {
  return Object.fromEntries(Object.entries(object(value, path)).map(([key, entry]) => [
    key, parseEntry(entry, key, `${path}[${JSON.stringify(key)}]`),
  ]));
}

function checkOidKey(key: string, path: string): void {
  const oid = decimal(key, path);
  if (oid < 0n || oid > 0xffffffffn) malformed(path, "a PostgreSQL OID");
}

function bucketSums(value: unknown, path: string): Record<string, BucketSum> {
  return record(value, path, (entry, key, entryPath) => {
    decimal(key, entryPath);
    const sum = object(entry, entryPath);
    return {
      n: decimal(sum.n, `${entryPath}.n`),
      pk1: decimal(sum.pk1, `${entryPath}.pk1`),
      pk2: decimal(sum.pk2, `${entryPath}.pk2`),
    };
  });
}

export function parseDigests(json: string): Digests {
  return readJson(json, "digests.json.gz", decodeDigests);
}

function decodeDigests(d: Record<string, unknown>): Digests {
  const encoding = "decimal-string-v1";
  oneOf(d.encoding, "encoding", [encoding]);
  const tables = record(d.tables, "tables", (entry, key, path) => {
    checkOidKey(key, path);
    const table = object(entry, path);
    const buckets = bucketSums(table.buckets, `${path}.buckets`);
    return table.delta === undefined ? { buckets } : { buckets, delta: bucketSums(table.delta, `${path}.delta`) };
  });
  if (d.truth === undefined) return { encoding, tables };

  const truth = record(d.truth, "truth", (entry, key, path) => {
    checkOidKey(key, path);
    return record(entry, path, (value, bucket, bucketPath) => {
      const index = decimal(bucket, bucketPath);
      if (index < 0n || index > 4095n) malformed(bucketPath, "a truth bucket between 0 and 4095");
      const sum = object(value, bucketPath);
      const n = decimal(sum.n, `${bucketPath}.n`);
      const h = sum.h;
      // 统一小写,让写端和核对端可直接比较同一个异或结果。
      if (typeof h !== "string" || !/^[0-9a-f]{32}$/.test(h)) {
        malformed(`${bucketPath}.h`, "32 lowercase hexadecimal digits");
      }
      return { n, h };
    });
  });
  return { encoding, tables, truth };
}

export function serializeDigests(d: Digests): string {
  // 用 replacer 让 buckets、delta 和 truth 共用同一编码,不经过 Number。
  return JSON.stringify(d, (_key, value: unknown) => typeof value === "bigint" ? formatDecimal(value) : value);
}

export function parsePointStatus(json: string): PointStatus {
  return readJson(json, ".incr/status/<point>.json", checkPointStatus);
}

function checkPointStatus(status: Record<string, unknown>): PointStatus {
  pathSegment(status.point, "point");
  oneOf(status.state, "state", ["ok", "unavailable", "verify_failed"]);
  string(status.reason, "reason");
  names(status.failedObjects, "failedObjects");
  name(status.updatedAt, "updatedAt");
  return status as unknown as PointStatus;
}

export function parseChainBase(json: string): ChainBase {
  return readJson(json, "base.json", checkChainBase);
}

function checkChainBase(base: Record<string, unknown>): ChainBase {
  pathSegment(base.chainId, "chainId");
  manifestRef(base.base, "base");
  decimal(base.cursor, "cursor");
  sourceAndNamespace(base, "");
  return base as unknown as ChainBase;
}
