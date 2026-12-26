import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import {
  drillDump,
  classifyPostDataErrors,
  postDataResult,
  sampleStorageFiles,
  sandboxDataVolumeTarget,
  sandboxImage,
} from "../dist/drill.js";
import { localPgRestoreMajor, sandboxMajorFor } from "../dist/pgbin.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}

// 需要 Docker + pg_dump;缺任一则跳过(本地无环境或纯 lint CI 不至于失败)
const canRun =
  (await available("docker", ["version"])) && (await available(pgDump, ["--version"]));

test(
  "drill: verifies a good backup (PASS) and catches a tampered manifest (FAIL)",
  { skip: canRun ? false : "requires Docker + pg_dump" },
  async () => {
    // 1. 起源库、塞 100 行、dump 成 custom 格式
    const { stdout: idOut } = await x("docker", [
      "run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=seed",
      "-p", "127.0.0.1:0:5432", "postgres:17-alpine",
    ]);
    const id = idOut.trim();
    const dumpPath = join(tmpdir(), `bd-test-${id.slice(0, 8)}.pgcustom`);
    let sha, bytes;
    try {
      const { stdout: portOut } = await x("docker", ["port", id, "5432/tcp"]);
      const port = portOut.trim().split(":").pop().trim();
      for (let i = 0; i < 60; i++) {
        try {
          // -h 强制 TCP:与引擎同一个坑——镜像初始化阶段的临时服务只听 socket,
          // 默认检查会在"临时停/正式起"窗口前误报就绪(VPS 上真实复现过)
          await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      await x("docker", [
        "exec", id, "psql", "-U", "postgres", "-c",
        // PK = 用户自己的 post-data(必须恢复成功);authenticated 角色 + policy 模拟
        // Supabase 库的托管接线(演练沙箱没有该角色 → 必须被归类为预期跳过,而非失败)
        "create table demo(id int primary key, v text); insert into demo select g, 'row'||g from generate_series(1,100) g; " +
        "create role authenticated nologin; alter table demo enable row level security; " +
        "create policy demo_read on demo for select to authenticated using (true); " +
        // 模拟 Supabase 的 auth 运行面(源库真有;--schema=public 转储不带它们):
        // 用户对象在**签名/列默认值**里引用 auth.uid() —— 这是 pre-data,建不出来整遍就炸,
        // 2026-09-11 真实用户 105 表库的首次演练就死在这。沙箱 shim 必须让它们建得出来。
        "create schema auth; create function auth.uid() returns uuid language sql as $$ select null::uuid $$; " +
        "create table auth.users(id uuid primary key); " +
        "create function public.is_admin(p_user_id uuid default auth.uid()) returns boolean language sql as $$ select false $$; " +
        "comment on function public.is_admin(uuid) is 'admin?'; " +
        "create table owned(id int primary key, owner uuid default auth.uid()); insert into owned select g, null from generate_series(1,20) g; " +
        // FK → auth.users:沙箱刻意不建 auth.users(空表会让 FK 校验真失败),必须按托管对象跳过
        "create table profile(id int primary key, user_id uuid references auth.users(id)); insert into profile values (1, null), (2, null); " +
        // 函数**体**引用 auth.users:pg_dump 头部 set check_function_bodies = false,恢复时不校验体,
        // 建得出来、演练照过 —— 只有真调用才炸。这正是 README 说"要靠 --check-cmd 去练"的那类对象。
        "create function public.find_user() returns void language plpgsql as $$ begin perform 1 from auth.users; end $$; " +
        // matview + 分区表 = 曾经的必然 FAIL 回归:manifest 统计端含它们而校验端不含,
        // 表数不符 + 误报缺表。修复后两端同口径,这个组合必须 PASS。
        "create materialized view demo_mv as select id, v from demo where id <= 10; " +
        "create table parted(id int not null, v text) partition by range(id); " +
        "create table parted_a partition of parted for values from (0) to (50); " +
        "create table parted_b partition of parted for values from (50) to (200); " +
        "insert into parted select g, 'p'||g from generate_series(1,100) g;",
      ]);
      const conn = `postgresql://postgres:seed@127.0.0.1:${port}/postgres`;
      await x(pgDump, [
        "--format=custom", "--no-owner", "--no-privileges", "--schema=public",
        "--dbname", conn, "-f", dumpPath,
      ]);
      const buf = readFileSync(dumpPath);
      bytes = buf.length;
      sha = createHash("sha256").update(buf).digest("hex");
    } finally {
      await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
    }

    // 注意:故意不带 extensions 字段 = 0.1.1 及更早的旧 manifest,行为必须不变
    const manifest = {
      tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-07-04T00:00:00.000Z",
      projectName: "test",
      database: {
        serverVersion: "17.4", pgDumpVersion: "test", schemas: ["public"],
        // 口径 = 普通表 + matview + 分区父表 + 分区子表(与备份统计端一致);
        // 分区父表不存行(estimatedRows 0),行数落在子分区上(1..49 / 50..100)
        tableCount: 7, estimatedRowTotal: 232,
        tables: [
          { schema: "public", name: "demo", estimatedRows: 100 },
          { schema: "public", name: "demo_mv", estimatedRows: 10 },
          { schema: "public", name: "parted", estimatedRows: 0 },
          { schema: "public", name: "parted_a", estimatedRows: 49 },
          { schema: "public", name: "parted_b", estimatedRows: 51 },
          { schema: "public", name: "owned", estimatedRows: 20 },
          { schema: "public", name: "profile", estimatedRows: 2 },
        ],
      },
      dump: { key: "seed/dump.pgcustom", format: "custom", bytes, sha256: sha },
      storage: null,
    };

    // 2. PASS:好备份应通过;行数 = demo 100 + matview 10 + 分区叶子 100(父表不重复计)
    //    + owned 20 + profile 2。owned 的 20 行是 shim 的直接证据:没有 auth.uid() 桩,
    //    这张表在 pre-data 就建不出来,行数会少 20、表数会少 1。
    // 只看匿名卷(Docker 给镜像 VOLUME 自动建的卷带 com.docker.volume.anonymous 标签):
    // 并发跑的其他容器若建命名卷,不该让本用例误红。也只看没有容器挂着的(dangling):
    // node --test 并行跑各文件,别的用例的沙箱此刻正挂着自己的卷,那不是泄漏
    const anonVolumes = async () =>
      (await x("docker", ["volume", "ls", "-q", "-f", "label=com.docker.volume.anonymous", "-f", "dangling=true"])).stdout.trim().split("\n").filter(Boolean);
    const volumesBefore = await anonVolumes();
    const good = await drillDump(dumpPath, manifest, "good");
    assert.equal(good.pass, true, "good backup should pass");
    // 匿名卷泄漏回归(2026-09-12 生产实测一次演练遗留 37.6 GB):销毁后不能多出任何卷
    let leaked = (await anonVolumes()).filter((v) => !volumesBefore.includes(v));
    // 并行跑的别的测试文件正在 docker rm -f -v 一个容器时,它的匿名卷会有一瞬间没人挂着(容器先删、卷后删),
    // 恰好落在这个窗口里就会被数进来。真泄漏的卷会一直在:等几秒再看一遍,只算还在的
    for (let i = 0; i < 10 && leaked.length; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const still = new Set(await anonVolumes());
      leaked = leaked.filter((v) => still.has(v));
    }
    assert.deepEqual(leaked, [], "no docker volume may be left behind");
    assert.equal(good.restoredRowTotal, 232);
    assert.equal(good.restoredTableCount, 7);
    // pre-data 全严格:is_admin(default auth.uid()) 与它的 comment 建不出来会让上面直接失败;
    // find_user() 的函数体引用 auth.users 但恢复时不校验体(check_function_bodies=off),所以也过。
    // post-data 语义:PK 恢复成功;policy(to authenticated)有了角色桩之后**真的建出来了**,
    // 不再是跳过;唯一的预期跳过是 FK → auth.users(沙箱刻意不建那张表)。
    const pd = good.checks.find((c) => c.name === "post-data objects");
    assert.ok(pd?.pass, "user post-data objects (PK) must restore");
    assert.match(pd.detail, /1 Supabase-managed object\(s\) skipped/, "exactly the auth.users FK is skipped");

    const workdir = mkdtempSync(join(tmpdir(), "bd-supervised-test-"));
    try {
      for (const mode of ["pass", "small", "abort-restore", "throw-cleanup", "hang-cleanup"]) {
        const resourceName = `bd-drill-${randomUUID()}`;
        const phases = [];
        const observe = event => {
          phases.push(event.phase);
          if (event.phase === "cleanup" && mode === "throw-cleanup") throw new Error("synchronous observer failure");
          if (event.phase === "cleanup" && mode === "hang-cleanup") return new Promise(() => {});
          return (async () => {
            if (event.phase === "restore") {
              const mounts = JSON.parse((await x("docker", ["inspect", "--format", "{{json .Mounts}}", resourceName])).stdout);
              const volumes = mounts.filter(m => m.Type === "volume");
              if (mode === "small") {
                assert.equal(volumes.length, 0);
                const cfg = JSON.parse((await x("docker", ["inspect", "--format", "{{json .HostConfig}}", resourceName])).stdout);
                assert.equal(cfg.NanoCpus, 350000000);
                assert.equal(cfg.Memory, 768 * 1024 ** 2);
                assert.equal(cfg.MemorySwap, cfg.Memory);
                assert.match(cfg.Tmpfs[sandboxDataVolumeTarget(sandboxMajorFor(17, await localPgRestoreMajor()))], /size=384m/);
                return;
              }
              assert.equal(volumes.length, 1, "no hidden anonymous volume");
              assert.equal(volumes[0].Name, resourceName);
              if (mode === "abort-restore") throw new Error("intentional observer abort");
            }
          })();
        };
        const run = drillDump(dumpPath, manifest, "supervised", [], {
          supervision: {workdir, resourceName, observe, smallSandbox: mode === "small"},
        });
        if (mode === "abort-restore") await assert.rejects(run, /intentional observer abort/);
        else assert.equal((await run).pass, true);
        if (mode === "pass") assert.deepEqual(phases, ["sandbox", "restore", "verify", "cleanup"]);
        await assert.rejects(x("docker", ["inspect", resourceName]), /no such/i);
        await assert.rejects(x("docker", ["volume", "inspect", resourceName]), /no such/i);
      }
    } finally { rmSync(workdir, {recursive:true, force:true}); }

    // 3. FAIL:manifest 谎报一张 dump 里没有的表,演练必须抓到
    const tampered = {
      ...manifest,
      database: {
        ...manifest.database,
        tableCount: manifest.database.tableCount + 1,
        tables: [...manifest.database.tables, { schema: "public", name: "ghost", estimatedRows: 5 }],
      },
    };
    const bad = await drillDump(dumpPath, tampered, "bad");
    assert.equal(bad.pass, false, "tampered manifest should fail");
    assert.ok(
      bad.checks.some((c) => c.name === "no missing tables" && !c.pass),
      "the 'no missing tables' check should fail"
    );

    // 4. 应用自检钩子:命令拿到 BACKUPDRILL_SANDBOX_URL 并真连沙箱查数——
    //    证明钩子跑在销毁之前、拿到的是活库
    const hooked = await drillDump(dumpPath, manifest, "hooked", [], {
      appCheckCommand:
        `node -e "const {Client}=require('pg');` +
        `const c=new Client({connectionString:process.env.BACKUPDRILL_SANDBOX_URL});` +
        `c.connect().then(()=>c.query('select count(*) n from demo')).then(r=>` +
        `process.exit(Number(r.rows[0].n)===100?0:1)).catch(()=>process.exit(2))"`,
    });
    assert.equal(hooked.pass, true, "app check querying the live sandbox should pass");
    assert.ok(
      hooked.checks.find((c) => c.name === "app checks")?.pass,
      "app checks row must be present and passing"
    );

    // 5. 语义层失败 → 演练整体失败,但结构层各检查仍然全绿(报告必须区分两层)
    const semanticFail = await drillDump(dumpPath, manifest, "semfail", [], {
      appCheckCommand: `node -e "process.exit(1)"`,
    });
    assert.equal(semanticFail.pass, false, "semantic failure fails the drill");
    assert.ok(
      semanticFail.checks.filter((c) => c.name !== "app checks").every((c) => c.pass),
      "structural checks must all still pass"
    );

    // 6. 默认关闭红线:未配置时报告里不出现 app checks 行,也没有 keptSandbox
    assert.ok(!good.checks.some((c) => c.name === "app checks"));
    assert.ok(!bad.checks.some((c) => c.name === "app checks"));
    assert.equal(good.keptSandbox, undefined);
    assert.equal(bad.keptSandbox, undefined, "failed drill without --keep must not keep the sandbox");

    // 7. --keep 生命周期(xreview 回归):失败保留沙箱且报告可脚本消费;排查完能删
    const kept = await drillDump(dumpPath, tampered, "kept", [], {
      keepSandboxOnFailure: true,
    });
    assert.equal(kept.pass, false);
    assert.ok(kept.keptSandbox, "failed drill with --keep must expose the kept sandbox");
    try {
      const { stdout: running } = await x("docker", [
        "inspect", "-f", "{{.State.Running}}", kept.keptSandbox.containerId,
      ]);
      assert.equal(running.trim(), "true", "kept sandbox container must still be running");
      // 沙箱密码每次随机(同机其他账号能连 127.0.0.1),连接串里的密码要真能登录,旧的固定密码不行
      const sandboxUrl = new URL(kept.keptSandbox.connString);
      assert.match(sandboxUrl.password, /^[0-9a-f]{32}$/, "sandbox password must be random");
      const client = new pg.Client({ connectionString: kept.keptSandbox.connString });
      await client.connect();
      await client.end();
      sandboxUrl.password = "drill";
      const stale = new pg.Client({ connectionString: sandboxUrl.toString() });
      await assert.rejects(stale.connect(), /password authentication failed/);
      await stale.end().catch(() => {});
    } finally {
      // 断言失败也不能把容器留在机器上(xreview:测试自身不许泄漏沙箱)
      await x("docker", ["rm", "-f", "-v", kept.keptSandbox.containerId]).catch(() => {});
    }

    // 8. 异常路径 + --keep:恢复抛出时报告不存在,沙箱坐标必须并入错误信息
    const garbagePath = join(tmpdir(), `bd-garbage-${Date.now()}.pgcustom`);
    writeFileSync(garbagePath, "not a pg dump");
    let thrown;
    try {
      await drillDump(garbagePath, manifest, "boom", [], { keepSandboxOnFailure: true });
      assert.fail("garbage dump must throw");
    } catch (e) {
      thrown = e;
    }
    assert.match(thrown.message, /sandbox kept: postgresql:/);
    const keptId = thrown.message.match(/docker rm -f ([0-9a-f]+)/)?.[1];
    assert.ok(keptId, "error message must carry the container id");
    await x("docker", ["rm", "-f", "-v", keptId]).catch(() => {});
  }
);

test(
  "drill: restores a backup with pgvector columns (extension manifest → pgvector sandbox image)",
  { skip: canRun ? false : "requires Docker + pg_dump" },
  async () => {
    // 源库按 Supabase 惯例把 pgvector 装在 "extensions" schema:dump 里的列类型是
    // 限定名 extensions.vector(3),沙箱必须先建同名 schema 并把扩展装进去才解析得到。
    // 曾经的硬崩回归:--schema=public 转储不含 CREATE EXTENSION,alpine 沙箱又没有
    // pgvector,含 vector 列的库演练必然裸报 "pg_restore failed"。
    const { stdout: idOut } = await x("docker", [
      "run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=seed",
      "-p", "127.0.0.1:0:5432", "pgvector/pgvector:pg17",
    ]);
    const id = idOut.trim();
    const dumpPath = join(tmpdir(), `bd-test-vec-${id.slice(0, 8)}.pgcustom`);
    let sha, bytes;
    try {
      const { stdout: portOut } = await x("docker", ["port", id, "5432/tcp"]);
      const port = portOut.trim().split(":").pop().trim();
      for (let i = 0; i < 60; i++) {
        try {
          await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      await x("docker", [
        "exec", id, "psql", "-U", "postgres", "-c",
        "create schema extensions; create extension vector schema extensions; " +
        "create table items(id int primary key, embedding extensions.vector(3)); " +
        // HNSW 索引 + 够多的行:并行构建要走 /dev/shm,默认 64 MB 会炸(交叉审查 2026-09-12);
        // 沙箱 --shm-size 至少 1 GB(按机器内存推导),这个索引必须建得出来、演练必须 PASS
        "insert into items select g, array[random(), random(), random()]::real[]::extensions.vector from generate_series(3, 20002) g; " +
        "create index items_embedding_hnsw on items using hnsw (embedding extensions.vector_l2_ops); " +
        "insert into items values (1,'[1,2,3]'),(2,'[4,5,6]');",
      ]);
      const conn = `postgresql://postgres:seed@127.0.0.1:${port}/postgres`;
      await x(pgDump, [
        "--format=custom", "--no-owner", "--no-privileges", "--schema=public",
        "--dbname", conn, "-f", dumpPath,
      ]);
      const buf = readFileSync(dumpPath);
      bytes = buf.length;
      sha = createHash("sha256").update(buf).digest("hex");
    } finally {
      await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
    }

    const manifest = {
      tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-07-04T00:00:00.000Z",
      projectName: "test",
      database: {
        serverVersion: "17.4", pgDumpVersion: "test", schemas: ["public"],
        tableCount: 1, estimatedRowTotal: 20002,
        tables: [{ schema: "public", name: "items", estimatedRows: 20002 }],
        extensions: [{ name: "vector", version: "0.8.5", schema: "extensions" }],
      },
      dump: { key: "seed/dump.pgcustom", format: "custom", bytes, sha256: sha },
      storage: null,
    };

    const report = await drillDump(dumpPath, manifest, "vector");
    assert.equal(report.pass, true, "vector-column backup should drill PASS");
    assert.equal(report.restoredRowTotal, 20002) // 2 原始行 + 20000 行 HNSW 夹具;
    const ext = report.checks.find((c) => c.name === "sandbox extensions");
    assert.ok(ext?.pass, "extension pre-install must be reported");
    assert.match(ext.detail, /vector/);
  }
);

test("sandbox image: PostGIS and pgvector pick an image that has them", () => {
  const imageFor = (...names) =>
    sandboxImage({ database: { extensions: names.map((name) => ({ name, version: "1", schema: "extensions" })) } }, 17);
  assert.deepEqual(imageFor("pg_net", "supabase_vault"), { name: "postgres:17-alpine" });
  assert.deepEqual(imageFor("vector"), { name: "pgvector/pgvector:pg17" });
  // 名字像但不是 PostGIS 的,不为它多构建一个镜像
  assert.deepEqual(imageFor("postgis_custom"), { name: "postgres:17-alpine" });
  for (const names of [["postgis"], ["vector", "postgis"], ["postgis_topology"], ["pgrouting"]]) {
    const image = imageFor(...names);
    assert.equal(image.name, "backupdrill-sandbox:pg17-postgis", names.join("+"));
    assert.match(image.build.dockerfile, /^FROM pgvector\/pgvector:pg17\n/);
    assert.match(image.build.dockerfile, /postgresql-17-postgis-3/);
  }
  // 旧 manifest 没有 extensions 字段
  assert.deepEqual(sandboxImage({ database: {} }, 15), { name: "postgres:15-alpine" });
});

test(
  "drill: restores a backup with PostGIS columns next to pgvector and extensions the sandbox lacks",
  { skip: canRun ? false : "requires Docker + pg_dump" },
  async (t) => {
    // 2026-12-16 真实用户:public 表有 extensions.geometry(MultiPolygon,4326) 列,沙箱没有 PostGIS,
    // 建表报 type "extensions.geometry" does not exist,好备份被判演练失败。
    // pgrouting 排在它依赖的 postgis 前面、又在别的 schema:先装它会把 postgis 带进 public,geometry 就解析不到
    const extensions = [
      { name: "pgrouting", version: "3.4.1", schema: "public" },
      { name: "postgis", version: "3.3.7", schema: "extensions" },
      { name: "vector", version: "0.8.0", schema: "extensions" },
      // 镜像里仍然装不上的:不能因为它们挡住演练
      { name: "pg_cron", version: "1.6.4", schema: "pg_catalog" },
      { name: "supabase_vault", version: "0.3.1", schema: "vault" },
    ];
    const { build } = sandboxImage({ database: { extensions } }, 17);
    // 沙箱的主版本跟着本机 pg_restore 走(18+ 就不是 17)
    const { name: image } = sandboxImage({ database: { extensions } }, sandboxMajorFor(17, await localPgRestoreMajor()));
    // 源库用自己的标签:用演练那个标签的话,演练的构建命令坏了也会退回这一份,测不出来
    const sourceImage = "backupdrill-test:pg17-postgis";
    const { BUILDX_BUILDER: _selectedBuilder, ...buildEnv } = process.env;
    const building = x("docker", ["build", "--force-rm", "--quiet", "--tag", sourceImage, "-"], { env: buildEnv });
    building.child.stdin.end(build.dockerfile);
    await building;
    const { stdout: idOut } = await x("docker", [
      "run", "-d", "--rm", "-e", "POSTGRES_PASSWORD=seed", "-p", "127.0.0.1:0:5432", sourceImage,
    ]);
    const id = idOut.trim();
    const dumpPath = join(tmpdir(), `bd-test-postgis-${id.slice(0, 8)}.pgcustom`);
    try {
      let sha, bytes;
      try {
        const { stdout: portOut } = await x("docker", ["port", id, "5432/tcp"]);
        const port = portOut.trim().split("\n")[0].split(":").pop().trim();
        for (let i = 0; i < 60; i++) {
          try {
            await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 500));
          }
        }
        await x("docker", [
          "exec", id, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
          "create schema extensions; create extension postgis schema extensions; create extension vector schema extensions; create extension pgrouting; " +
          "create table regions(code text primary key, geom extensions.geometry(MultiPolygon,4326) not null, embedding extensions.vector(3)); " +
          "insert into regions select 'r' || g, extensions.st_multi(extensions.st_makeenvelope(g, 0, g + 1, 1, 4326)), '[1,2,3]' from generate_series(1, 50) g; " +
          "create index regions_geom_idx on regions using gist (geom); " +
          "create view region_areas as select code, extensions.st_area(geom) as area from regions; " +
          "alter table regions enable row level security; create policy read_all on regions for select using (extensions.st_isvalid(geom));",
        ]);
        await x(pgDump, [
          "--format=custom", "--no-owner", "--no-privileges", "--schema=public",
          "--dbname", `postgresql://postgres:seed@127.0.0.1:${port}/postgres`, "-f", dumpPath,
        ]);
        const buf = readFileSync(dumpPath);
        bytes = buf.length;
        sha = createHash("sha256").update(buf).digest("hex");
      } finally {
        await x("docker", ["rm", "-f", "-v", id]).catch(() => {});
      }
      const manifest = {
        tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-12-16T00:00:00.000Z", projectName: "test",
        database: {
          serverVersion: "17.6", pgDumpVersion: "test", schemas: ["public"], tableCount: 1, estimatedRowTotal: 50,
          tables: [{ schema: "public", name: "regions", estimatedRows: 50 }], extensions,
        },
        dump: { key: "seed/dump.pgcustom", format: "custom", bytes, sha256: sha },
        storage: null,
      };
      const assertPassed = (report) => {
        assert.equal(report.pass, true, JSON.stringify(report.checks.filter((c) => !c.pass)));
        assert.equal(report.restoredRowTotal, 50);
        assert.match(
          report.checks.find((c) => c.name === "sandbox extensions").detail,
          /^installed 3\/5; sandbox image cannot install: pg_cron, supabase_vault/
        );
      };
      // 假的 docker 只拦构建和镜像检查,其余交给真的。镜像标签和真演练共用,测试不删它:"本地没有"靠假的检查结果
      const bin = mkdtempSync(join(tmpdir(), "bd-fake-docker-"));
      const path = process.env.PATH;
      const realDocker = (await x("sh", ["-c", "command -v docker"])).stdout.trim();
      const fakeDocker = ({ imagePresent, buildWorks }) => {
        writeFileSync(join(bin, "docker"), [
          "#!/bin/sh",
          'case "$1 $2" in',
          ...(buildWorks ? [] : ['  "build "*) cat > /dev/null; echo "DEPRECATED: legacy builder" >&2; touch "$0.build-tried"; echo "E: Unable to fetch some archives" >&2; exit 1 ;;']),
          ...(imagePresent ? [] : ['  "image inspect") exit 1 ;;']),
          "esac",
          `exec "${realDocker}" "$@"`,
        ].join("\n"), { mode: 0o755 });
      };
      try {
        process.env.PATH = `${bin}:${path}`;
        // 本地没有镜像:演练自己构建(这时构建失败会直接抛错,不会退回旧镜像)
        // 用户给别的项目选了另一个构建器,也要用本机 Docker 自带的来构建
        fakeDocker({ imagePresent: false, buildWorks: true });
        const selectedBuilder = process.env.BUILDX_BUILDER;
        process.env.BUILDX_BUILDER = "bd-test-no-such-builder";
        try {
          assertPassed(await drillDump(dumpPath, manifest, "postgis"));
        } finally {
          if (selectedBuilder === undefined) delete process.env.BUILDX_BUILDER;
          else process.env.BUILDX_BUILDER = selectedBuilder;
        }
        // 构建失败(断网、apt 源出错):本地有上次构建的就用它,没有就说明原因
        fakeDocker({ imagePresent: true, buildWorks: false });
        const warnings = t.mock.method(console, "error", () => {});
        assertPassed(await drillDump(dumpPath, manifest, "postgis-cached"));
        const printed = warnings.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
        warnings.mock.restore();
        assert.ok(existsSync(join(bin, "docker.build-tried")), "the drill tried to refresh the local image");
        assert.ok(printed.includes(`Could not refresh ${image}; using the local copy (E: Unable to fetch some archives)`), printed);
        fakeDocker({ imagePresent: false, buildWorks: false });
        await assert.rejects(drillDump(dumpPath, manifest, "postgis-unbuilt"), {
          message: `could not build Docker image ${image}: E: Unable to fetch some archives`,
        });
      } finally {
        process.env.PATH = path;
        rmSync(bin, { recursive: true, force: true });
      }
    } finally {
      rmSync(dumpPath, { force: true });
    }
  }
);

// 回归(adversarial review):沙箱装不上扩展 + 与扩展无关的硬失败(损坏的归档)
// → 必须抛原始错误;不许归因沙箱,更不许断言"备份没事"
test(
  "drill: corrupt archive with unavailable extensions throws the original error",
  { skip: canRun ? false : "requires Docker + pg_dump" },
  async () => {
    const dumpPath = join(tmpdir(), `bd-test-corrupt-${Date.now()}.pgcustom`);
    writeFileSync(dumpPath, "this is not a pg_dump custom archive");
    const manifest = {
      tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-07-04T00:00:00.000Z",
      projectName: "test",
      database: {
        serverVersion: "17.4", pgDumpVersion: "test", schemas: ["public"],
        tableCount: 0, estimatedRowTotal: 0, tables: [],
        // alpine 沙箱必然装不上的托管扩展 → unavailable 非空,复现误归因前提
        extensions: [{ name: "pg_graphql", version: "1.5.11", schema: "graphql" }],
      },
      dump: { key: "seed/dump.pgcustom", format: "custom", bytes: 36, sha256: "irrelevant" },
      storage: null,
    };
    await assert.rejects(
      () => drillDump(dumpPath, manifest, "corrupt"),
      (err) => {
        assert.match(err.message, /pg_restore failed/, "the original hard failure must surface");
        assert.doesNotMatch(
          err.message,
          /likely because|sandbox/i,
          "an extension-unrelated failure must not be attributed to the sandbox"
        );
        return true;
      }
    );
  }
);

// 纯单测(无需 Docker):post-data 错误分类——Supabase 托管失败 vs 用户对象失败
test("classifyPostDataErrors: supabase-managed vs user failures", () => {
  const stderr = [
    'pg_restore: error: could not execute query: ERROR:  role "authenticated" does not exist',
    "Command was: CREATE POLICY demo_read ON public.demo FOR SELECT TO authenticated;",
    'pg_restore: error: could not execute query: ERROR:  schema "auth" does not exist',
    "Command was: ALTER TABLE accounts ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES auth.users(id);",
    "pg_restore: error: could not execute query: ERROR:  syntax error at or near \"BROKEN\"",
    "Command was: CREATE INDEX broken_idx ON public.demo (BROKEN);",
  ].join("\n");
  const r = classifyPostDataErrors(stderr);
  assert.equal(r.supabaseSkipped, 2, "auth-schema + authenticated-role failures are expected skips");
  assert.equal(r.failures.length, 1, "the user's broken index is a real failure");
  assert.match(r.failures[0], /broken_idx/);
});

test("classifyPostDataErrors: clean stderr → nothing skipped, nothing failed", () => {
  const r = classifyPostDataErrors("");
  assert.equal(r.supabaseSkipped, 0);
  assert.equal(r.failures.length, 0);
});

// 回归(xreview):Command 提到 auth.uid 但真实错误是别的 → 必须判失败,不许误跳过
test("classifyPostDataErrors: auth.uid in Command but unrelated error → failure", () => {
  const stderr = [
    "pg_restore: error: could not execute query: ERROR:  syntax error at or near \"USING\"",
    "Command was: CREATE POLICY p ON public.demo USING (auth.uid() = id);",
  ].join("\n");
  const r = classifyPostDataErrors(stderr);
  assert.equal(r.supabaseSkipped, 0, "unrelated error must not be classified as a skip");
  assert.equal(r.failures.length, 1);
});

// 回归:Storage 抽样必须随机——此前恒取 manifest 顺序前 N 个,超过上限的项目里
// 排序靠后的文件永远不被校验。场景:250 个文件、上限 100。
test("sampleStorageFiles: caps at n, no duplicates, and varies between drills", () => {
  const files = Array.from({ length: 250 }, (_, i) => ({ bucket: "b", key: `file-${i}` }));

  const first = sampleStorageFiles(files, 100);
  assert.equal(first.length, 100, "sample size must equal the cap");
  assert.equal(
    new Set(first.map((f) => f.key)).size,
    100,
    "sampling must be without replacement (no duplicates)"
  );
  const source = new Set(files);
  assert.ok(first.every((f) => source.has(f)), "every sampled entry must come from the input");

  // 两次演练样本可不同:两次独立均匀抽样撞出同一个 100/250 子集的概率是
  // 1/C(250,100) ≈ 10^-72,统计上不可能 flaky;只有退化回"确定性取前 N"才会相等。
  const second = sampleStorageFiles(files, 100);
  const asSetKey = (s) => s.map((f) => f.key).sort().join(",");
  assert.notEqual(
    asSetKey(first),
    asSetKey(second),
    "two drills must be able to sample different subsets"
  );

  // 文件数 ≤ 上限:全量校验,原样返回(不洗牌、不复制)
  const small = files.slice(0, 100);
  assert.equal(sampleStorageFiles(small, 100), small);
});

// 回归(xreview):post-data 非零退出且无可解析错误块 → 通用失败,不许谎报"全部恢复"
test("postDataResult: nonzero exit with no parsed blocks → generic failure", () => {
  const killed = postDataResult(null, "");
  assert.equal(killed.failures.length, 1);
  assert.match(killed.failures[0], /signal/);
  const archiverFatal = postDataResult(1, "pg_restore: [archiver] out of memory");
  assert.equal(archiverFatal.failures.length, 1);
  assert.match(archiverFatal.failures[0], /code 1/);
  // 正常情形:退出 1 但错误已全部归类为 Supabase 跳过 → 不额外报失败
  const explained = postDataResult(
    1,
    'pg_restore: error: could not execute query: ERROR:  role "authenticated" does not exist\nCommand was: CREATE POLICY x;'
  );
  assert.equal(explained.failures.length, 0);
  assert.equal(explained.supabaseSkipped, 1);
});

// ── 应用自检钩子(语义层,无需 Docker)─────────────────────────────

const { runAppCheck } = await import("../dist/drill.js");

test("runAppCheck: exit 0 passes and receives BACKUPDRILL_SANDBOX_URL", async () => {
  const check = await runAppCheck(
    `node -e "process.exit(process.env.BACKUPDRILL_SANDBOX_URL === 'postgresql://sandbox' ? 0 : 1)"`,
    "postgresql://sandbox"
  );
  assert.equal(check.name, "app checks");
  assert.equal(check.pass, true);
  assert.match(check.detail, /exited 0/);
});

test("runAppCheck: nonzero exit fails with the code in the detail", async () => {
  const check = await runAppCheck(`node -e "process.exit(3)"`, "postgresql://sandbox");
  assert.equal(check.pass, false);
  assert.match(check.detail, /exited 3/);
});

test("runAppCheck: hung command is killed at the timeout and fails", async () => {
  const check = await runAppCheck(
    `node -e "setTimeout(() => {}, 30000)"`,
    "postgresql://sandbox",
    500
  );
  assert.equal(check.pass, false);
  assert.match(check.detail, /timed out .* process tree killed/);
});

test("runAppCheck: unlaunchable command fails instead of throwing", async () => {
  // shell 存在但命令不存在 → 非零退出;两种平台行为(error 事件/非零码)都算 fail
  const check = await runAppCheck("definitely-not-a-real-command-xyz", "postgresql://sandbox");
  assert.equal(check.pass, false);
});

// ── xreview 回归:进程树击杀 / 空命令拒绝 ─────────────────────────

test("runAppCheck: timeout kills the whole process tree, not just the shell", async () => {
  const marker = join(tmpdir(), `bd-grandchild-${Date.now()}.marker`);
  // 孙进程(后台子 shell)2 秒后落盘;500ms 超时若只杀 shell,marker 仍会出现
  const check = await runAppCheck(
    `(sleep 2 && touch "${marker}") & sleep 30`,
    "postgresql://sandbox",
    500
  );
  assert.equal(check.pass, false);
  assert.match(check.detail, /timed out .* process tree killed/);
  await new Promise((r) => setTimeout(r, 2600));
  assert.equal(
    existsSync(marker),
    false,
    "grandchild survived the timeout — process tree was not killed"
  );
});

test("drillDump: empty --check-cmd is rejected before the sandbox starts", async () => {
  await assert.rejects(
    // manifest/dumpPath 无所谓:空命令必须在起 Docker 之前就被拒绝
    () => drillDump("/nonexistent", {}, "x", [], { appCheckCommand: "   " }),
    /--check-cmd is empty/
  );
});


test("supervision rejects unsafe names before emitting a phase or creating resources", async () => {
  for (const resourceName of ["BD-drill-123", "bd-drill-a,source=other", "bd-drill-------------------------------------"]) {
    let events=0;
    await assert.rejects(drillDump("unused", {}, "invalid", [], {supervision:{
      workdir:"unused", resourceName, observe:async () => {events++;},
    }}), /Invalid supervised drill resource name/);
    assert.equal(events,0);
  }
});


test("supervised mode rejects app commands and kept sandboxes before side effects", async () => {
  for (const extra of [{appCheckCommand:"echo unsafe"},{keepSandboxOnFailure:true}]) {
    await assert.rejects(drillDump("unused",{},"invalid",[],{...extra,supervision:{
      workdir:"unused",resourceName:`bd-drill-${randomUUID()}`,observe:async()=>{throw new Error("must not be called");},
    }}),/cannot execute app commands or keep sandboxes/);
  }
  assert.equal(sandboxDataVolumeTarget(17),"/var/lib/postgresql/data");
  assert.equal(sandboxDataVolumeTarget(18),"/var/lib/postgresql");
});


test("supervision refuses an existing volume without deleting it", {skip:canRun?false:"requires Docker + pg_dump"}, async()=>{
  const resourceName=`bd-drill-${randomUUID()}`;
  await x("docker",["volume","create",resourceName]);
  try {
    await assert.rejects(drillDump("unused",{database:{serverVersion:"17"}},"reused",[],{
      supervision:{workdir:"unused",resourceName,observe:async()=>{}},
    }),/volume already exists/);
    await x("docker",["volume","inspect",resourceName]);
  } finally {await x("docker",["volume","rm",resourceName]);}
});

// ── 并行恢复:同一份备份,jobs=1 和 jobs=2 必须得出同一结论(交叉审查 2026-10-17)──
// 索引引用托管 schema 里的函数(公共转储不带它)在单连接时记为预期跳过;并行时如果建索引那遍
// 零容忍,同一份备份就会因为机器核数不同而判失败。另放两条真坏的索引,确认失败照样报出来;
// 一条和沙箱预装扩展的视图撞名的索引(单连接时是真失败,并行重跑不能把它当"已存在"放过);
// 一条名字里带双引号的索引(并行时建好了,不能因为认不出名字被重跑成失败)。
const { restoreDatabaseArtifact, installSandboxShim } = await import("../dist/restore-engine.js");

async function startPostgres(password) {
  const { stdout } = await x("docker", [
    "run", "-d", "--rm", "-e", `POSTGRES_PASSWORD=${password}`, "-p", "127.0.0.1:0:5432", "postgres:17-alpine",
  ]);
  const id = stdout.trim();
  const { stdout: portOut } = await x("docker", ["port", id, "5432/tcp"]);
  const port = portOut.trim().split(":").pop().trim();
  for (let i = 0; i < 60; i++) {
    try {
      await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { id, url: `postgresql://postgres:${password}@127.0.0.1:${port}/postgres` };
}

test(
  "parallel restore reaches the same verdict as a single connection",
  { skip: canRun ? false : "requires Docker + pg_dump" },
  async () => {
    const dumpPath = join(tmpdir(), `bd-parallel-${randomUUID().slice(0, 8)}.pgcustom`);
    const source = await startPostgres("seed");
    try {
      await x("docker", [
        "exec", source.id, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-c",
        "create schema auth; create table auth.users(id uuid primary key); " +
        "create function auth.normalize_key(t text) returns text language sql immutable as $$ select lower(t) $$; " +
        "create function public.boom(x int) returns int language plpgsql immutable as " +
        "$$ begin if current_setting('app.ok', true) is distinct from 'yes' then raise exception 'boom %', x; end if; return x; end $$; " +
        "set app.ok = 'yes'; " +
        "create table items(id int primary key, k text unique, owner uuid references auth.users(id)); " +
        "insert into items select g, 'k' || g, null from generate_series(1, 5000) g; " +
        "create index items_k on items (k); " +
        "create index \"odd\"\"index\" on items (k, id); " +
        "create index pg_stat_statements on items (id, k); " +
        "create index items_norm on items (auth.normalize_key(k)); " +
        "create index items_boom1 on items (public.boom(id)); " +
        "create index items_boom2 on items (public.boom(id + 1));",
      ]);
      await x(pgDump, [
        "--format=custom", "--no-owner", "--no-privileges", "--schema=public",
        "--dbname", source.url, "-f", dumpPath,
      ]);
    } finally {
      await x("docker", ["rm", "-f", "-v", source.id]).catch(() => {});
    }

    const verdicts = [];
    try {
      for (const jobs of [1, 2]) {
        const target = await startPostgres("drill");
        try {
          await installSandboxShim(target.url, { authFunctions: true });
          // 演练会按 manifest 预装扩展;pg_stat_statements 装进 public 后,它的视图占了这个名字
          await x("docker", ["exec", target.id, "psql", "-U", "postgres", "-c", "create extension pg_stat_statements"]);
          const result = await restoreDatabaseArtifact({
            dumpPath, connString: target.url, target: "sandbox", dumpedSchemas: ["public"], jobs,
            grants: { schemas: ["public"], recorded: [] },
          });
          verdicts.push({
            jobs,
            ok: result.ok,
            preDataFailures: result.preData.failures.length,
            skips: result.postData.expectedSkips,
            failures: result.postData.failures.length,
            boom: result.postData.failures.filter((f) => /boom/.test(f)).length,
            collision: result.postData.failures.filter((f) => /relation "pg_stat_statements" already exists/.test(f)).length,
          });
        } finally {
          // -v:镜像的数据卷是匿名卷,rm -f 不带 -v 会留下来
          await x("docker", ["rm", "-f", "-v", target.id]).catch(() => {});
        }
      }
    } finally {
      rmSync(dumpPath, { force: true });
    }
    // 预期跳过 2 个:items_norm(auth.normalize_key 不在沙箱)和指向 auth.users 的外键;
    // 失败 3 个:两条 boom 索引、撞名的 pg_stat_statements。主键、唯一约束、items_k、odd"index 都恢复了
    const expected = { ok: false, preDataFailures: 0, skips: 2, failures: 3, boom: 2, collision: 1 };
    for (const verdict of verdicts) {
      const { jobs, ...rest } = verdict;
      assert.deepEqual(rest, expected, `jobs=${jobs}`);
    }
  }
);

test("a small sandbox with no cached image never pulls or builds", { skip: !canRun }, async () => {
  const bin = mkdtempSync(join(tmpdir(), "bd-no-cache-"));
  const old = process.env.PATH;
  try {
    writeFileSync(join(bin,"docker"), `#!/bin/sh
echo "$*" >> "${bin}/calls"
if [ "$1" = run ]; then echo 'no cached image' >&2; exit 1; fi
exit 0
`, {mode:0o755});
    process.env.PATH = bin + ":" + old;
    await assert.rejects(drillDump("unused", {database:{serverVersion:"17", schemas:["public"]}}, "test", [], {
      supervision: {workdir:bin, resourceName:`bd-drill-${randomUUID()}`, smallSandbox:true, observe:async()=>{}},
    }), /no cached image/);
    const calls = readFileSync(join(bin,"calls"), "utf8");
    assert.doesNotMatch(calls,/^(pull|build) /m);
    assert.match(calls,/^run .*--pull=never/m);
  } finally {
    process.env.PATH = old;
    rmSync(bin,{recursive:true,force:true});
  }
});
