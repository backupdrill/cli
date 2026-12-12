// 访问规则(RLS 策略)点名的自建角色(policy-roles.ts):转储里没有 CREATE ROLE。备份时记下角色和成员关系,
// 恢复前照原样建好,规则才建得出来、也照原样约束到同样的人;恢复没提交就撤掉。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { captureRoles, createRecordedRoles, dropCreatedRoles, rolesHeldThroughout } from "../dist/policy-roles.js";
import { installSandboxShim, restoreDatabaseArtifact } from "../dist/restore-engine.js";
import { parseManifest } from "../dist/manifest.js";
import { runRestore } from "../dist/restore.js";
import { runBackup } from "../dist/backup.js";
import { undumpedSchemasIn } from "../dist/drill.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

test("rolesHeldThroughout: records only when both reads agree", () => {
  const a = { roles: [{ name: "app_staff", inherit: true }], memberships: [{ role: "app_staff", member: "authenticated", admin: false }] };
  const b = { roles: a.roles, memberships: [] };
  assert.deepEqual(rolesHeldThroughout(a, structuredClone(a)), a);
  assert.equal(rolesHeldThroughout(a, b), undefined);
  assert.equal(rolesHeldThroughout({ roles: [], memberships: [] }, { roles: [], memberships: [] }), undefined);
});

test("manifest: database.roles entries are type-checked before anything is created", () => {
  const base = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "t", createdAt: "2026-12-12T00:00:00.000Z", projectName: "p",
    database: { serverVersion: "17", pgDumpVersion: "17", schemas: ["public"], tableCount: 0, estimatedRowTotal: 0, tables: [] },
    dump: { key: "k", format: "custom", bytes: 1, sha256: "s" }, storage: null,
  };
  const withRoles = (roles) => JSON.stringify({ ...base, database: { ...base.database, roles } });
  assert.ok(parseManifest(withRoles({ roles: [{ name: "a", inherit: false }], memberships: [{ role: "a", member: "anon", admin: false, inherit: true }] })));
  assert.throws(() => parseManifest(withRoles({ roles: [{ name: 1, inherit: true }], memberships: [] })), /database\.roles/);
  assert.throws(() => parseManifest(withRoles({ roles: [], memberships: [{ role: "a", member: "b", admin: "no" }] })), /database\.roles/);
});

test("undumpedSchemasIn: names user schemas the backup lacks, from the server's own diagnostic only", () => {
  const message =
    'pg_restore: error: could not execute query: ERROR: relation "shop.products" does not exist LINE 3: FROM shop.products | ' +
    'ERROR:  schema "shop_auth" does not exist | ERROR: schema "extensions" does not exist | ' +
    'ERROR: relation "auth.users" does not exist | ERROR: schema "pgmq" does not exist | ERROR: schema "geo" does not exist | ' +
    'ERROR: relation "public.v" does not exist Command was: SELECT \'ERROR: schema "quoted" does not exist\' AS note;';
  assert.deepEqual(undumpedSchemasIn(message, ["public"], ["geo"]), ["shop", "shop_auth"]);
  assert.deepEqual(undumpedSchemasIn('ERROR: type "vector" does not exist', ["public"], []), []);
});

async function available(cmd, args) {
  try {
    await x(cmd, args);
    return true;
  } catch {
    return false;
  }
}
const canRun = (await available("docker", ["version"])) && (await available(pgDump, ["--version"]));

async function startPostgres(ids) {
  const { stdout } = await x("docker", [
    "run", "-d", "--rm", "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD=pw",
    "-p", "127.0.0.1:0:5432", "postgres:17-alpine",
  ]);
  const id = stdout.trim();
  ids.push(id);
  const port = (await x("docker", ["port", id, "5432/tcp"])).stdout.trim().split("\n")[0].split(":").pop();
  for (let i = 0; i < 60; i++) {
    try {
      await x("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]);
      return port;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("postgres did not become ready");
}

async function query(url, text, params) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(text, params);
  } finally {
    await client.end();
  }
}
const roleNames = async (url, names) =>
  (await query(url, "select rolname from pg_roles where rolname = any($1::text[]) order by 1", [names])).rows.map((r) => r.rolname);

const API_ROLES_SQL = "create role anon nologin; create role authenticated nologin; create role service_role nologin;";

test(
  "roles that access rules name come back with their memberships, restrictive rules still apply, and a failed restore removes them",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-policy-roles-"));
    try {
      const [sourcePort, sandboxPort, targetPort, failPort, cleanupPort] = await Promise.all(Array.from({ length: 5 }, () => startPostgres(ids)));
      const url = (port) => `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      const target = (port) => `postgresql://postgres:pw@localhost:${port}/postgres`;
      await query(
        url(sourcePort),
        `${API_ROLES_SQL}
         create role app_staff nologin; create role "Team ""A""" nologin noinherit; create role unrelated nologin;
         grant app_staff to authenticated;
         grant "Team ""A""" to app_staff with admin option;
         create schema app;
         create table app.items (id int primary key, tenant int);
         insert into app.items values (1, 1), (2, 2);
         alter table app.items enable row level security;
         create policy everyone_reads on app.items for select to authenticated using (true);
         -- 限制性规则:经 app_staff 管着 authenticated,只许看 tenant 1
         create policy staff_tenant on app.items as restrictive for select to app_staff using (tenant = 1);
         create policy team_write on app.items for update to "Team ""A""" using (true) with check (true);
         create schema helper;
         create function helper.allowed() returns boolean language sql as 'select true';`
      );
      const sourceClient = new pg.Client({ connectionString: url(sourcePort) });
      await sourceClient.connect();
      const roles = await captureRoles(sourceClient, ["app"]).finally(() => sourceClient.end());
      assert.deepEqual(roles.roles, [{ name: "Team \"A\"", inherit: false }, { name: "app_staff", inherit: true }]);
      assert.deepEqual(roles.memberships, [
        { role: "Team \"A\"", member: "app_staff", admin: true, inherit: true, set: true },
        { role: "app_staff", member: "authenticated", admin: false, inherit: true, set: true },
      ]);

      // runBackup 把同一份记录写进 manifest
      const dumpPath = join(work, "dump.pgcustom");
      let backedUp;
      await runBackup({ databaseUrl: url(sourcePort), projectName: "roles", schemas: ["app"] }, {
        store: {
          createSnapshot: async () => ({
            dumpKey: "k/dump.pgcustom",
            storageFiles: null,
            describe: (file) => file,
            uploadDump: (body) => ({
              done: (async () => {
                const out = createWriteStream(dumpPath);
                for await (const chunk of body) out.write(chunk);
                out.end();
                await finished(out);
              })(),
              abort: async () => {},
            }),
            writeRecoveryDoc: async () => {},
            writeManifest: async (written) => {
              backedUp = written;
            },
          }),
          openSnapshot: async () => { throw new Error("write-only"); },
        },
      });
      assert.deepEqual(backedUp.database.roles, roles);

      // 沙箱:先建角色,规则全部建出来
      await installSandboxShim(url(sandboxPort), { authFunctions: true });
      const inSandbox = await createRecordedRoles(url(sandboxPort), roles);
      assert.deepEqual(inSandbox.roles.map((r) => r.name).sort(), ["Team \"A\"", "app_staff"].sort());
      const sandbox = await restoreDatabaseArtifact({ dumpPath, connString: url(sandboxPort), target: "sandbox", dumpedSchemas: ["app"], grants: { schemas: ["app"] } });
      assert.deepEqual([...sandbox.preData.failures, ...sandbox.postData.failures], []);

      // 真实恢复(runRestore,单事务):角色、成员关系、规则都在,限制性规则照样管着 authenticated
      const buf = readFileSync(dumpPath);
      const manifestFor = (r) =>
        parseManifest(JSON.stringify({
          schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "test", createdAt: "2026-12-12T00:00:00.000Z", projectName: "roles",
          database: {
            serverVersion: "17.6", pgDumpVersion: "test", schemas: ["app"], tableCount: 1, estimatedRowTotal: 2,
            tables: [{ schema: "app", name: "items", estimatedRows: 2 }], extensions: [], grants: [], ...(r ? { roles: r } : {}),
          },
          dump: { key: "k/dump.pgcustom", format: "custom", bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") },
          storage: null,
        }));
      const storeFor = (manifest, path) => ({
        createSnapshot: async () => { throw new Error("read-only"); },
        openSnapshot: async () => ({
          name: "snap",
          readManifest: async () => JSON.stringify(manifest),
          downloadDump: async (_m, dest) => {
            copyFileSync(path, dest);
            return { bytes: manifest.dump.bytes, sha256: manifest.dump.sha256 };
          },
          storageFiles: () => null,
        }),
      });
      const config = { databaseUrl: url(sourcePort), projectName: "roles", schemas: ["app"], storage: { bucket: "unused" } };
      await query(url(targetPort), API_ROLES_SQL);
      const restored = await runRestore(config, { store: storeFor(manifestFor(roles), dumpPath), targetDatabaseUrl: target(targetPort), confirmTarget: "localhost" });
      assert.equal(restored.databaseVerified, true);
      assert.match(restored.databaseChecks.find((c) => c.name === "database roles").detail, /2 role\(s\).*2 membership\(s\)/);
      const t = await query(url(targetPort), `select rolinherit, rolcanlogin from pg_roles where rolname = 'Team "A"'`);
      assert.deepEqual(t.rows[0], { rolinherit: false, rolcanlogin: false });
      // 表上的权限不在这份记录里(grants 为空):测试里手动给上,只看规则怎么约束
      await query(url(targetPort), "grant usage on schema app to authenticated; grant select on app.items to authenticated");
      const seen = await query(url(targetPort), "begin; set local role authenticated; select id from app.items order by id");
      assert.deepEqual(seen[2].rows.map((r) => r.id), [1], "the restrictive rule must still limit authenticated");
      const admin = await query(url(targetPort), `select admin_option from pg_auth_members where roleid = '"Team ""A"""'::regrole and member = 'app_staff'::regrole`);
      assert.equal(admin.rows[0].admin_option, true);

      // 旧快照(没有记录):不建角色,和之前一样失败,目标上什么都不留
      await query(url(failPort), API_ROLES_SQL);
      await assert.rejects(
        runRestore(config, { store: storeFor(manifestFor(undefined), dumpPath), targetDatabaseUrl: target(failPort), confirmTarget: "localhost" }),
        /role "(app_staff|Team "A")" does not exist/
      );
      assert.deepEqual(await roleNames(url(failPort), ["app_staff", "Team \"A\""]), []);

      // 建了角色、恢复却失败(规则用到备份外的 schema):回滚后角色撤掉
      await query(url(sourcePort), "create policy uses_helper on app.items for delete to app_staff using (helper.allowed())");
      const badDump = join(work, "bad.pgcustom");
      await x(pgDump, ["--format=custom", "--no-owner", "--no-privileges", "--schema=app", "--dbname", url(sourcePort), "-f", badDump]);
      const badBuf = readFileSync(badDump);
      const badManifest = { ...manifestFor(roles), dump: { key: "k/bad.pgcustom", format: "custom", bytes: badBuf.length, sha256: createHash("sha256").update(badBuf).digest("hex") } };
      await assert.rejects(
        runRestore(config, { store: storeFor(badManifest, badDump), targetDatabaseUrl: target(failPort), confirmTarget: "localhost" }),
        /helper/
      );
      assert.deepEqual(await roleNames(url(failPort), ["app_staff", "Team \"A\""]), []);

      // 撤之前核对:被同名角色顶替的、期间多了别的成员关系的,留着并说明
      await query(url(cleanupPort), API_ROLES_SQL);
      const replaced = await createRecordedRoles(url(cleanupPort), roles);
      await query(url(cleanupPort), `drop role "Team ""A"""; create role "Team ""A""" nologin; grant app_staff to service_role;`);
      const note = await dropCreatedRoles(url(cleanupPort), replaced);
      assert.match(note, /Team "A" \(it was replaced/);
      assert.match(note, /app_staff \(its memberships changed meanwhile \(service_role in app_staff\)\)/);
      assert.deepEqual(await roleNames(url(cleanupPort), ["app_staff", "Team \"A\""]), ["Team \"A\"", "app_staff"].sort());
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {})));
      rmSync(work, { recursive: true, force: true });
    }
  }
);
