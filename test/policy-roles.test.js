// 访问规则(RLS 策略)点名的自建角色(policy-roles.ts):转储里没有 CREATE ROLE。备份时记下名字,演练在沙箱里
// 先建好,规则才建得出来。真实恢复不替用户建也不提前拦:dry-run 提示缺哪些,真缺了失败回滚时报错给出语句;
// RECOVERY.md 在恢复步骤前列出来。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, createWriteStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { finished } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { captureRoleNames, missingRoleAdvice, missingRolesWarning, rolesSeenThroughout, storagePolicyRoles } from "../dist/policy-roles.js";
import { renderRecoveryDoc, renderRunbook } from "../dist/recovery-doc.js";
import { runRestore } from "../dist/restore.js";
import { parseManifest } from "../dist/manifest.js";
import { runBackup } from "../dist/backup.js";
import { drillDump, undumpedSchemasIn } from "../dist/drill.js";
import { AUTH_DDL, readableMemoryStore, sql, startPostgres } from "./auth-fixtures.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

test("rolesSeenThroughout: every role any read saw, sorted; nothing recorded when there are none", () => {
  assert.deepEqual(rolesSeenThroughout(["b", "a"], ["a", "c"]), ["a", "b", "c"]);
  assert.equal(rolesSeenThroughout([], []), undefined);
});

test("storagePolicyRoles: the custom roles the Storage rules name, without platform roles or PUBLIC", () => {
  const manifest = {
    storagePolicies: {
      status: "included", tables: [],
      policies: [{ table: "objects", name: "p", permissive: true, command: "SELECT", roles: ["files_reader", "public", "authenticated"], using: "true", withCheck: null }],
    },
  };
  assert.deepEqual(storagePolicyRoles(manifest), ["files_reader"]);
  assert.deepEqual(storagePolicyRoles({ storagePolicies: { status: "skipped", reason: "x" } }), []);
});

test("missingRolesWarning / missingRoleAdvice: name the roles and give SQL to paste; names with control characters are escaped and left out", () => {
  const warning = missingRolesWarning(["app_staff", 'Team "A"', "bad\nrole"]);
  assert.match(warning, /\(SQL Editor: create role "app_staff" nologin; create role "Team ""A""" nologin;\)/);
  assert.match(warning, /"bad\\nrole"/);
  assert.doesNotMatch(warning, /\n/);
  assert.match(warning, /same members as on the source/);

  const advice = missingRoleAdvice([
    'role "Team "A"" does not exist (statement: CREATE POLICY team_write ON app.items ...)',
    "relation \"x\" does not exist",
  ]);
  assert.match(advice, /name "Team \\"A\\"", which the target doesn't have/);
  assert.match(advice, /SQL Editor: create role "Team ""A""" nologin;/);
  assert.equal(missingRoleAdvice(['invalid input syntax for type uuid: "role "x" does not exist"']), "", "only the server's main error counts");
  // firstRestoreError 把语句接在同一行:先截掉语句再取名字;名字里带 `" does not exist` 也照原样取
  assert.match(
    missingRoleAdvice(['role "app_staff" does not exist (statement: CREATE POLICY p ON app.t TO app_staff USING ((note <> \'x" does not exist\'::text));)']),
    /SQL Editor: create role "app_staff" nologin;\)/
  );
  // 名字里带拼接用的分隔文字:说不准名字到哪为止,只点名不给语句
  const ambiguous = missingRoleAdvice(['role "foo" does not exist DETAIL: bar" does not exist']);
  assert.match(ambiguous, /which the target doesn't have/);
  assert.doesNotMatch(ambiguous, /SQL Editor/);
  assert.equal(missingRoleAdvice(['role "supabase_auth_admin" does not exist']), "", "no stand-in for a platform role");
  assert.match(missingRolesWarning(["files_reader"], "storage"), /Storage access rules .*fail after the database is restored/);
});

test("RECOVERY.md: lists the roles to create before the restore steps, database and Storage ones apart", () => {
  const manifest = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "t", createdAt: "2026-12-12T00:00:00.000Z", projectName: "p",
    database: { serverVersion: "17", pgDumpVersion: "17", schemas: ["app"], tableCount: 0, estimatedRowTotal: 0, tables: [], roles: ["app_staff", 'Team "A"'] },
    dump: { key: "k/dump.pgcustom", format: "custom", bytes: 1, sha256: "s" }, storage: null,
    storagePolicies: {
      status: "included", tables: [],
      policies: [{ table: "objects", name: "p", permissive: true, command: "SELECT", roles: ["files_reader", "app_staff", "authenticated"], using: "true", withCheck: null, functionSchemas: [] }],
    },
  };
  const doc = renderRecoveryDoc(parseManifest(JSON.stringify(manifest)), { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  const section = doc.indexOf("## Before restoring: roles the access rules use");
  assert.ok(section > 0 && section < doc.indexOf("## Restore the database"));
  assert.match(doc, /name roles made on the source project: ` app_staff `, ` Team "A" `\./);
  assert.match(doc, /The Storage access rules also name ` files_reader `\. Create it the same way/);
  const { roles: _r, ...noDatabaseRoles } = manifest.database;
  const storageOnly = renderRecoveryDoc(parseManifest(JSON.stringify({ ...manifest, database: noDatabaseRoles })), { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  assert.match(storageOnly, /The Storage access rules in this snapshot name roles made on the source project: ` app_staff `, ` files_reader `\.[\s\S]*with the same members as on the source/);
  const { roles: _dropped, ...withoutRoles } = manifest.database;
  const plain = renderRecoveryDoc(parseManifest(JSON.stringify({ ...manifest, database: withoutRoles, storagePolicies: undefined })), { snapshot: "s", bucket: "b", prefix: "p", projectName: "p" });
  assert.doesNotMatch(plain, /Before restoring: roles/);
  assert.match(doc, /run with `--dry-run` added,\nlists the ones the target doesn't have/);
  const drive = renderRunbook(parseManifest(JSON.stringify(manifest)), { snapshot: "s", projectName: "p", source: { kind: "drive", folderPath: "f" } });
  assert.match(drive, /## Before restoring: roles the access rules use/);
  assert.doesNotMatch(drive, /lists the ones the target doesn't have/);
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
    // 用户自建、名字像平台的 schema 照样算
    'ERROR: schema "graphql_reporting" does not exist',
    // 带点的 schema 名分不清哪段是 schema:不下结论
    'ERROR: relation "shop.old.items" does not exist',
    // 空白已被压过,名字不一定是原样:不下结论
    'ERROR: schema "client data" does not exist',
  ];
  assert.deepEqual(undumpedSchemasIn(failures, ["public"], ["geo"]), ["graphql_reporting", "shop", "shop_auth"]);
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

const API_ROLES_SQL = "create role anon nologin; create role authenticated nologin; create role service_role nologin;";

test(
  "roles named in access rules: recorded at backup and created in the drill sandbox so the rules are rebuilt",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-policy-roles-"));
    try {
      const sourcePort = await startPostgres(ids);
      const url = (port) => `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(
        url(sourcePort),
        `${API_ROLES_SQL}
         create role app_staff nologin; create role "Team ""A""" nologin; create role unrelated nologin; create role pgsodium_reports nologin;
         grant app_staff to authenticated;
         create schema app;
         create table app.items (id int primary key, tenant int);
         insert into app.items values (1, 1), (2, 2);
         alter table app.items enable row level security;
         create policy everyone_reads on app.items for select to authenticated using (true);
         create policy staff_tenant on app.items as restrictive for select to app_staff using (tenant = 1);
         create policy team_write on app.items for update to "Team ""A""", authenticated using (true) with check (true);
         create policy reports_read on app.items for select to pgsodium_reports using (true);`
      );
      const sourceClient = new pg.Client({ connectionString: url(sourcePort) });
      await sourceClient.connect();
      assert.deepEqual(await captureRoleNames(sourceClient, ["app"]).finally(() => sourceClient.end()), ["Team \"A\"", "app_staff", "pgsodium_reports"]);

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
      assert.deepEqual(backedUp.database.roles, ["Team \"A\"", "app_staff", "pgsodium_reports"]);

      // 走真正的演练入口:照记录在沙箱里建好角色,规则全部建出来,演练通过,报告里有这一项
      const manifest = parseManifest(JSON.stringify(backedUp));
      const report = await drillDump(dumpPath, manifest, "roles");
      assert.equal(report.pass, true, JSON.stringify(report.checks));
      const rolesCheck = report.checks.find((c) => c.name === "database roles");
      assert.equal(
        rolesCheck?.detail,
        'the access rules name 3 role(s) made on the source: "Team \\"A\\"", "app_staff", "pgsodium_reports". ' +
          "The drill created them to rebuild the rules. A restore into a new project needs them created there first, with the same members as on the source"
      );
      // 没有记录的旧快照:不建,和之前一样失败
      const { roles: _dropped, ...oldDatabase } = backedUp.database;
      // 同一个角色也被 Storage 规则点名:不能因此提前建出来,让旧快照的数据库规则蒙混过关
      const storagePolicies = {
        status: "included",
        tables: [{ table: "objects", columns: [{ name: "id", type: "uuid" }, { name: "bucket_id", type: "text" }] }],
        policies: [{ table: "objects", name: "staff files", permissive: true, command: "SELECT", roles: ["app_staff", "Team \"A\"", "pgsodium_reports"], using: "true", withCheck: null, functionSchemas: [] }],
      };
      const oldReport = await drillDump(dumpPath, parseManifest(JSON.stringify({ ...backedUp, database: oldDatabase, storagePolicies })), "old");
      assert.equal(oldReport.pass, false);
      assert.match(oldReport.checks.find((c) => c.name === "post-data objects")?.detail ?? "", /3 failed: .*role "[^"]+" does not exist/);
      // Storage 规则的角色是在数据库恢复之后才建的
      assert.match(oldReport.checks.find((c) => c.name === "storage roles")?.detail ?? "", /^the Storage access rules name 3 role\(s\).*with the same members as on the source$/);
      const storageCheck = oldReport.checks.find((c) => c.name === "storage access rules");
      assert.equal(storageCheck?.pass, true, JSON.stringify(oldReport.checks));

      // 真实恢复:目标上缺角色 → dry-run 提示但不拦(可能由要装的扩展建出来);真恢复失败回滚,报错给出语句,
      // 目标原样,也不替用户建角色
      const targetPort = await startPostgres(ids);
      const target = `postgresql://postgres:pw@localhost:${targetPort}/postgres`;
      const buf = readFileSync(dumpPath);
      const restorable = parseManifest(JSON.stringify({
        ...backedUp, dump: { ...backedUp.dump, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") },
      }));
      let current = restorable;
      const store = {
        createSnapshot: async () => { throw new Error("read-only"); },
        openSnapshot: async () => ({
          name: "snap",
          readManifest: async () => JSON.stringify(current),
          downloadDump: async (_m, dest) => {
            copyFileSync(dumpPath, dest);
            return { bytes: restorable.dump.bytes, sha256: restorable.dump.sha256 };
          },
          storageFiles: () => null,
        }),
      };
      const config = { databaseUrl: url(sourcePort), projectName: "roles", schemas: ["app"], storage: { bucket: "unused" } };
      const restore = (extra = {}) => runRestore(config, { store, targetDatabaseUrl: target, confirmTarget: "localhost", ...extra });
      await sql(url(targetPort), `${API_ROLES_SQL} create role app_staff nologin; create role pgsodium_reports nologin;`);
      const warnings = [];
      const stderr = console.error;
      console.error = (...args) => warnings.push(args.join(" "));
      try {
        await restore({ dryRun: true });
      } finally {
        console.error = stderr;
      }
      assert.match(warnings.join("\n"), /role\(s\) the target doesn't have: "Team \\"A\\""\..*create role "Team ""A""" nologin;/);
      await assert.rejects(restore(), /role "Team "A"" does not exist.*rolled back.*SQL Editor: create role "Team ""A""" nologin;/s);
      assert.equal((await sql(url(targetPort), "select 1 from pg_namespace where nspname = 'app'")).rowCount, 0);
      assert.equal((await sql(url(targetPort), `select 1 from pg_roles where rolname = 'Team "A"'`)).rowCount, 0, "the restore never creates roles");
      // 没记角色的旧快照:失败时同样给出语句
      const { roles: _old, ...oldDb } = restorable.database;
      current = parseManifest(JSON.stringify({ ...restorable, database: oldDb }));
      await assert.rejects(restore(), /SQL Editor: create role "Team ""A""" nologin;/);

      // 用户建好之后恢复照常,规则都在。记录里多出一个归档没用到的角色(备份期间新加的规则):不拦
      await sql(url(targetPort), `create role "Team ""A""" nologin; grant app_staff to authenticated;`);
      current = parseManifest(JSON.stringify({ ...restorable, database: { ...restorable.database, roles: [...restorable.database.roles, "added_later"] } }));
      const restored = await restore();
      assert.equal(restored.databaseVerified, true);
      const policies = await sql(url(targetPort), "select polname from pg_policy order by 1");
      assert.deepEqual(policies.rows.map((r) => r.polname), ["everyone_reads", "reports_read", "staff_tenant", "team_write"]);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {})));
      rmSync(work, { recursive: true, force: true });
    }
  }
);

test(
  "a restore that also writes the Auth users and runs into a missing role rolls back and names the role with the SQL",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async () => {
    const ids = [];
    try {
      const [sourcePort, targetPort] = await Promise.all([startPostgres(ids), startPostgres(ids)]);
      const url = (port) => `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await sql(url(sourcePort), `${AUTH_DDL} ${API_ROLES_SQL}
        create role app_staff nologin;
        insert into auth.users (id, email) values ('11111111-1111-1111-1111-111111111111', 'a@example.test');
        create table public.items (id int primary key);
        alter table public.items enable row level security;
        create policy staff_read on public.items for select to app_staff using (true);`);
      const config = { databaseUrl: url(sourcePort), projectName: "roles-auth", schemas: ["public"], storage: { bucket: "unused" } };
      const mem = readableMemoryStore();
      await runBackup({ ...config, auth: "default" }, { store: mem.store });
      assert.equal(mem.manifest().auth.status, "included");
      assert.deepEqual(mem.manifest().database.roles, ["app_staff"]);

      await sql(url(targetPort), `${AUTH_DDL} ${API_ROLES_SQL}`);
      const target = `postgresql://postgres:pw@localhost:${targetPort}/postgres`;
      await assert.rejects(
        runRestore(config, { store: mem.store, targetDatabaseUrl: target, confirmTarget: "localhost" }),
        /role "app_staff" does not exist.*rolled back.*SQL Editor: create role "app_staff" nologin;/s
      );
      assert.equal((await sql(url(targetPort), "select count(*)::int as n from auth.users")).rows[0].n, 0);
      assert.equal((await sql(url(targetPort), "select to_regclass('public.items') as t")).rows[0].t, null);
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {})));
    }
  }
);
