// 2.12.0:manifest 的部分复制 / 被删 / Storage 失败字段,下载到本地的快照(--from-dir)的索引、核对与读取。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "../dist/manifest.js";
import { DOWNLOAD_INDEX_FILE, parseDownloadIndex, prepareDownloadedSnapshot } from "../dist/dir-store.js";
import { runRestore, NO_SOURCE_DATABASE } from "../dist/restore.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");

const dbOnly = {
  schemaVersion: 2,
  tool: "backupdrill-cli",
  toolVersion: "2.12.0",
  createdAt: "2026-12-05T00:00:00.000Z",
  projectName: "demo",
  database: { serverVersion: "17.6", pgDumpVersion: "17.10", schemas: ["public"], tableCount: 1, estimatedRowTotal: 1, tables: [{ schema: "public", name: "seed", estimatedRows: 1 }] },
  dump: { key: "a/acct/p/proj/snap/dump.pgcustom", format: "custom", bytes: 4, sha256: sha(Buffer.from("DUMP")) },
  storage: null,
};

// ── manifest ────────────────────────────────────────────────────────────────────
test("manifest: partial copy, vanished files and a Storage failure parse when consistent", () => {
  const file = { bucket: "avatars", key: "a.png", bytes: 1, sha256: "x" };
  const partial = parseManifest(JSON.stringify({
    ...dbOnly,
    storage: {
      fileCount: 1, totalBytes: 1, files: [file],
      vanished: [{ bucket: "avatars", key: "gone.png" }],
      partial: { copied: 1, total: 3, notCopied: [{ reason: "time_budget", count: 1 }, { reason: "read_stalled", count: 1 }] },
    },
  }));
  assert.equal(partial.storage.partial.total, 3);
  const failed = parseManifest(JSON.stringify({ ...dbOnly, storageFailure: { reason: "could not list Storage files: AccessDenied" } }));
  assert.match(failed.storageFailure.reason, /AccessDenied/);
});

test("manifest: inconsistent partial counts, unknown reasons and failure-with-files are rejected", () => {
  const file = { bucket: "avatars", key: "a.png", bytes: 1, sha256: "x" };
  const storage = (partial) => ({ ...dbOnly, storage: { fileCount: 1, totalBytes: 1, files: [file], partial } });
  assert.throws(() => parseManifest(JSON.stringify(storage({ copied: 2, total: 3, notCopied: [{ reason: "time_budget", count: 1 }] }))), /partial/);
  assert.throws(() => parseManifest(JSON.stringify(storage({ copied: 1, total: 2, notCopied: [{ reason: "bored", count: 1 }] }))), /notCopied/);
  assert.throws(() => parseManifest(JSON.stringify(storage({ copied: 1, total: 2, notCopied: [] }))), /notCopied/);
  // total 必须等于 copied + 各原因的个数;个数要是整数
  assert.throws(() => parseManifest(JSON.stringify(storage({ copied: 1, total: 5, notCopied: [{ reason: "time_budget", count: 1 }] }))), /total does not match/);
  assert.throws(() => parseManifest(JSON.stringify(storage({ copied: 1, total: 2.5, notCopied: [{ reason: "time_budget", count: 1.5 }] }))), /partial/);
  assert.throws(
    () => parseManifest(JSON.stringify({ ...storage(undefined), storageFailure: { reason: "x" } })),
    /storageFailure/
  );
});

// ── 下载目录 ──────────────────────────────────────────────────────────────────────
async function makeDownload(manifest, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "bd-download-"));
  await mkdir(join(dir, "files"));
  const entries = [];
  let n = 0;
  const add = async (key, body) => {
    n += 1;
    const path = `files/${String(n).padStart(6, "0")}`;
    await writeFile(join(dir, path), body);
    entries.push({ path, key, bytes: body.length, sha256: sha(body) });
  };
  await add("snap/manifest.json", Buffer.from(JSON.stringify(manifest)));
  await add("snap/dump.pgcustom", Buffer.from("DUMP"));
  for (const [key, body] of Object.entries(extra)) await add(key, body);
  await writeFile(
    join(dir, DOWNLOAD_INDEX_FILE),
    JSON.stringify({ format: "backupdrill-download", version: 1, snapshot: "snap", files: entries })
  );
  return { dir, entries };
}

test("index: unsafe local paths, unsafe keys, duplicates and newer versions are rejected", () => {
  const ok = { format: "backupdrill-download", version: 1, snapshot: "snap", files: [] };
  assert.equal(parseDownloadIndex(JSON.stringify(ok)).snapshot, "snap");
  const withFile = (f) => JSON.stringify({ ...ok, files: [f] });
  assert.throws(() => parseDownloadIndex(withFile({ path: "../etc/passwd", key: "snap/x", bytes: 1 })), /path/);
  assert.throws(() => parseDownloadIndex(withFile({ path: "files/1", key: "snap/../x", bytes: 1 })), /key/);
  assert.throws(() => parseDownloadIndex(withFile({ path: "files/1", key: "/abs", bytes: 1 })), /key/);
  assert.throws(
    () => parseDownloadIndex(JSON.stringify({ ...ok, files: [{ path: "files/1", key: "a", bytes: 1 }, { path: "files/2", key: "a", bytes: 1 }] })),
    /duplicate/
  );
  assert.throws(() => parseDownloadIndex(JSON.stringify({ ...ok, version: 2 })), /Upgrade the CLI/);
  assert.throws(() => parseDownloadIndex(JSON.stringify({ ...ok, snapshot: "a/b" })), /snapshot/);
});

test("prepare: a complete download passes; a changed or missing file stops the restore before it starts", async () => {
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: 3, files: [{ bucket: "avatars", key: "x/y.png", bytes: 3, sha256: sha(Buffer.from("PNG")) }] },
  };
  const { dir, entries } = await makeDownload(manifest, { "snap/storage/avatars/x/y.png": Buffer.from("PNG") });
  try {
    const ok = await prepareDownloadedSnapshot(dir);
    assert.equal(ok.snapshot, "snap");
    assert.equal(ok.files, 2);
    await ok.cleanup();
    assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith(".")), [], "nothing is staged inside the download folder");

    const storageFile = entries.find((e) => e.key.startsWith("snap/storage/"));
    await writeFile(join(dir, storageFile.path), "PNH");
    await assert.rejects(() => prepareDownloadedSnapshot(dir), /does not match the backup's checksum.*run the download script again/s);

    await rm(join(dir, storageFile.path));
    await assert.rejects(() => prepareDownloadedSnapshot(dir), /missing snap\/storage\/avatars\/x\/y\.png/);
    assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith(".")), [], "a failed check leaves nothing behind in the download folder");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prepare: a file replaced after the check does not reach the restore (it reads the pinned copy)", async () => {
  const body = Buffer.from("original");
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: body.length, files: [{ bucket: "docs", key: "f.txt", bytes: body.length, sha256: sha(body) }] },
  };
  const { dir, entries } = await makeDownload(manifest, { "snap/storage/docs/f.txt": body });
  try {
    const prepared = await prepareDownloadedSnapshot(dir);
    // 下载脚本再跑一次:先写临时文件、再改名换掉原文件
    const entry = entries.find((e) => e.key === "snap/storage/docs/f.txt");
    await writeFile(join(dir, "tmp-replacement"), "tampered");
    await rename(join(dir, "tmp-replacement"), join(dir, entry.path));
    // 或者被就地改写(同一个文件)
    await writeFile(join(dir, entries.find((e) => e.key === "snap/manifest.json").path), "{}");
    const reader = await prepared.store.openSnapshot();
    let text = "";
    for await (const c of await reader.storageSource(prepared.manifest).open("docs", "f.txt")) text += c;
    assert.equal(text, "original");
    assert.equal(JSON.parse(await reader.readManifest()).projectName, "demo", "the checked manifest text is reused");
    await prepared.cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prepare: symlinks in place of a downloaded file or of the files folder are refused", async () => {
  const { dir, entries } = await makeDownload(dbOnly);
  try {
    const dump = entries.find((e) => e.key === "snap/dump.pgcustom");
    await rm(join(dir, dump.path));
    await symlink("/etc/hosts", join(dir, dump.path));
    await assert.rejects(() => prepareDownloadedSnapshot(dir), /not a regular file/);

    const outside = await mkdtemp(join(tmpdir(), "bd-outside-"));
    await rename(join(dir, "files"), join(outside, "files"));
    await symlink(join(outside, "files"), join(dir, "files"));
    await assert.rejects(() => prepareDownloadedSnapshot(dir), /not a real folder/);
    await rm(outside, { recursive: true, force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reader: manifest, dump and ranged Storage reads come from the numbered files", async () => {
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: 10, files: [{ bucket: "avatars", key: "big.bin", bytes: 10, sha256: sha(Buffer.from("0123456789")) }] },
  };
  const { dir } = await makeDownload(manifest, { "snap/storage/avatars/big.bin": Buffer.from("0123456789") });
  const out = await mkdtemp(join(tmpdir(), "bd-out-"));
  try {
    const prepared = await prepareDownloadedSnapshot(dir);
    const reader = await prepared.store.openSnapshot();
    assert.equal(reader.name, "snap");
    const parsed = parseManifest(await reader.readManifest());
    const got = await reader.downloadDump(parsed, join(out, "dump"));
    assert.deepEqual(got, { bytes: 4, sha256: sha(Buffer.from("DUMP")) });
    const source = reader.storageSource(parsed);
    let text = "";
    for await (const c of await source.open("avatars", "big.bin", { start: 2, end: 5 })) text += c;
    assert.equal(text, "2345");
    await assert.rejects(() => prepared.store.openSnapshot("other"), /holds snapshot snap/);
    await prepared.cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
});

test("restore --from-dir without a database target writes the Storage files to a local folder", async () => {
  const body = Buffer.from("hello storage");
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: body.length, files: [{ bucket: "docs", key: "a/b.txt", bytes: body.length, sha256: sha(body) }] },
  };
  const { dir } = await makeDownload(manifest, { "snap/storage/docs/a/b.txt": body });
  const out = join(await mkdtemp(join(tmpdir(), "bd-restore-")), "files");
  try {
    const prepared = await prepareDownloadedSnapshot(dir);
    const result = await runRestore(
      { databaseUrl: NO_SOURCE_DATABASE, projectName: "demo", schemas: ["public"] },
      { store: prepared.store, storageDir: out }
    );
    await prepared.cleanup();
    assert.equal(result.snapshot, "snap");
    assert.equal(result.storageFilesWritten, 1);
    assert.deepEqual(await readFile(join(out, "docs", "a", "b.txt")), body);
    assert.deepEqual(await readdir(join(out, "docs")), ["a"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CLI restores --from-dir on a machine with no bucket, keys or config file", async () => {
  const body = Buffer.from("from a clean machine");
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: body.length, files: [{ bucket: "docs", key: "c.txt", bytes: body.length, sha256: sha(body) }] },
  };
  const { dir } = await makeDownload(manifest, { "snap/storage/docs/c.txt": body });
  const work = await mkdtemp(join(tmpdir(), "bd-clean-"));
  const out = join(work, "recovered");
  const cli = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("BACKUPDRILL_")));
  try {
    await promisify(execFile)(process.execPath, [cli, "restore", "--from-dir", dir, "--storage-dir", out], { cwd: work, env });
    assert.deepEqual(await readFile(join(out, "docs", "c.txt")), body);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
});

test("a partial snapshot with no Storage files copied is not reported as a successful local restore", async () => {
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 0, totalBytes: 0, files: [], partial: { copied: 0, total: 2, notCopied: [{ reason: "time_budget", count: 2 }] } },
  };
  const { dir } = await makeDownload(manifest);
  try {
    const prepared = await prepareDownloadedSnapshot(dir);
    await assert.rejects(
      () => runRestore({ databaseUrl: NO_SOURCE_DATABASE, projectName: "demo", schemas: ["public"] },
        { store: prepared.store, storageDir: join(dir, "out") }),
      /nothing to do/
    );
    await prepared.cleanup();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prepare works on a read-only download folder, and --finish needs only the manifest and the dump", async () => {
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: 3, files: [{ bucket: "avatars", key: "z.png", bytes: 3, sha256: sha(Buffer.from("PNG")) }] },
  };
  const { dir, entries } = await makeDownload(manifest, { "snap/storage/avatars/z.png": Buffer.from("PNG") });
  try {
    await rm(join(dir, entries.find((e) => e.key.startsWith("snap/storage/")).path));
    await chmod(join(dir, "files"), 0o555);
    await chmod(dir, 0o555);
    // 全量核对缺了 Storage 文件就停;只做收尾时只核对 manifest 和数据库归档
    await assert.rejects(() => prepareDownloadedSnapshot(dir), /missing snap\/storage/);
    const forFinish = await prepareDownloadedSnapshot(dir, { scope: "database" });
    assert.equal(forFinish.files, 1);
    await forFinish.cleanup();
  } finally {
    await chmod(dir, 0o755);
    await chmod(join(dir, "files"), 0o755);
    await rm(dir, { recursive: true, force: true });
  }
});
