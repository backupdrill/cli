// 2.12.0:manifest 的部分复制 / 被删 / Storage 失败字段,下载到本地的快照(--from-dir)的索引、核对与读取。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "../dist/manifest.js";
import {
  DOWNLOAD_INDEX_FILE,
  dirSnapshotStore,
  parseDownloadIndex,
  verifyDownloadedSnapshot,
} from "../dist/dir-store.js";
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
      partial: { copied: 1, total: 3, notCopied: [{ reason: "time_budget", count: 2 }] },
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

test("verify: a complete download passes; a changed or missing file stops the restore before it starts", async () => {
  const manifest = {
    ...dbOnly,
    storage: { fileCount: 1, totalBytes: 3, files: [{ bucket: "avatars", key: "x/y.png", bytes: 3, sha256: sha(Buffer.from("PNG")) }] },
  };
  const { dir, entries } = await makeDownload(manifest, { "snap/storage/avatars/x/y.png": Buffer.from("PNG") });
  try {
    const ok = await verifyDownloadedSnapshot(dir);
    assert.equal(ok.snapshot, "snap");
    assert.equal(ok.files, 2);

    const storageFile = entries.find((e) => e.key.startsWith("snap/storage/"));
    await writeFile(join(dir, storageFile.path), "PNH");
    await assert.rejects(() => verifyDownloadedSnapshot(dir), /does not match the backup's checksum.*Run the download script again/s);

    await rm(join(dir, storageFile.path));
    await assert.rejects(() => verifyDownloadedSnapshot(dir), /missing snap\/storage\/avatars\/x\/y\.png/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("verify: a symlink in place of a downloaded file is refused", async () => {
  const { dir, entries } = await makeDownload(dbOnly);
  try {
    const dump = entries.find((e) => e.key === "snap/dump.pgcustom");
    await rm(join(dir, dump.path));
    await symlink("/etc/hosts", join(dir, dump.path));
    await assert.rejects(() => verifyDownloadedSnapshot(dir), /not a regular file/);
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
    const reader = await dirSnapshotStore(dir).openSnapshot();
    assert.equal(reader.name, "snap");
    const parsed = parseManifest(await reader.readManifest());
    const got = await reader.downloadDump(parsed, join(out, "dump"));
    assert.deepEqual(got, { bytes: 4, sha256: sha(Buffer.from("DUMP")) });
    const source = reader.storageSource(parsed);
    let text = "";
    for await (const c of await source.open("avatars", "big.bin", { start: 2, end: 5 })) text += c;
    assert.equal(text, "2345");
    await assert.rejects(() => dirSnapshotStore(dir).openSnapshot("other"), /holds snapshot snap/);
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
    const result = await runRestore(
      { databaseUrl: NO_SOURCE_DATABASE, projectName: "demo", schemas: ["public"] },
      { store: dirSnapshotStore(dir), storageDir: out }
    );
    assert.equal(result.snapshot, "snap");
    assert.equal(result.storageFilesWritten, 1);
    assert.deepEqual(await readFile(join(out, "docs", "a", "b.txt")), body);
    assert.deepEqual(await readdir(join(out, "docs")), ["a"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
