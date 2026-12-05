import { createHash, randomUUID } from "node:crypto";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  S3Client,
  ListBucketsCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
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

/**
 * signal 触发,或者过了 ms,就取消;用完调 clear()。自己拼而不用 AbortSignal.any:
 * engines 写的是 Node 20,20.3 之前没有它。SDK 被取消时一律抛 AbortError(describeStorageError 记成 "timed out")。
 */
function withTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const follow = () => controller.abort(signal?.reason);
  if (signal?.aborted) follow();
  else signal?.addEventListener("abort", follow, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`no response within ${Math.round(ms / 1000)}s`)), ms);
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", follow);
    },
  };
}

/** 发一个请求,signal 之外再加一个只管这一个请求的时限 */
async function sendWithin<T>(ms: number, signal: AbortSignal | undefined, run: (abortSignal: AbortSignal) => Promise<T>): Promise<T> {
  const limit = withTimeout(signal, ms);
  try {
    return await run(limit.signal);
  } finally {
    limit.clear();
  }
}

// 列举的每个请求最多等 requestMs(syncStorage 传读取停滞的时限):没设时间预算(CLI 默认)时,
// 卡住的列举也不能让备份一直挂着、数据库转储等不到 manifest
async function resolveBuckets(
  client: S3Client,
  override: string[] | undefined,
  requestMs: number,
  signal?: AbortSignal
): Promise<string[]> {
  if (override && override.length) return override;
  const res = await sendWithin(requestMs, signal, (abortSignal) =>
    client.send(new ListBucketsCommand({}), { abortSignal })
  );
  return (res.Buckets ?? []).map((b) => b.Name!).filter(Boolean);
}

async function* listObjects(
  client: S3Client,
  bucket: string,
  requestMs: number,
  signal?: AbortSignal
): AsyncGenerator<{ key: string; size: number }> {
  let token: string | undefined;
  do {
    const res = await sendWithin(requestMs, signal, (abortSignal) =>
      client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }), { abortSignal })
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
  const buckets = await resolveBuckets(client, cfg.buckets, STORAGE_STALL_MS);
  let fileCount = 0;
  let totalBytes = 0;
  for (const bucket of buckets) {
    for await (const obj of listObjects(client, bucket, STORAGE_STALL_MS)) {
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
  /** 读取停滞多久中止这个文件,也是列举时单个请求的时限;默认 STORAGE_STALL_MS */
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
  /**
   * 其中 onWriteRequests 没确认收下的数(回报失败,或最后一批 30 秒内没回来);没传 onWriteRequests 时为 0。
   * 调用方据此补记。最后一批超时的那次回调可能之后才落下,补记要能认出重复。
   */
  writeRequestsUnconfirmed: number;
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
  if (code === "SlowDown" || status === 429) return "rate limited";
  if (status === 503) return "storage service unavailable (HTTP 503)";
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

  // 1. 基准集合:开始复制之前先列完。设了 deadline 时列举也在预算之内:列不完就算这次 Storage 失败;
  //    不管设没设,每个列举请求 stallMs 内没回来也算失败
  const listed: { bucket: string; key: string; size: number }[] = [];
  let buckets: string[];
  const listing = new AbortController();
  const listTimer = opts.deadline
    ? setTimeout(() => listing.abort(), Math.max(0, opts.deadline.getTime() - Date.now()))
    : null;
  try {
    buckets = await resolveBuckets(src, cfg.buckets, stallMs, listing.signal);
    for (const bucket of buckets) {
      for await (const obj of listObjects(src, bucket, stallMs, listing.signal)) listed.push({ bucket, ...obj });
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
  // 已经确认落下的计数:回调成功之后才前进;失败的那一批留着,下一次回报连同新增一起再报
  let confirmed = 0;
  // 回报按顺序一个接一个落(回调可以是异步的,比如写进数据库)。回报失败只记警告:
  // 计数是操作费的护栏,不该让这次备份失败
  let reporting: Promise<void> = Promise.resolve();
  const report = (force: boolean) => {
    const onWrite = opts.onWriteRequests;
    if (!onWrite) return;
    reporting = reporting.then(async () => {
      const delta = writeRequests - confirmed;
      if (delta <= 0 || (!force && delta < STORAGE_WRITE_REPORT_EVERY)) return;
      try {
        await onWrite(delta);
        confirmed += delta;
      } catch (error) {
        log.warn(`Storage write count not recorded yet: ${(error as Error).message}`);
      }
    });
  };
  const counterName = `backupdrill-storage-write-counter-${randomUUID()}`;
  // 只数这次复制往目标桶 <base>/storage/ 下写的请求:同一个客户端上别的读写(或并发的另一次复制,
  // 哪怕前缀相同、桶不同)不算进来
  const storagePrefix = `${target.base}/storage/`;
  target.client.middlewareStack.add(
    (next, context) => async (args) => {
      const input = args.input as { Bucket?: unknown; Key?: unknown };
      if (
        WRITE_COMMANDS.has(String(context.commandName)) &&
        input?.Bucket === target.bucket &&
        typeof input?.Key === "string" &&
        input.Key.startsWith(storagePrefix)
      ) {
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
    // 最后一批最多等 30 秒:回调卡住不能挡住 manifest 落桶
    await Promise.race([reporting, new Promise((res) => setTimeout(res, 30_000).unref())]);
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
  return {
    fileCount: files.length,
    totalBytes,
    files,
    buckets,
    vanished,
    partial,
    writeRequests,
    writeRequestsUnconfirmed: opts.onWriteRequests ? writeRequests - confirmed : 0,
  };
}

type CopyOutcome =
  | { kind: "copied"; file: StorageFile }
  | { kind: "vanished" }
  | { kind: "skipped"; reason: "time_budget" | "read_stalled" };

/** 源读完、到了截止还没等到目标确认时,再多等多久;之后中止并记"没复制" */
export const STORAGE_COMMIT_GRACE_MS = 60_000;
/** 没设 deadline 时(CLI 默认),源读完后最多等目标确认多久 */
export const STORAGE_CONFIRM_TIMEOUT_MS = 15 * 60_000;
/** 发往目标的单个写请求(一片或一次 PutObject)最多等多久;超时算写目标出错 */
export const STORAGE_WRITE_REQUEST_MS = 15 * 60_000;

/**
 * 复制一个文件。目标写请求都带同一个取消信号(不用 lib-storage:它的中止不会传到已经发出的请求上)。
 *  - 源还在读的时候到点或停滞:取消读取和写入。正文没发完,S3 / R2 不会存下这个对象;
 *    分片上传会被 AbortMultipartUpload 撤掉(没撤成的未完成分片由桶的生命周期清理)。
 *  - 分片上传时,一片在发往目标、读取停下来等它(背压)的那段时间不算读取停滞;停滞计时只在等源的字节时走。
 *    目标的每个写请求另有 STORAGE_WRITE_REQUEST_MS 的时限,超时算写目标出错。
 *  - 源已经读完、在等目标确认:慢的目标不算"读取停滞";设了截止就等到截止 + commitGraceMs,没设就等
 *    STORAGE_CONFIRM_TIMEOUT_MS,还没确认就取消并记"没复制"。只有目标确认了才算复制成功 —— 不靠事后
 *    按大小猜。(极少数情况下目标其实已经存下、只是确认没回来,这个对象会作为清单之外的多余文件留在
 *    快照目录里;manifest 不会说它在。)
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
  let confirmTimedOut = false;
  const stop = (reason: "time_budget" | "read_stalled") => {
    if (abortReason || sourceDone) return;
    abortReason = reason;
    controller.abort();
  };
  let lastByteAt = Date.now();
  // 正在发往目标的写请求数:大于 0 时读取是在等目标(背压),不是源停滞
  let writesInFlight = 0;
  const destination = {
    begin: () => {
      writesInFlight += 1;
    },
    end: () => {
      writesInFlight -= 1;
      // 目标请求结束后读取才接着走:停滞从这时重新计
      lastByteAt = Date.now();
    },
  };
  const readTimers: NodeJS.Timeout[] = [];
  let confirmTimer: NodeJS.Timeout | null = null;
  if (limits.deadline) {
    readTimers.push(setTimeout(() => stop("time_budget"), Math.max(0, limits.deadline.getTime() - Date.now())));
  }
  readTimers.push(
    setInterval(() => {
      if (writesInFlight === 0 && Date.now() - lastByteAt > limits.stallMs) stop("read_stalled");
    }, Math.min(5000, Math.max(50, Math.floor(limits.stallMs / 4))))
  );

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
    const size = got.ContentLength ?? obj.size;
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
        const wait = limits.deadline
          ? Math.max(0, limits.deadline.getTime() - Date.now()) + limits.commitGraceMs
          : STORAGE_CONFIRM_TIMEOUT_MS;
        confirmTimer = setTimeout(() => {
          confirmTimedOut = true;
          controller.abort();
        }, wait);
        cb();
      },
    });
    // pipeline(而非裸 pipe)才会传播源流错误;两侧任一失败都终止另一侧
    const copy = pipeline(body, meter);
    try {
      await Promise.all([
        copy,
        putWithCancel(target.client, target.bucket, targetKey, meter, size, controller.signal, destination),
      ]);
    } catch (error) {
      meter.destroy();
      body.destroy();
      if (!controller.signal.aborted) controller.abort();
      if (abortReason) return { kind: "skipped", reason: abortReason };
      if (confirmTimedOut) return { kind: "skipped", reason: "time_budget" };
      throw new StorageSyncError(`could not copy a Storage file: ${describeStorageError(error)}`, error);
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
    for (const t of readTimers) clearTimeout(t);
    if (confirmTimer) clearTimeout(confirmTimer);
  }
}

/**
 * 把一个流写到目标,每个请求都带 signal。和之前用的 lib-storage 走一样的线路:按分片大小缓冲,
 * 只有一片就一次 PutObject,多片就分片上传;请求正文都是 Buffer(不发 aws-chunked 流式正文,
 * 一些 S3 兼容存储不认)。失败或取消时撤掉分片上传(撤销请求另给 15 秒,不受已触发的 signal 影响)。
 */
async function putWithCancel(
  client: S3Client,
  bucket: string,
  key: string,
  body: Readable,
  size: number,
  signal: AbortSignal,
  destination: { begin: () => void; end: () => void }
): Promise<void> {
  // 每个写请求:带上整体的取消信号和自己的时限,并让调用方知道"现在在等目标"
  const write = async <T>(run: (abortSignal: AbortSignal) => Promise<T>): Promise<T> => {
    destination.begin();
    try {
      return await sendWithin(STORAGE_WRITE_REQUEST_MS, signal, run);
    } finally {
      destination.end();
    }
  };
  const parts = chunksOf(body, partSizeFor(size))[Symbol.asyncIterator]();
  const first = await parts.next();
  const second = first.done ? first : await parts.next();
  if (second.done) {
    await write((abortSignal) =>
      client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: first.done ? Buffer.alloc(0) : first.value }),
        { abortSignal }
      )
    );
    return;
  }
  const created = await write((abortSignal) =>
    client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key }), { abortSignal })
  );
  const uploadId = created.UploadId!;
  try {
    const done: { ETag?: string; PartNumber: number }[] = [];
    const upload = async (chunk: Buffer) => {
      const partNumber = done.length + 1;
      const res = await write((abortSignal) =>
        client.send(
          new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: chunk }),
          { abortSignal }
        )
      );
      done.push({ ETag: res.ETag, PartNumber: partNumber });
    };
    await upload(first.value as Buffer);
    await upload(second.value as Buffer);
    for (let next = await parts.next(); !next.done; next = await parts.next()) await upload(next.value);
    await write((abortSignal) =>
      client.send(
        new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: done } }),
        { abortSignal }
      )
    );
  } catch (error) {
    await client
      .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }), {
        abortSignal: AbortSignal.timeout(15_000),
      })
      .catch(() => {});
    throw error;
  }
}

/** 把流切成固定大小的块(最后一块可以小一些) */
async function* chunksOf(stream: Readable, size: number): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  for await (const chunk of stream) {
    let buf = chunk as Buffer;
    while (buf.length) {
      const take = Math.min(size - pendingBytes, buf.length);
      pending.push(buf.subarray(0, take));
      pendingBytes += take;
      buf = buf.subarray(take);
      if (pendingBytes === size) {
        yield Buffer.concat(pending);
        pending = [];
        pendingBytes = 0;
      }
    }
  }
  if (pendingBytes) yield Buffer.concat(pending);
}

/** 复核请求(HeadObject / HeadBucket)的时限 */
const STORAGE_RECHECK_MS = 15_000;

/**
 * 读取时 404,是不是"这个文件在复制途中被删了":明确的 NoSuchKey 才直接算;其他 404 再用 HeadObject
 * 复核,对象不在、而且桶还能访问(HeadBucket 成功),才算被删;桶没了、端点错了都是失败。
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
      abortSignal: AbortSignal.timeout(STORAGE_RECHECK_MS),
    });
    return false; // 对象还在:那个 404 不是"被删了"
  } catch (headError) {
    const h = headError as SdkError;
    if (!((h?.name === "NotFound" || h?.Code === "NotFound") && h?.$metadata?.httpStatusCode === 404)) return false;
  }
  try {
    await src.send(new HeadBucketCommand({ Bucket: obj.bucket }), { abortSignal: AbortSignal.timeout(STORAGE_RECHECK_MS) });
    return true;
  } catch {
    return false;
  }
}
