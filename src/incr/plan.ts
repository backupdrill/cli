import { createHash } from "node:crypto";
import { parseManifest, type Manifest } from "../manifest.js";
import {
  manifestVersionOf,
  parseChainBase,
  parseIncrementalManifest,
  UnsupportedManifestVersion,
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
  /** key 由规划器按链绑定的命名空间拼好(`<prefix>/<project>/.incr/status/<点名>.json`),和读 base.json 同一个推导;缺文件返回 null,等同于 ok */
  readStatus(key: string): Promise<PointStatus | null>;
}

type RowsEntry = Extract<TableEntry, { mode: "rows" }>;
type FullEntry = Extract<TableEntry, { mode: "full" }>;

export interface PlannedTable {
  oid: number;
  /**
   * 起点镜像。base:从基线 dump 的 TABLE DATA 装,用基线目录里这张表当时的 schema 和表名定位条目
   * (表之后可能改名或换 schema,回放写进目标点的名字);full:整表文件,带 COPY 列清单。
   */
  start:
    | { point: string; kind: "base"; baseSchema: string; baseName: string }
    | { point: string; kind: "full"; file: FullEntry["full"] };
  /**
   * 起点之后要回放的 rows,带列清单和不等桶(回放 SQL 要用)。format:按列哈希的表(点声明了 chain.formats.colhash、
   * 条目带大字段文件 big)回放要按这种格式读;其余是普通的变化行 rows
   */
  replay: Array<{ point: string; format: "rows" | "colhash"; rows: RowsEntry["rows"]; pk: RowsEntry["pk"]; big?: FileRef }>;
}

export interface RestorePlan {
  target: string;
  base: string;
  /**
   * 基线 dump(基线 manifest 里记的,经基线 manifest 的 sha256 核过)。只有从基线起步的表才把它放进依赖集;
   * 回放只在有这样的表时才读它
   */
  baseDump?: FileRef;
  chain: string[];
  tables: PlannedTable[];
  dependencies: FileRef[];
}

export class ChainRefusal extends Error {
  constructor(
    public reason: "parent_mismatch" | "sha_mismatch" | "cursor_mismatch" | "verify_failed_in_chain" | "unavailable_dependency" | "missing_start_image" | "depth_mismatch" | "unsupported_version",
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

/**
 * key 在项目目录下的路径段。不在项目目录下,或者有空段(`//`)、`.`、`..` 的,一律不认(返回 null):
 * key 来自桶里的 manifest,规划只读严格落在这个项目目录里的对象
 */
export function projectSegments(key: string, projectRoot: string): string[] | null {
  if (!key.startsWith(`${projectRoot}/`)) return null;
  const segments = key.slice(projectRoot.length + 1).split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? null : segments;
}

/**
 * 一个点的 manifest 在项目目录下的位置,只认两种布局(和写端一致),"是不是 staging"和点名都从这一处来:
 * - 已发布:`<点名>/manifest.json`
 * - 已提交未发布:`.incr/staging/<点名>-<尝试令牌>/<点名>/manifest.json`(staging 下按正常目录的相对路径放)
 */
export function locatePoint(key: string, projectRoot: string): { name: string; staged: boolean } | null {
  const segments = projectSegments(key, projectRoot);
  if (!segments || segments.at(-1) !== "manifest.json") return null;
  if (segments.length === 2) return { name: segments[0], staged: false };
  if (segments.length === 5 && segments[0] === ".incr" && segments[1] === "staging" &&
      segments[2].startsWith(`${segments[3]}-`) && segments[2].length > segments[3].length + 1) {
    return { name: segments[3], staged: true };
  }
  return null;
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

/** 链上的点(已经过格式校验)都记着同一份基线目录;base.json 只记基线身份和游标,不比这一项 */
function checkBaseCatalog(actual: ChainRef, expected: ChainRef, key: string): void {
  if (actual.base.catalog.key !== expected.base.catalog.key || actual.base.catalog.sha256 !== expected.base.catalog.sha256) {
    throw new ChainRefusal("parent_mismatch", key);
  }
}

function checkCursor(actual: string, expected: string, key: string): void {
  if (actual !== expected) throw new ChainRefusal("cursor_mismatch", key);
}

function checkDepth(actual: number, expected: number, key: string): void {
  if (actual !== expected) throw new ChainRefusal("depth_mismatch", key);
}

/** newest:这个位置的工件这个 CLI 认识的最高版本(基线 2、增量 3) */
function parseAncestor<T>(parse: (text: string) => T, text: string, key: string, newest: number): T {
  try {
    return parse(text);
  } catch (error) {
    // 解析失败时才看版本号:版本比这个 CLI 新就提示升级,不说成链被篡改(不依赖报错文本)
    const version = error instanceof UnsupportedManifestVersion ? error.version : manifestVersionOf(text);
    if (version !== null && version > newest) {
      throw new ChainRefusal("unsupported_version", `${key}: ${new UnsupportedManifestVersion(version, newest).message}`);
    }
    // 哈希匹配也不代表对象就是这个位置要求的格式,保留解析器给的字段路径。
    throw new ChainRefusal("parent_mismatch", `${key}: ${(error as Error).message}`);
  }
}

async function readChain(
  src: ChainSource, target: Point, targetKey: string, metaRoot: string, locate: (key: string) => { name: string; staged: boolean } | null,
): Promise<{ points: Point[]; base: Manifest; readKeys: string[] }> {
  const binding = target.manifest.chain;
  const points = [target];
  const keys = new Set([targetKey]);
  const names = new Set([target.name]);
  let child = binding;
  for (;;) {
    const parent = child.parent;
    const key = parent.manifestKey;
    // manifest 是从桶里来的数据:父引用必须是这个项目目录里一个点的 manifest,读之前就核对
    const located = locate(key);
    if (!located) throw new ChainRefusal("parent_mismatch", `${key}: not a point manifest in the trusted project`);
    if (keys.has(key) || names.has(parent.name) || located.name !== parent.name ||
        (key === binding.base.manifestKey) !== (parent.name === binding.base.name)) {
      throw new ChainRefusal("parent_mismatch", key);
    }

    const isBase = key === binding.base.manifestKey;
    // 基线就是那天的全量,只会在正常目录里
    if (isBase && located.staged) throw new ChainRefusal("parent_mismatch", `${key}: a base is never staged`);
    if (isBase) checkDepth(child.depth, 1, key);
    else if (child.depth <= 1) throw new ChainRefusal("depth_mismatch", key);

    const text = await readDependency(key, () => src.readManifestText(key));
    const sha = hashText(text);
    checkSha(sha, parent.manifestSha256, key);
    if (isBase) {
      checkSha(sha, binding.base.manifestSha256, key);
      const base = parseAncestor(parseManifest, text, key, 2);
      if (base.schemaVersion !== 2 || base.dump.format !== "custom" ||
          !/^[0-9a-f]{64}$/.test(base.dump.sha256) ||
          !Number.isSafeInteger(base.dump.bytes) || base.dump.bytes < 0 ||
          (base.sourceProjectRef !== undefined && base.sourceProjectRef !== binding.source.projectRef)) {
        throw new ChainRefusal("parent_mismatch", key);
      }
      // v2 必须保持原样,最后一跳的游标只能从独立的链基线记录核对。
      const baseKey = `${metaRoot}/chains/${binding.chainId}/base.json`;
      const baseText = await readDependency(baseKey, () => src.readManifestText(baseKey));
      const descriptor = parseAncestor(parseChainBase, baseText, baseKey, Number.MAX_SAFE_INTEGER);
      checkBinding(descriptor, binding, baseKey);
      checkCursor(descriptor.cursor, parent.cursor, baseKey);
      return { points, base, readKeys: [...keys, key, baseKey] };
    }

    const manifest = parseAncestor(parseIncrementalManifest, text, key, 3);
    checkBinding(manifest.chain, binding, key);
    checkBaseCatalog(manifest.chain, binding, key);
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
 * 基线 catalog 的引用和 sha256 来自链上每个点的 chain.base.catalog(链上必须一致)。给了 targetManifestSha256 才核验
 * 目标 manifest 本身;已发布的目标可以不给(staging 里的目标必须给),这时信任的是读到的这份目标 manifest;
 * base.json 只用来核对基线身份和基线的游标。
 * trusted:调用方自己的配置里这个项目在桶里的位置(前缀和项目目录)。链绑定的命名空间必须和它一致,
 * 每个要读的 key(目标、祖先、base.json、状态文件、工件)都先核对落在这个项目目录下再读。
 */
export async function planRestore(
  src: ChainSource,
  targetManifestKey: string,
  targetManifestSha256: string | null,
  /** 校验 sha256 后解析目录;规划读的目录都带期望的 sha256 */
  catalogOf: (meta: { key: string; sha256: string }) => Promise<Catalog>,
  trusted: { prefix: string; project: string },
): Promise<RestorePlan> {
  // 与现有写端完全相同的拼法(snapshot-store.ts、worker 的恢复与盘点):空前缀时键以 "/" 开头,不另做猜测
  const projectRoot = `${trusted.prefix}/${trusted.project}`;
  const metaRoot = `${projectRoot}/.incr`;
  const insideProject = (key: string) => projectSegments(key, projectRoot) !== null;
  const locate = (key: string) => locatePoint(key, projectRoot);
  const located = locate(targetManifestKey);
  if (!located) throw new ChainRefusal("parent_mismatch", `${targetManifestKey}: not a point manifest in the trusted project`);
  const targetName = located.name;
  // 提交了还没发布的点在 staging 里,谁都能往那儿写:必须带提交时记下的 sha256 才能拿它当目标
  if (located.staged && targetManifestSha256 === null) throw new ChainRefusal("sha_mismatch", `${targetManifestKey}: a staged target needs its committed sha256`);
  const text = await readDependency(targetManifestKey, () => src.readManifestText(targetManifestKey));
  if (targetManifestSha256 !== null) checkSha(hashText(text), targetManifestSha256, targetManifestKey);
  const target = point(targetName, parseAncestor(parseIncrementalManifest, text, targetManifestKey, 3));
  const { chain: binding } = target.manifest;
  if (binding.namespace.prefix !== trusted.prefix || binding.namespace.project !== trusted.project) {
    throw new ChainRefusal("parent_mismatch", `${targetManifestKey}: chain bound to another project`);
  }
  const { points, base, readKeys } = await readChain(src, target, targetManifestKey, metaRoot, locate);
  // v3 的 Storage 文件按 storage.location.base 定位:只能是目标点自己的发布目录。staging 里的点也记发布目录
  // (manifest 原样发布,发布前后同一份字节都要规划得通),发布前读 staging 里的文件由托管端自己换算。
  // 不能借它读别的项目,也不能指到同项目的别的点(文件缺失、校验和不符会拖到真正恢复时才发现)
  const storageBase = (target.manifest.storage as { location?: { base?: string } } | null)?.location?.base;
  if (storageBase !== undefined && storageBase !== `${projectRoot}/${targetName}`) {
    throw new ChainRefusal("parent_mismatch", `${storageBase}: storage is not in the target point's own directory`);
  }
  const baseName = binding.base.name;
  const chain = [baseName, ...points.map(({ name }) => name).reverse()];

  const unavailable: PointStatus[] = [];
  for (const name of chain) {
    const status = await src.readStatus(`${metaRoot}/status/${name}.json`);
    if (status === null) continue;
    if (status.point !== name) throw new ChainRefusal("parent_mismatch", `status for ${name}`);
    // 定位不到文件的数据差异会阻断整条依赖链,即使该点的数据文件全部被裁剪(PRD §3.8)。
    if (status.state === "verify_failed" && status.reason === "data_mismatch") {
      throw new ChainRefusal("verify_failed_in_chain", name);
    }
    // 其余非 ok 状态(文件缺失、无权限、归档,以及 sha256 不符的 verify_failed)只在失效文件落在本次依赖集里时拒绝
    if (status.state !== "ok") unavailable.push(status);
  }

  // 所有要读的工件都必须在这个项目目录下:manifest 是"从桶里来的数据",
  // 不能借它让持有多项目读权限的凭据读到别的项目(交叉审查)
  for (const { manifest } of points) {
    for (const ref of [manifest.chain.meta.schema, manifest.chain.meta.catalog, manifest.chain.meta.digests, manifest.sequences]) {
      if (!insideProject(ref.key)) throw new ChainRefusal("parent_mismatch", `${ref.key}: outside ${projectRoot}`);
    }
  }
  const catalog = await readDependency(binding.meta.catalog.key, () => catalogOf(binding.meta.catalog));
  // 目录必须恰好列出目标点的全部表:漏掉一张"目标点没有增量条目"的表,规划照样成功,恢复时就少装这张表的数据
  if (catalog.tables.length !== target.manifest.database.tableCount) {
    throw new ChainRefusal("parent_mismatch", `${binding.meta.catalog.key}: ${catalog.tables.length} tables, manifest says ${target.manifest.database.tableCount}`);
  }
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

  // 基线目录的引用和 sha256 来自链上的点(经目标 manifest 的 sha256 核到),必须就在基线自己的元数据目录里
  const baseCatalog = binding.base.catalog;
  if (baseCatalog.key !== `${metaRoot}/meta/${baseName}/catalog.json.gz`) throw new ChainRefusal("parent_mismatch", `${baseCatalog.key}: not the base's catalog`);
  let baseTables: Map<number, { schema: string; name: string }> | undefined;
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
        // 按列哈希只用在大字段表上:同一个点里其余表照常是变化行。带大字段文件的条目按列哈希格式回放
        // (格式解析已保证只有声明了 colhash 的点才会有大字段文件)
        replay.push({ point: current.name, format: big === undefined ? "rows" : "colhash", rows, pk, ...(big === undefined ? {} : { big }) });
        dependOn(rows);
        dependOn(pk);
        if (big) dependOn(big);
      }
    }
    if (!start) {
      // v2 的表清单只有名字,按名字判断会把改名或同名重建的表认错;按 OID 找,同时记下基线时的 schema 和表名
      baseTables ??= new Map((await readDependency(baseCatalog.key, () => catalogOf(baseCatalog))).tables.map((t) => [t.oid, { schema: t.schema, name: t.name }]));
      const atBase = baseTables.get(oid);
      if (!atBase) throw new ChainRefusal("missing_start_image", `${target.name}: OID ${oid}`);
      start = { point: baseName, kind: "base", baseSchema: atBase.schema, baseName: atBase.name };
      dependOn(base.dump);
    }
    tables.push({ oid, start, replay: replay.reverse() });
  }

  dependOn(binding.meta.schema);
  dependOn(binding.meta.catalog);
  dependOn(binding.meta.digests);
  dependOn(target.manifest.sequences);
  // 只取依赖集需要的字段;Auth 段其余内容由 Auth 恢复模块自己校验
  const auth = target.manifest.auth as { status?: unknown; dump?: FileRef } | null;
  if (auth?.status === "included" && auth.dump) dependOn(auth.dump);

  for (const ref of dependencies.values()) {
    if (!insideProject(ref.key)) throw new ChainRefusal("parent_mismatch", `${ref.key}: outside ${projectRoot}`);
  }

  // 规划时读过的元数据(目标和祖先的 manifest、基线 manifest、base.json、用来定起点的基线目录)失效同样不能恢复
  const metadata = new Set([...readKeys, ...(baseTables !== undefined ? [baseCatalog.key] : [])]);
  for (const status of unavailable) {
    const failed = status.failedObjects.find((key) => dependencies.has(key) || metadata.has(key));
    if (failed !== undefined) throw new ChainRefusal("unavailable_dependency", `${status.point}: ${failed}`);
  }

  return { target: targetName, base: baseName, baseDump: { key: base.dump.key, sha256: base.dump.sha256, bytes: base.dump.bytes }, chain, tables, dependencies: [...dependencies.values()] };
}
