import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import type { Readable } from "node:stream";
import { parseManifest, type Manifest } from "./manifest.js";
import { isIncrementalManifestText } from "./incr/restore-point.js";
import type { SnapshotReader, SnapshotStore, StorageObjectSource } from "./snapshot-store.js";

/**
 * 下载到本地的快照(托管存储的下载脚本产出,2.12.0 起)。restore --from-dir 读它,其余恢复流程与从桶恢复一样。
 *
 * 目录布局:索引文件 + 一律用编号命名的文件(files/000001 …)。本地文件名从不取自原始对象键:
 * 没有路径穿越、大小写冲突、a 与 a/b 冲突、shell 引号问题。原始键只在索引里。
 */
export const DOWNLOAD_INDEX_FILE = "backupdrill-download.json";

export interface DownloadIndex {
  format: "backupdrill-download";
  version: 1;
  /** 要恢复的快照名(快照目录名,UTC 时间戳) */
  snapshot: string;
  /**
   * key 相对于项目根目录:"<快照名>/manifest.json"、"<快照名>/dump.pgcustom"、
   * "<快照名>/storage/<bucket>/<key>";增量链的工件按它们在桶里的相对路径。
   * sha256 由下载脚本续传时用;恢复只认 manifest 里的校验和。
   */
  files: { path: string; key: string; bytes: number; sha256?: string }[];
}

const LOCAL_FILE = /^files\/[0-9]{1,9}$/;

function unsafeKey(key: string): boolean {
  return (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.includes("\0") ||
    key.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

function badIndex(what: string): never {
  throw new Error(`${DOWNLOAD_INDEX_FILE} is malformed (${what}) — download the backup again.`);
}

export function parseDownloadIndex(json: string): DownloadIndex {
  let raw: DownloadIndex;
  try {
    raw = JSON.parse(json) as DownloadIndex;
  } catch (error) {
    throw new Error(`${DOWNLOAD_INDEX_FILE} is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || raw.format !== "backupdrill-download") badIndex("format");
  if (raw.version !== 1) {
    throw new Error(
      `${DOWNLOAD_INDEX_FILE} has version ${String(raw.version)}; this CLI reads version 1. Upgrade the CLI (npm i -g backupdrill).`
    );
  }
  if (typeof raw.snapshot !== "string" || unsafeKey(raw.snapshot) || raw.snapshot.includes("/")) badIndex("snapshot");
  if (!Array.isArray(raw.files)) badIndex("files");
  const keys = new Set<string>();
  const paths = new Set<string>();
  for (const f of raw.files) {
    if (typeof f?.path !== "string" || !LOCAL_FILE.test(f.path)) badIndex("files[].path");
    if (typeof f.key !== "string" || unsafeKey(f.key)) badIndex("files[].key");
    if (typeof f.bytes !== "number" || !Number.isSafeInteger(f.bytes) || f.bytes < 0) badIndex("files[].bytes");
    if (f.sha256 !== undefined && (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256))) {
      badIndex("files[].sha256");
    }
    if (keys.has(f.key) || paths.has(f.path)) badIndex("duplicate entry");
    keys.add(f.key);
    paths.add(f.path);
  }
  return raw;
}

/** 一份已核对、已固定下来的本地快照 */
export interface PreparedDownload {
  snapshot: string;
  manifest: Manifest;
  /** 核对过的文件数(数据库归档、Auth 归档、每个 Storage 文件) */
  files: number;
  /** 只读这份固定下来的文件;restore 用它,不再回头读下载目录 */
  store: SnapshotStore;
  /** 删掉暂存目录;恢复结束后一定要调 */
  cleanup(): Promise<void>;
}

async function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** 快照目录里一个文件的键(相对项目根):dump、auth.dump 按 manifest 里的文件名 */
function snapshotKey(snapshot: string, file: string): string {
  return posix.join(snapshot, file);
}

async function assertRealDirectory(path: string, what: string): Promise<void> {
  const st = await lstat(path).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${what} is not a real folder — download the backup again`);
  }
}

/**
 * 把下载目录里要用的文件固定下来再核对:每个文件复制到一个只有本进程能读写的暂存目录(文件系统支持时是
 * 写时复制的克隆,不占双份空间),核对的是暂存的那一份,恢复也只读暂存的那一份,manifest 用核对时读到的
 * 原文。之后下载目录里的文件不管被换掉还是被就地改写,都碰不到这一份。暂存目录建在系统临时目录
 * (TMPDIR)里:那里的父目录别人改不了我们的条目,下载目录的父目录则未必;需要的空间是数据库归档 +
 * Storage 文件的大小(支持克隆的文件系统上几乎不占)。
 *
 * 核对:manifest 里登记的数据库归档、Auth 归档、每个 Storage 文件都必须在、大小和 sha256 都对。
 * 任何一个不对就不开始(托管 PRD §5.7)。下载目录本身、files/ 和每个文件都不许是符号链接。
 */
export async function prepareDownloadedSnapshot(
  dir: string,
  opts: {
    /**
     * "database" = 只固定、核对 manifest 和数据库归档(restore --finish 用:收尾只碰已经提交的数据库,
     * 和 Storage / Auth 文件无关,它们缺了坏了不该挡住收尾)
     */
    scope?: "all" | "database";
  } = {}
): Promise<PreparedDownload> {
  const root = await realpath(dir).catch(() => {
    throw new Error(`${dir} does not exist — point --from-dir at the folder the download script created`);
  });
  const indexPath = join(root, DOWNLOAD_INDEX_FILE);
  const indexStat = await lstat(indexPath).catch(() => null);
  if (!indexStat || indexStat.isSymbolicLink() || !indexStat.isFile()) {
    throw new Error(`${dir} has no ${DOWNLOAD_INDEX_FILE} — point --from-dir at the folder the download script created`);
  }
  await assertRealDirectory(join(root, "files"), `${dir}/files`);
  const index = parseDownloadIndex(await readFile(indexPath, "utf8"));
  const byKey = new Map(index.files.map((f) => [f.key, f]));
  const snapshot = index.snapshot;

  const staging = await mkdtemp(join(tmpdir(), "backupdrill-restore-"));
  const cleanup = () => rm(staging, { recursive: true, force: true });
  // 核对没过时的报错:逐个列问题,补救办法只在末尾说一次
  const stopped = (problems: string[]) =>
    new Error(
      `restore stopped while checking the downloaded backup; nothing was written to the target:\n  ` +
        problems.slice(0, 5).join("\n  ") +
        (problems.length > 5 ? `\n  …and more` : "") +
        `\nRerun the download script if files are missing or don't match. Fix any disk or permission errors shown above before retrying.`
    );
  try {
    await chmod(staging, 0o700);
    const staged = new Map<string, string>();
    const stage = async (key: string): Promise<string> => {
      const already = staged.get(key);
      if (already) return already;
      const entry = byKey.get(key);
      if (!entry) throw new Error(`Missing ${key} (not listed in ${DOWNLOAD_INDEX_FILE}).`);
      const src = join(root, entry.path);
      const st = await lstat(src).catch(() => null);
      if (!st) throw new Error(`Missing ${key} (${entry.path}).`);
      if (st.isSymbolicLink() || !st.isFile()) throw new Error(`${entry.path} is not a regular file.`);
      const dest = join(staging, String(staged.size + 1));
      // 独立的一份(克隆或复制),不和原件共用存储:原件之后被就地改写也不影响它
      await copyFile(src, dest, fsConstants.COPYFILE_FICLONE);
      staged.set(key, dest);
      return dest;
    };

    const manifestText = await readFile(
      await stage(snapshotKey(snapshot, "manifest.json")).catch((error: Error) => {
        throw stopped([error.message]);
      }),
      "utf8"
    );
    // 增量点要从链的基线读起,下载目录里没有整条链:说清楚,不报成"CLI 太旧"
    if (isIncrementalManifestText(manifestText)) {
      throw new Error(
        `${snapshot} is an incremental restore point, which can't be restored from a download folder yet. ` +
          "Restore it from the bucket, or download and restore its baseline (a full snapshot) instead."
      );
    }
    const manifest = parseManifest(manifestText);
    const expected: { key: string; bytes: number; sha256: string }[] = [
      { key: snapshotKey(snapshot, basename(manifest.dump.key)), bytes: manifest.dump.bytes, sha256: manifest.dump.sha256 },
    ];
    const everything = (opts.scope ?? "all") === "all";
    if (everything && manifest.auth?.status === "included" && manifest.auth.dump) {
      const a = manifest.auth.dump;
      expected.push({ key: snapshotKey(snapshot, basename(a.key)), bytes: a.bytes, sha256: a.sha256 });
    }
    for (const f of everything ? (manifest.storage?.files ?? []) : []) {
      expected.push({ key: snapshotKey(snapshot, `storage/${f.bucket}/${f.key}`), bytes: f.bytes, sha256: f.sha256 });
    }
    const problems: string[] = [];
    for (const e of expected) {
      try {
        const got = await hashFile(await stage(e.key));
        if (got.bytes !== e.bytes || got.sha256 !== e.sha256) problems.push(`${e.key} has the wrong size or SHA-256.`);
      } catch (error) {
        problems.push((error as Error).message);
      }
      if (problems.length >= 20) break;
    }
    if (problems.length) throw stopped(problems);

    const pathOf = (key: string): string => {
      const p = staged.get(key);
      if (!p) throw new Error(`${key} is not part of this verified download`);
      return p;
    };
    const storageSource: StorageObjectSource = {
      async open(bucket, key, range) {
        const src = pathOf(snapshotKey(snapshot, `storage/${bucket}/${key}`));
        return createReadStream(src, range ? { start: range.start, end: range.end } : {}) as Readable;
      },
    };
    const copyOut = async (key: string, dest: string) => {
      await copyFile(pathOf(key), dest);
      return hashFile(dest);
    };
    const reader: SnapshotReader = {
      name: snapshot,
      // 返回核对时读到、解析过的同一份 manifest 原文
      readManifest: async () => manifestText,
      downloadDump: (m, dest) => copyOut(snapshotKey(snapshot, basename(m.dump.key)), dest),
      downloadAuthDump: async (m, dest) => {
        if (m.auth?.status !== "included" || !m.auth.dump) throw new Error("this snapshot has no Auth archive");
        return copyOut(snapshotKey(snapshot, basename(m.auth.dump.key)), dest);
      },
      storageFiles: () => null,
      storageSource: (m) => (m.storage ? storageSource : null),
    };
    const store: SnapshotStore = {
      async createSnapshot() {
        throw new Error("a downloaded backup folder is read-only");
      },
      async openSnapshot(name) {
        if (name && name !== snapshot) throw new Error(`this download holds snapshot ${snapshot}, not ${name}`);
        return reader;
      },
    };
    return { snapshot, manifest, files: expected.length, store, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
