import { formatDecimal, parseDecimal } from "./digits.js";

export interface IncrementalManifest {
  schemaVersion: 3;
  kind: "incremental";
  chain: ChainRef;
  /** extensions:源库装着的扩展(和全量 manifest 同一种写法),回放到演练沙箱时先装回来 */
  database: { schemas: string[]; tableCount: number; grants: unknown[]; extensions: Array<{ name: string; version: string; schema: string }> };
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
  /**
   * 基线。catalog:基线目录的引用和 sha256——基线的 v2 manifest 不记它,写进链上每个点,经目标 manifest 的 sha256
   * (调用方从自己的库里给)一路核到,不依赖桶里可被替换的 base.json
   */
  base: { name: string; manifestKey: string; manifestSha256: string; catalog: FileRef };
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
  sessionSettings: string;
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
  pkName: string | null;
  columns: string[];
  pkHasGenerated: boolean;
  shapeFp: string;
  bucketing: { kind: "int_shift20" } | { kind: "md5_4096" } | null;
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

function requireObject(value: unknown, path: string): Record<string, unknown> {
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
    return validate(requireObject(value, "root"));
  } catch (error) {
    if (error instanceof MalformedField) throw new Error(`${artifact} is malformed: ${error.message}`);
    throw error;
  }
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) malformed(path, "an array");
  return value;
}

function requireName(value: unknown, path: string): asserts value is string {
  // 名字会被引号包好拼进回放的 SQL;NUL 在 PostgreSQL 的名字和文本里都不可能出现,出现就是坏工件
  if (typeof value !== "string" || !value || value.includes("\0")) malformed(path, "a nonempty string without NUL");
}

function pathSegment(value: unknown, path: string): void {
  // 点名和链 ID 要放进对象键的一个路径段,否则拼出的元数据键会改变层级。
  requireName(value, path);
  if (value === "." || value === ".." || /[/\\\0]/.test(value)) {
    malformed(path, "a single path segment");
  }
}

function requireNames(value: unknown, path: string): void {
  requireArray(value, path).forEach((entry, i) => requireName(entry, `${path}[${i}]`));
}

function requireString(value: unknown, path: string): void {
  if (typeof value !== "string") malformed(path, "a string");
}

function requireCount(value: unknown, path: string): number {
  // JSON number 只给计数和标识符的小整数用,否则读到的值可能已经被舍入。
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    malformed(path, "a nonnegative safe integer");
  }
  return value;
}

function requireBoolean(value: unknown, path: string): void {
  if (typeof value !== "boolean") malformed(path, "a boolean");
}

function oneOf(value: unknown, path: string, allowed: readonly unknown[]): void {
  if (!allowed.includes(value)) malformed(path, allowed.map((v) => JSON.stringify(v)).join(" or "));
}

/** 行数这类计数:十进制字符串,不能为负(删除桶号、pk1/pk2 这些有符号值用 decimal) */
function nonNegativeDecimal(value: unknown, path: string): bigint {
  const n = decimal(value, path);
  if (n < 0n) malformed(path, "a nonnegative canonical decimal string");
  return n;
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

function requireFile(value: unknown, path: string): Record<string, unknown> {
  const ref = requireObject(value, path);
  requireName(ref.key, `${path}.key`);
  sha256(ref.sha256, `${path}.sha256`);
  if (ref.bytes !== undefined) requireCount(ref.bytes, `${path}.bytes`);
  return ref;
}

function manifestRef(value: unknown, path: string): Record<string, unknown> {
  const ref = requireObject(value, path);
  pathSegment(ref.name, `${path}.name`);
  requireName(ref.manifestKey, `${path}.manifestKey`);
  sha256(ref.manifestSha256, `${path}.manifestSha256`);
  return ref;
}

function sourceAndNamespace(ref: Record<string, unknown>, prefix: string): void {
  const source = requireObject(ref.source, `${prefix}source`);
  if (typeof source.projectRef !== "string" || !/^[a-z0-9]{16,}$/.test(source.projectRef)) {
    malformed(`${prefix}source.projectRef`, "a Supabase project ref");
  }
  requireCount(source.databaseOid, `${prefix}source.databaseOid`);
  requireName(source.generation, `${prefix}source.generation`);

  const namespace = requireObject(ref.namespace, `${prefix}namespace`);
  // AWS 默认端点和根前缀可用空字符串表示,链上仍要逐字比对。
  requireString(namespace.endpoint, `${prefix}namespace.endpoint`);
  requireName(namespace.bucket, `${prefix}namespace.bucket`);
  requireString(namespace.prefix, `${prefix}namespace.prefix`);
  requireName(namespace.project, `${prefix}namespace.project`);
}

function checkChain(value: unknown): void {
  const chain = requireObject(value, "chain");
  pathSegment(chain.chainId, "chain.chainId");
  requireCount(chain.depth, "chain.depth");
  decimal(chain.cursor, "chain.cursor");
  decimal(chain.snapshotXmax, "chain.snapshotXmax");
  sourceAndNamespace(chain, "chain.");
  oneOf(chain.hashVersion, "chain.hashVersion", [1]);
  const formats = requireObject(chain.formats, "chain.formats");
  oneOf(formats.digests, "chain.formats.digests", ["decimal-string-v1"]);
  if (formats.colhash !== undefined) oneOf(formats.colhash, "chain.formats.colhash", [1]);
  const parent = manifestRef(chain.parent, "chain.parent");
  decimal(parent.cursor, "chain.parent.cursor");
  const base = manifestRef(chain.base, "chain.base");
  requireFile(base.catalog, "chain.base.catalog");
  const meta = requireObject(chain.meta, "chain.meta");
  requireFile(meta.schema, "chain.meta.schema");
  requireFile(meta.catalog, "chain.meta.catalog");
  requireFile(meta.digests, "chain.meta.digests");
}

function dataFile(value: unknown, path: string): void {
  const ref = requireFile(value, path);
  requireCount(ref.count, `${path}.count`);
  requireNames(ref.columns, `${path}.columns`);
}

/** PostgreSQL 的 OID:32 位无符号、不为 0。manifest、目录、摘要三种格式共用这一个检查 */
function requireOid(value: unknown, path: string): number {
  const oid = requireCount(value, path);
  if (oid === 0 || oid > 0xffffffff) malformed(path, "a PostgreSQL OID");
  return oid;
}

function uniqueOid(value: unknown, path: string, seen: Set<number>): void {
  const oid = requireOid(value, path);
  // 规划按 OID 查找,重复条目会让其中一个镜像被静默覆盖。
  if (seen.has(oid)) malformed(path, "a unique OID");
  seen.add(oid);
}

function checkTable(value: unknown, path: string, seen: Set<number>, colhash: boolean): void {
  const table = requireObject(value, path);
  uniqueOid(table.oid, `${path}.oid`, seen);
  oneOf(table.mode, `${path}.mode`, ["rows", "full"]);
  if (table.mode === "rows") {
    dataFile(table.rows, `${path}.rows`);
    const pk = requireFile(table.pk, `${path}.pk`);
    requireArray(pk.buckets, `${path}.pk.buckets`).forEach((bucket, i) => decimal(bucket, `${path}.pk.buckets[${i}]`));
    if (table.big !== undefined) {
      // 大字段文件是按列哈希格式的一部分:点没声明这个格式就不该有它,回放也不知道按哪种格式读
      if (!colhash) malformed(`${path}.big`, "absent unless chain.formats.colhash is set");
      requireFile(table.big, `${path}.big`);
    }
  } else {
    dataFile(table.full, `${path}.full`);
    oneOf(table.reason, `${path}.reason`, FULL_REASONS);
  }
}

/** manifest 的格式版本比这个 CLI 认识的新:调用方据此提示升级,而不是当成损坏或被篡改 */
export class UnsupportedManifestVersion extends Error {
  constructor(public version: number, public supported: number) {
    super(`This restore point uses manifest schema version ${version}, but this BackupDrill understands up to ${supported}. Upgrade the CLI (npm i -g backupdrill@latest) to read it.`);
    this.name = "UnsupportedManifestVersion";
  }
}

/** 只读出 schemaVersion(不做其他校验),用来在解析前区分"版本太新"和"内容损坏" */
export function manifestVersionOf(json: string): number | null {
  try {
    const v = (JSON.parse(json) as { schemaVersion?: unknown }).schemaVersion;
    return typeof v === "number" && Number.isSafeInteger(v) ? v : v === undefined ? 1 : null;
  } catch {
    return null;
  }
}

export function parseIncrementalManifest(json: string): IncrementalManifest {
  return readJson(json, "manifest.json", (m) => {
    // 版本比这个 CLI 新:提示升级,不当成损坏(和其余校验在同一次解析里做)
    const version = m.schemaVersion;
    if (typeof version === "number" && Number.isSafeInteger(version) && version > 3) throw new UnsupportedManifestVersion(version, 3);
    return checkIncrementalManifest(m);
  });
}

function checkIncrementalManifest(m: Record<string, unknown>): IncrementalManifest {
  oneOf(m.schemaVersion, "schemaVersion", [3]);
  oneOf(m.kind, "kind", ["incremental"]);
  checkChain(m.chain);
  const db = requireObject(m.database, "database");
  requireNames(db.schemas, "database.schemas");
  requireCount(db.tableCount, "database.tableCount");
  requireArray(db.grants, "database.grants");
  requireArray(db.extensions, "database.extensions").forEach((entry, i) => {
    const extension = requireObject(entry, `database.extensions[${i}]`);
    requireName(extension.name, `database.extensions[${i}].name`);
    requireName(extension.schema, `database.extensions[${i}].schema`);
    requireString(extension.version, `database.extensions[${i}].version`);
  });
  const seen = new Set<number>();
  const colhash = (m.chain as { formats: { colhash?: unknown } }).formats.colhash === 1;
  requireArray(m.tables, "tables").forEach((table, i) => checkTable(table, `tables[${i}]`, seen, colhash));
  requireFile(m.sequences, "sequences");
  oneOf(m.dump, "dump", [null]);

  // Auth 和 Storage 的附加元数据留给对应恢复模块;这里验证定位和校验工件所需的字段。
  if (m.auth !== null) {
    const auth = requireObject(m.auth, "auth");
    // 和 v2 的 assertAuthSection 一样放宽:以后版本新增的状态和原因,读端当作没有 Auth,
    // 不能因为不认识就把整个点(以及以它为祖先的一整周恢复点)判成坏的。只在 included 时严格校验 dump。
    requireName(auth.status, "auth.status");
    if (auth.reason !== undefined) requireString(auth.reason, "auth.reason");
    if (auth.status === "included") {
      // 和 v2 的 assertAuthSection 一样严格:included 会驱动往目标的 auth 表写数据,错型、缺字段要在这里拦下
      const dump = requireFile(auth.dump, "auth.dump");
      requireCount(dump.bytes, "auth.dump.bytes");
      oneOf(dump.format, "auth.dump.format", ["custom"]);
      const rows = requireObject(auth.rows, "auth.rows");
      requireCount(rows.users, "auth.rows.users");
      requireCount(rows.identities, "auth.rows.identities");
      const hashes = requireObject(auth.passwordHashes, "auth.passwordHashes");
      for (const kind of ["none", "portable", "encrypted", "unrecognized"]) requireCount(hashes[kind], `auth.passwordHashes.${kind}`);
      // 恢复时的提醒要用这几个数(匿名用户、SSO 用户;MFA 读不到时是 null)
      requireCount(auth.anonymousUsers, "auth.anonymousUsers");
      requireCount(auth.ssoUsers, "auth.ssoUsers");
      if (auth.mfaUsers !== null) requireCount(auth.mfaUsers, "auth.mfaUsers");
      requireArray(auth.triggers, "auth.triggers").forEach((entry, i) => {
        const trigger = requireObject(entry, `auth.triggers[${i}]`);
        for (const field of ["table", "name", "functionSchema", "functionName"]) requireName(trigger[field], `auth.triggers[${i}].${field}`);
        oneOf(trigger.enabled, `auth.triggers[${i}].enabled`, ["O", "D", "R", "A"]);
        if (trigger.dependencySchemas !== undefined) requireNames(trigger.dependencySchemas, `auth.triggers[${i}].dependencySchemas`);
      });
      if (auth.grants !== undefined) {
        requireArray(auth.grants, "auth.grants").forEach((entry, i) => {
          const grant = requireObject(entry, `auth.grants[${i}]`);
          for (const field of ["table", "grantee", "privilege"]) requireName(grant[field], `auth.grants[${i}].${field}`);
        });
      }
      requireArray(auth.policies, "auth.policies").forEach((entry, i) => {
        const policy = requireObject(entry, `auth.policies[${i}]`);
        requireName(policy.table, `auth.policies[${i}].table`);
        requireName(policy.name, `auth.policies[${i}].name`);
        requireNames(policy.functionSchemas, `auth.policies[${i}].functionSchemas`);
      });
    }
  }
  if (m.storage !== null) {
    const storage = requireObject(m.storage, "storage");
    requireName(requireObject(storage.location, "storage.location").base, "storage.location.base");
    // 与 v2 相同:清单必填,文件数和总字节数要和清单对上,截断的清单不能通过
    const files = requireArray(storage.files, "storage.files");
    const fileCount = requireCount(storage.fileCount, "storage.fileCount");
    const totalBytes = requireCount(storage.totalBytes, "storage.totalBytes");
    if (fileCount !== files.length) malformed("storage.fileCount", "the number of storage.files");
    {
      let byteSum = 0;
      files.forEach((entry, i) => {
        const f = requireFile(entry, `storage.files[${i}]`);
        // 与 v2 相同的路径穿越防线:bucket/key 会被拼进恢复时的本地写路径和目标上传路径(manifest.ts)
        requireName(f.bucket, `storage.files[${i}].bucket`);
        const bucket = f.bucket as string;
        if (bucket.includes("/") || bucket.includes("\\") || bucket.includes("\0") || bucket === "." || bucket === "..") {
          malformed(`storage.files[${i}].bucket`, "a single safe path segment");
        }
        if ((f.key as string).split("/").some((seg) => seg === "" || seg === "." || seg === "..") ||
            (f.key as string).includes("\\") || (f.key as string).includes("\0")) {
          malformed(`storage.files[${i}].key`, "a path without empty, . or .. segments");
        }
        byteSum += requireCount(f.bytes, `storage.files[${i}].bytes`);
      });
      if (byteSum !== totalBytes) malformed("storage.totalBytes", "the sum of storage.files[].bytes");
    }
  }
  return m as unknown as IncrementalManifest;
}

export function parseCatalog(json: string): Catalog {
  return readJson(json, "catalog.json.gz", checkCatalog);
}

/** 导出端记下的会话设置(worker readSettings:固定键序的 JSON 对象文本)里的 bytea_output;解析目录和回放共用 */
export function sourceByteaOutput(sessionSettings: string): "hex" | "escape" {
  let settings: unknown;
  try {
    settings = JSON.parse(sessionSettings);
  } catch {
    settings = null;
  }
  const value = settings !== null && typeof settings === "object" && !Array.isArray(settings)
    ? (settings as Record<string, unknown>).byteaOutput : undefined;
  if (value !== "hex" && value !== "escape") throw new Error("the catalog does not record the source bytea_output");
  return value;
}

function checkCatalog(c: Record<string, unknown>): Catalog {
  requireName(c.timezone, "timezone");
  requireName(c.lcMonetary, "lcMonetary");
  requireName(c.sessionSettings, "sessionSettings");
  // 回放要从里面取 bytea_output,坏目录在解析时就拒绝
  try {
    sourceByteaOutput(c.sessionSettings);
  } catch {
    malformed("sessionSettings", "a settings object with byteaOutput hex or escape");
  }
  requireName(c.datcollate, "datcollate");
  requireName(c.datctype, "datctype");
  requireCount(c.serverVersionNum, "serverVersionNum");
  const seen = new Set<number>();
  requireArray(c.tables, "tables").forEach((entry, i) => {
    const path = `tables[${i}]`;
    const table = requireObject(entry, path);
    uniqueOid(table.oid, `${path}.oid`, seen);
    requireName(table.schema, `${path}.schema`);
    requireName(table.name, `${path}.name`);
    oneOf(table.relkind, `${path}.relkind`, ["r"]);
    oneOf(table.relpersistence, `${path}.relpersistence`, ["p", "u"]);
    decimal(table.relfilenode, `${path}.relfilenode`);
    requireCount(table.dataBytes, `${path}.dataBytes`);
    if (table.pkColumns !== null) requireNames(table.pkColumns, `${path}.pkColumns`);
    if (table.pkColumns === null) oneOf(table.pkName, `${path}.pkName`, [null]);
    else requireName(table.pkName, `${path}.pkName`);
    const columns = new Set<string>();
    requireArray(table.columns, `${path}.columns`).forEach((column, j) => {
      const columnPath = `${path}.columns[${j}]`;
      requireName(column, columnPath);
      if (columns.has(column)) malformed(columnPath, "a unique column name");
      columns.add(column);
    });
    requireBoolean(table.pkHasGenerated, `${path}.pkHasGenerated`);
    requireName(table.shapeFp, `${path}.shapeFp`);
    if (table.bucketing !== null) {
      const bucket = requireObject(table.bucketing, `${path}.bucketing`);
      oneOf(bucket.kind, `${path}.bucketing.kind`, ["int_shift20", "md5_4096"]);
    }
    nonNegativeDecimal(table.rowCount, `${path}.rowCount`);
    requireArray(table.checks, `${path}.checks`).forEach((entry, j) => {
      const checkPath = `${path}.checks[${j}]`;
      const check = requireObject(entry, checkPath);
      requireName(check.name, `${checkPath}.name`);
      requireName(check.def, `${checkPath}.def`);
      requireBoolean(check.validated, `${checkPath}.validated`);
    });
  });
  return c as unknown as Catalog;
}


function record<T>(
  value: unknown, path: string, parseEntry: (entry: unknown, key: string, path: string) => T,
): Record<string, T> {
  return Object.fromEntries(Object.entries(requireObject(value, path)).map(([key, entry]) => [
    key, parseEntry(entry, key, `${path}[${JSON.stringify(key)}]`),
  ]));
}

function checkOidKey(key: string, path: string): void {
  const oid = decimal(key, path);
  if (oid <= 0n || oid > 0xffffffffn) malformed(path, "a PostgreSQL OID");
}

function bucketSums(value: unknown, path: string): Record<string, BucketSum> {
  return record(value, path, (entry, key, entryPath) => {
    decimal(key, entryPath);
    const sum = requireObject(entry, entryPath);
    return {
      n: nonNegativeDecimal(sum.n, `${entryPath}.n`),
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
    const table = requireObject(entry, path);
    const buckets = bucketSums(table.buckets, `${path}.buckets`);
    return table.delta === undefined ? { buckets } : { buckets, delta: bucketSums(table.delta, `${path}.delta`) };
  });
  if (d.truth === undefined) return { encoding, tables };

  const truth = record(d.truth, "truth", (entry, key, path) => {
    checkOidKey(key, path);
    return record(entry, path, (value, bucket, bucketPath) => {
      const index = decimal(bucket, bucketPath);
      if (index < 0n || index > 4095n) malformed(bucketPath, "a truth bucket between 0 and 4095");
      const sum = requireObject(value, bucketPath);
      const n = nonNegativeDecimal(sum.n, `${bucketPath}.n`);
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
  requireString(status.reason, "reason");
  requireNames(status.failedObjects, "failedObjects");
  requireName(status.updatedAt, "updatedAt");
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
