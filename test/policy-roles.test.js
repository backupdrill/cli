// 访问规则(RLS 策略)点名的自建角色(policy-roles.ts):转储里没有 CREATE ROLE,恢复前要先把它们建成空角色,
// 否则 `CREATE POLICY … TO app_staff` 在演练和真实恢复里都建不出来。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { parsePolicyRoles } from "../dist/dump-sql.js";
import { createMissingRoles, createRolesSql, dropCreatedRoles, rolesForRestore, rolesToCreate } from "../dist/policy-roles.js";
import { installSandboxShim, restoreDatabaseArtifact } from "../dist/restore-engine.js";
import { resolvePgRestoreBin } from "../dist/pgbin.js";
import { undumpedSchemasIn } from "../dist/drill.js";

const x = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";

test("parsePolicyRoles: reads the TO list of every pg_dump policy form", () => {
  const sql = [
    "SET statement_timeout = 0;",
    "CREATE POLICY staff_read ON app.items FOR SELECT TO app_staff USING ((true));",
    'CREATE POLICY "Mixed Case" ON public."My Table" AS RESTRICTIVE TO "Team ""A""", authenticated USING ((id > 0)) WITH CHECK ((id > 0));',
    "CREATE POLICY ins ON public.t FOR INSERT TO app_staff, app_customer WITH CHECK ((true));",
    "CREATE POLICY everyone ON public.t USING ((true));",
    "CREATE POLICY bare ON public.t;",
    "",
  ].join("\n");
  const parsed = parsePolicyRoles(sql);
  assert.deepEqual(parsed.roles.sort(), ["Team \"A\"", "app_customer", "app_staff", "authenticated"].sort());
  assert.equal(parsed.policies, 5);
  assert.equal(parsed.unreadable, 0);
  // 认不出的形态如实计数,不猜
  assert.equal(parsePolicyRoles("CREATE POLICY x ON t TO y USING (true);\n").unreadable, 1);
});

test("rolesToCreate: skips PUBLIC, reserved pg_ names and Supabase platform roles", () => {
  assert.deepEqual(rolesToCreate(["app_staff", "pg_read_all_data", "supabase_admin", "public", "app_staff", "anon"]), ["anon", "app_staff"]);
});

test("undumpedSchemasIn: names user schemas the backup lacks, not platform or extension schemas", () => {
  const message =
    'ERROR: relation "shop.products" does not exist | ERROR: schema "shop_auth" does not exist | ' +
    'ERROR: schema "extensions" does not exist | ERROR: relation "auth.users" does not exist | ' +
    'ERROR: schema "pgmq" does not exist | ERROR: relation "public.v" does not exist | ERROR: schema "geo" does not exist';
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
const roleExists = async (url, name) => (await query(url, "select 1 from pg_roles where rolname = $1", [name])).rowCount === 1;

test(
  "policies naming custom roles restore once the roles are created first; they're removed if the restore doesn't commit",
  { skip: canRun ? false : "requires Docker + pg_dump", timeout: 240_000 },
  async () => {
    const ids = [];
    const work = mkdtempSync(join(tmpdir(), "bd-policy-roles-"));
    try {
      const [sourcePort, sandboxPort, bareSandboxPort, targetPort] = await Promise.all(Array.from({ length: 4 }, () => startPostgres(ids)));
      const url = (port) => `postgresql://postgres:pw@127.0.0.1:${port}/postgres`;
      await query(
        url(sourcePort),
        `create role anon nologin; create role authenticated nologin; create role service_role nologin;
         create role app_staff nologin; create role "Team ""A""" nologin;
         create schema app;
         create table app.items (id int primary key, owner text);
         insert into app.items values (1, 'x');
         alter table app.items enable row level security;
         create policy staff_read on app.items for select to app_staff using (true);
         create policy team_write on app.items for update to "Team ""A""", authenticated using (true) with check (true);
         create policy everyone on app.items for select using (owner = current_user);`
      );
      const dumpPath = join(work, "dump.pgcustom");
      await x(pgDump, ["--format=custom", "--no-owner", "--no-privileges", "--schema=app", "--dbname", url(sourcePort), "-f", dumpPath]);
      const bin = resolvePgRestoreBin();
      const needed = await rolesForRestore(bin, dumpPath, {
        storagePolicies: { status: "included", tables: [], policies: [{ table: "objects", name: "p", permissive: true, command: "SELECT", roles: ["files_reader", "public"], using: "true", withCheck: null }] },
      });
      assert.deepEqual(needed, { roles: ["Team \"A\"", "app_staff", "authenticated", "files_reader"].sort(), unreadable: 0 });

      // 不先建角色:沙箱里规则建不出来(这就是演练失败的样子)
      await installSandboxShim(url(bareSandboxPort), { authFunctions: true });
      const without = await restoreDatabaseArtifact({ dumpPath, connString: url(bareSandboxPort), target: "sandbox", dumpedSchemas: ["app"], grants: { schemas: ["app"] } });
      assert.match(without.postData.failures.join(" "), /role "(app_staff|Team "A")" does not exist/);

      // 先建:沙箱里全部建出来
      await installSandboxShim(url(sandboxPort), { authFunctions: true });
      const createdInSandbox = await createMissingRoles(url(sandboxPort), needed.roles);
      assert.deepEqual(createdInSandbox, ["Team \"A\"", "app_staff", "files_reader"].sort());
      const sandbox = await restoreDatabaseArtifact({ dumpPath, connString: url(sandboxPort), target: "sandbox", dumpedSchemas: ["app"], grants: { schemas: ["app"] } });
      assert.deepEqual([...sandbox.preData.failures, ...sandbox.postData.failures], []);
      const policies = await query(url(sandboxPort), "select polname, polroles::regrole[]::text[] as roles from pg_policy order by polname");
      assert.deepEqual(policies.rows.map((r) => r.polname), ["everyone", "staff_read", "team_write"]);
      const login = await query(url(sandboxPort), "select rolcanlogin from pg_roles where rolname = 'app_staff'");
      assert.equal(login.rows[0].rolcanlogin, false);

      // 真实目标(单事务):先建角色,恢复提交,规则都在
      await query(url(targetPort), "create role anon nologin; create role authenticated nologin; create role service_role nologin;");
      const created = await createMissingRoles(url(targetPort), needed.roles);
      const restored = await restoreDatabaseArtifact({ dumpPath, connString: url(targetPort), target: "supabase", grants: { schemas: ["app"] } });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      // 规则用着的角色撤不掉(DROP ROLE 被拒):判断错了也不会弄坏已提交的恢复
      assert.match((await dropCreatedRoles(url(targetPort), created)) ?? "", /still on the target/);
      assert.equal(await roleExists(url(targetPort), "app_staff"), true);

      // 没提交的恢复:新建的角色撤掉,目标回到原样
      await query(url(targetPort), "drop schema app cascade");
      await dropCreatedRoles(url(targetPort), created);
      const again = await createMissingRoles(url(targetPort), needed.roles);
      assert.deepEqual(again, created);
      assert.equal(await dropCreatedRoles(url(targetPort), again), null);
      for (const role of again) assert.equal(await roleExists(url(targetPort), role), false);

      // 一个事务里执行的写法(增量回放):名字里的引号和 $ 收不了 DO 块
      const odd = ["we'ird$$name", "x\\y", "app_staff"];
      await query(url(targetPort), `begin; ${createRolesSql(odd)} commit;`);
      for (const role of odd) assert.equal(await roleExists(url(targetPort), role), true);
      await query(url(targetPort), createRolesSql(odd)); // 已有的跳过,不报错
    } finally {
      await Promise.all(ids.map((id) => x("docker", ["rm", "-f", id]).catch(() => {})));
      rmSync(work, { recursive: true, force: true });
    }
  }
);
