import type { StorageNotCopiedReason } from "./storage.js";
import { GRANT_PRIVILEGES, GRANT_ROLES, GRANTED_OBJECT_KINDS, type GrantedObject } from "./grants.js";

/**
 * manifest.json —— 每次快照的自描述清单。
 * 云版演练靠它做校验(表数量、行数对比、体积异常告警);开源侧至少让用户能核对
 * "这次到底备了什么、有多大、校验和是多少"。
 */
// "表"的口径 = pg_class relkind in ('r','p','m'):普通表 + 分区父表 + 物化视图。
// 备份统计端与演练校验端必须共用这一口径,否则含 matview/分区的库会误报。
export interface TableStat {
  schema: string;
  name: string;
  // 来自 n_live_tup:是估算值(planner 统计),不是精确 count(*);分区父表恒为 0。
  // 只用于展示、异常检测和演练的"有行的表别变空"。演练的逐表确切比对不用它:
  // 确切行数从备份文件本身数(restore-engine countRowsInDump),不在源库上 count(*)。
  estimatedRows: number;
  // ---- 以下为验证升级包预留字段(恢复闭环 PRD §5.1.2 / §0.1 D3):随 v2 一并定稿
  // 以免二次升版,但本期不生成。只存聚合结果,绝不落抽样行原始值或 PII。
  primaryKeyColumns?: string[];
  exactRows?: number;
  sampleHash?: string;
  sampleAlgorithm?: string;
  freshnessColumn?: string;
  freshnessValue?: string;
}

/**
 * 源 bucket 的可恢复属性(v2,读自源库 storage.buckets——S3 兼容端点拿不到这些)。
 * 值为 null = 源端就没设置;字段整体缺失 = 当次备份没捕获到(如 storage schema 无读权限),
 * 恢复端遇缺失须如实标 "not captured",不得猜测(PRD §5.1.3)。
 */
export interface BucketAttrs {
  name: string;
  // 可选:属性缺席 = 该字段当次未捕获(与"值为 null = 源端未设置"是两种不同事实)
  public?: boolean | null;
  fileSizeLimit?: number | null;
  allowedMimeTypes?: string[] | null;
}

/**
 * 源库安装的非内置扩展(pg_extension,排除必装的 plpgsql)。
 * --schema=public 的转储不含 CREATE EXTENSION,但表定义会引用扩展类型
 * (如 extensions.vector)——沙箱恢复前必须按这份清单把扩展装进**同名 schema**,
 * dump 里的限定名才解析得到(Supabase 惯例装在 "extensions" schema)。
 */
export interface ExtensionInfo {
  name: string;
  version: string;
  schema: string;
}

/**
 * manifest.json 的格式版本。**这是留在客户桶里、可能躺很多年的持久产物**——将来改结构时,
 * 读取端要靠它分支判断,而不是去猜 toolVersion。
 *
 * 约定:
 *  - 缺失该字段的 manifest = 版本 1(1.0 之前写出的旧快照)
 *  - 读取端遇到**更高**的版本必须明确报错,而不是按旧结构硬解析出错误结果
 *    ——对备份工具来说,"旧程序静默误读新归档"是最不能接受的失败方式。
 *
 * 版本史:
 *  - 1:初始格式。
 *  - 2(恢复闭环 PRD §5.1):storage 增加 buckets 属性清单(public/大小/MIME 限制),
 *    files 增加 contentType/cacheControl/metadata 等恢复所需元数据;tables 预留
 *    验证升级字段(本期不生成)。全部为**可加字段**——v2 读取端兼容 v1 快照。
 *  - (仍是 2)2.9.0 加 database.grants:可加字段,旧读取端忽略它、照旧恢复,不升版本,
 *    免得还没升级的 CLI 和 worker 拒读新快照。
 *  - (仍是 2)2.10.0 加 auth:同样是可加字段。旧读取端忽略它和 auth.dump,演练和恢复与之前完全一样。
 *  - (仍是 2)2.12.0 加 storage.vanished / storage.partial / storageFailure:可加字段。旧读取端把部分
 *    复制的快照当成"文件清单就是这些",恢复与演练照旧只处理清单里的文件。
 *  - (仍是 2)2.16.0 加 storagePolicies:可加字段。旧读取端忽略它,恢复后照旧要人手重建 Storage 访问规则。
 *  - (仍是 2)2.18.1 加 database.roles:可加字段。旧读取端忽略它,点名这些角色的访问规则照旧建不出来(和之前一样失败)。
 */
export const MANIFEST_SCHEMA_VERSION = 2;

export interface Manifest {
  // 旧快照(1.0 之前)没有此字段 → 语义上等同 1
  schemaVersion?: number;
  tool: "backupdrill-cli";
  toolVersion: string;
  createdAt: string; // ISO8601
  projectName: string;
  // 非秘密的源项目 ref(可导出时)。恢复端同源阻断的**最后防线**:纯 flag 驱动的
  // 恢复(无 config、无环境)没有别的源身份可比对——快照自己得记得自己来自哪
  sourceProjectRef?: string;
  database: {
    serverVersion: string;
    pgDumpVersion: string;
    // 实际被 dump 的 schema 名字(默认仅 public)。2.12.1 起是备份范围在源库上解析出来的真实名字(见 schema-patterns.ts);
    // 更早的快照记的是用户写的 --schema 模式,写了 "Public"、通配或加引号的名字时和真实名字对不上
    schemas: string[];
    tableCount: number;
    estimatedRowTotal: number;
    tables: TableStat[];
    // 可选 = 向后兼容:0.1.1 及更早的 manifest 没有这个字段,演练行为保持原样
    extensions?: ExtensionInfo[];
    // 可选:2.9.0 之前的快照没有(2.9.0 起读不到就让备份失败)。缺席 = 恢复端按 Supabase 以前的默认授权补 public
    // (见 grants.ts);在场就照它重建 PUBLIC 和 API 角色的授权。空数组也是"读到了"
    grants?: GrantedObject[];
    // 可选:2.18.1 起。访问规则点名的自建角色和它们的成员关系(见 policy-roles.ts);缺席 = 没记(旧快照,或
    // 备份期间变过),恢复端不建这些角色,点名它们的规则照旧建不出来
    roles?: RolesSection;
  };
  dump: {
    key: string; // 桶内对象键
    format: "custom"; // pg_dump -Fc
    bytes: number;
    sha256: string;
  };
  // 可选:2.10.0 起的 Supabase Auth 用户备份(auth.users + auth.identities,见 auth-backup.ts)。
  // 缺席 = 没做这一项(旧快照,或调用方关着),恢复与演练按之前的方式处理
  auth?: AuthSection;
  // Storage 文件清单:每个文件的桶/键/大小/校验和(PRD US-2 要求"文件清单+校验和")
  storage: null | {
    // v2:恢复端重建 bucket 用(含空 bucket)。v1 快照无此字段 → 恢复端标 not captured
    buckets?: BucketAttrs[];
    fileCount: number;
    totalBytes: number;
    files: StorageFile[];
    /** 2.12.0 起:列出时在、复制时已被删的文件(不算缺,不在 files 里) */
    vanished?: { bucket: string; key: string }[];
    /** 2.12.0 起:有文件没复制时在场;缺席 = 列出的文件(除了被删的)都在 files 里 */
    partial?: {
      copied: number;
      total: number;
      notCopied: { reason: StorageNotCopiedReason; count: number }[];
    };
  };
  /** 2.12.0 起:这次 Storage 整体失败(列不出、读不了、写不进),数据库照常完成;此时 storage 为 null */
  storageFailure?: { reason: string };
  /**
   * 2.16.0 起:storage schema 里各表上的访问规则(RLS 策略),见 storage-policies.ts。
   * 缺席 = 没记(旧快照、源库没有 storage schema、或备份范围本来就含 storage,策略已在 dump 里)
   */
  storagePolicies?: StoragePoliciesSection;
}

/** 访问规则点名的自建角色(恢复时建成 NOLOGIN),和牵涉它们的成员关系 */
export interface RolesSection {
  roles: Array<{ name: string; inherit: boolean }>;
  /** role 授予 member。inherit / set 是 PG16 起每条授予自己的选项,更老的源库没有 */
  memberships: Array<{ role: string; member: string; admin: boolean; inherit?: boolean; set?: boolean }>;
}

/** storage schema 里一张表上的一条访问规则(pg_policy),恢复时照它 CREATE POLICY */
export interface StoragePolicy {
  /** storage schema 里的表名,多数是 objects */
  table: string;
  name: string;
  permissive: boolean;
  command: (typeof STORAGE_POLICY_COMMANDS)[number];
  /** 规则作用的角色;"public" = PUBLIC(所有角色) */
  roles: string[];
  /** pg_get_expr 在空 search_path 下的输出,名字都带 schema */
  using: string | null;
  withCheck: string | null;
  /** 表达式里调用的函数所在的 schema(含平台 schema);不在目标上的,规则建不出来 */
  functionSchemas: string[];
}

/** 演练沙箱没有 storage schema:照这些表的列建出同形的空表,才能把规则建一遍 */
export interface StorageTableShape {
  table: string;
  /** type:pg_catalog 的类型是 format_type 的输出;storage 自己的类型记 storage.<名字>(可带 []);别的 schema 的记成 text */
  columns: Array<{ name: string; type: string }>;
}

export const STORAGE_POLICY_COMMANDS = ["ALL", "SELECT", "INSERT", "UPDATE", "DELETE"] as const;

/**
 * - included:规则在 policies 里(可以是空数组 = 源库没有任何规则)
 * - skipped:读不到,或备份期间规则变了;reason 是给人看的一句话
 */
export type StoragePoliciesSection =
  | {
      status: "included";
      policies: StoragePolicy[];
      /** 演练用:storage schema 里每张表的列 */
      tables: StorageTableShape[];
    }
  | { status: "skipped"; reason: string };

/**
 * Auth 用户备份的结果。只有 included 的快照带 dump 和统计;其余状态说明为什么没备上。
 *  - included:auth.dump 在快照里,行数可以合法为 0
 *  - skipped:默认开启但做不了(无权读取、没有 auth 表、存储不支持、主 dump 已含 auth、schema 名字不是普通名字、太大),不算失败。
 *    schemas_not_plain 是 2.12.1 之前的"用了模式写法";2.12.1 起按解析出的名字判断,记 schema_names_not_plain。
 *    server_too_old(2.12.1 起):源库是 PostgreSQL 11,数据库照常备,auth.dump 要 12
 *  - failed:权限够、却在导出或上传时出错;只有显式要求时备份才因此失败
 */
export const AUTH_STATUSES = ["included", "skipped", "failed"] as const;
export const AUTH_SKIP_REASONS = [
  "no_permission",
  "no_auth_schema",
  "unsupported_destination",
  "schemas_include_auth",
  "schemas_not_plain",
  "schema_names_not_plain",
  "too_large",
  "snapshot_unavailable",
  "server_too_old",
] as const;

export interface AuthTriggerInfo {
  table: string;
  name: string;
  // pg_trigger.tgenabled:O 启用、D 停用、R 只在复制会话里触发、A 总是触发
  enabled: "O" | "D" | "R" | "A";
  functionSchema: string;
  functionName: string;
  /** 触发器依赖的全部函数所在 schema(触发函数 + WHEN 条件里调用的) */
  dependencySchemas?: string[];
}

export interface AuthPolicyInfo {
  table: string;
  name: string;
  /** 策略表达式里引用的函数所在的非平台 schema;不在备份里的,恢复时建不出来 */
  functionSchemas: string[];
}

export interface AuthSection {
  status: (typeof AUTH_STATUSES)[number];
  /** skipped 时是 AUTH_SKIP_REASONS 之一;failed 时是一句不带行值的说明 */
  reason?: string;
  // ---- 以下只在 included 时出现
  dump?: { key: string; format: "custom"; bytes: number; sha256: string };
  /** 两张表在共享快照里的精确行数;演练恢复后拿它核对 */
  rows?: { users: number; identities: number };
  /** 密码哈希分类计数:none = 没有密码(OAuth、魔法链接、匿名);encrypted = 用项目密钥加密过,换项目后不能用原密码登录 */
  passwordHashes?: { none: number; portable: number; encrypted: number; unrecognized: number };
  anonymousUsers?: number;
  ssoUsers?: number;
  /** 有已验证 MFA 因子的用户数;读不到时为 null */
  mfaUsers?: number | null;
  triggers?: AuthTriggerInfo[];
  policies?: AuthPolicyInfo[];
  /**
   * 两张表上的授权(aclexplode),新项目由平台另设一套;用户自己加的(例如给 authenticated 授 SELECT)
   * 恢复时拿它比对、列成手工步骤。2.10.0 起写入;缺席 = 当时没记
   */
  grants?: Array<{ table: string; grantee: string; privilege: string }>;
}

export interface StorageFile {
  bucket: string;
  key: string;
  bytes: number;
  sha256: string;
  // ---- v2:恢复文件访问行为所需的非秘密元数据。随 syncStorage 的 GetObject 响应
  // **原子捕获**(Supabase S3 handler 从 storage.objects.metadata/user_metadata 出这些头,
  // 源码实证 2026-07-24)——与被拷贝的字节同一次读取,无漂移窗口。缺失 = 未捕获,不猜测。
  contentType?: string;
  cacheControl?: string;
  contentEncoding?: string;
  // 用户自定义 metadata(storage.objects.user_metadata)。恢复经 x-metadata 头回写
  // (spike 1 已验证可保真);只存原样 JSON,不解释内容。
  metadata?: Record<string, unknown>;
  lastModified?: string;
}


/** 结构断言失败时的统一出错口径:说清哪个字段坏了,让"桶里的 manifest 被篡改/截断"可定位。 */
function malformed(what: string): never {
  throw new Error(`manifest.json is malformed: ${what}`);
}

/**
 * 演练/恢复实际依赖的字段做结构校验(手写而非 JSON Schema 依赖:CLI 保持零校验库依赖,
 * 校验面 = 恢复代码真正会解引用的路径,新增可选字段不在此列——它们缺失是合法的 v1 形态)。
 * 半截上传、被篡改或非本工具写的 JSON 要在这里被拦下,而不是在 pg_restore 中途炸开。
 */
/** 可选字段:缺席合法(v1 形态),在场就必须是期望类型——错型值会驱动恢复端做错事。 */
function optionalString(value: unknown, what: string): void {
  if (value !== undefined && typeof value !== "string") malformed(what);
}

/** 增量点(v3)的 database.grants 和这里同一种写法:按同一条规则逐项校验 */
export function assertGrantedObjects(grants: unknown): asserts grants is GrantedObject[] {
  if (!Array.isArray(grants)) malformed("database.grants");
  for (const g of grants) assertGrantedObject(g as GrantedObject);
}

// 名字会拼进 GRANT(标识符一律加引号);函数的参数表只用来和目标目录比对,SQL 里用的是目标目录自己的
function assertGrantedObject(g: GrantedObject): void {
  const what = "database.grants[]";
  if (typeof g !== "object" || g === null) malformed(what);
  if (!GRANTED_OBJECT_KINDS.includes(g.kind) || typeof g.schema !== "string" || !g.schema) malformed(what);
  if (g.kind !== "schema" && (typeof g.name !== "string" || !g.name)) malformed(`${what}.name`);
  if (g.kind === "column" && (typeof g.column !== "string" || !g.column)) malformed(`${what}.column`);
  if (g.kind === "routine" && typeof g.args !== "string") malformed(`${what}.args`);
  if (typeof g.privileges !== "object" || g.privileges === null || Array.isArray(g.privileges)) malformed(`${what}.privileges`);
  for (const [role, privileges] of Object.entries(g.privileges)) {
    if (!(GRANT_ROLES as readonly string[]).includes(role)) malformed(`${what}.privileges (unknown role)`);
    if (!Array.isArray(privileges) || privileges.some((p) => !(GRANT_PRIVILEGES as readonly string[]).includes(p))) {
      malformed(`${what}.privileges (unknown privilege)`);
    }
  }
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
const isName = (s: unknown): s is string => typeof s === "string" && s.length > 0;

/**
 * auth 段的结构校验。included 的快照会驱动恢复往目标的 auth 表里写数据——错型或缺字段要在这里拦下,
 * 不能到写目标时才炸;也不能把一个坏掉的 included 静默当成"没备 Auth"。
 */
function assertAuthSection(a: AuthSection): void {
  if (typeof a !== "object" || a === null || Array.isArray(a)) malformed("auth");
  if (!isName(a.status)) malformed("auth.status");
  optionalString(a.reason, "auth.reason");
  // 只有 included 会驱动往目标写数据,所以只对它严格。其余状态(包括以后版本新增的状态和原因)
  // 读端一律当"这份快照没有 Auth",不能因为不认识就把整份快照判成坏的、让演练失败
  if (a.status !== "included") return;
  const d = a.dump as unknown;
  if (typeof d !== "object" || d === null) malformed("auth.dump");
  if (!isName(a.dump!.key) || !isName(a.dump!.sha256) || !isCount(a.dump!.bytes) || a.dump!.format !== "custom") {
    malformed("auth.dump");
  }
  if (!a.rows || !isCount(a.rows.users) || !isCount(a.rows.identities)) malformed("auth.rows");
  const h = a.passwordHashes;
  if (!h || ![h.none, h.portable, h.encrypted, h.unrecognized].every(isCount)) malformed("auth.passwordHashes");
  if (!isCount(a.anonymousUsers) || !isCount(a.ssoUsers)) malformed("auth.anonymousUsers/ssoUsers");
  if (a.mfaUsers !== null && !isCount(a.mfaUsers)) malformed("auth.mfaUsers");
  if (!Array.isArray(a.triggers)) malformed("auth.triggers");
  for (const t of a.triggers) {
    if (!isName(t?.table) || !isName(t?.name) || !isName(t?.functionSchema) || !isName(t?.functionName)) {
      malformed("auth.triggers[]");
    }
    if (!["O", "D", "R", "A"].includes(t.enabled)) malformed("auth.triggers[].enabled");
    if (t.dependencySchemas !== undefined && !(Array.isArray(t.dependencySchemas) && t.dependencySchemas.every(isName))) {
      malformed("auth.triggers[].dependencySchemas");
    }
  }
  if (a.grants !== undefined) {
    if (!Array.isArray(a.grants)) malformed("auth.grants");
    for (const g of a.grants) {
      if (!isName(g?.table) || !isName(g?.grantee) || !isName(g?.privilege)) malformed("auth.grants[]");
    }
  }
  if (!Array.isArray(a.policies)) malformed("auth.policies");
  for (const p of a.policies) {
    if (!isName(p?.table) || !isName(p?.name) || !Array.isArray(p.functionSchemas) || !p.functionSchemas.every(isName)) {
      malformed("auth.policies[]");
    }
  }
}

function assertManifestShape(m: Manifest): void {
  // ref 驱动同源安全门:malformed 值会被当"身份已知"却永远匹配不上 = 保护静默失效
  if (m.sourceProjectRef !== undefined && !/^[a-z0-9]{16,}$/.test(m.sourceProjectRef)) {
    malformed("sourceProjectRef (not a Supabase project ref)");
  }
  const d = m.dump as unknown;
  if (typeof d !== "object" || d === null) malformed("dump section missing");
  const dump = m.dump;
  if (typeof dump.key !== "string" || !dump.key) malformed("dump.key");
  if (typeof dump.sha256 !== "string" || !dump.sha256) malformed("dump.sha256");
  if (typeof dump.bytes !== "number") malformed("dump.bytes");
  if (typeof m.database !== "object" || m.database === null) malformed("database section missing");
  // serverVersion 决定沙箱镜像 tag(parseInt)——不可解析的值会在起容器后才炸
  if (typeof m.database.serverVersion !== "string" || !(parseInt(m.database.serverVersion, 10) > 0)) {
    malformed("database.serverVersion");
  }
  // 恢复端的工具版本闸要解析它(requiredRestoreToolMajor)——错型值不能到那才炸
  if (typeof m.database.pgDumpVersion !== "string" || !m.database.pgDumpVersion) {
    malformed("database.pgDumpVersion");
  }
  if (!Array.isArray(m.database.schemas) || m.database.schemas.some((s) => typeof s !== "string" || !s)) {
    malformed("database.schemas");
  }
  if (m.database.extensions !== undefined) {
    if (!Array.isArray(m.database.extensions)) malformed("database.extensions");
    for (const e of m.database.extensions) {
      // 这些值会进 CREATE EXTENSION/SCHEMA 的标识符(quoteIdent 兜住注入,这里兜类型)
      if (typeof e?.name !== "string" || !e.name || typeof e?.version !== "string" || typeof e?.schema !== "string" || !e.schema) {
        malformed("database.extensions[]");
      }
    }
  }
  if (m.database.roles !== undefined) assertRoles(m.database.roles);
  if (m.database.grants !== undefined) {
    if (!Array.isArray(m.database.grants)) malformed("database.grants");
    for (const g of m.database.grants) assertGrantedObject(g);
  }
  if (typeof m.database.tableCount !== "number") malformed("database.tableCount");
  if (!Array.isArray(m.database.tables)) malformed("database.tables");
  // 写入端恒有 tableCount === tables.length;不相等 = tables 数组被截断/篡改,
  // 逐表检查会静默缩水而表数检查还显得正常
  if (m.database.tableCount !== m.database.tables.length) {
    malformed("database.tableCount does not match tables.length");
  }
  for (const t of m.database.tables) {
    if (typeof t?.schema !== "string" || typeof t?.name !== "string") malformed("database.tables[]");
    // estimatedRows 缺失/错型会让演练的"备份时非空的表恢复后不为空"检查静默失效
    // (undefined > 0 恒 false)——空表假 PASS 是最不能接受的失败方式
    if (typeof t.estimatedRows !== "number" || !Number.isFinite(t.estimatedRows) || t.estimatedRows < 0) {
      malformed("database.tables[].estimatedRows");
    }
  }
  if (m.auth !== undefined) assertAuthSection(m.auth);
  // 写入端恒写 storage: null(DB-only)或对象——字段整体缺失只可能是截断/损坏,
  // 静默当成 DB-only 会跳过全部 Storage 验证与恢复
  if (m.storage === undefined) malformed("storage section missing (null means DB-only)");
  if (m.storage !== null) {
    if (typeof m.storage !== "object") malformed("storage section");
    if (typeof m.storage.fileCount !== "number" || typeof m.storage.totalBytes !== "number") {
      malformed("storage.fileCount/totalBytes");
    }
    if (!Array.isArray(m.storage.files)) malformed("storage.files");
    // 聚合数与清单对账:files 被截断而 fileCount 完好时,Storage 验证会静默缩水
    if (m.storage.fileCount !== m.storage.files.length) {
      malformed("storage.fileCount does not match files.length");
    }
    const byteSum = m.storage.files.reduce((n, f) => n + (typeof f?.bytes === "number" ? f.bytes : 0), 0);
    if (m.storage.totalBytes !== byteSum) malformed("storage.totalBytes does not match files");
    for (const f of m.storage.files) {
      if (typeof f?.bucket !== "string" || typeof f?.key !== "string") malformed("storage.files[]");
      if (typeof f.bytes !== "number" || typeof f.sha256 !== "string") malformed("storage.files[]");
      // 路径穿越防线:bucket/key 会被拼进本地写路径(restore)与目标上传路径。
      // manifest 是"从桶里来的数据"——被篡改时不得升级成任意文件写。
      // 不破坏向后兼容(2026-07-24 实测):Supabase 在写入时就把 //、/./、/../ 和
      // 前导 / 规范化掉、拒绝反斜杠 —— storage.objects.name(备份列举到的形态)
      // 永远不含这些段,合法快照不可能被此处拒绝。
      if (!f.bucket || f.bucket.includes("/") || f.bucket.includes("\\") || f.bucket.includes("\0") || f.bucket === "." || f.bucket === "..") {
        malformed("storage.files[].bucket (unsafe path segment)");
      }
      if (
        !f.key ||
        f.key.includes("\\") ||
        f.key.includes("\0") ||
        f.key.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
      ) {
        malformed("storage.files[].key (unsafe path segment)");
      }
      optionalString(f.contentType, "storage.files[].contentType");
      optionalString(f.cacheControl, "storage.files[].cacheControl");
      optionalString(f.contentEncoding, "storage.files[].contentEncoding");
      optionalString(f.lastModified, "storage.files[].lastModified");
      if (f.metadata !== undefined && (typeof f.metadata !== "object" || f.metadata === null || Array.isArray(f.metadata))) {
        malformed("storage.files[].metadata");
      }
    }
    if (m.storage.buckets !== undefined) {
      if (!Array.isArray(m.storage.buckets)) malformed("storage.buckets");
      for (const b of m.storage.buckets) {
        if (typeof b?.name !== "string" || !b.name) malformed("storage.buckets[]");
        if (b.public !== null && b.public !== undefined && typeof b.public !== "boolean") {
          malformed("storage.buckets[].public");
        }
        if (b.fileSizeLimit !== null && b.fileSizeLimit !== undefined && typeof b.fileSizeLimit !== "number") {
          malformed("storage.buckets[].fileSizeLimit");
        }
        if (
          b.allowedMimeTypes !== null &&
          b.allowedMimeTypes !== undefined &&
          !(Array.isArray(b.allowedMimeTypes) && b.allowedMimeTypes.every((v) => typeof v === "string"))
        ) {
          malformed("storage.buckets[].allowedMimeTypes");
        }
      }
    }
    if (m.storage.vanished !== undefined) {
      if (!Array.isArray(m.storage.vanished)) malformed("storage.vanished");
      for (const v of m.storage.vanished) {
        if (typeof v?.bucket !== "string" || typeof v?.key !== "string") malformed("storage.vanished[]");
      }
    }
    if (m.storage.partial !== undefined) {
      const p = m.storage.partial;
      if (typeof p !== "object" || p === null) malformed("storage.partial");
      // copied 必须就是 files 的条数,total = copied + 各原因没复制的个数:不然"备了 N 个"的说法和清单对不上
      if (!Number.isSafeInteger(p.copied) || p.copied !== m.storage.files.length || !Number.isSafeInteger(p.total)) {
        malformed("storage.partial.copied/total");
      }
      if (!Array.isArray(p.notCopied) || p.notCopied.length === 0) malformed("storage.partial.notCopied");
      for (const n of p.notCopied) {
        if (!STORAGE_NOT_COPIED_REASONS.includes(n?.reason) || !Number.isSafeInteger(n.count) || n.count <= 0) {
          malformed("storage.partial.notCopied[]");
        }
      }
      if (p.total !== p.copied + p.notCopied.reduce((sum, n) => sum + n.count, 0)) {
        malformed("storage.partial.total does not match copied + notCopied");
      }
    }
  }
  if (m.storagePolicies !== undefined) assertStoragePolicies(m.storagePolicies);
  if (m.storageFailure !== undefined) {
    if (typeof m.storageFailure !== "object" || m.storageFailure === null || typeof m.storageFailure.reason !== "string") {
      malformed("storageFailure");
    }
    // 失败的那次 Storage 一个文件也不算进快照:两者同时出现说明 manifest 被拼错了
    if (m.storage !== null) malformed("storageFailure with a storage section");
  }
}

/** database.roles 的结构校验:名字会进 CREATE ROLE / GRANT(quoteIdent 兜住注入,这里兜类型) */
function assertRoles(r: RolesSection): void {
  if (typeof r !== "object" || r === null || !Array.isArray(r.roles) || !Array.isArray(r.memberships)) malformed("database.roles");
  for (const role of r.roles) {
    if (!isName(role?.name) || typeof role.inherit !== "boolean") malformed("database.roles.roles[]");
  }
  const optionalFlag = (v: unknown) => v === undefined || typeof v === "boolean";
  for (const m of r.memberships) {
    if (!isName(m?.role) || !isName(m.member) || typeof m.admin !== "boolean" || !optionalFlag(m.inherit) || !optionalFlag(m.set)) {
      malformed("database.roles.memberships[]");
    }
  }
}

/**
 * storagePolicies 的结构校验:included 会驱动恢复端往目标里 CREATE POLICY,名字、命令、角色错型要在这里拦下。
 * 不认识的状态(以后版本新增的)当作没记,不把整份快照判成坏的
 */
function assertStoragePolicies(s: StoragePoliciesSection): void {
  if (typeof s !== "object" || s === null || Array.isArray(s)) malformed("storagePolicies");
  if (!isName(s.status)) malformed("storagePolicies.status");
  if (s.status === "skipped") {
    if (typeof s.reason !== "string") malformed("storagePolicies.reason");
    return;
  }
  if (s.status !== "included") return;
  if (!Array.isArray(s.policies)) malformed("storagePolicies.policies");
  for (const p of s.policies) {
    const what = "storagePolicies.policies[]";
    if (typeof p !== "object" || p === null || !isName(p.table) || !isName(p.name)) malformed(what);
    if (typeof p.permissive !== "boolean" || !STORAGE_POLICY_COMMANDS.includes(p.command)) malformed(what);
    if (!Array.isArray(p.roles) || p.roles.length === 0 || !p.roles.every(isName)) malformed(`${what}.roles`);
    if (p.using !== null && typeof p.using !== "string") malformed(`${what}.using`);
    if (p.withCheck !== null && typeof p.withCheck !== "string") malformed(`${what}.withCheck`);
    if (!Array.isArray(p.functionSchemas) || !p.functionSchemas.every(isName)) malformed(`${what}.functionSchemas`);
  }
  if (!Array.isArray(s.tables)) malformed("storagePolicies.tables");
  for (const t of s.tables) {
    if (typeof t !== "object" || t === null || !isName(t.table) || !Array.isArray(t.columns)) malformed("storagePolicies.tables[]");
    if (!t.columns.every((c) => typeof c === "object" && c !== null && isName(c.name) && isName(c.type))) {
      malformed("storagePolicies.tables[].columns");
    }
  }
}

/** manifest.storage.partial.notCopied[].reason 的取值 */
export const STORAGE_NOT_COPIED_REASONS: readonly StorageNotCopiedReason[] = ["time_budget", "read_stalled", "key_too_long"];

/**
 * 解析桶里的 manifest.json,并做**向前兼容**校验:比本程序更新的格式一律拒绝,
 * 明确告诉用户升级,绝不按旧结构硬解析(那会静默产出错误的演练/恢复结果)。
 * 版本关之后再做结构校验(assertManifestShape)——两类失败要给出不同的处置指引。
 */
export function parseManifest(json: string): Manifest {
  let parsed: Manifest;
  try {
    parsed = JSON.parse(json) as Manifest;
  } catch (error) {
    throw new Error(`manifest.json is not valid JSON: ${(error as Error).message}`);
  }
  // 根检查必须先于一切属性访问:JSON 里合法的 null/数字/字符串会把裸 TypeError 抛给用户
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    malformed("root is not an object");
  }
  // 版本字段:**属性缺席**才算 1.0 之前的旧快照;显式 null/0/负数/小数/字符串
  // 都不是本工具写过的值,按坏 manifest 拒绝,不得混过前向兼容闸门
  const version = "schemaVersion" in parsed ? parsed.schemaVersion : 1;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    malformed(`schemaVersion ${JSON.stringify(parsed.schemaVersion)}`);
  }
  if (version > MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `This snapshot's manifest uses schema version ${String(parsed.schemaVersion)}, but this ` +
        `BackupDrill understands up to ${MANIFEST_SCHEMA_VERSION}. Upgrade the CLI ` +
        `(npm i -g backupdrill@latest) to read it.`
    );
  }
  assertManifestShape(parsed);
  return parsed;
}
