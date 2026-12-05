import { createHash } from "node:crypto";
import { parseManifest, type AuthSection, type Manifest } from "../manifest.js";
import {
  parseChainBase,
  parseIncrementalManifest,
  type Catalog,
  type ChainBase,
  type ChainRef,
  type FileRef,
  type IncrementalManifest,
  type PointStatus,
  type TableEntry,
} from "./format.js";

export interface ChainSource {
  /** 返回未经改写的 UTF-8 文本。适配器负责限制对象键的访问范围,缺工件时报 NotFound。 */
  readManifestText(key: string): Promise<string>;
  /** 缺状态文件时返回 null,等同于 ok。 */
  readStatus(pointName: string): Promise<PointStatus | null>;
}

export interface PlannedTable {
  oid: number;
  start: { point: string; kind: "base" | "full"; file: FileRef | null };
  replay: Array<{ point: string; rows: FileRef; pk: FileRef; big?: FileRef }>;
}

export interface RestorePlan {
  target: string;
  base: string;
  chain: string[];
  tables: PlannedTable[];
  dependencies: FileRef[];
  dropped: number[];
}

export class ChainRefusal extends Error {
  constructor(
    public reason: "parent_mismatch" | "sha_mismatch" | "cursor_mismatch" | "verify_failed_in_chain" | "unavailable_dependency" | "missing_start_image" | "depth_mismatch",
    public detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "ChainRefusal";
  }
}

interface Point {
  name: string;
  manifest: IncrementalManifest;
  tables: Map<number, TableEntry>;
}

function point(name: string, manifest: IncrementalManifest): Point {
  return { name, manifest, tables: new Map(manifest.tables.map((table) => [table.oid, table])) };
}

function pointNameOf(key: string): string | undefined {
  const parts = key.split("/");
  const directory = parts.at(-2);
  if (parts.at(-4) !== ".incr" || parts.at(-3) !== "staging") return directory;
  // 托管端能读已提交但未发布的点。状态按 UTC 点名查,尝试令牌只区分上传目录。
  return /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-.+$/.exec(directory ?? "")?.[1];
}

function checkSha(actual: string, expected: string, key: string): void {
  if (actual !== expected) throw new ChainRefusal("sha_mismatch", key);
}

function hashText(text: string): string {
  // 父引用绑定的是上传的字节,同一对象重新 JSON.stringify 会改变空白和属性顺序。
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function readDependency<T>(key: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const failure = error as { name?: string; code?: string } | null | undefined;
    if (failure?.name === "NotFound" || failure?.code === "NotFound") {
      throw new ChainRefusal("unavailable_dependency", key);
    }
    throw error;
  }
}

function checkBinding(actual: ChainRef | ChainBase, expected: ChainRef, key: string): void {
  const a = actual.source;
  const b = expected.source;
  const from = actual.namespace;
  const to = expected.namespace;
  // 每级自身的哈希有效也可能是别的链的点,绑定必须与所请求的链一致。
  // 格式版本已由解析器限定;是否有按列哈希文件可以随恢复点变化。
  if (actual.chainId !== expected.chainId ||
      a.projectRef !== b.projectRef || a.databaseOid !== b.databaseOid || a.generation !== b.generation ||
      from.endpoint !== to.endpoint || from.bucket !== to.bucket || from.prefix !== to.prefix || from.project !== to.project ||
      actual.base.name !== expected.base.name || actual.base.manifestKey !== expected.base.manifestKey) {
    throw new ChainRefusal("parent_mismatch", key);
  }
  checkSha(actual.base.manifestSha256, expected.base.manifestSha256, key);
}

function checkCursor(actual: string, expected: string, key: string): void {
  if (actual !== expected) throw new ChainRefusal("cursor_mismatch", key);
}

function checkDepth(actual: number, expected: number, key: string): void {
  if (actual !== expected) throw new ChainRefusal("depth_mismatch", key);
}

function parseAncestor<T>(parse: (text: string) => T, text: string, key: string): T {
  try {
    return parse(text);
  } catch (error) {
    // 哈希匹配也不代表对象就是这个位置要求的格式,保留解析器给的字段路径。
    throw new ChainRefusal("parent_mismatch", `${key}: ${(error as Error).message}`);
  }
}

async function readChain(
  src: ChainSource, target: Point, targetKey: string, metaRoot: string,
): Promise<{ points: Point[]; base: Manifest }> {
  const binding = target.manifest.chain;
  const points = [target];
  const keys = new Set([targetKey]);
  const names = new Set([target.name]);
  let child = binding;
  for (;;) {
    const parent = child.parent;
    const key = parent.manifestKey;
    if (keys.has(key) || names.has(parent.name) || pointNameOf(key) !== parent.name ||
        (key === binding.base.manifestKey) !== (parent.name === binding.base.name)) {
      throw new ChainRefusal("parent_mismatch", key);
    }

    const isBase = key === binding.base.manifestKey;
    if (isBase) checkDepth(child.depth, 1, key);
    else if (child.depth <= 1) throw new ChainRefusal("depth_mismatch", key);

    const text = await readDependency(key, () => src.readManifestText(key));
    const sha = hashText(text);
    checkSha(sha, parent.manifestSha256, key);
    if (isBase) {
      checkSha(sha, binding.base.manifestSha256, key);
      const base = parseAncestor(parseManifest, text, key);
      if (base.schemaVersion !== 2 || base.dump.format !== "custom" ||
          !/^[0-9a-f]{64}$/.test(base.dump.sha256) ||
          !Number.isSafeInteger(base.dump.bytes) || base.dump.bytes < 0 ||
          (base.sourceProjectRef !== undefined && base.sourceProjectRef !== binding.source.projectRef)) {
        throw new ChainRefusal("parent_mismatch", key);
      }
      // v2 必须保持原样,最后一跳的游标只能从独立的链基线记录核对。
      const baseKey = `${metaRoot}/chains/${binding.chainId}/base.json`;
      const baseText = await readDependency(baseKey, () => src.readManifestText(baseKey));
      const descriptor = parseAncestor(parseChainBase, baseText, baseKey);
      checkBinding(descriptor, binding, baseKey);
      checkCursor(descriptor.cursor, parent.cursor, baseKey);
      return { points, base };
    }

    const manifest = parseAncestor(parseIncrementalManifest, text, key);
    checkBinding(manifest.chain, binding, key);
    checkDepth(manifest.chain.depth, child.depth - 1, key);
    checkCursor(manifest.chain.cursor, parent.cursor, key);
    keys.add(key);
    names.add(parent.name);
    points.push(point(parent.name, manifest));
    child = manifest.chain;
  }
}

/**
 * targetManifestKey 可指向已发布目录,或托管端已提交的 staging 目录。
 * readManifestText 也读取同一命名空间下的 base.json,以便核对基线游标。
 * catalogOf 负责校验工件 SHA-256 并解析目录,缺工件时报 NotFound。
 * 基线 catalog 只有固定路径,故 catalogOf 此时收到 sha256: "" 表示格式未记录哈希。
 */
export async function planRestore(
  src: ChainSource,
  targetManifestKey: string,
  targetManifestSha256: string | null,
  catalogOf: (meta: FileRef) => Promise<Catalog>,
): Promise<RestorePlan> {
  const text = await readDependency(targetManifestKey, () => src.readManifestText(targetManifestKey));
  if (targetManifestSha256 !== null) checkSha(hashText(text), targetManifestSha256, targetManifestKey);
  const targetName = pointNameOf(targetManifestKey);
  if (!targetName) throw new ChainRefusal("parent_mismatch", targetManifestKey);
  const target = point(targetName, parseIncrementalManifest(text));
  const { chain: binding } = target.manifest;
  const { prefix, project } = binding.namespace;
  // 空前缀通常从项目名开始;旧全量写端直接拼接,可能已把前导斜杠写进对象键。
  const projectRoot = prefix || binding.base.manifestKey.startsWith("/") ? `${prefix}/${project}` : project;
  const metaRoot = `${projectRoot}/.incr`;
  const { points, base } = await readChain(src, target, targetManifestKey, metaRoot);
  const baseName = binding.base.name;
  const chain = [baseName, ...points.map(({ name }) => name).reverse()];

  const unavailable: PointStatus[] = [];
  for (const name of chain) {
    const status = await src.readStatus(name);
    if (status === null) continue;
    if (status.point !== name) throw new ChainRefusal("parent_mismatch", `status for ${name}`);
    // 数据差异会阻断整条依赖链,即使该点的数据文件全部被裁剪。
    if (status.state === "verify_failed" && status.reason === "data_mismatch") {
      throw new ChainRefusal("verify_failed_in_chain", name);
    }
    if (status.state === "unavailable") unavailable.push(status);
  }

  const catalog = await readDependency(binding.meta.catalog.key, () => catalogOf(binding.meta.catalog));
  const targetOids = new Set(catalog.tables.map((table) => table.oid));
  for (const oid of target.tables.keys()) {
    // 目录决定要建哪些表,但目标点有工件而目录缺表意味着两份元数据不一致。
    if (!targetOids.has(oid)) {
      throw new ChainRefusal("parent_mismatch", `${binding.meta.catalog.key}: OID ${oid}`);
    }
  }
  const tables: PlannedTable[] = [];
  const dependencies = new Map<string, FileRef>();
  function dependOn(ref: FileRef): void {
    const previous = dependencies.get(ref.key);
    if (previous) checkSha(ref.sha256, previous.sha256, ref.key);
    else dependencies.set(ref.key, ref);
  }

  const baseCatalog = { key: `${metaRoot}/meta/${baseName}/catalog.json.gz`, sha256: "" };
  let baseOids: Set<number> | undefined;
  for (const { oid } of catalog.tables) {
    let start: PlannedTable["start"] | undefined;
    const replay: PlannedTable["replay"] = [];
    for (const current of points) {
      const entry = current.tables.get(oid);
      if (entry?.mode === "full") {
        start = { point: current.name, kind: "full", file: entry.full };
        dependOn(entry.full);
        break;
      }
      if (entry?.mode === "rows") {
        const { rows, pk, big } = entry;
        replay.push({ point: current.name, rows, pk, ...(big === undefined ? {} : { big }) });
        dependOn(rows);
        dependOn(pk);
        if (big) dependOn(big);
      }
    }
    if (!start) {
      // v2 的表清单只有名字,按名字判断会把改名或同名重建的表认错。
      baseOids ??= new Set((await readDependency(baseCatalog.key, () => catalogOf(baseCatalog))).tables.map((t) => t.oid));
      if (!baseOids.has(oid)) throw new ChainRefusal("missing_start_image", `${target.name}: OID ${oid}`);
      start = { point: baseName, kind: "base", file: null };
      dependOn(base.dump);
    }
    tables.push({ oid, start, replay: replay.reverse() });
  }

  dependOn(binding.meta.schema);
  dependOn(binding.meta.catalog);
  dependOn(binding.meta.digests);
  dependOn(target.manifest.sequences);
  const auth = target.manifest.auth as AuthSection | null;
  if (auth?.status === "included") dependOn(auth.dump!);

  for (const status of unavailable) {
    // 基线目录在规划时已读,回放不再下载;如果用它决定了起点,仍要检查其离线状态。
    const failed = status.failedObjects.find((key) => dependencies.has(key) || (baseOids !== undefined && key === baseCatalog.key));
    if (failed !== undefined) throw new ChainRefusal("unavailable_dependency", `${status.point}: ${failed}`);
  }

  // dropped 只报告中间增量点里出现过的 OID;基线独有的表不影响按目标目录建表。
  const dropped = new Set<number>();
  for (const { manifest } of points.slice(1).reverse()) {
    for (const { oid } of manifest.tables) {
      if (!targetOids.has(oid)) dropped.add(oid);
    }
  }
  return { target: targetName, base: baseName, chain, tables, dependencies: [...dependencies.values()], dropped: [...dropped] };
}
