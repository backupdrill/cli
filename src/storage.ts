import { createHash, randomUUID } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  S3Client,
  ListBucketsCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  HeadObjectCommand,
  type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { SupabaseStorageConfig } from "./config.js";
import type { StorageFile } from "./manifest.js";
import { log } from "./log.js";
import { partSizeFor } from "./part-size.js";

/**
 * Supabase Storage 通过 S3 兼容端点访问(endpoint 形如
 * https://<ref>.storage.supabase.co/storage/v1/s3)。这里的凭据是"读取源"的密钥,
 * 与备份"写入目标"桶的密钥是两套 —— 数据只从 Supabase 流出到用户自己的桶。
 */
function sourceClient(cfg: SupabaseStorageConfig): S3Client {
  return new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true, // Supabase 的 S3 端点需要 path-style
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
}

async function resolveBuckets(
  client: S3Client,
  override?: string[],
  signal?: AbortSignal
): Promise<string[]> {
  if (override && override.length) return override;
  const res = await client.send(new ListBucketsCommand({}), { abortSignal: signal });
  return (res.Buckets ?? []).map((b) => b.Name!).filter(Boolean);
}

async function* listObjects(
  client: S3Client,
  bucket: string,
  signal?: AbortSignal
): AsyncGenerator<{ key: string; size: number }> {
  let token: string | undefined;
  do {
    const res = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
      { abortSignal: signal }
    );
    for (const obj of res.Contents ?? []) {
      if (obj.Key) yield { key: obj.Key, size: obj.Size ?? 0 };
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
}

/**
 * 从 GetObject 响应提取文件的可恢复元数据。Supabase 的 S3 handler 把这些头直接
 * 从 storage.objects.metadata / user_metadata 取出(content-type、cache-control、
 * x-amz-meta-*,源码实证 2026-07-24)——所以这份元数据与刚流过的字节**原子一致**,
 * 不存在"拷完再查 DB"的并发漂移窗口,也不依赖 DB 上 storage schema 的读权限。
 * 缺席的头不落字段(= 源端未设置/未提供),不猜测。
 */
export function fileMetadataFromS3(got: GetObjectCommandOutput): {
  contentType?: string;
  cacheControl?: string;
  contentEncoding?: string;
  metadata?: Record<string, string>;
  lastModified?: string;
} {
  const meta: ReturnType<typeof fileMetadataFromS3> = {};
  if (got.ContentType) meta.contentType = got.ContentType;
  if (got.CacheControl) meta.cacheControl = got.CacheControl;
  if (got.ContentEncoding) meta.contentEncoding = got.ContentEncoding;
  // MissingMeta > 0 = 服务端明确声明有元数据条目没能放进 x-amz-meta 头(非法头名等)。
  // 记一份自知残缺的 metadata 违反"未捕获就不写"原则 → 整个字段省略,如实缺席。
  if (got.Metadata && Object.keys(got.Metadata).length && !(got.MissingMeta && got.MissingMeta > 0)) {
    meta.metadata = got.Metadata;
  }
  if (got.LastModified) meta.lastModified = got.LastModified.toISOString();
  return meta;
}

/**
 * 仅列举、不下载 —— 用于接入时的容量/egress 估算,几乎不产生 egress。
 */
export async function measureStorage(
  cfg: SupabaseStorageConfig
): Promise<{ fileCount: number; totalBytes: number; buckets: string[] }> {
  const client = sourceClient(cfg);
  const buckets = await resolveBuckets(client, cfg.buckets);
  let fileCount = 0;
  let totalBytes = 0;
  for (const bucket of buckets) {
    for await (const obj of listObjects(client, bucket)) {
      fileCount += 1;
      totalBytes += obj.size;
    }
  }
  return { fileCount, totalBytes, buckets };
}

/** 计入写请求的命令(单次上传与分片上传的每一步) */
const WRITE_COMMANDS = new Set([
  "PutObjectCommand",
  "CreateMultipartUploadCommand",
  "UploadPartCommand",
  "CompleteMultipartUploadCommand",
  "AbortMultipartUploadCommand",
]);

/** 目标键上限(S3 与 R2 都是 1,024 字节,UTF-8) */
export const STORAGE_KEY_MAX_BYTES = 1024;
/** 读取多久没有新字节就放弃这个文件 */
export const STORAGE_STALL_MS = 2 * 60_000;
/** 写请求计数的回报粒度 */
export const STORAGE_WRITE_REPORT_EVERY = 1000;

/** 没复制的原因:时间预算用完 / 读取停滞 / 目标键超过上限 */
export type StorageNotCopiedReason = "time_budget" | "read_stalled" | "key_too_long";

export interface StorageSyncOptions {
  /**
   * 时间预算的硬边界:截止前估算传不完的文件不开始,在传的到点中止,截止后不再复制。
   * 省略 = 不设时间预算(CLI 默认)。托管服务传"任务期限 − 30 分钟"。
   */
  deadline?: Date;
  /** 读取停滞多久中止这个文件;默认 STORAGE_STALL_MS */
  stallMs?: number;
  /** 源读完后、截止之后再等目标确认多久;默认 STORAGE_COMMIT_GRACE_MS(只在设了 deadline 时有意义) */
  commitGraceMs?: number;
  /**
   * 写请求计数回报(给托管服务按账号累计操作费):复制途中每 STORAGE_WRITE_REPORT_EVERY 次回报一次增量,
   * 结束时回报余数。含分片的每一片和 SDK 重试的每一次。
   */
  onWriteRequests?: (delta: number) => void | Promise<void>;
}

export interface StorageSyncResult {
  fileCount: number;
  totalBytes: number;
  files: StorageFile[];
  buckets: string[];
  /** 列出时在、读取时已经不存在的文件(用户在复制途中删了它),不算缺 */
  vanished: { bucket: string; key: string }[];
  /** 有文件没复制时给出;null = 列出的文件(除了被删的)全部复制完 */
  partial: StoragePartial | null;
  /** 本次复制发往目标的请求数 */
  writeRequests: number;
}

export interface StoragePartial {
  copied: number;
  /** 分母 = 开始时列出的文件数 − 复制途中被删的 */
  total: number;
  notCopied: { reason: StorageNotCopiedReason; count: number }[];
}

/**
 * Storage 阶段整体失败(列不出来、读不了、写不进目标):数据库那部分不受影响,由调用方记成
 * "这次 Storage 失败",备份照常完成。
 */
export class StorageSyncError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "StorageSyncError";
  }
}

type SdkError = { name?: string; Code?: string; code?: string; message?: string; $metadata?: { httpStatusCode?: number } };


/**
 * 写进 manifest、RECOVERY.md 和日志的失败原因:只用归一化的说法和 S3 错误码,
 * 不带服务端返回的原文(可能含密钥 ID、请求 ID 之类的诊断信息)。
 */
export function describeStorageError(error: unknown): string {
  const e = error as SdkError;
  const code = e?.Code ?? e?.name;
  const status = e?.$metadata?.httpStatusCode;
  if (code === "AccessDenied" || code === "InvalidAccessKeyId" || code === "SignatureDoesNotMatch" || status === 401 || status === 403) {
    return "access denied";
  }
  if (code === "NoSuchBucket") return "bucket not found";
  if (code === "SlowDown" || status === 429 || status === 503) return "rate limited";
  if (code === "AbortError" || code === "TimeoutError") return "timed out";
  if (typeof e?.code === "string" && /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|ETIMEDOUT|EAI_AGAIN)$/.test(e.code)) {
    return "network error";
  }
  if (status === 404) return "not found";
  return typeof code === "string" && /^[A-Za-z]{2,64}$/.test(code) && code !== "Error" ? `error (${code})` : "unexpected error";
}

/**
 * 把 Supabase Storage 的文件流式拷贝到目标桶,边拷边算 sha256。目标键:<base>/storage/<bucket>/<原始 key>。
 *
 * 开始时先把所有 bucket 列完,这份清单就是本次的分母;之后:
 *  - 列出时在、读取时 404:跳过,记进 vanished(用户在复制途中删了它,不算缺);
 *  - 目标键超过 1,024 字节:不复制,记"键过长";
 *  - 读取停滞(stallMs 没有新字节):中止这个文件,记"读取停滞",继续下一个;
 *  - 设了 deadline:估算传不完的不开始,在传的到点中止,截止后停止,都记"时间预算";
 * 有没复制的文件时 partial 非空。列不出来、读文件出错(404 以外)、写目标出错:抛 StorageSyncError。
 */
export async function syncStorage(
  cfg: SupabaseStorageConfig,
  target: { client: S3Client; bucket: string; base: string },
  opts: StorageSyncOptions = {}
): Promise<StorageSyncResult> {
  const stallMs = opts.stallMs ?? STORAGE_STALL_MS;
  const src = sourceClient(cfg);

  // 1. 基准集合:开始复制之前先列完。设了 deadline 时列举也在预算之内:列不完就算这次 Storage 失败
  const listed: { bucket: string; key: string; size: number }[] = [];
  let buckets: string[];
  const listing = new AbortController();
  const listTimer = opts.deadline
    ? setTimeout(() => listing.abort(), Math.max(0, opts.deadline.getTime() - Date.now()))
    : null;
  try {
    buckets = await resolveBuckets(src, cfg.buckets, listing.signal);
    for (const bucket of buckets) {
      for await (const obj of listObjects(src, bucket, listing.signal)) listed.push({ bucket, ...obj });
    }
  } catch (error) {
    if (listing.signal.aborted) {
      throw new StorageSyncError("could not list all Storage files before the time ran out", error);
    }
    throw new StorageSyncError(`could not list Storage files: ${describeStorageError(error)}`, error);
  } finally {
    if (listTimer) clearTimeout(listTimer);
  }

  // 2. 写请求计数:只在这一段挂在目标客户端上,结束即摘掉
  let writeRequests = 0;
  let reported = 0;
  // 回报按顺序一个接一个落(回调可以是异步的,比如写进数据库);返回之前全部等完。
  // 回报失败只记警告:计数是操作费的护栏,不该让这次备份失败
  let reporting: Promise<void> = Promise.resolve();
  const report = (force: boolean) => {
    const onWrite = opts.onWriteRequests;
    if (!onWrite) return;
    const delta = writeRequests - reported;
    if (delta > 0 && (force || delta >= STORAGE_WRITE_REPORT_EVERY)) {
      reported = writeRequests;
      reporting = reporting
        .then(() => onWrite(delta))
        .catch((error) => log.warn(`Storage write count not recorded: ${(error as Error).message}`));
    }
  };
  const counterName = `backupdrill-storage-write-counter-${randomUUID()}`;
  // 只数这次复制往 <base>/storage/ 下写的请求:同一个客户端上别的读写(或并发的另一次复制)不算进来
  const storagePrefix = `${target.base}/storage/`;
  target.client.middlewareStack.add(
    (next, context) => async (args) => {
      const key = (args.input as { Key?: unknown })?.Key;
      if (WRITE_COMMANDS.has(String(context.commandName)) && typeof key === "string" && key.startsWith(storagePrefix)) {
        writeRequests += 1;
        report(false);
      }
      return next(args);
    },
    // finalizeRequest 在 SDK 重试之内:每一次实际发出的请求都数到
    { step: "finalizeRequest", name: counterName }
  );

  const files: StorageFile[] = [];
  const vanished: { bucket: string; key: string }[] = [];
  const notCopied = new Map<StorageNotCopiedReason, number>();
  const skip = (reason: StorageNotCopiedReason, n = 1) => notCopied.set(reason, (notCopied.get(reason) ?? 0) + n);
  let totalBytes = 0;
  let copiedBytes = 0;
  let copyMs = 0;

  try {
    for (let i = 0; i < listed.length; i++) {
      const obj = listed[i];
      const targetKey = `${target.base}/storage/${obj.bucket}/${obj.key}`;
      if (Buffer.byteLength(targetKey, "utf8") > STORAGE_KEY_MAX_BYTES) {
        skip("key_too_long");
        continue;
      }
      if (opts.deadline) {
        const remaining = opts.deadline.getTime() - Date.now();
        if (remaining <= 0) {
          skip("time_budget", listed.length - i);
          break;
        }
        // 按本次已测得的速度估算;样本太少时(< 8 MiB 或 < 5 秒)不估,先传
        if (copiedBytes >= 8 * 1024 * 1024 && copyMs >= 5000 && (obj.size * copyMs) / copiedBytes > remaining) {
          skip("time_budget");
          continue;
        }
      }

      const started = Date.now();
      const outcome = await copyOne(src, target, obj, targetKey, {
        deadline: opts.deadline,
        stallMs,
        commitGraceMs: opts.commitGraceMs ?? STORAGE_COMMIT_GRACE_MS,
      });
      if (outcome.kind === "copied") {
        files.push(outcome.file);
        totalBytes += outcome.file.bytes;
        copiedBytes += outcome.file.bytes;
        copyMs += Date.now() - started;
      } else if (outcome.kind === "vanished") {
        vanished.push({ bucket: obj.bucket, key: obj.key });
      } else {
        skip(outcome.reason);
      }
    }
  } finally {
    target.client.middlewareStack.remove(counterName);
    report(true);
    await reporting;
  }

  for (const bucket of buckets) {
    const n = files.filter((f) => f.bucket === bucket).length;
    log.step(`  ${bucket}: ${n} files`);
  }
  const notCopiedList = [...notCopied.entries()].map(([reason, count]) => ({ reason, count }));
  const partial = notCopiedList.length
    ? { copied: files.length, total: listed.length - vanished.length, notCopied: notCopiedList }
    : null;

  // buckets 含空 bucket(files 推不出来)——manifest v2 的 bucket 属性采集要按它查
  return { fileCount: files.length, totalBytes, files, buckets, vanished, partial, writeRequests };
}

type CopyOutcome =
  | { kind: "copied"; file: StorageFile }
  | { kind: "vanished" }
  | { kind: "skipped"; reason: "time_budget" | "read_stalled" };

/** 源读完、到了截止还没等到目标确认时,再多等多久;之后中止上传并核对目标上到底有没有这个对象 */
export const STORAGE_COMMIT_GRACE_MS = 60_000;
/** 核对(HeadObject)本身的时限 */
const STORAGE_RECONCILE_MS = 15_000;

/**
 * 复制一个文件。
 *  - 源还在读的时候到点或停滞:中止读取和上传。正文没发完,S3 / R2 不会存下这个对象(分片上传由 SDK
 *    取消、未完成的分片由桶的生命周期清理)。
 *  - 源已经读完、还在等目标确认:慢的目标不算"读取停滞";到截止后再给 commitGraceMs,还没确认就中止,
 *    然后用 HeadObject 核对目标上有没有大小一致的对象 —— 有就算复制成功(字节和校验和我们都算过了),
 *    没有就记"时间预算",绝不把 Storage 拖过任务期限。
 */
async function copyOne(
  src: S3Client,
  target: { client: S3Client; bucket: string },
  obj: { bucket: string; key: string; size: number },
  targetKey: string,
  limits: { deadline?: Date; stallMs: number; commitGraceMs: number }
): Promise<CopyOutcome> {
  const controller = new AbortController();
  let abortReason: "time_budget" | "read_stalled" | null = null;
  let sourceDone = false;
  let commitTimedOut = false;
  const stop = (reason: "time_budget" | "read_stalled") => {
    if (abortReason || sourceDone) return;
    abortReason = reason;
    controller.abort();
  };
  let lastByteAt = Date.now();
  const readTimers: NodeJS.Timeout[] = [];
  let commitTimer: NodeJS.Timeout | null = null;
  if (limits.deadline) {
    readTimers.push(setTimeout(() => stop("time_budget"), Math.max(0, limits.deadline.getTime() - Date.now())));
  }
  readTimers.push(
    setInterval(() => {
      if (Date.now() - lastByteAt > limits.stallMs) stop("read_stalled");
    }, Math.min(5000, Math.max(50, Math.floor(limits.stallMs / 4))))
  );

  let upload: Upload | null = null;
  try {
    let got: GetObjectCommandOutput;
    try {
      got = await src.send(new GetObjectCommand({ Bucket: obj.bucket, Key: obj.key }), {
        abortSignal: controller.signal,
      });
    } catch (error) {
      if (abortReason) return { kind: "skipped", reason: abortReason };
      if (await vanishedAtSource(src, obj, error)) return { kind: "vanished" };
      throw new StorageSyncError(`could not read a Storage file: ${describeStorageError(error)}`, error);
    }
    const body = got.Body as Readable;
    const hash = createHash("sha256");
    let bytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        lastByteAt = Date.now();
        hash.update(chunk);
        bytes += chunk.length;
        cb(null, chunk);
      },
      flush(cb) {
        // 源读完:读取侧的到点中止和停滞检测停掉,换成"等目标确认"的时限
        sourceDone = true;
        for (const t of readTimers) clearTimeout(t);
        if (limits.deadline) {
          const wait = Math.max(0, limits.deadline.getTime() - Date.now()) + limits.commitGraceMs;
          commitTimer = setTimeout(() => {
            commitTimedOut = true;
            controller.abort();
          }, wait);
        }
        cb();
      },
    });
    // pipeline(而非裸 pipe)才会传播源流错误;否则 Supabase 侧读取中断时
    // meter 永不 end,Upload.done() 永久挂起。两侧任一失败都终止另一侧。
    const copy = pipeline(body, meter);
    upload = new Upload({
      client: target.client,
      // Body 是流,lib-storage 不知道长度,会固定按 5 MiB 切;用响应里的长度算分片
      partSize: partSizeFor(got.ContentLength ?? obj.size),
      abortController: controller,
      params: { Bucket: target.bucket, Key: targetKey, Body: meter },
    });
    const file = (): StorageFile => ({
      bucket: obj.bucket,
      key: obj.key,
      bytes,
      sha256: hash.digest("hex"),
      ...fileMetadataFromS3(got),
    });
    try {
      await Promise.all([copy, upload.done()]);
    } catch (error) {
      meter.destroy();
      body.destroy();
      await upload.abort().catch(() => {});
      if (abortReason) return { kind: "skipped", reason: abortReason };
      if (commitTimedOut) {
        // 正文已经完整发出,目标没在时限内确认:核对它到底落没落下
        return (await landedOnTarget(target, targetKey, bytes))
          ? { kind: "copied", file: file() }
          : { kind: "skipped", reason: "time_budget" };
      }
      throw new StorageSyncError(`could not copy a Storage file: ${describeStorageError(error)}`, error);
    }
    return { kind: "copied", file: file() };
  } finally {
    for (const t of readTimers) clearTimeout(t);
    if (commitTimer) clearTimeout(commitTimer);
  }
}

/** 目标上有没有这个对象、大小是不是我们发出去的那么多(核对有时限,核对不了就当没有) */
async function landedOnTarget(target: { client: S3Client; bucket: string }, key: string, bytes: number): Promise<boolean> {
  try {
    const head = await target.client.send(new HeadObjectCommand({ Bucket: target.bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(STORAGE_RECONCILE_MS),
    });
    return head.ContentLength === bytes;
  } catch {
    return false;
  }
}

/**
 * 读取时 404,是不是"这个文件在复制途中被删了":只认明确的 NoSuchKey;其他 404(没有错误码、
 * 或错误码不是对象缺失)再用 HeadObject 复核一次,确认对象不在(而不是桶没了、端点错了)才算。
 */
async function vanishedAtSource(
  src: S3Client,
  obj: { bucket: string; key: string },
  error: unknown
): Promise<boolean> {
  const e = error as SdkError;
  const code = e?.Code ?? e?.name;
  if (code === "NoSuchKey") return true;
  if (e?.$metadata?.httpStatusCode !== 404 || code === "NoSuchBucket") return false;
  try {
    await src.send(new HeadObjectCommand({ Bucket: obj.bucket, Key: obj.key }), {
      abortSignal: AbortSignal.timeout(STORAGE_RECONCILE_MS),
    });
    return false; // 对象还在:那个 404 不是"被删了"
  } catch (headError) {
    const h = headError as SdkError;
    return (h?.name === "NotFound" || h?.Code === "NotFound") && h?.$metadata?.httpStatusCode === 404;
  }
}
