import { GetObjectCommand } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import { requireBucket, type BackupConfig } from "../config.js";
import { downloadToFile, targetClient } from "../snapshots.js";

/**
 * 读链上工件的最小接口(桶里的对象键都是完整键,带 `<prefix>/<project>/`)。CLI 用 s3ChainObjects;
 * 托管 worker 可以传自己的实现(例如先读还没发布的 staging 点)。对象不存在时抛 name 为 "NotFound" 的错误。
 */
export interface ChainObjects {
  /** 读对象全文(manifest、base.json、状态文件);超过 maxBytes 就报错,不整份读进内存 */
  readText(key: string, maxBytes: number, signal?: AbortSignal): Promise<string>;
  /** 下载到本地文件,返回落盘的字节数和 sha256 */
  download(key: string, dest: string, signal?: AbortSignal): Promise<{ bytes: number; sha256: string }>;
}

/** manifest、base.json、状态文件的大小上限:几千张表的 manifest 也只有几 MB */
export const MAX_TEXT_BYTES = 64 * 1024 * 1024;
/** 目录、摘要解压后的上限(gzip 炸弹):摘要一张表最多 262,144 个桶,几百张表也在这之内;V8 的字符串上限约 512 MB */
export const MAX_CATALOG_BYTES = 256 * 1024 * 1024;
export const MAX_DIGESTS_BYTES = 500 * 1024 * 1024;

function notFound(key: string, cause?: unknown): Error {
  return Object.assign(new Error(`${key} is not in the bucket`), { name: "NotFound", cause });
}

function isMissingObject(error: unknown): boolean {
  const e = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  // 桶本身不在(NoSuchBucket 也是 404)是配置错了,不能当成"这个文件没有"
  if (e?.name === "NoSuchBucket" || e?.Code === "NoSuchBucket") return false;
  return e?.name === "NoSuchKey" || e?.name === "NotFound" || e?.Code === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

/** S3 兼容桶(和 s3SnapshotStore 同一份配置、同一个下载实现) */
export function s3ChainObjects(config: BackupConfig): ChainObjects {
  const storage = requireBucket(config);
  const s3 = targetClient(config);
  return {
    async readText(key, maxBytes, signal) {
      let body: Readable;
      try {
        // 截止或取消时连同响应流一起停下(托管恢复有时限,卡住的请求不能一直占着任务)
        const res = await s3.send(new GetObjectCommand({ Bucket: storage.bucket, Key: key }), { abortSignal: signal });
        if (typeof res.ContentLength === "number" && res.ContentLength > maxBytes) {
          (res.Body as Readable | undefined)?.destroy();
          throw new Error(`${key} is larger than ${maxBytes} bytes`);
        }
        body = res.Body as Readable;
      } catch (error) {
        if (isMissingObject(error)) throw notFound(key, error);
        throw error;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      const stop = () => body.destroy(signal?.reason instanceof Error ? signal.reason : new Error("the read was cancelled"));
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      try {
        for await (const chunk of body) {
          bytes += (chunk as Buffer).length;
          if (bytes > maxBytes) {
            body.destroy();
            throw new Error(`${key} is larger than ${maxBytes} bytes`);
          }
          chunks.push(chunk as Buffer);
        }
      } finally {
        signal?.removeEventListener("abort", stop);
      }
      // 坏的 UTF-8 不悄悄换成替换字符:manifest 的 sha256 按原始字节算,解析的必须是同一份
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    },
    async download(key, dest, signal) {
      try {
        return await downloadToFile(s3, storage.bucket, key, dest, { signal });
      } catch (error) {
        if (isMissingObject(error)) throw notFound(key, error);
        throw error;
      }
    },
  };
}
