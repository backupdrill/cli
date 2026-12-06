// Storage 复制(2.12.0):基准集合、源文件被删跳过、键过长、读取停滞、时间预算、写请求计数、整体失败。
// 两个内存假桶:一个当 Supabase Storage 源,一个当备份目标。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { startFakeS3 } from "./fake-s3.js";
import { syncStorage, describeStorageError, StorageSyncError, STORAGE_KEY_MAX_BYTES } from "../dist/storage.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");

async function withBuckets(fn) {
  const source = await startFakeS3({ bucket: "avatars" });
  const target = await startFakeS3({ bucket: "backups" });
  try {
    await fn({
      source,
      target,
      cfg: {
        endpoint: source.endpoint,
        region: "us-east-1",
        accessKeyId: "test",
        secretAccessKey: "test",
        buckets: ["avatars"],
      },
      dest: { client: target.s3, bucket: "backups", base: "proj/2026-12-05T00-00-00-000Z" },
    });
  } finally {
    await source.close();
    await target.close();
  }
}

test("all files copied: manifest entries carry size and sha256, nothing partial", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("alpha"));
    source.objects.set("dir/b.txt", Buffer.from("bravo!"));
    const r = await syncStorage(cfg, dest);
    assert.equal(r.fileCount, 2);
    assert.equal(r.totalBytes, 11);
    assert.equal(r.partial, null);
    assert.deepEqual(r.vanished, []);
    assert.equal(r.files.find((f) => f.key === "a.txt").sha256, sha(Buffer.from("alpha")));
    assert.deepEqual(target.objects.get(`${dest.base}/storage/avatars/dir/b.txt`), Buffer.from("bravo!"));
  });
});

test("a file deleted in the project while we copy is skipped and recorded, not counted as missing", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("keep.txt", Buffer.from("k"));
    source.objects.set("gone.txt", Buffer.from("g"));
    source.fail((req) =>
      req.method === "GET" && req.key === "gone.txt" ? { status: 404, code: "NoSuchKey" } : null
    );
    const r = await syncStorage(cfg, dest);
    assert.deepEqual(r.vanished, [{ bucket: "avatars", key: "gone.txt" }]);
    assert.deepEqual(r.files.map((f) => f.key), ["keep.txt"]);
    assert.equal(r.partial, null, "a vanished file does not make the copy partial");
  });
});

test("a key that would exceed the target's 1,024-byte limit is not copied and marks the copy partial", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    const long = "x".repeat(STORAGE_KEY_MAX_BYTES);
    source.objects.set("short.txt", Buffer.from("s"));
    source.objects.set(long, Buffer.from("l"));
    const r = await syncStorage(cfg, dest);
    assert.deepEqual(r.files.map((f) => f.key), ["short.txt"]);
    assert.deepEqual(r.partial, { copied: 1, total: 2, notCopied: [{ reason: "key_too_long", count: 1 }] });
    assert.ok(![...target.objects.keys()].some((k) => k.endsWith(long)));
  });
});

test("a read that stalls is abandoned after the stall limit; the rest still copies", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    source.objects.set("stuck.bin", Buffer.from("never arrives"));
    source.objects.set("z.txt", Buffer.from("z"));
    source.fail((req) => (req.method === "GET" && req.key === "stuck.bin" ? "hang" : null));
    const started = Date.now();
    const r = await syncStorage(cfg, dest, { stallMs: 300 });
    assert.ok(Date.now() - started < 10_000, "must not wait for the stuck read");
    assert.deepEqual(r.files.map((f) => f.key).sort(), ["a.txt", "z.txt"]);
    assert.deepEqual(r.partial, { copied: 2, total: 3, notCopied: [{ reason: "read_stalled", count: 1 }] });
  });
});

test("past the deadline nothing more starts; every remaining file is recorded as out of time", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    // a.txt 卡住直到截止被中止;b.txt 在截止之后才轮到,不再开始
    source.objects.set("a.txt", Buffer.from("a"));
    source.objects.set("b.txt", Buffer.from("b"));
    source.fail((req) => (req.method === "GET" && req.key === "a.txt" ? "hang" : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 300), stallMs: 60_000 });
    assert.equal(r.fileCount, 0);
    assert.deepEqual(r.partial, { copied: 0, total: 2, notCopied: [{ reason: "time_budget", count: 2 }] });
    assert.equal(target.objects.size, 0);
  });
});

test("a deadline that has already passed means Storage could not even be listed: the step fails", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    await assert.rejects(
      () => syncStorage(cfg, dest, { deadline: new Date(Date.now() - 1) }),
      (e) => e instanceof StorageSyncError && /before the time ran out/.test(e.message)
    );
  });
});

test("an in-flight copy is stopped at the deadline and leaves no object behind", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("slow.bin", Buffer.from("x"));
    source.fail((req) => (req.method === "GET" && req.key === "slow.bin" ? "hang" : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 300), stallMs: 60_000 });
    assert.deepEqual(r.partial, { copied: 0, total: 1, notCopied: [{ reason: "time_budget", count: 1 }] });
    assert.equal(target.objects.size, 0);
  });
});

test("write requests to the target are counted and reported", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    for (let i = 0; i < 5; i++) source.objects.set(`f${i}.txt`, Buffer.from(String(i)));
    const deltas = [];
    const r = await syncStorage(cfg, dest, { onWriteRequests: (d) => deltas.push(d) });
    const puts = target.requests.filter((q) => q.method === "PUT").length;
    assert.equal(r.writeRequests, puts);
    assert.equal(deltas.reduce((a, b) => a + b, 0), puts);
    // 计数器只在复制期间挂在客户端上
    const before = target.requests.length;
    await target.s3.send(new (await import("@aws-sdk/client-s3")).PutObjectCommand({ Bucket: "backups", Key: "x", Body: "y" }));
    assert.equal(target.requests.length, before + 1);
    assert.equal(deltas.reduce((a, b) => a + b, 0), puts, "requests after the copy are not counted");
  });
});

test("listing fails (credentials rejected): the whole Storage step fails with StorageSyncError", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    source.fail((req) => (req.query["list-type"] === "2" ? { status: 403, code: "AccessDenied" } : null));
    await assert.rejects(
      () => syncStorage(cfg, dest),
      (e) => e instanceof StorageSyncError && e.message === "could not list Storage files: access denied"
    );
  });
});

test("the target refuses a write: the Storage step fails with StorageSyncError", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    target.fail((req) => (req.method === "PUT" ? { status: 403, code: "AccessDenied" } : null));
    await assert.rejects(
      () => syncStorage(cfg, dest),
      (e) => e instanceof StorageSyncError && e.message === "could not copy a Storage file: access denied"
    );
  });
});

test("once the source is fully read, a slow target is waited for: the file is copied, not cut off at the deadline", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("done.txt", Buffer.from("all bytes read"));
    target.fail((req) => (req.method === "PUT" ? { delayMs: 500 } : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 150), stallMs: 100 });
    assert.equal(r.partial, null);
    assert.deepEqual(r.files.map((f) => f.key), ["done.txt"]);
    assert.deepEqual(target.objects.get(`${dest.base}/storage/avatars/done.txt`), Buffer.from("all bytes read"));
  });
});

test("listing that cannot finish before the deadline fails the Storage step", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    source.fail((req) => (req.query["list-type"] === "2" ? "hang" : null));
    await assert.rejects(
      () => syncStorage(cfg, dest, { deadline: new Date(Date.now() + 200) }),
      (e) => e instanceof StorageSyncError && /before the time ran out/.test(e.message)
    );
  });
});

test("a bucket that disappears mid-copy is a failure, not a 'deleted file'; reasons carry no provider text", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    source.fail((req) => (req.method === "GET" && req.key === "a.txt" ? { status: 404, code: "NoSuchBucket" } : null));
    await assert.rejects(
      () => syncStorage(cfg, dest),
      (e) => e instanceof StorageSyncError && e.message === "could not read a Storage file: bucket not found"
    );
  });
});

test("a target that never confirms is given up on after the grace period, without overrunning the job", async () => {
  await withBuckets(async ({ source, cfg, dest, target }) => {
    source.objects.set("never.txt", Buffer.from("read in full"));
    target.fail((req) => (req.method === "PUT" ? "hang" : null));
    const started = Date.now();
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 100), commitGraceMs: 100 });
    assert.ok(Date.now() - started < 5_000, "must not wait past deadline + grace + the reconcile check");
    assert.deepEqual(r.partial, { copied: 0, total: 1, notCopied: [{ reason: "time_budget", count: 1 }] });
  });
});

test("a write the target never confirmed is not counted as copied, even if the target happened to store it", async () => {
  await withBuckets(async ({ source, cfg, dest, target }) => {
    source.objects.set("landed.txt", Buffer.from("stored, reply lost"));
    target.fail((req) => (req.method === "PUT" ? { storeThenHang: true } : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 100), commitGraceMs: 100 });
    // manifest 只记确认过的;目标上那个对象是清单之外的多余文件
    assert.deepEqual(r.partial, { copied: 0, total: 1, notCopied: [{ reason: "time_budget", count: 1 }] });
    assert.equal(r.files.length, 0);
  });
});

test("a source that stops mid-body is cut off at the deadline and nothing lands on the target", async () => {
  await withBuckets(async ({ source, cfg, dest, target }) => {
    source.objects.set("half.bin", Buffer.alloc(64 * 1024, 7));
    source.fail((req) => (req.method === "GET" && req.key === "half.bin" ? { partialThenHang: 1024 } : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 300), stallMs: 60_000 });
    assert.deepEqual(r.partial, { copied: 0, total: 1, notCopied: [{ reason: "time_budget", count: 1 }] });
    // 写请求真的被取消了:过一会儿也不会有对象落下
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(target.objects.size, 0);
  });
});

test("a 404 without a 'no such key' code is only a deleted file if the object is really gone", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("still-here.txt", Buffer.from("x"));
    source.fail((req) => (req.method === "GET" && req.key === "still-here.txt" ? { status: 404, code: "Misrouted" } : null));
    await assert.rejects(() => syncStorage(cfg, dest), (e) => e instanceof StorageSyncError);
  });
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("keep.txt", Buffer.from("k"));
    source.objects.set("gone.txt", Buffer.from("g"));
    source.fail((req) => {
      if (req.method === "GET" && req.key === "gone.txt") {
        source.objects.delete("gone.txt");
        return { status: 404, code: "Misrouted" };
      }
      return null;
    });
    const r = await syncStorage(cfg, dest);
    assert.deepEqual(r.vanished, [{ bucket: "avatars", key: "gone.txt" }]);
  });
});

test("asynchronous write-count reports are all settled before the copy returns", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    for (let i = 0; i < 3; i++) source.objects.set(`f${i}.txt`, Buffer.from(String(i)));
    const recorded = [];
    const r = await syncStorage(cfg, dest, {
      onWriteRequests: (d) => new Promise((res) => setTimeout(() => { recorded.push(d); res(); }, 50)),
    });
    assert.equal(r.writeRequests, 3, "one PutObject per small file");
    assert.equal(recorded.reduce((a, b) => a + b, 0), 3);
    assert.equal(r.writeRequestsUnconfirmed, 0);
  });
});

test("a write-count report that fails is carried into the next report, so nothing is lost", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    for (let i = 0; i < 3; i++) source.objects.set(`f${i}.txt`, Buffer.from(String(i)));
    const recorded = [];
    let failures = 0;
    const r = await syncStorage(cfg, dest, {
      onWriteRequests: async (d) => {
        if (failures === 0) {
          failures += 1;
          throw new Error("database busy");
        }
        recorded.push(d);
      },
    });
    // 3 个文件 → 3 次写,只有结束时那一次回报,它失败了:没报上的 3 次交给调用方补记
    assert.equal(r.writeRequests, 3);
    assert.deepEqual(recorded, []);
    assert.equal(r.writeRequestsUnconfirmed, 3);
  });
});

test("without a report callback nothing is left unconfirmed", async () => {
  await withBuckets(async ({ source, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    const r = await syncStorage(cfg, dest);
    assert.equal(r.writeRequests, 1);
    assert.equal(r.writeRequestsUnconfirmed, 0);
  });
});

test("two copies sharing one target client each count only their own writes, even with the same prefix", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    for (let i = 0; i < 3; i++) source.objects.set(`f${i}.txt`, Buffer.from(String(i)));
    // 第一份复制的第一个文件晚一点确认,保证第二份的写请求发出时它的计数器还挂着
    target.fail((req) => (req.method === "PUT" && req.bucket === "backups" && req.key.endsWith("/f0.txt") ? { delayMs: 300 } : null));
    const first = syncStorage(cfg, dest);
    await new Promise((res) => setTimeout(res, 100));
    // 第二份写往另一个桶(假桶里不存在,写一次就失败),前缀相同
    const second = syncStorage(cfg, { ...dest, bucket: "other" });
    const [a, b] = await Promise.allSettled([first, second]);
    assert.equal(b.status, "rejected");
    assert.ok(target.requests.some((q) => q.method === "PUT" && q.bucket === "other"), "the second copy did write");
    assert.equal(a.status, "fulfilled");
    assert.equal(a.value.writeRequests, target.requests.filter((q) => q.method === "PUT" && q.bucket === "backups").length);
    assert.equal(a.value.writeRequests, 3);
  });
});

test("a listing request that gets no answer fails the Storage step even without a deadline", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("a.txt", Buffer.from("a"));
    source.fail((req) => (req.method === "GET" && !req.key ? "hang" : null));
    const started = Date.now();
    await assert.rejects(
      () => syncStorage(cfg, dest, { stallMs: 300 }),
      (e) => e instanceof StorageSyncError && /could not list Storage files: timed out/.test(e.message)
    );
    assert.ok(Date.now() - started < 5000);
    assert.equal(target.objects.size, 0);
  });
});

test("a slow target during a multipart upload is not mistaken for a stalled read", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    const big = Buffer.alloc(12 * 1024 * 1024, 7);
    source.objects.set("big.bin", big);
    // 第 1 片的确认比读取停滞的时限慢得多:这段时间读取在等目标(背压),不算源停滞
    target.fail((req) => (req.method === "PUT" && req.query.partNumber === "1" ? { delayMs: 1200 } : null));
    const r = await syncStorage(cfg, dest, { stallMs: 300 });
    assert.equal(r.partial, null);
    assert.equal(r.files[0].sha256, sha(big));
    assert.deepEqual(target.objects.get(`${dest.base}/storage/avatars/big.bin`), big);
  });
});

test("503 is reported as the service being unavailable; only SlowDown and 429 count as rate limiting", () => {
  assert.equal(describeStorageError({ $metadata: { httpStatusCode: 503 } }), "storage service unavailable (HTTP 503)");
  assert.equal(describeStorageError({ name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } }), "storage service unavailable (HTTP 503)");
  assert.equal(describeStorageError({ name: "SlowDown", $metadata: { httpStatusCode: 503 } }), "rate limited");
  assert.equal(describeStorageError({ $metadata: { httpStatusCode: 429 } }), "rate limited");
});

test("a file larger than one part goes up as a multipart upload and arrives intact", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    const big = Buffer.alloc(12 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4096) big[i] = i % 251;
    source.objects.set("big.bin", big);
    const r = await syncStorage(cfg, dest);
    assert.equal(r.partial, null);
    assert.equal(r.files[0].sha256, sha(big));
    assert.deepEqual(target.objects.get(`${dest.base}/storage/avatars/big.bin`), big);
    assert.equal(target.uploads.size, 0);
  });
});

test("cancelling during a multipart upload aborts it: no object and no upload left open", async () => {
  await withBuckets(async ({ source, target, cfg, dest }) => {
    source.objects.set("big.bin", Buffer.alloc(12 * 1024 * 1024, 3));
    // 第 2 片卡住,截止时还没传完
    target.fail((req) => (req.method === "PUT" && req.query.partNumber === "2" ? "hang" : null));
    const r = await syncStorage(cfg, dest, { deadline: new Date(Date.now() + 500), commitGraceMs: 100, stallMs: 60_000 });
    assert.deepEqual(r.partial, { copied: 0, total: 1, notCopied: [{ reason: "time_budget", count: 1 }] });
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(target.objects.size, 0);
    assert.equal(target.uploads.size, 0, "the multipart upload was aborted");
  });
});
