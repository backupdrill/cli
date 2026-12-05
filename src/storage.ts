import { createHash, randomUUID } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  S3Client,
  ListBucketsCommand,
  ListObjectsV2Command,
  GetObjectCommand,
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
  override?: string[]
): Promise<string[]> {
  if (override && override.length) return override;
  const res = await client.send(new ListBucketsCommand({}));
  return (res.Buckets ?? []).map((b) => b.Name!).filter(Boolean);
}

async function* listObjects(
  client: S3Client,
  bucket: string
): AsyncGenerator<{ key: string; size: number }> {
  let token: string | undefined;
  do {
    const res = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token })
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
  /**
   * 写请求计数回报(给托管服务按账号累计操作费):复制途中每 STORAGE_WRITE_REPORT_EVERY 次回报一次增量,
   * 结束时回报余数。含分片的每一片和 SDK 重试的每一次。
   */
  onWriteRequests?: (delta: number) => void;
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

function isMissingObject(error: unknown): boolean {
  const e = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchKey" || e?.Code === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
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

  // 1. 基准集合:开始复制之前先列完
  const listed: { bucket: string; key: string; size: number }[] = [];
  let buckets: string[];
  try {
    buckets = await resolveBuckets(src, cfg.buckets);
    for (const bucket of buckets) {
      for await (const obj of listObjects(src, bucket)) listed.push({ bucket, ...obj });
    }
  } catch (error) {
    throw new StorageSyncError(`could not list Storage files: ${(error as Error).message}`, error);
  }

  // 2. 写请求计数:只在这一段挂在目标客户端上,结束即摘掉
  let writeRequests = 0;
  let reported = 0;
  const report = (force: boolean) => {
    if (!opts.onWriteRequests) return;
    const delta = writeRequests - reported;
    if (delta > 0 && (force || delta >= STORAGE_WRITE_REPORT_EVERY)) {
      reported = writeRequests;
      opts.onWriteRequests(delta);
    }
  };
  const counterName = `backupdrill-storage-write-counter-${randomUUID()}`;
  target.client.middlewareStack.add(
    (next) => async (args) => {
      writeRequests += 1;
      report(false);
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
      const outcome = await copyOne(src, target, obj, targetKey, { deadline: opts.deadline, stallMs });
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

/** 复制一个文件。到点或停滞时中止读取和上传(分片上传被取消,单次上传中止不生成对象)。 */
async function copyOne(
  src: S3Client,
  target: { client: S3Client; bucket: string },
  obj: { bucket: string; key: string; size: number },
  targetKey: string,
  limits: { deadline?: Date; stallMs: number }
): Promise<CopyOutcome> {
  const controller = new AbortController();
  let abortReason: "time_budget" | "read_stalled" | null = null;
  const stop = (reason: "time_budget" | "read_stalled") => {
    if (abortReason) return;
    abortReason = reason;
    controller.abort();
  };
  let lastByteAt = Date.now();
  const timers: NodeJS.Timeout[] = [];
  if (limits.deadline) {
    timers.push(setTimeout(() => stop("time_budget"), Math.max(0, limits.deadline.getTime() - Date.now())));
  }
  const watchdog = setInterval(() => {
    if (Date.now() - lastByteAt > limits.stallMs) stop("read_stalled");
  }, Math.min(5000, Math.max(50, Math.floor(limits.stallMs / 4))));
  timers.push(watchdog);

  let upload: Upload | null = null;
  try {
    let got: GetObjectCommandOutput;
    try {
      got = await src.send(new GetObjectCommand({ Bucket: obj.bucket, Key: obj.key }), {
        abortSignal: controller.signal,
      });
    } catch (error) {
      if (abortReason) return { kind: "skipped", reason: abortReason };
      if (isMissingObject(error)) return { kind: "vanished" };
      throw new StorageSyncError(`could not read ${obj.bucket}/${obj.key}: ${(error as Error).message}`, error);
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
    try {
      await Promise.all([copy, upload.done()]);
    } catch (error) {
      meter.destroy();
      body.destroy();
      await upload.abort().catch(() => {});
      if (abortReason) return { kind: "skipped", reason: abortReason };
      throw new StorageSyncError(`could not copy ${obj.bucket}/${obj.key}: ${(error as Error).message}`, error);
    }
    return {
      kind: "copied",
      file: {
        bucket: obj.bucket,
        key: obj.key,
        bytes,
        sha256: hash.digest("hex"),
        ...fileMetadataFromS3(got),
      },
    };
  } finally {
    for (const t of timers) clearTimeout(t);
  }
}
