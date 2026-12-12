// 访问规则(RLS 策略)点名的自建角色(policy-roles.ts):转储里没有 CREATE ROLE。备份时记下名字;演练在沙箱里
// 先建好,规则才建得出来;真实恢复不替用户建,写任何东西之前查目标,缺了就停下说明。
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
import { captureRoleNames, createRolesInSandbox, missingRolesMessage, rolesRequired, rolesSeenThroughout } from "../dist/policy-roles.js";
import { installSandboxShim, restoreDatabaseArtifact } from "../dist/restore-engine.js";
import { parseManifest } from "../dist/manifest.js";
import { renderRecoveryDoc } from "../dist/recovery-doc.js";
import { runRestore } from "../dist/restore.js";
import { runBackup } from "../dist/backup.js";
import { undumpedSchemasIn } from "../dist/drill.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

test("rolesSeenThroughout: every role any read saw, sorted; nothing recorded when there are none", () => {
  assert.deepEqual(rolesSeenThroughout(["b", "a"], ["a", "c"]), ["a", "b", "c"]);
  assert.equal(rolesSeenThroughout([], []), undefined);
});

test("missingRolesMessage: lists the SQL to run, with names quoted", () => {
  const message = missingRolesMessage(["app_staff", 'Team "A"']);
  assert.match(message, /create role "app_staff" nologin; create role "Team ""A""" nologin;/);
  assert.match(message, /same members and membership options/);
  assert.doesNotMatch(message, /grant /, "a plain GRANT would drop the source's membership options");
});

test("rolesRequired: Storage rule roles only when those rules are recreated", () => {
  const manifest = {
    database: { roles: ["app_staff"] },
    storagePolicies: {
      status: "included", tables: [],
      policies: [{ table: "objects", name: "p", permissive: true, command: "SELECT", roles: ["files_reader", "public", "authenticated"], using: "true", withCheck: null }],
    },
  };
  assert.deepEqual(rolesRequired(manifest, false), ["app_staff"]);
  assert.deepEqual(rolesRequired(manifest, true), ["app_staff", "files_reader"]);
  assert.deepEqual(rolesRequired({ database: {}, storagePolicies: { status: "skipped", reason: "x" } }, true), []);
});

test("missingRolesMessage: a name with control characters is shown escaped and left out of the SQL", () => {
  const message = missingRolesMessage(["ok_role", "bad\nrole"]);
  assert.match(message, /"bad\\nrole"/);
  assert.doesNotMatch(message, /\n/);
  assert.match(message, /create role "ok_role" nologin;\)/);
});

test("manifest: database.roles must be a list of names", () => {
  const base = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "t", createdAt: "2026-12-12T00:00:00.000Z", projectName: "p",
    database: { serverVersion: "17", pgDumpVersion: "17", schemas: ["public"], tableCount: 0, estimatedRowTotal: 0, tables: [] },
    dump: { key: "k", format: "custom", bytes: 1, sha256: "s" }, storage: null,
  };
  const withRoles = (roles) => JSON.stringify({ ...base, database: { ...base.database, roles } });
  assert.deepEqual(parseManifest(withRoles(["a", "b"])).database.roles, ["a", "b"]);
  assert.throws(() => parseManifest(withRoles([1])), /database\.roles/);
  assert.throws(() => parseManifest(withRoles([""])), /database\.roles/);
  assert.throws(() => parseManifest(withRoles({ roles: [] })), /database\.roles/);
});

test("undumpedSchemasIn: names user schemas the backup lacks, from each failure's server diagnostic only", () => {
  const failures = [
    'pg_restore: error: could not execute query: ERROR:  relation "shop.products" does not exist\nLINE 3: FROM shop.products\nCommand was: CREATE VIEW ...',
    'pg_restore: error: could not execute query: ERROR:  schema "shop_auth" does not exist\nCommand was: CREATE VIEW ...',
    'ERROR: schema "extensions" does not exist', 'ERROR: relation "auth.users" does not exist', 'ERROR: schema "pgmq" does not exist',
    'ERROR: schema "geo" does not exist',
    // 语句正文里带着分隔符和"ERROR:"字样:不算
    "ERROR:  permission denied for table t\nCommand was: SELECT 'x | ERROR: schema \"quoted\" does not exist';",
  ];
  assert.deepEqual(undumpedSchemasIn(failures, ["public"], ["geo"]), ["shop", "shop_auth"]);
  assert.deepEqual(undumpedSchemasIn(['ERROR: type "vector" does not exist'], ["public"], []), []);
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

const API_ROLES_SQL = "create role anon nologin; create role authenticated nologin; create role service_role nologin;";

test(
  "roles named in access rules: recorded at backup, created in the drill sandbox, and a restore stops before writing until the target has them",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-policy-roles-"));
    try {
      const [sourcePort, bareSandboxPort, sandboxPort, targetPort] = await Promise.all(Array.from({ length: 4 }, () => startPostgres(ids)));
      const url = (port) => `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      const target = (port) => `postgresql://postgres:pw@localhost:${port}/postgres`;
      await query(
        url(sourcePort),
        `${API_ROLES_SQL}
         create role app_staff nologin; create role "Team ""A""" nologin; create role unrelated nologin;
         grant app_staff to authenticated;
         create schema app;
         create table app.items (id int primary key, tenant int);
         insert into app.items values (1, 1), (2, 2);
         alter table app.items enable row level security;
         create policy everyone_reads on app.items for select to authenticated using (true);
         create policy staff_tenant on app.items as restrictive for select to app_staff using (tenant = 1);
         create policy team_write on app.items for update to "Team ""A""", authenticated using (true) with check (true);`
      );
      const sourceClient = new pg.Client({ connectionString: url(sourcePort) });
      await sourceClient.connect();
      assert.deepEqual(await captureRoleNames(sourceClient, ["app"]).finally(() => sourceClient.end()), ["Team \"A\"", "app_staff"]);

      // runBackup 把它们写进 manifest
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
      assert.deepEqual(backedUp.database.roles, ["Team \"A\"", "app_staff"]);
      // RECOVERY.md 在两种恢复步骤之前列出要先建的角色(含 Auth 的手册也看得到)
      const doc = renderRecoveryDoc(backedUp, { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
      assert.match(doc, /## Before restoring: roles the access rules use[\s\S]*"Team \\"A\\"", "app_staff"[\s\S]*same members and membership options/);
      assert.ok(doc.indexOf("## Before restoring: roles") < doc.indexOf("Restore the database"));

      // 沙箱:不建角色时规则建不出来(这就是之前演练失败的样子);照记录建好后全部建出来
      await installSandboxShim(url(bareSandboxPort), { authFunctions: true });
      const bare = await restoreDatabaseArtifact({ dumpPath, connString: url(bareSandboxPort), target: "sandbox", dumpedSchemas: ["app"], grants: { schemas: ["app"] } });
      assert.match(bare.postData.failures.join(" "), /role "(app_staff|Team "A")" does not exist/);
      await installSandboxShim(url(sandboxPort), { authFunctions: true });
      assert.deepEqual(await createRolesInSandbox(url(sandboxPort), backedUp.database.roles), ["Team \"A\"", "app_staff"]);
      const sandbox = await restoreDatabaseArtifact({ dumpPath, connString: url(sandboxPort), target: "sandbox", dumpedSchemas: ["app"], grants: { schemas: ["app"] } });
      assert.deepEqual([...sandbox.preData.failures, ...sandbox.postData.failures], []);

      // 真实恢复:目标上缺角色 → 写任何东西之前停下,给出语句;目标原样
      const buf = readFileSync(dumpPath);
      const manifest = parseManifest(JSON.stringify({ ...backedUp, dump: { ...backedUp.dump, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") } }));
      const store = {
        createSnapshot: async () => { throw new Error("read-only"); },
        openSnapshot: async () => ({
          name: "snap",
          readManifest: async () => JSON.stringify(manifest),
          downloadDump: async (_m, dest) => {
            copyFileSync(dumpPath, dest);
            return { bytes: manifest.dump.bytes, sha256: manifest.dump.sha256 };
          },
          storageFiles: () => null,
        }),
      };
      const config = { databaseUrl: url(sourcePort), projectName: "roles", schemas: ["app"], storage: { bucket: "unused" } };
      const restore = (extra = {}) => runRestore(config, { store, targetDatabaseUrl: target(targetPort), confirmTarget: "localhost", ...extra });
      await query(url(targetPort), `${API_ROLES_SQL} create role app_staff nologin;`);
      await assert.rejects(restore({ dryRun: true }), /role\(s\) the target doesn't have: "Team \\"A\\""\..*create role "Team ""A""" nologin;/s);
      await assert.rejects(restore(), /role\(s\) the target doesn't have: "Team \\"A\\""\..*Nothing was written/s);
      assert.equal((await query(url(targetPort), "select 1 from pg_namespace where nspname = 'app'")).rowCount, 0);
      assert.equal((await query(url(targetPort), `select 1 from pg_roles where rolname = 'Team "A"'`)).rowCount, 0, "the restore never creates roles");

      // 用户建好之后恢复照常,规则都在
      await query(url(targetPort), `create role "Team ""A""" nologin; grant app_staff to authenticated;`);
      const restored = await restore();
      assert.equal(restored.databaseVerified, true);
      const policies = await query(url(targetPort), "select polname from pg_policy order by 1");
      assert.deepEqual(policies.rows.map((r) => r.polname), ["everyone_reads", "staff_tenant", "team_write"]);
      // 用户照源库补了成员关系:限制性规则照样只让 authenticated 看到 tenant 1(表权限不在记录里,测试里手动给)
      await query(url(targetPort), "grant usage on schema app to authenticated; grant select on app.items to authenticated");
      const seen = await query(url(targetPort), "begin; set local role authenticated; select id from app.items order by id");
      assert.deepEqual(seen[2].rows.map((r) => r.id), [1]);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {})));
      rmSync(work, { recursive: true, force: true });
    }
  }
);
