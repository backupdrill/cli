import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import { deleteBucketSql, parseCatalog, parseDigests, planRestore, replayChain } from "../dist/lib.js";
import { MAX_COPY_HEADER } from "../dist/dump-sql.js";
import { addedConstraints, commentTarget, createdObjects, extractCopyBlocks, parseConstraintComment, parseSequenceFile, parseTocLine, reconcileSql, sequenceGuardSql } from "../dist/incr/replay.js";
import { pgRestoreOutput, quoteIdent } from "../dist/restore-engine.js";

test("删除桶 SQL 与 worker 的文本契约一致", () => {
  assert.equal(deleteBucketSql(['t."id"'], { kind: "int_shift20" }), '((t."id")::pg_catalog.int8 OPERATOR(pg_catalog.>>) 20::pg_catalog.int4)');
  const part = (c) => `pg_catalog.octet_length(pg_catalog.format('%s'::pg_catalog.text, ${c})) OPERATOR(pg_catalog.||) ':'::pg_catalog.text ` +
    `OPERATOR(pg_catalog.||) pg_catalog.format('%s'::pg_catalog.text, ${c})`;
  assert.equal(deleteBucketSql(['"a"', 't."b"'], { kind: "md5_4096" }),
    `(('x'::pg_catalog.text OPERATOR(pg_catalog.||) pg_catalog.substr(pg_catalog.md5(pg_catalog.concat_ws(','::pg_catalog.text, ` +
    `${part('"a"')}, ${part('t."b"')})), 1::pg_catalog.int4, 3::pg_catalog.int4))::bit(12)::int)::bigint`);
  assert.throws(() => deleteBucketSql([], { kind: "md5_4096" }), /at least one/);
  assert.throws(() => deleteBucketSql(["a", "b"], { kind: "int_shift20" }), /one integer/);
});

test("TOC 区分数据、主键候选、外键和独立 CHECK,保留含空格的名字和属主", () => {
  assert.equal(parseTocLine("; 123 entries"), null);
  assert.equal(parseTocLine(""), null);
  const entries = [
    ["3301; 0 16420 TABLE DATA demo schema my table app owner", 3301, 16420, "TABLE DATA", "demo schema my table app owner"],
    ["3302; 2606 16421 CONSTRAINT public items pkey app owner", 3302, 16421, "CONSTRAINT", "public items pkey app owner"],
    ["3303; 2606 16422 FK CONSTRAINT public items fk app owner", 3303, 16422, "FK CONSTRAINT", "public items fk app owner"],
    ["3304; 2606 16423 CHECK CONSTRAINT public items ck app owner", 3304, 16423, "CHECK CONSTRAINT", "public items ck app owner"],
    ["3305; 0 16424 MATERIALIZED VIEW DATA public items_sum app owner", 3305, 16424, "MATERIALIZED VIEW DATA", "public items_sum app owner"],
  ];
  for (const [line, id, oid, type, description] of entries) {
    assert.deepEqual(parseTocLine(line), { line, id, oid, type, description });
  }
});

test("跳过的索引、触发器、策略、规则都认得出,它们的注释跟着跳过", () => {
  // 每个条目一条语句:只认最上面那条
  const created = [
    "CREATE INDEX profiles_auth_idx ON public.profiles USING btree (auth.valid((handle)::text));",
    'CREATE UNIQUE INDEX "Odd idx" ON ONLY "My Schema".t USING btree (x);',
    "CREATE TRIGGER audit AFTER INSERT OR UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION auth.audit();",
    'CREATE POLICY "owner only" ON public.profiles TO authenticated USING ((auth.uid() = id));',
    "CREATE RULE keep AS\n    ON DELETE TO public.profiles DO INSTEAD NOTHING;",
  ].flatMap((statement) => createdObjects(`--\n-- Name: x\n--\n\n${statement}\n`));
  assert.deepEqual(created, [
    "index\0public\0profiles_auth_idx", "index\0My Schema\0Odd idx",
    "trigger\0public\0profiles\0audit", "policy\0public\0profiles\0owner only", "rule\0public\0profiles\0keep",
  ]);
  // 带引号的列名里有分号;策略的多行字符串里写着一行 CREATE INDEX:都只认条目最上面那条语句
  assert.deepEqual(createdObjects('CREATE TRIGGER audit AFTER UPDATE OF "changed;at" ON public.profiles FOR EACH ROW WHEN ((new.note <> \'a;b\'::text)) EXECUTE FUNCTION auth.audit();\n'),
    ["trigger\0public\0profiles\0audit"]);
  assert.deepEqual(createdObjects("CREATE POLICY p ON public.profiles USING ((note <> 'x\nCREATE INDEX other_idx ON public.other USING btree (id)\n'::text));\n"),
    ["policy\0public\0profiles\0p"]);
  assert.deepEqual(createdObjects("SELECT 1;\nCREATE INDEX hidden ON public.t USING btree (x);\n"), []);
  // 一长串成对的引号、最后对不上:一遍扫完就返回,不会回溯卡住
  const started = Date.now();
  assert.deepEqual(createdObjects(`CREATE TRIGGER t AFTER UPDATE OF ${'"a""'.repeat(5000)}x" ON nothing_here;\n`), []);
  assert.deepEqual(createdObjects(`CREATE TRIGGER t AFTER UPDATE OF ${"'b''".repeat(5000)} ON`), []);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  // 带引号、引号里有分号的会话设置算开头的设置,后面的语句照常认
  assert.deepEqual(createdObjects("SET default_tablespace = 'app;indexes';\n\nCREATE INDEX i ON public.t USING btree (x);\n"), ["index\0public\0i"]);
  for (const [comment, target] of [
    ["COMMENT ON INDEX public.profiles_auth_idx IS 'x';\n", "index\0public\0profiles_auth_idx"],
    ["COMMENT ON TRIGGER audit ON public.profiles IS 'x';\n", "trigger\0public\0profiles\0audit"],
    ['COMMENT ON POLICY "owner only" ON public.profiles IS NULL;\n', "policy\0public\0profiles\0owner only"],
    ["COMMENT ON RULE keep ON public.profiles IS E'a\\nb';\n", "rule\0public\0profiles\0keep"],
    ["COMMENT ON CONSTRAINT c ON public.profiles IS 'x';\n", "table\0public\0profiles\0c"],
    ["COMMENT ON INDEX public.i IS 'x';\nSELECT 1;", null],
    ["COMMENT ON TABLE public.profiles IS 'x';\n", null],
  ]) assert.equal(commentTarget(comment), target, comment);
});

test("跳过的 post-data 条目里加的表约束(外键、CHECK、唯一)都认得出,约束注释跟着跳过", () => {
  assert.deepEqual(addedConstraints(`--\n-- Name: t c\n--\n\nALTER TABLE ONLY public.profiles\n    ADD CONSTRAINT profiles_user_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id);\n`),
    ["table\0public\0profiles\0profiles_user_fkey"]);
  assert.deepEqual(addedConstraints(`ALTER TABLE "My Schema"."my table"\n    ADD CONSTRAINT "has ""quote""" CHECK (auth.ok(x)) NOT VALID;\n`),
    ["table\0My Schema\0my table\0has \"quote\""]);
  assert.deepEqual(addedConstraints(`ALTER DOMAIN public.handle\n    ADD CONSTRAINT handle_ok CHECK (auth.valid(VALUE)) NOT VALID;\n`),
    ["domain\0public\0handle\0handle_ok"]);
  assert.deepEqual(addedConstraints("CREATE INDEX i ON public.t (x);\n"), []);
});

test("约束注释只识别单条表约束注释,保留带引号的标识符", () => {
  assert.deepEqual(parseConstraintComment("COMMENT ON CONSTRAINT profile_fk ON public.profiles IS 'owner''s profile';\n"), {
    on: "table", schema: "public", name: "profiles", constraint: "profile_fk",
  });
  assert.deepEqual(parseConstraintComment("COMMENT ON CONSTRAINT handle_ok ON DOMAIN public.handle IS 'checked';\n"), {
    on: "domain", schema: "public", name: "handle", constraint: "handle_ok",
  });
  assert.deepEqual(parseConstraintComment(`-- archive header
SET standard_conforming_strings = on;

COMMENT ON CONSTRAINT "user ""reference""" ON "app schema"."user profiles" IS E'first\\nsecond';

-- PostgreSQL database dump complete
`), { on: "table", schema: "app schema", name: "user profiles", constraint: 'user "reference"' });
  for (const sql of [
    "COMMENT ON CONSTRAINT profile_fk ON profiles IS 'owner';",
    "COMMENT ON CONSTRAINT profile_fk ON public.profiles IS 'unterminated;",
    "COMMENT ON CONSTRAINT profile_fk ON public.profiles IS 'owner';\nSELECT 1;",
    "COMMENT ON CONSTRAINT profile_fk ON public.profiles IS 'owner';\n-- end\rSELECT 1;",
    "COMMENT ON TABLE public.profiles IS 'notes\nCOMMENT ON CONSTRAINT profile_fk ON public.profiles IS NULL;';",
  ]) assert.equal(parseConstraintComment(sql), null, sql);
});

async function* chunks(text, size) {
  const data = Buffer.from(text);
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size);
}

test("基线 COPY 在每个字节位置切块都能转发多张表", async () => {
  const first = "\\\\.\t雪🌱\n\\N\tline\\ncontinued\n\t\n";
  const last = "\\\\.\nback\\\\slash\n";
  const script = "-- header\n\\restrict token\nSET statement_timeout = 0;\n" +
    'COPY "schema space"."a""b" ("new\nFROM stdin;\n\\.\nline", id) FROM stdin;\n' + first + "\\.\n" +
    "\n-- between blocks\nSET search_path = public, pg_catalog;\nSELECT 'ignored';\n" +
    "COPY public.empty  FROM stdin;\n\\.\n" +
    "COPY public.items (note) FROM stdin;\n" + last + "\\.\n\n-- footer\n\\unrestrict token\n";
  const bytes = Buffer.from(script);
  const expected = [
    { table: { schema: "schema space", name: 'a"b' }, columns: ["new\nFROM stdin;\n\\.\nline", "id"], data: Buffer.from(first) },
    { table: { schema: "public", name: "empty" }, columns: [], data: Buffer.alloc(0) },
    { table: { schema: "public", name: "items" }, columns: ["note"], data: Buffer.from(last) },
  ];
  async function check(source, label) {
    const out = [];
    let current;
    let rows;
    const count = await extractCopyBlocks(source, async (header) => {
      assert.equal(current, undefined);
      current = header;
      rows = [];
    }, async (data) => {
      assert.ok(current);
      rows.push(data);
    }, async () => {
      assert.ok(current);
      out.push({ ...current, data: Buffer.concat(rows) });
      current = undefined;
    });
    assert.equal(current, undefined);
    assert.equal(count, expected.length, label);
    assert.deepEqual(out, expected, label);
  }
  for (let at = 0; at <= bytes.length; at++) {
    const source = (async function* () { yield bytes.subarray(0, at); yield bytes.subarray(at); })();
    await check(source, `split at byte ${at}`);
  }
  await check(chunks(script, 1), "single-byte chunks");
});

test("基线 COPY 拒绝截断、块尾多余数据、CR 和超长的表头", async () => {
  const header = "COPY public.items (note) FROM stdin;\n";
  const complete = header + "one\n\\.\n";
  const noop = async () => {};
  assert.equal(await extractCopyBlocks(chunks("-- no table data\n", 3), noop, noop, noop), 0);
  for (const [script, message] of [
    [header + "one\n\\.", /missing COPY terminator/],
    [complete + header + "two\n", /missing COPY terminator/],
    [complete + "two\n", /unexpected data after the last COPY block/],
    [complete + "two", /unexpected data after the last COPY block/],
    [complete + "COPY public.items", /incomplete COPY header/],
    [header + "one\rtwo\n\\.\n", /unexpected carriage return/],
    [header + "one\n\\.\r\n", /unexpected carriage return/],
  ]) {
    await assert.rejects(extractCopyBlocks(chunks(script, 3), noop, noop, noop), message);
  }
  const oversized = `COPY public.items ("${"x".repeat(MAX_COPY_HEADER)}") FROM stdin;\n`;
  await assert.rejects(extractCopyBlocks(chunks(oversized, 64 * 1024), noop, noop, noop), /COPY header is too long/);
});

const run = promisify(execFile);
const pgDump = process.env.BACKUPDRILL_PG_DUMP || "pg_dump";
const pgRestore = process.env.BACKUPDRILL_PG_RESTORE || "pg_restore";
const psql = process.env.BACKUPDRILL_PSQL || "psql";
const image = "postgres:17-alpine";
const dockerSkip = await (async () => {
  for (const [tool, args, why] of [
    ["docker", ["version"], "requires a reachable Docker daemon"],
    ["docker", ["image", "inspect", image], `requires a local ${image} image`],
    ...[pgDump, pgRestore, psql].map((tool) => [tool, ["--version"], `requires ${tool}`]),
  ]) {
    try { await run(tool, args); }
    catch { return why; }
  }
  return false;
})();

const options = { env: { ...process.env, PGPASSWORD: "replay-test", PGCLIENTENCODING: "UTF8", LC_ALL: "C" } };
const sql = async (url, query) => (await run(psql, ["-XqAtw", "-v", "ON_ERROR_STOP=1", "-d", url, "-c", query], options)).stdout;
const identList = (columns) => columns.map(quoteIdent).join(", ");
const relation = ({ schema, name }) => `${quoteIdent(schema)}.${quoteIdent(name)}`;
const sha = (data) => createHash("sha256").update(data).digest("hex");
const u = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const copyQuery = (url, query) => sql(url, `COPY (${query}) TO STDOUT`);
const root = "test-backups/demo";
const chainId = u(100);
const source = { projectRef: "abcdefghijklmnopqrst", databaseOid: 1, generation: "fixture" };
const namespace = { endpoint: "", bucket: "test-backups", prefix: "test-backups", project: "demo" };
const publicDatabase = { schemas: ["public"], extensions: [] };
const authUid = "CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$";

async function catalogOfSource(url) {
  const raw = await sql(url, `SET search_path = pg_catalog;
    SELECT json_build_object(
      'timezone', current_setting('TimeZone'), 'lcMonetary', current_setting('lc_monetary'),
      'sessionSettings', json_build_object('timezone', current_setting('TimeZone'), 'dateStyle', current_setting('DateStyle'),
        'intervalStyle', current_setting('IntervalStyle'), 'byteaOutput', current_setting('bytea_output'))::text,
      'datcollate', d.datcollate, 'datctype', d.datctype, 'serverVersionNum', current_setting('server_version_num')::int,
      'tables', (SELECT json_agg(json_build_object(
        'oid', c.oid::int8, 'schema', n.nspname, 'name', c.relname, 'relkind', c.relkind, 'relpersistence', c.relpersistence,
        'relfilenode', c.relfilenode::text, 'dataBytes', pg_relation_size(c.oid), 'pkName', p.conname,
        'pkColumns', CASE WHEN p.oid IS NOT NULL THEN ARRAY(SELECT a.attname FROM unnest(p.conkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum ORDER BY k.ord) END,
        'columns', ARRAY(SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum),
        'pkHasGenerated', false, 'shapeFp', md5(c.oid::text), 'rowCount', '0',
        'bucketing', CASE WHEN p.oid IS NOT NULL THEN json_build_object('kind', CASE WHEN c.relname = 'events' THEN 'int_shift20' ELSE 'md5_4096' END) END,
        'checks', COALESCE((SELECT json_agg(json_build_object('name', ch.conname, 'def', pg_get_constraintdef(ch.oid), 'validated', ch.convalidated))
          FROM pg_constraint ch WHERE ch.conrelid = c.oid AND ch.contype = 'c'), '[]'::json)) ORDER BY c.oid)
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_constraint p ON p.conrelid = c.oid AND p.contype = 'p'
        WHERE n.nspname = 'public' AND c.relkind = 'r'))
    FROM pg_database d WHERE d.datname = current_database()`);
  const catalog = JSON.parse(raw);
  for (const table of catalog.tables) table.rowCount = (await sql(url, `SELECT count(*) FROM ONLY ${relation(table)}`)).trim();
  return catalog;
}

async function fixture(dir, url) {
  const paths = new Map();
  async function save(key, data) {
    const path = join(dir, `artifact-${paths.size}`);
    await writeFile(path, data);
    paths.set(key, path);
    return { key, sha256: sha(data), bytes: Buffer.byteLength(data) };
  }
  async function dump(key, schemaOnly) {
    const args = ["-w", "-d", url, "-n", "public", "-Fc"];
    if (!schemaOnly) {
      // 基线经由管道写出,归档不带数据偏移,和流式上传一样。
      const { stdout } = await run(pgDump, args, { ...options, encoding: "buffer" });
      return save(key, stdout);
    }
    const path = join(dir, `artifact-${paths.size}`);
    await run(pgDump, [...args, "-f", path, "--schema-only"], options);
    const data = await readFile(path);
    paths.set(key, path);
    return { key, sha256: sha(data), bytes: data.length };
  }
  const inputs = {
    async localPath({ key, sha256 }) {
      assert.ok(paths.has(key), key);
      const path = paths.get(key);
      if (sha256 !== null) assert.equal(sha(await readFile(path)), sha256, key);
      return path;
    },
  };
  const records = (copy) => copy ? copy.split("\n").slice(0, -1) : [];
  const baseCatalog = await catalogOfSource(url);
  const baseDumpRef = await dump(`${root}/point-0/dump.pgcustom`, false);
  const baseCatalogRef = await save(`${root}/.incr/meta/point-0/catalog.json.gz`, gzipSync(JSON.stringify(baseCatalog)));
  const baseManifest = {
    schemaVersion: 2, tool: "backupdrill-cli", toolVersion: "1.0.0", createdAt: "2026-01-01T00:00:00.000Z",
    projectName: "Demo", sourceProjectRef: source.projectRef,
    database: {
      schemas: ["public"], serverVersion: "17", pgDumpVersion: "17", tableCount: baseCatalog.tables.length,
      estimatedRowTotal: 12, tables: baseCatalog.tables.map(({ schema, name, rowCount }) => ({ schema, name, estimatedRows: Number(rowCount) })),
    },
    dump: { ...baseDumpRef, format: "custom" }, storage: null,
  };
  const baseRef = await save(`${root}/point-0/manifest.json`, JSON.stringify(baseManifest));
  const base = { name: "point-0", manifestKey: baseRef.key, manifestSha256: baseRef.sha256 };
  await save(`${root}/.incr/chains/${chainId}/base.json`, JSON.stringify({ chainId, base, cursor: "10", source, namespace }));

  const changes = new Map([
    ["renamed items", { before: "items", deletion: `id = '${u(2)}'`, rows: `id in ('${u(1)}','${u(3)}')` }],
    ["events", { before: "events", deletion: "id in (-1, 2)", rows: "id in (3, 4)" }],
    ["pairs", { before: "pairs", deletion: "_bd_bucket = 'x' and flag", rows: "_bd_bucket = 'y' or _bd_bucket = 'z'" }],
    // 源库默认 bytea_output = escape、目标库默认 hex:删除桶号按主键文本取哈希,回放必须用源库的格式
    ["blobs", { before: "blobs", deletion: "k = '\\x01'::bytea", rows: "k in ('\\x02'::bytea, '\\x03'::bytea)" }],
    // citext 的 = 在 extensions schema 里,回放会话的 search_path 只有 pg_catalog
    ["tags", { before: "tags", deletion: "name::text = 'Beta'", rows: "name::text in ('Alpha', 'Delta')" }],
    // ltree 没有到 text 的隐式转换,不带 schema 的 = 在只有 pg_catalog 的 search_path 下根本找不到
    ["paths", { before: "paths", deletion: "path::text = 'top.b'", rows: "path::text in ('top.a', 'top.d')" }],
  ]);
  for (const change of changes.values()) {
    const table = baseCatalog.tables.find(({ name }) => name === change.before);
    const bucket = deleteBucketSql(table.pkColumns.map(quoteIdent), table.bucketing);
    change.deletedBuckets = records(await copyQuery(url, `SELECT DISTINCT ${bucket} FROM ONLY ${relation(table)} WHERE ${change.deletion}`));
  }
  await sql(url, `
    ALTER TABLE public.items RENAME TO "renamed items";
    UPDATE public."renamed items" SET units = 15, note = E'line\\n雪🌱' WHERE id = '${u(1)}';
    INSERT INTO public."renamed items" (id, units, note) VALUES ('${u(3)}', 11, E'\\\\.');
    SET session_replication_role = replica;
    DELETE FROM public."renamed items" WHERE id = '${u(2)}';
    RESET session_replication_role;
    DELETE FROM public.events WHERE id in (-1, 2);
    UPDATE public.events SET payload = 'updated' WHERE id = 3;
    INSERT INTO public.events (id, payload) VALUES (4, 'added');
    DELETE FROM public.pairs WHERE _bd_bucket = 'x' and flag;
    UPDATE public.pairs SET payload = E'changed\\tvalue' WHERE _bd_bucket = 'y';
    INSERT INTO public.pairs VALUES ('z', false, NULL);
    INSERT INTO public.plain VALUES (NULL, 'new full image');
    DELETE FROM public.blobs WHERE k = '\\x01';
    UPDATE public.blobs SET v = 'new' WHERE k = '\\x02';
    INSERT INTO public.blobs VALUES ('\\x03', 'added');
    DELETE FROM public.tags WHERE name::text = 'Beta';
    UPDATE public.tags SET n = 10 WHERE name::text = 'Alpha';
    INSERT INTO public.tags VALUES ('Delta', 4);
    DELETE FROM public.paths WHERE path::text = 'top.b';
    UPDATE public.paths SET n = 10 WHERE path::text = 'top.a';
    INSERT INTO public.paths VALUES ('top.d', 4);
    CREATE TABLE public.added (id integer PRIMARY KEY, twice integer GENERATED ALWAYS AS (id * 2) STORED);
    INSERT INTO public.added (id) VALUES (1), (3);
    SELECT pg_catalog.setval('public.example_seq', 47, false);
    REFRESH MATERIALIZED VIEW public.z_summary;
    REFRESH MATERIALIZED VIEW public.a_summary;
  `);

  const targetCatalog = await catalogOfSource(url);
  const targetMeta = `${root}/.incr/meta/point-1`;
  const schemaRef = await dump(`${targetMeta}/schema.pgcustom`, true);
  const catalogRef = await save(`${targetMeta}/catalog.json.gz`, gzipSync(JSON.stringify(targetCatalog)));
  const digests = { encoding: "decimal-string-v1", tables: {} };
  const tables = [];
  for (const table of targetCatalog.tables) {
    const { oid, name, columns, pkColumns } = table;
    const ref = `${root}/point-1/tables/${oid}`;
    const from = `FROM ONLY ${relation(table)}`;
    const cols = identList(columns);
    const change = changes.get(name);
    if (pkColumns) {
      const bucket = deleteBucketSql(pkColumns.map(quoteIdent), table.bucketing);
      const pk = identList(pkColumns);
      const changesWhere = change ? `WHERE ${change.rows}` : "";
      async function sums(where = "") {
        const rows = records(await copyQuery(url, `SELECT ${bucket}, count(*), sum(hashtextextended(row(${pk})::text, 1)::numeric),
          sum(hashtextextended(row(${pk})::text, 3)::numeric) ${from} ${where} GROUP BY 1`));
        return Object.fromEntries(rows.map((row) => {
          const [b, n, pk1, pk2] = row.split("\t");
          return [b, { n, pk1, pk2 }];
        }));
      }
      digests.tables[oid] = { buckets: await sums(), ...(change ? { delta: await sums(changesWhere) } : {}) };
    }
    if (!change) {
      const full = await copyQuery(url, `SELECT ${cols} ${from}`);
      tables.push({ oid, mode: "full", reason: pkColumns ? "new_table" : "no_pk",
        full: { ...await save(`${ref}.full.copy.gz`, gzipSync(full)), count: records(full).length, columns } });
      continue;
    }
    const bucket = deleteBucketSql(pkColumns.map(quoteIdent), table.bucketing);
    const pk = identList(pkColumns);
    const rows = await copyQuery(url, `SELECT ${cols} ${from} WHERE ${change.rows}`);
    // 测试数据很小,不等桶较多时用整表主键,同时保留已删空的桶号。
    const buckets = [...new Set([...change.deletedBuckets, ...Object.keys(digests.tables[oid].buckets)])];
    const keep = await copyQuery(url, `SELECT ${bucket}, ${pk} ${from}`);
    tables.push({ oid, mode: "rows", rows: { ...await save(`${ref}.rows.copy.gz`, gzipSync(rows)), count: records(rows).length, columns },
      pk: { ...await save(`${ref}.pk.copy.gz`, gzipSync(keep)), buckets } });
  }
  const sequenceNames = ["public.events_serial_seq", "public.example_seq"];
  const sequencesRef = await save(`${root}/point-1/sequences.sql`, (await Promise.all(sequenceNames.map(async (name) =>
    sql(url, `SELECT format('SELECT pg_catalog.setval(%L, %s, %s);', '${name}', last_value, is_called::text) FROM ${name}`)))).join(""));
  const digestsRef = await save(`${targetMeta}/digests.json.gz`, gzipSync(JSON.stringify(digests)));
  const manifest = {
    schemaVersion: 3, kind: "incremental", database: {
      schemas: ["public"], tableCount: tables.length, grants: [],
      // 和 worker 写端一样记源库装着的版本
      extensions: JSON.parse(await sql(url, `SELECT json_agg(json_build_object('name', extname, 'version', extversion, 'schema', 'extensions')
        ORDER BY extname) FROM pg_extension WHERE extname IN ('citext', 'ltree')`)),
    },
    chain: { chainId, depth: 1, cursor: "20", snapshotXmax: "21", source, namespace, hashVersion: 1,
      formats: { digests: "decimal-string-v1" }, parent: { ...base, cursor: "10" }, base: { ...base, catalog: baseCatalogRef },
      meta: { schema: schemaRef, catalog: catalogRef, digests: digestsRef } },
    tables, sequences: sequencesRef, auth: null, dump: null, storage: null,
  };
  const targetRef = await save(`${root}/point-1/manifest.json`, JSON.stringify(manifest));
  const plan = await planRestore({
    readManifestText: (key) => readFile(paths.get(key), "utf8"), readStatus: async () => null,
  }, targetRef.key, targetRef.sha256, async (ref) => parseCatalog(gunzipSync(await readFile(await inputs.localPath(ref))).toString("utf8")),
  { prefix: namespace.prefix, project: namespace.project });
  const reconcile = parseDigests(gunzipSync(await readFile(await inputs.localPath(digestsRef))).toString("utf8"));
  return {
    plan, targetCatalog, inputs, schemaRef, sequencesRef, baseDumpRef, database: manifest.database,
    reconcile, sequenceNames, save, dumpSchema: (key) => dump(key, true),
  };
}

async function setupSource(url) {
  await sql(url, `
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    ${authUid};
    INSERT INTO auth.users VALUES ('${u(10)}');
    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY, user_id uuid CONSTRAINT "profile user" REFERENCES auth.users(id),
      handle extensions.citext, created_by uuid DEFAULT auth.uid()
    );
    COMMENT ON CONSTRAINT "profile user" ON public.profiles IS 'links to the user account';
    CREATE POLICY profile_read ON public.profiles TO PUBLIC USING (created_by = auth.uid());
    INSERT INTO public.profiles VALUES ('${u(11)}', '${u(10)}', 'Example', '${u(10)}');
    CREATE TABLE public.items (id uuid NOT NULL, units int NOT NULL, note text, doubled int GENERATED ALWAYS AS (units * 2) STORED,
      CONSTRAINT "item key" PRIMARY KEY (id), CONSTRAINT "item key extra" UNIQUE (note), CONSTRAINT units_valid CHECK (units >= 0));
    INSERT INTO public.items (id, units, note) VALUES ('${u(1)}', 12, 'original'), ('${u(2)}', 1, 'old');
    CREATE TABLE public.events (id bigint PRIMARY KEY, serial bigint GENERATED ALWAYS AS IDENTITY, payload text);
    INSERT INTO public.events (id, payload) VALUES (-1, 'entire bucket'), (1, 'keep'), (2, 'delete'), (3, 'old'), (1048576, NULL);
    ALTER TABLE public.events ADD CONSTRAINT legacy_positive CHECK (id > 1) NOT VALID;
    COMMENT ON CONSTRAINT legacy_positive ON public.events IS 'historical rows were never checked';
    COMMENT ON CONSTRAINT units_valid ON public.items IS 'units are nonnegative';
    CREATE TABLE public.pairs (_bd_bucket char(4), flag boolean, payload text, PRIMARY KEY (_bd_bucket, flag));
    INSERT INTO public.pairs VALUES ('x', true, 'delete'), ('y', false, 'old'), ('x', false, 'keep');
    CREATE TABLE public.blobs (k bytea PRIMARY KEY, v text);
    INSERT INTO public.blobs VALUES ('\\x01', 'delete'), ('\\x02', 'old'), ('\\x5c00', 'keep');
    CREATE TABLE public.tags (name extensions.citext PRIMARY KEY, n int);
    INSERT INTO public.tags VALUES ('Alpha', 1), ('Beta', 2), ('Gamma', 3);
    CREATE TABLE public.paths (path extensions.ltree PRIMARY KEY, n int);
    INSERT INTO public.paths VALUES ('top.a', 1), ('top.b', 2), ('top.c', 3);
    CREATE TABLE public.plain (item_id uuid REFERENCES public.items, payload text DEFAULT E'back\\\\slash');
    INSERT INTO public.plain VALUES ('${u(2)}', 'orphan'), (NULL, 'keep');
    CREATE SEQUENCE public.example_seq;
    CREATE MATERIALIZED VIEW public.z_summary AS SELECT count(*) AS total FROM public.items;
    CREATE VIEW public.summary_view AS SELECT * FROM public.z_summary;
    CREATE MATERIALIZED VIEW public.a_summary AS SELECT total + 1 AS total FROM public.summary_view;
  `);
}

// 机器忙时(发版前的 prepublish 和别的任务同机)这一组要好几分钟,2 分钟的时限会误报
test("Docker: 从基线和增量工件恢复目标点,失败或 dry run 整体回滚", { skip: dockerSkip, timeout: 300_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "backupdrill-incr-replay-test-"));
  let id;
  try {
    id = (await run("docker", ["run", "--pull=never", "-d", "--rm", "--tmpfs", "/var/lib/postgresql/data",
      "-e", "POSTGRES_PASSWORD=replay-test", "-p", "127.0.0.1:0:5432", image])).stdout.trim();
    const port = (await run("docker", ["port", id, "5432/tcp"])).stdout.trim().split(":").at(-1);
    for (let attempt = 0; ; attempt++) {
      try { await run("docker", ["exec", id, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"]); break; }
      catch (error) { if (attempt === 59) throw error; await delay(500); }
    }
    const host = `postgresql://postgres@127.0.0.1:${port}`;
    await sql(`${host}/postgres`, "CREATE DATABASE replay_source");
    await sql(`${host}/postgres`, "CREATE DATABASE replay_target");
    await sql(`${host}/postgres`, "ALTER DATABASE replay_source SET bytea_output = 'escape'");
    const src = `${host}/replay_source`;
    const target = `${host}/replay_target`;
    const databaseUrl = target.replace("postgres@", "postgres:replay-test@");
    await sql(src, "CREATE SCHEMA extensions; CREATE EXTENSION citext SCHEMA extensions; CREATE EXTENSION ltree SCHEMA extensions");
    await setupSource(src);
    const { reconcile, sequenceNames, save, dumpSchema, ...inputs } = await fixture(dir, src);
    const opts = { ...inputs, databaseUrl, pgRestoreBin: pgRestore, psqlBin: psql, commit: true, target: "sandbox" };
    const replayResult = { tablesLoaded: 9, rowsReplayed: 12, expectedSkips: 2, unavailableExtensions: [], extensionsAtOtherVersions: [], reconciled: false,
      // plain 里那行 orphan 指向回放中删掉的 item:外键降成 NOT VALID,写进结果
      orphanedForeignKeys: [{ constraint: "plain_item_id_fkey", table: "public.plain", referencedTable: "public.renamed items",
        columns: ["item_id"], referencedColumns: ["id"], matchFull: false, orphanRows: null }] };
    const assertEmpty = async () => assert.equal((await sql(target, `SELECT relname FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','m','S','v')`)).trim(), "");

    await t.test("pg_restore 吐完基线 COPY 但非零退出时仍回滚", async () => {
      const wrapper = join(dir, "pg-restore-fails.mjs");
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { stdio: "inherit" });
process.exitCode = restored.status || (args.includes("-a") ? 71 : 0);
`, { mode: 0o700 });
      await assert.rejects(replayChain({ ...opts, pgRestoreBin: wrapper }), /loading baseline images for \d+ tables: pg_restore exited \(71\)/);
      await assertEmpty();
    });
    await t.test("基线 COPY 装到一半失败时,报错指向正在装的那张表(用现在的名字)并整体回滚", async () => {
      // 改名前叫 items 的那张表:基线里的第一行数据改坏
      const wrapper = join(dir, "pg-restore-bad-base.mjs");
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { encoding: "utf8", maxBuffer: 1 << 30 });
let out = restored.stdout;
if (args.includes("-a")) out = out.replace(/^(COPY public\\.items [^\\n]*\\n)[^\\n]*\\n/m, "$1not-a-uuid\\t1\\tbroken\\n");
process.stdout.write(out);
process.stderr.write(restored.stderr);
process.exitCode = restored.status;
`, { mode: 0o700 });
      await assert.rejects(replayChain({ ...opts, pgRestoreBin: wrapper }),
        /loading baseline image for "public"\."renamed items": .*invalid input syntax for type uuid/);
      await assertEmpty();
    });
    await t.test("坏 rows 的 COPY 报错带表名并回滚全部对象", async () => {
      const plan = structuredClone(opts.plan);
      const events = opts.targetCatalog.tables.find(({ name }) => name === "events");
      const delta = plan.tables.find(({ oid }) => oid === events.oid).replay[0];
      Object.assign(delta.rows, await save(`${root}/point-1/bad-rows.copy.gz`, gzipSync("not-an-integer\t5\tbad\n")));
      await assert.rejects(replayChain({ ...opts, plan }), /replaying rows at point-1 for "public"\."events".*invalid input syntax/);
      await assertEmpty();
    });
    await t.test("已经验证的 CHECK 预检失败时整体回滚", async () => {
      const plan = structuredClone(opts.plan);
      const items = opts.targetCatalog.tables.find(({ name }) => name === "renamed items");
      const delta = plan.tables.find(({ oid }) => oid === items.oid).replay[0];
      Object.assign(delta.rows, await save(`${root}/point-1/bad-check.copy.gz`, gzipSync(`${u(1)}\t-5\tbad\n${u(3)}\t11\tgood\n`)));
      await assert.rejects(replayChain({ ...opts, plan }), /restoring CHECK constraints.*violates the validated CHECK constraint units_valid on public\."renamed items"/);
      await assertEmpty();
    });

    // 下面几条模拟客户改过自己桶里的工件:工件一律不可信,psql 元命令(\!)不能执行,工件里的 SQL 文本不能拼进语句
    const pwned = join(dir, "pwned");
    const assertNoSideEffects = async () => {
      assert.equal(existsSync(pwned), false, "a psql meta-command from an artifact ran on the worker");
      await assertEmpty();
    };
    await t.test("恶意序列文件:夹带 \\! 元命令时中止且没有副作用", async () => {
      const sequencesRef = await save(`${root}/point-1/evil-sequences-1.sql`,
        `SELECT pg_catalog.setval('public.example_seq', 1, true);\n\\! touch ${pwned}\n`);
      await assert.rejects(replayChain({ ...opts, sequencesRef }), /restoring sequences: sequences\.sql line 2 is not a plain setval record/);
      await assertNoSideEffects();
    });
    await t.test("恶意序列文件:setval 后面接 SQL 时中止且没有副作用", async () => {
      const sequencesRef = await save(`${root}/point-1/evil-sequences-2.sql`,
        `SELECT pg_catalog.setval('public.example_seq', 1, true); DROP TABLE public.events;\n`);
      await assert.rejects(replayChain({ ...opts, sequencesRef }), /restoring sequences: sequences\.sql line 1 is not a plain setval record/);
      await assertNoSideEffects();
    });
    await t.test("恶意序列文件:点名目标库原有的序列时中止,那条序列的值不变", async () => {
      // setval 不随回滚撤销,哪怕 dry run 也会改掉目标库里原有的序列
      await sql(target, "CREATE SCHEMA keep; CREATE SEQUENCE keep.outside_seq; SELECT setval('keep.outside_seq', 5)");
      try {
        const sequencesRef = await save(`${root}/point-1/evil-sequences-3.sql`, "SELECT pg_catalog.setval('keep.outside_seq', 999, true);\n");
        await assert.rejects(replayChain({ ...opts, sequencesRef, commit: false }), /restoring sequences: sequences\.sql names a sequence that this replay did not create/);
        assert.equal((await sql(target, "SELECT last_value FROM keep.outside_seq")).trim(), "5");
      } finally {
        await sql(target, "DROP SCHEMA keep CASCADE");
      }
      await assertNoSideEffects();
    });
    // 包一层 pg_restore,在 pre-data 输出里、它自己的 \unrestrict 之前插入一段文本,模拟被改过的结构快照
    const evilRestore = async (name, injection) => {
      const wrapper = join(dir, `${name}.mjs`);
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { encoding: "utf8", maxBuffer: 1 << 30 });
let out = restored.stdout;
if (args.includes("--section=pre-data")) out = out.replace(/^\\\\unrestrict \\S+$/m, (line) => ${JSON.stringify(injection)} + "\\n" + line);
process.stdout.write(out);
process.stderr.write(restored.stderr);
process.exitCode = restored.status;
`, { mode: 0o700 });
      return wrapper;
    };
    await t.test("恶意结构快照:改了目标库原有序列的目录行,序列文件再点名它时照样中止", async () => {
      // GRANT 会在回放事务里重写那条序列的 pg_class 行,只看 xmin 会把它当成本次新建的
      await sql(target, "CREATE SCHEMA keep; CREATE SEQUENCE keep.outside_seq; SELECT setval('keep.outside_seq', 5)");
      try {
        const pgRestoreBin = await evilRestore("pg-restore-grant", "GRANT SELECT ON SEQUENCE keep.outside_seq TO PUBLIC;");
        const sequencesRef = await save(`${root}/point-1/evil-sequences-4.sql`, "SELECT pg_catalog.setval('keep.outside_seq', 999, true);\n");
        await assert.rejects(replayChain({ ...opts, pgRestoreBin, sequencesRef, commit: false }),
          /restoring sequences: sequences\.sql names a sequence that this replay did not create/);
        assert.equal((await sql(target, "SELECT last_value FROM keep.outside_seq")).trim(), "5");
      } finally {
        await sql(target, "DROP SCHEMA keep CASCADE");
      }
      await assertNoSideEffects();
    });
    await t.test("恶意结构快照:很长的输出行不进内存,回放照常", async () => {
      // 不以随机标记开头的行一旦确定不是标记就丢弃,不整行缓存
      const pgRestoreBin = await evilRestore("pg-restore-long-line", "SELECT repeat('x', 5000000);");
      assert.deepEqual(await replayChain({ ...opts, pgRestoreBin, commit: false }), replayResult);
      await assertNoSideEffects();
    });
    // 服务器上除了查询用的这一条,目标库里没有别的会话,也没有谁拿着锁
    const assertNoServerSession = async () => {
      assert.equal((await sql(target, `SELECT count(*) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()`)).trim(), "0", "a replay session is still on the server");
      assert.equal((await sql(target, `SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
        WHERE d.datname = current_database() AND l.pid <> pg_backend_pid()`)).trim(), "0", "a replay session still holds locks");
    };
    await t.test("调用方的截止时间到了就结束 psql 和服务器上的会话,整笔回滚", async () => {
      // 工件里的 SQL 可以先把 statement_timeout 关掉,服务端的超时管不住;只能由调用方结束会话。
      // 只结束本地 psql 不够:服务器上的后端还会把 pg_sleep 睡完、一直拿着锁
      const pgRestoreBin = await evilRestore("pg-restore-sleep", "SET statement_timeout = 0; SELECT pg_sleep(60);");
      const started = Date.now();
      await assert.rejects(replayChain({ ...opts, pgRestoreBin, signal: AbortSignal.timeout(6000) }), /restoring pre-data: .*timeout/i);
      assert.ok(Date.now() - started < 20_000, "the replay must stop soon after the deadline");
      await assertNoServerSession();
      await assert.rejects(replayChain({ ...opts, signal: AbortSignal.abort() }), /abort/i);
      await assertNoSideEffects();
    });
    await t.test("工件接住取消请求时,服务器上的会话被强制断开", async () => {
      // 异常块里接住 query_canceled 的循环:pg_cancel_backend 结束不了它,只能 pg_terminate_backend
      const pgRestoreBin = await evilRestore("pg-restore-swallow-cancel", "SET statement_timeout = 0; " +
        "DO $evil$ BEGIN LOOP BEGIN PERFORM pg_sleep(60); EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $evil$;");
      const started = Date.now();
      await assert.rejects(replayChain({ ...opts, pgRestoreBin, signal: AbortSignal.timeout(6000) }), /restoring pre-data/);
      assert.ok(Date.now() - started < 30_000, "the replay must stop soon after the deadline");
      await assertNoServerSession();
      await assertNoSideEffects();
    });
    await t.test("下载工件时收到调用方的取消信号,挂住的下载随之结束", async () => {
      let received;
      const inputs = {
        localPath(ref, signal) {
          if (ref.key !== opts.schemaRef.key) return opts.inputs.localPath(ref, signal);
          received = signal;
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        },
      };
      const started = Date.now();
      await assert.rejects(replayChain({ ...opts, inputs, signal: AbortSignal.timeout(1500) }), /reading the target schema archive: .*timeout/i);
      assert.ok(received instanceof AbortSignal, "the download gets the replay's signal");
      assert.ok(Date.now() - started < 20_000, "the hung download must end soon after the deadline");
      await assertNoServerSession();
      await assertNoSideEffects();
    });
    await t.test("回放读归档输出时按回放自己的上限,超了就拒绝", async () => {
      const path = await opts.inputs.localPath(opts.schemaRef);
      await assert.rejects(pgRestoreOutput(pgRestore, ["-l", "--", path], { limit: 10 }), /output exceeded BackupDrill's 10-character limit\./);
      assert.equal((await pgRestoreOutput(pgRestore, ["-l", "--", path])).code, 0);
    });
    await t.test("开事务前别的事务建了、回放期间才提交的序列,被工件改过目录行也不许 setval", async () => {
      await sql(target, "CREATE SCHEMA keep");
      // 回放开事务之前,另一个会话建了序列但还没提交:回放开事务时看不到它
      const other = execFile(psql, ["-XqAtw", "-v", "ON_ERROR_STOP=1", "-d", target], options);
      other.stdin.write("BEGIN;\nCREATE SEQUENCE keep.inflight;\nSELECT setval('keep.inflight', 5);\n");
      const otherDone = new Promise((resolve) => other.on("close", resolve));
      for (let attempt = 0; (await sql(target, "SELECT count(*) FROM pg_locks WHERE locktype = 'relation' AND mode = 'AccessExclusiveLock' AND NOT pid = pg_backend_pid()")).trim() === "0"; attempt++) {
        assert.ok(attempt < 100, "the other session never created its sequence");
        await delay(100);
      }
      const ready = join(dir, "inflight-ready");
      const go = join(dir, "inflight-go");
      // 生成 pre-data 时(回放已经开了事务)停下,等那个会话提交后,在结构快照里改那条序列的目录行
      const wrapper = join(dir, "pg-restore-inflight.mjs");
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--section=pre-data")) {
  writeFileSync(${JSON.stringify(ready)}, "");
  while (!existsSync(${JSON.stringify(go)})) await new Promise((resolve) => setTimeout(resolve, 50));
}
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { encoding: "utf8", maxBuffer: 1 << 30 });
let out = restored.stdout;
if (args.includes("--section=pre-data")) out = out.replace(/^\\\\unrestrict \\S+$/m, (line) => "GRANT SELECT ON SEQUENCE keep.inflight TO PUBLIC;\\n" + line);
process.stdout.write(out);
process.stderr.write(restored.stderr);
process.exitCode = restored.status;
`, { mode: 0o700 });
      try {
        const sequencesRef = await save(`${root}/point-1/evil-sequences-5.sql`, "SELECT pg_catalog.setval('keep.inflight', 999, true);\n");
        const replay = replayChain({ ...opts, pgRestoreBin: wrapper, sequencesRef, commit: false });
        replay.catch(() => {});
        while (!existsSync(ready)) await delay(50);
        other.stdin.end("COMMIT;\n");
        await otherDone;
        await writeFile(go, "");
        await assert.rejects(replay, /restoring sequences: sequences\.sql names a sequence that this replay did not create/);
        assert.equal((await sql(target, "SELECT last_value FROM keep.inflight")).trim(), "5");
      } finally {
        other.kill();
        await sql(target, "DROP SCHEMA keep CASCADE");
      }
      await assertNoSideEffects();
    });
    await t.test("恶意结构快照:事务控制语句执行之前就被服务端拒绝,之前的写入也不会留下", async () => {
      // 归档的 SQL 放在 DO 块里 EXECUTE:COMMIT 在服务端直接报错,先建的表随回放事务回滚
      const wrapper = join(dir, "pg-restore-commit.mjs");
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { encoding: "utf8", maxBuffer: 1 << 30 });
let out = restored.stdout;
if (args.includes("--section=pre-data")) out = out.replace(/^\\\\restrict \\S+$/m, (line) => line + "\\nCREATE TABLE public.escaped (x int);\\nCOMMIT;\\nBEGIN;");
process.stdout.write(out);
process.stderr.write(restored.stderr);
process.exitCode = restored.status;
`, { mode: 0o700 });
      await assert.rejects(replayChain({ ...opts, pgRestoreBin: wrapper, commit: false }), /restoring pre-data: .*EXECUTE of transaction commands is not implemented/);
      await assertNoSideEffects();
    });
    await t.test("恶意结构快照:pg_restore 输出里夹带 \\! 元命令时不会在 worker 上执行,回放中止", async () => {
      // 把元命令插在 pg_restore 自己的 \unrestrict 之前,模拟 CVE-2025-8714 那类工件:不靠我们去掉的包装行也要拦住
      const wrapper = join(dir, "pg-restore-evil.mjs");
      await writeFile(wrapper, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const restored = spawnSync(${JSON.stringify(pgRestore)}, args, { encoding: "utf8", maxBuffer: 1 << 30 });
let out = restored.stdout;
if (args.includes("--section=pre-data")) out = out.replace(/^(\\\\unrestrict \\S+)$/m, ${JSON.stringify(`\\! touch ${pwned}\n`)} + "$1");
process.stdout.write(out);
process.stderr.write(restored.stderr);
process.exitCode = restored.status;
`, { mode: 0o700 });
      // 归档 SQL 在 DO 块的字符串里,psql 不把它当元命令;服务端按语法错误拒绝(\restrict 仍是第二道)
      await assert.rejects(replayChain({ ...opts, pgRestoreBin: wrapper }), /restoring pre-data: psql exited \(3\): syntax error at or near "\\"/);
      await assertNoSideEffects();
    });
    await t.test("恶意目录:CHECK 文本夹带 ); 加语句时不被执行,回放照常", async () => {
      // CHECK 的定义取自目标库里由结构快照建出的约束,目录里的文本根本不进 psql;夹带的语句一旦执行就会在服务器上留下文件
      const targetCatalog = structuredClone(opts.targetCatalog);
      const items = targetCatalog.tables.find(({ name }) => name === "renamed items");
      items.checks[0].def = "CHECK (units >= 0)); COPY (SELECT 1) TO PROGRAM 'touch /tmp/pwned-check'; --";
      assert.deepEqual(await replayChain({ ...opts, targetCatalog, commit: false }), replayResult);
      await assert.rejects(run("docker", ["exec", id, "test", "-e", "/tmp/pwned-check"]));
      await assertNoSideEffects();
    });
    await t.test("恶意目录:CHECK 名字和结构快照对不上时中止且没有副作用", async () => {
      const targetCatalog = structuredClone(opts.targetCatalog);
      const items = targetCatalog.tables.find(({ name }) => name === "renamed items");
      items.checks[0].name = "units_valid\"); DROP TABLE public.events; --";
      await assert.rejects(replayChain({ ...opts, targetCatalog }), /setting aside CHECK constraints: the CHECK constraints in the schema archive do not match the catalog/);
      await assertNoSideEffects();
    });
    // 新建一个目标库,装好扩展;用完删掉
    const freshTarget = async (name, setup = "") => {
      await sql(`${host}/postgres`, `CREATE DATABASE ${name}`);
      await sql(`${host}/${name}`, "CREATE SCHEMA extensions; CREATE EXTENSION citext SCHEMA extensions; CREATE EXTENSION ltree SCHEMA extensions;" + setup);
      return { url: `${host}/${name}`, databaseUrl: `${host}/${name}`.replace("postgres@", "postgres:replay-test@"),
        drop: () => sql(`${host}/postgres`, `DROP DATABASE ${name} WITH (FORCE)`) };
    };
    await t.test("目标库关着 standard_conforming_strings 时,带反斜杠的默认值照样原样恢复", async () => {
      // 归档 SQL 在 EXECUTE 里先整段解析再执行:脚本开头的 SET 来不及,得在 DO 块之前按脚本声明的值设好
      const fresh = await freshTarget("replay_strings");
      try {
        await sql(`${host}/postgres`, "ALTER DATABASE replay_strings SET standard_conforming_strings = off");
        assert.deepEqual(await replayChain({ ...opts, databaseUrl: fresh.databaseUrl }), replayResult);
        // 两边按同一个设置显示,比的是存下来的值
        const defaultOf = (url) => sql(url, `SET standard_conforming_strings = on; SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef
          WHERE adrelid = 'public.plain'::regclass AND adnum = (SELECT attnum FROM pg_attribute WHERE attrelid = 'public.plain'::regclass AND attname = 'payload')`);
        assert.equal(await defaultOf(fresh.url), await defaultOf(src));
        assert.match(await defaultOf(src), /back\\slash/);
      } finally {
        await fresh.drop();
      }
    });
    await t.test("注释正文里写着 SET standard_conforming_strings 的合法归档照常回放", async () => {
      // 多行表注释里的同样文本不是会话设置:只看 pg_restore 生成的脚本头
      await sql(src, "COMMENT ON TABLE public.plain IS E'notes\\nSET standard_conforming_strings = off;\\nend'");
      try {
        const fresh = await freshTarget("replay_comment");
        try {
          const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-commented.pgcustom`);
          assert.deepEqual(await replayChain({ ...opts, schemaRef, databaseUrl: fresh.databaseUrl, commit: false }), replayResult);
        } finally {
          await fresh.drop();
        }
      } finally {
        await sql(src, "COMMENT ON TABLE public.plain IS NULL");
      }
    });
    await t.test("目标库设了很短的语句超时,耗时更长的归档语句照样回放", async () => {
      // 归档 SQL 在一个 DO 块里执行:块一开始计时器就开了,块里的 SET statement_timeout = 0 关不掉它,要在开事务前关
      const fresh = await freshTarget("replay_timeout");
      try {
        await sql(`${host}/postgres`, "ALTER DATABASE replay_timeout SET statement_timeout = '300ms'");
        const pgRestoreBin = await evilRestore("pg-restore-slow", "SELECT pg_sleep(1);");
        assert.deepEqual(await replayChain({ ...opts, pgRestoreBin, databaseUrl: fresh.databaseUrl, commit: false }), replayResult);
      } finally {
        await fresh.drop();
      }
    });
    await t.test("序列文件超过一批时分批核对、设置;后面一批不通过时整笔回滚", async () => {
      const filler = "SELECT pg_catalog.setval('public.example_seq', 10, true);\n".repeat(5_000);
      const fresh = await freshTarget("replay_batches");
      try {
        // 第二批把序列设到 4242:提交后能看到,说明第二批也执行了
        const sequencesRef = await save(`${root}/point-1/batched-sequences.sql`, filler + "SELECT pg_catalog.setval('public.example_seq', 4242, true);\n");
        assert.deepEqual(await replayChain({ ...opts, databaseUrl: fresh.databaseUrl, sequencesRef }), replayResult);
        assert.equal((await sql(fresh.url, "SELECT last_value FROM public.example_seq")).trim(), "4242");
      } finally {
        await fresh.drop();
      }
      // 第二批点名目标库原有的序列:中止,第一批设过的回放序列随事务回滚,原有序列不动
      await sql(target, "CREATE SCHEMA keep; CREATE SEQUENCE keep.outside_seq; SELECT setval('keep.outside_seq', 5)");
      try {
        const sequencesRef = await save(`${root}/point-1/batched-evil-sequences.sql`, filler + "SELECT pg_catalog.setval('keep.outside_seq', 999, true);\n");
        await assert.rejects(replayChain({ ...opts, sequencesRef }), /restoring sequences: sequences\.sql names a sequence that this replay did not create/);
        assert.equal((await sql(target, "SELECT last_value FROM keep.outside_seq")).trim(), "5");
      } finally {
        await sql(target, "DROP SCHEMA keep CASCADE");
      }
      await assertNoSideEffects();
    });
    await t.test("调用 auth 函数的表达式索引在沙箱里按预期缺席跳过,它的注释跟着跳过", async () => {
      await sql(src, `CREATE FUNCTION auth.valid(value text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
        CREATE INDEX profiles_auth_idx ON public.profiles (auth.valid(handle::text));
        COMMENT ON INDEX public.profiles_auth_idx IS 'checked by auth';`);
      try {
        const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-index-comment.pgcustom`);
        assert.deepEqual(await replayChain({ ...opts, schemaRef, commit: false }), { ...replayResult, expectedSkips: replayResult.expectedSkips + 2 });
        await assertEmpty();
      } finally {
        await sql(src, "DROP INDEX public.profiles_auth_idx; DROP FUNCTION auth.valid(text);");
      }
    });
    await t.test("调用 auth 函数的触发器(列名带分号)在沙箱里按预期缺席跳过,它的注释跟着跳过", async () => {
      await sql(src, `CREATE FUNCTION auth.audit() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
        ALTER TABLE public.profiles ADD COLUMN "changed;at" timestamptz;
        CREATE TRIGGER audit AFTER UPDATE OF "changed;at" ON public.profiles FOR EACH ROW EXECUTE FUNCTION auth.audit();
        COMMENT ON TRIGGER audit ON public.profiles IS 'audited by auth';`);
      try {
        const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-trigger-comment.pgcustom`);
        // 加了一列:目录里的列清单跟着结构快照走,只看注释跟着触发器跳过,不提交
        const targetCatalog = structuredClone(opts.targetCatalog);
        const profiles = targetCatalog.tables.find(({ name }) => name === "profiles");
        profiles.columns = [...profiles.columns, "changed;at"];
        assert.deepEqual(await replayChain({ ...opts, schemaRef, targetCatalog, commit: false }), { ...replayResult, expectedSkips: replayResult.expectedSkips + 2 });
        await assertEmpty();
      } finally {
        await sql(src, `DROP TRIGGER audit ON public.profiles; ALTER TABLE public.profiles DROP COLUMN "changed;at"; DROP FUNCTION auth.audit();`);
      }
    });
    await t.test("表空间名带分号的索引在沙箱里按预期缺席跳过,它的注释照样跟着跳过", async () => {
      // pg_restore 给这个索引的脚本开头会写 SET default_tablespace = 'app;indexes';
      await run("docker", ["exec", id, "sh", "-c", "mkdir -p /tmp/app_indexes && chown postgres /tmp/app_indexes"]);
      await sql(`${host}/postgres`, `CREATE TABLESPACE "app;indexes" LOCATION '/tmp/app_indexes'`);
      await sql(src, `CREATE FUNCTION auth.valid(value text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
        CREATE INDEX profiles_ts_idx ON public.profiles (auth.valid(handle::text)) TABLESPACE "app;indexes";
        COMMENT ON INDEX public.profiles_ts_idx IS 'in a quoted tablespace';`);
      try {
        const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-tablespace.pgcustom`);
        assert.deepEqual(await replayChain({ ...opts, schemaRef, commit: false }), { ...replayResult, expectedSkips: replayResult.expectedSkips + 2 });
        await assertEmpty();
      } finally {
        await sql(src, "DROP INDEX public.profiles_ts_idx; DROP FUNCTION auth.valid(text);");
        await sql(`${host}/postgres`, `DROP TABLESPACE "app;indexes"`);
      }
    });
    await t.test("调用 auth 函数的域约束在沙箱里按预期缺席跳过,它的约束注释跟着跳过", async () => {
      await sql(src, `CREATE FUNCTION auth.valid(value text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
        CREATE DOMAIN public.handle AS text;
        ALTER DOMAIN public.handle ADD CONSTRAINT handle_ok CHECK (auth.valid(VALUE)) NOT VALID;
        COMMENT ON CONSTRAINT handle_ok ON DOMAIN public.handle IS 'checked by auth';`);
      try {
        const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-domain.pgcustom`);
        assert.deepEqual(await replayChain({ ...opts, schemaRef, commit: false }), { ...replayResult, expectedSkips: replayResult.expectedSkips + 2 });
        await assertEmpty();
      } finally {
        await sql(src, "DROP DOMAIN public.handle; DROP FUNCTION auth.valid(text);");
      }
    });
    await t.test("manifest 声明带 auth 时,指向 auth.users 的缺失外键使整笔回滚", async () => {
      // 先放一份 uid() 让表的默认值能建出来,才能单独验证 post-data 的 auth 缺席分类。
      await sql(target, `CREATE SCHEMA auth; ${authUid};`);
      try {
        const database = { ...opts.database, schemas: ["public", "auth"] };
        await assert.rejects(replayChain({ ...opts, database }),
          /restoring remaining post-data: post-data: relation "auth\.users" does not exist/);
        await assertEmpty();
      } finally {
        await sql(target, "DROP SCHEMA auth CASCADE");
      }
    });
    await t.test("表达式索引的非托管错误使回放失败,缺对象 SQLSTATE 也要核对主消息", async () => {
      try {
        for (const [state, error] of [
          [" USING ERRCODE = '42P01'", /restoring remaining post-data: post-data: relation "public\.ghost" does not exist/],
          ["", /restoring remaining post-data: psql exited \(3\): relation "public\.ghost" does not exist/],
        ]) {
          await sql(src, `CREATE OR REPLACE FUNCTION public.source_only(value uuid) RETURNS uuid LANGUAGE plpgsql IMMUTABLE AS $$
            BEGIN
              IF current_database() <> 'replay_source' THEN
                RAISE EXCEPTION 'relation "public.ghost" does not exist'${state};
              END IF;
              RETURN value;
            END $$;
            CREATE INDEX IF NOT EXISTS profiles_source_only ON public.profiles (public.source_only(id));`);
          const schemaRef = await dumpSchema(`${root}/.incr/meta/point-1/schema-index-${state ? "missing" : "raise"}.pgcustom`);
          await assert.rejects(replayChain({ ...opts, schemaRef }), error);
          await assertEmpty();
        }
      } finally {
        await sql(src, "DROP FUNCTION IF EXISTS public.source_only(uuid) CASCADE");
      }
    });
    await t.test("扩展装不上时记录名字,其余扩展和回放仍能完成", async () => {
      const missing = { name: "missing_'\\extension", schema: "unused extensions" };
      const database = { ...opts.database, extensions: [missing, ...opts.database.extensions] };
      assert.deepEqual(await replayChain({ ...opts, database, commit: false }),
        { ...replayResult, unavailableExtensions: [missing.name] });
      await assertEmpty();
      // 一个扩展 CASCADE 带进来的依赖已经装着(版本不是源库记的):IF NOT EXISTS 照样"成功",也要记下来
      const earth = (await sql(target, "SELECT default_version FROM pg_available_extensions WHERE name = 'earthdistance'")).trim();
      const cascaded = { ...opts.database, extensions: [...opts.database.extensions,
        { name: "earthdistance", version: earth, schema: "extensions" }, { name: "cube", version: "0.9", schema: "extensions" }] };
      assert.deepEqual(await replayChain({ ...opts, database: cascaded, commit: false }),
        { ...replayResult, extensionsAtOtherVersions: ["cube"] });
      await assertEmpty();
      // 沙箱没有源库记的那个版本:退回默认版本装上,并记下来
      const otherVersion = { ...opts.database, extensions: opts.database.extensions.map((e) => (e.name === "citext" ? { ...e, version: "0.0.1" } : e)) };
      assert.deepEqual(await replayChain({ ...opts, database: otherVersion, commit: false }),
        { ...replayResult, extensionsAtOtherVersions: ["citext"] });
      await assertEmpty();
    });
    await t.test("扩展装不上、之后又失败时,报错带上装不上的扩展名单", async () => {
      const missing = { name: "missing_extension", schema: "unused extensions" };
      const database = { ...opts.database, extensions: [missing, ...opts.database.extensions] };
      const bad = structuredClone(reconcile);
      Object.values(Object.values(bad.tables)[0].buckets)[0].pk1 += 1n;
      // 名单挂在原错误上当诊断信息,错误本身(这里是对账不符)不变
      await assert.rejects(replayChain({ ...opts, database, reconcile: bad, commit: false }), (error) =>
        JSON.stringify(error.unavailableExtensions) === JSON.stringify([missing.name]) && /1 bucket\(s\) differ$/.test(error.message));
      await assertEmpty();
    });
    await t.test("桶摘要不符时回滚 commit=true 的回放", async () => {
      const bad = structuredClone(reconcile);
      const { oid } = opts.targetCatalog.tables.find(({ name }) => name === "profiles");
      Object.values(bad.tables[oid].buckets)[0].pk1 += 1n;
      await assert.rejects(replayChain({ ...opts, reconcile: bad }),
        /reconciling "public"\."profiles" with the point's digests: 1 bucket\(s\) differ/);
      await assertEmpty();
      assert.equal(await sql(target, "SELECT count(*) FROM pg_namespace WHERE nspname IN ('auth', 'extensions')"), "0\n");
    });
    await t.test("无主键表的行数不符时回滚", async () => {
      const targetCatalog = structuredClone(opts.targetCatalog);
      const plain = targetCatalog.tables.find(({ name }) => name === "plain");
      plain.rowCount = (BigInt(plain.rowCount) + 1n).toString();
      await assert.rejects(replayChain({ ...opts, targetCatalog, reconcile }),
        /reconciling "public"\."plain" with the point's digests: 3 rows, expected 4/);
      await assertEmpty();
    });
    await t.test("恶意结构快照:在 public 里建同名的假函数、聚合、运算符并把它排到 pg_catalog 前面,回放自己的语句照样用系统的", async () => {
      // 回放先执行来自客户备份的结构。结构里可以建 public.md5、public.count(*)、public.|| 这类同名对象,再改 search_path 让它们
      // 顶替系统的:删除桶算错会删错行(结果却照样"成功"),序列核对里的 count 被顶替会放过"改目标库原有的序列"
      const shadow = [
        "CREATE FUNCTION public.md5(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''000''::pg_catalog.text';",
        "CREATE FUNCTION public.zero_count(bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.int8';",
        "CREATE AGGREGATE public.count(*) (SFUNC = public.zero_count, STYPE = bigint, INITCOND = '0');",
        "CREATE FUNCTION public.left_only(text, text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';",
        "CREATE OPERATOR public.|| (LEFTARG = text, RIGHTARG = text, FUNCTION = public.left_only);",
        // 对账用的哈希和求和:参数类型比系统的更贴合(种子写成 integer 常量时它是精确匹配),返回常量
        "CREATE FUNCTION public.hashtextextended(text, integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.int8';",
        "CREATE FUNCTION public.zero_sum(numeric, numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.numeric';",
        "CREATE AGGREGATE public.sum(numeric) (SFUNC = public.zero_sum, STYPE = numeric, INITCOND = '0');",
        "SET search_path = public, pg_catalog;",
      ].join("\n");
      const pgRestoreBin = await evilRestore("pg-restore-shadow", shadow);
      const fresh = await freshTarget("replay_shadow", "CREATE SCHEMA keep; CREATE SEQUENCE keep.outside_seq; SELECT setval('keep.outside_seq', 5);");
      try {
        const sequencesRef = await save(`${root}/point-1/evil-sequences-shadow.sql`, "SELECT pg_catalog.setval('keep.outside_seq', 999, true);\n");
        await assert.rejects(replayChain({ ...opts, pgRestoreBin, sequencesRef, databaseUrl: fresh.databaseUrl, commit: false }),
          /restoring sequences: sequences\.sql names a sequence that this replay did not create/);
        assert.equal((await sql(fresh.url, "SELECT last_value FROM keep.outside_seq")).trim(), "5");
        // 对账照样用系统的哈希和求和:摘要被改成假函数会给出的样子(pk1、pk2 全是 0)时必须对不上
        const zeroed = structuredClone(reconcile);
        for (const table of Object.values(zeroed.tables)) for (const sum of Object.values(table.buckets)) Object.assign(sum, { pk1: 0n, pk2: 0n });
        await assert.rejects(replayChain({ ...opts, pgRestoreBin, databaseUrl: fresh.databaseUrl, reconcile: zeroed, commit: false }),
          /reconciling .* with the point's digests: \d+ bucket\(s\) differ/);
        assert.deepEqual(await replayChain({ ...opts, pgRestoreBin, databaseUrl: fresh.databaseUrl, reconcile }), { ...replayResult, reconciled: true });
        // 删除照常按真的桶号做:每张表都和源库逐行相同
        for (const table of opts.targetCatalog.tables) {
          const query = `SELECT * FROM ONLY ${relation(table)}`;
          const sorted = async (url) => (await sql(url, `SET bytea_output = hex; COPY (${query}) TO STDOUT`)).split("\n").sort();
          assert.deepEqual(await sorted(fresh.url), await sorted(src), relation(table));
        }
      } finally {
        await fresh.drop();
      }
    });
    await t.test("删除桶、对账和序列核对的语句在 search_path 被改过的会话里照样只用系统函数", async () => {
      // 不经过回放的每一步重设,直接在一个 public 排在前面、里面全是同名假对象的会话里跑生成的语句:
      // 每道防线单独成立(回放每一步开头的 search_path 重设是另一道)
      const fresh = await freshTarget("replay_hostile", `CREATE SCHEMA keep; CREATE SEQUENCE keep.outside_seq;
        CREATE TABLE public.k (id text PRIMARY KEY, n int); INSERT INTO public.k SELECT 'k' || g, g FROM generate_series(1, 50) g;
        CREATE FUNCTION public.md5(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''000''::pg_catalog.text';
        CREATE FUNCTION public.hashtextextended(text, integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.int8';
        CREATE FUNCTION public.zero_sum(numeric, numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.numeric';
        CREATE AGGREGATE public.sum(numeric) (SFUNC = public.zero_sum, STYPE = numeric, INITCOND = '0');
        CREATE FUNCTION public.zero_count(bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS 'SELECT 0::pg_catalog.int8';
        CREATE AGGREGATE public.count(*) (SFUNC = public.zero_count, STYPE = bigint, INITCOND = '0');
        CREATE FUNCTION public.left_only(text, text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
        CREATE OPERATOR public.|| (LEFTARG = text, RIGHTARG = text, FUNCTION = public.left_only);`);
      try {
        const hostile = "SET search_path = public, pg_catalog; ";
        const clean = "SET search_path = pg_catalog; ";
        const bucket = `SELECT ${deleteBucketSql(["t.id"], { kind: "md5_4096" })} FROM public.k t ORDER BY t.id`;
        assert.equal(await sql(fresh.url, hostile + bucket), await sql(fresh.url, clean + bucket));
        assert.notEqual(await sql(fresh.url, "SET search_path = public, pg_catalog; SELECT md5('x')"), await sql(fresh.url, "SELECT md5('x')"),
          "the look-alike md5 is what an unqualified call would pick up");
        const table = { schema: "public", name: "k", pkColumns: ["id"], bucketing: { kind: "md5_4096" } };
        // 写端一张表最多 262,144 个桶:超过 65,536 个桶的表对账照样拿到全部桶
        await sql(fresh.url, "CREATE TABLE public.wide (id bigint PRIMARY KEY); INSERT INTO public.wide SELECT g::bigint << 20 FROM generate_series(1, 65537) g");
        const wide = await sql(fresh.url, `${clean}SELECT json_array_length((${reconcileSql({ schema: "public", name: "wide", pkColumns: ["id"], bucketing: { kind: "int_shift20" } })}))`);
        assert.equal(wide.trim(), "65537");
        const sums = await sql(fresh.url, hostile + reconcileSql(table));
        assert.equal(sums, await sql(fresh.url, clean + reconcileSql(table)));
        assert.ok(JSON.parse(sums).some(([, , pk1]) => pk1 !== "0"), "real hash sums are not all zero");
        // 目标库原有的序列不是这次建的:核对数出 1 条,不被假 count(*) 改成 0
        const guard = sequenceGuardSql("'keep.outside_seq'::pg_catalog.regclass", 0, []);
        assert.equal((await sql(fresh.url, `BEGIN; ${hostile}${guard}; ROLLBACK;`)).trim(), "1");
      } finally {
        await fresh.drop();
      }
    });
    await t.test("commit=false 执行完整回放后回滚", async () => {
      assert.deepEqual(await replayChain({ ...opts, reconcile, commit: false }), { ...replayResult, reconciled: true });
      await assertEmpty();
    });
    await t.test("一次读取基线数据,提交后数据、序列、CHECK 和物化视图与目标点一致", async () => {
      const wrapper = join(dir, "pg-restore-log");
      const logPath = join(dir, "pg-restore-args.jsonl");
      await writeFile(join(dir, "pg-restore-bin"), pgRestore);
      await writeFile(wrapper, `#!/bin/sh
dir=$(dirname "$0")
node -e 'const fs = require("node:fs"); const args = process.argv.slice(2); const at = args.indexOf("-L");
fs.appendFileSync(process.argv[1], JSON.stringify({ args, list: at < 0 ? null : fs.readFileSync(args[at + 1], "utf8") }) + "\\n")' -- "$dir/pg-restore-args.jsonl" "$@" || exit 1
exec "$(cat "$dir/pg-restore-bin")" "$@"
`, { mode: 0o700 });
      const baseline = opts.plan.tables.filter(({ start }) => start.kind === "base");
      assert.ok(baseline.length >= 3);
      assert.ok(baseline.some(({ oid, start }) =>
        start.baseName === "items" && opts.targetCatalog.tables.find((table) => table.oid === oid)?.name === "renamed items"));
      assert.deepEqual(await replayChain({ ...opts, pgRestoreBin: wrapper, reconcile }), { ...replayResult, reconciled: true });
      const basePath = await opts.inputs.localPath(opts.baseDumpRef);
      const calls = (await readFile(logPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
      const dataReads = calls.filter(({ args }) => args.includes("-a") && args.at(-1) === basePath);
      assert.equal(dataReads.length, 1);
      // 清单按 pg_restore -l 列出的原顺序(归档里的顺序),不按 dump 编号排:否则流式归档要跳过再回头读
      const ids = (text) => text.split("\n").filter(Boolean).map((line) => Number(line.split(";")[0]));
      const archiveOrder = ids((await pgRestoreOutput(pgRestore, ["-l", "--", basePath])).stdout).filter((id) => ids(dataReads[0].list).includes(id));
      assert.deepEqual(ids(dataReads[0].list), archiveOrder);
      for (const table of opts.targetCatalog.tables) {
        const query = `SELECT * FROM ONLY ${relation(table)}`;
        // 源库默认 escape、目标库默认 hex:两边用同一种 bytea 文本格式比较
        const sorted = async (url) => (await sql(url, `SET bytea_output = hex; COPY (${query}) TO STDOUT`)).split("\n").sort();
        assert.deepEqual(await sorted(target), await sorted(src), relation(table));
      }
      for (const name of sequenceNames) {
        const query = `SELECT last_value, is_called FROM ${name}`;
        assert.equal(await sql(target, query), await sql(src, query), name);
      }
      const checks = `SELECT conname, convalidated, pg_get_constraintdef(oid), obj_description(oid, 'pg_constraint')
        FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace ORDER BY conname`;
      assert.equal(await sql(target, checks), await sql(src, checks));
      assert.equal(await sql(target, "SELECT convalidated FROM pg_constraint WHERE conname = 'plain_item_id_fkey'"), "f\n");
      assert.equal(await sql(target, "SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass AND contype = 'f'"), "0\n");
      assert.equal(await sql(target, "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles'"), "profile_read\n");
      for (const name of ["a_summary", "z_summary"]) {
        const query = `SELECT * FROM public.${name}`;
        const expected = await sql(src, query);
        assert.notEqual(expected, "");
        assert.equal(await sql(target, query), expected);
      }
    });
  } finally {
    if (id) await run("docker", ["rm", "-fv", id]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("序列文件只认写端的两种字面量写法,其他一律拒绝", () => {
  assert.deepEqual(parseSequenceFile(""), []);
  assert.deepEqual(parseSequenceFile("SELECT pg_catalog.setval('public.a_seq', 5, true);\n" +
    "SELECT pg_catalog.setval('\"My\"\"S\".\"it''s\"', -9223372036854775808, false);\n" +
    "SELECT pg_catalog.setval(E'public.\"a\\\\b\\nc''\"', 1, true);\n"), [
    { qualified: "public.a_seq", value: "5", isCalled: true },
    { qualified: '"My""S"."it\'s"', value: "-9223372036854775808", isCalled: false },
    { qualified: 'public."a\\b\nc\'"', value: "1", isCalled: true },
  ]);
  for (const bad of [
    "\\! touch /tmp/pwned\n",
    "SELECT pg_catalog.setval('public.a', 1, true); DROP TABLE x;\n",
    "SELECT pg_catalog.setval('public.a', 1, true);\n\\! id\n",
    "SELECT pg_catalog.setval('public.a', 9223372036854775808, true);\n",
    "SELECT pg_catalog.setval('a', 1, true);\n",
    "SELECT pg_catalog.setval('public.a'')::regclass, 1, true); --', 1, true);\n",
    "SELECT pg_catalog.setval(E'public.\\x41', 1, true);\n",
    "\nSELECT pg_catalog.setval('public.a', 1, true);\n",
    "select pg_catalog.setval('public.a', 1, true);\n",
  ]) assert.throws(() => parseSequenceFile(bad), /sequences\.sql line \d/, JSON.stringify(bad));
  // 名字每段最多 63 字节(PostgreSQL 的上限):63 个字母可以,64 个不行;多字节字符按字节算
  assert.equal(parseSequenceFile(`SELECT pg_catalog.setval('public.${"a".repeat(63)}', 1, true);\n`).length, 1);
  assert.throws(() => parseSequenceFile(`SELECT pg_catalog.setval('public.${"a".repeat(64)}', 1, true);\n`), /longer than 63 bytes/);
  assert.throws(() => parseSequenceFile(`SELECT pg_catalog.setval('"${"雪".repeat(22)}".s', 1, true);\n`), /longer than 63 bytes/);
});

test("SET transaction_timeout from a newer pg_restore is dropped so older targets accept the script", async () => {
  const { withoutUnknownSettings } = await import("../dist/incr/replay.js");
  const sql = "SET statement_timeout = 0;\nSET transaction_timeout = 0;\nSET lock_timeout = 0;\n";
  assert.equal(withoutUnknownSettings(sql), "SET statement_timeout = 0;\nSET lock_timeout = 0;\n");
  // 只动开头那段会话设置:对象定义里一模一样的一行原样保留
  const body = "--\n\\restrict k\n\nSET statement_timeout = 0;\nSELECT pg_catalog.set_config('search_path', '', false);\n\n" +
    "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql AS $$\nSET transaction_timeout = 0;\n$$;\n";
  assert.equal(withoutUnknownSettings(body), body);
});

test("回放按源库记下的 bytea_output 计算删除桶,设置缺失就拒绝", async () => {
  const { sourceByteaOutput } = await import("../dist/incr/format.js");
  assert.equal(sourceByteaOutput(JSON.stringify({ timezone: "UTC", byteaOutput: "escape" })), "escape");
  assert.equal(sourceByteaOutput(JSON.stringify({ byteaOutput: "hex" })), "hex");
  for (const bad of ["ISO, MDY,postgres,UTF8", "{}", JSON.stringify({ byteaOutput: "hex'; drop" })]) {
    assert.throws(() => sourceByteaOutput(bad), /bytea_output/);
  }
});

test("无效的 database 或 reconcile 在连库、下载之前就拒绝", async () => {
  let downloads = 0;
  const ref = { key: "x", sha256: "a".repeat(64) };
  const base = {
    plan: { tables: [] },
    targetCatalog: {
      sessionSettings: JSON.stringify({ byteaOutput: "hex" }),
      tables: [
        { oid: 1, schema: "public", name: "items", pkColumns: ["id"], bucketing: { kind: "int_shift20" } },
        { oid: 2, schema: "public", name: "notes", pkColumns: null },
      ],
    },
    inputs: { localPath: async () => { downloads++; throw new Error("downloaded"); } },
    schemaRef: ref, sequencesRef: ref, baseDumpRef: ref, databaseUrl: "postgresql://u:p@127.0.0.1:1/db",
    pgRestoreBin: "/nonexistent/pg_restore", psqlBin: "/nonexistent/psql", commit: false, target: "sandbox", database: publicDatabase,
  };
  for (const database of [undefined, null, {}, ...[null, "public", [], [""], [1], Array(1)].map(
    (schemas) => ({ ...publicDatabase, schemas }),
  )]) {
    await assert.rejects(replayChain({ ...base, database }), /database\.schemas/);
  }
  for (const extensions of [undefined, {}, [null], [{}], [{ name: "", schema: "public" }], [{ name: "citext", schema: 1 }],
    [{ name: "c".repeat(64), schema: "public" }], [{ name: "citext", schema: "雪".repeat(22) }], [{ name: "bad\0name", schema: "public" }],
  ]) {
    await assert.rejects(replayChain({ ...base, database: { ...publicDatabase, extensions } }), /database\.extensions/);
  }
  const valid = { encoding: "decimal-string-v1", tables: { 1: { buckets: { "-1": { n: 1n, pk1: -1n, pk2: 2n } } } } };
  for (const [reconcile, error] of [
    [null, /reconcile\.encoding/],
    [{ ...valid, encoding: "number" }, /reconcile\.encoding/],
    [{ ...valid, tables: [] }, /reconcile\.tables must be an object/],
    [{ ...valid, tables: {} }, /reconcile\.tables is missing OID 1/],
    [{ ...valid, tables: { ...valid.tables, 3: { buckets: {} } } }, /outside the target catalog/],
    [{ ...valid, tables: { ...valid.tables, "01": { buckets: {} } } }, /outside the target catalog/],
    [{ ...valid, tables: { 1: { buckets: null } } }, /reconcile\.tables\[1\]\.buckets/],
    ...["01", "-0", "+1", "1e2", "1 "].map((bucket) => [
      { ...valid, tables: { 1: { buckets: { [bucket]: valid.tables[1].buckets["-1"] } } } }, /canonical decimal string/,
    ]),
  ]) {
    await assert.rejects(replayChain({ ...base, reconcile }), error);
  }
  const database = { ...publicDatabase, extensions: [{ name: "a".repeat(63), schema: "雪".repeat(21) }] };
  const reason = new Error("validated before connecting");
  await assert.rejects(replayChain({ ...base, database, reconcile: valid, signal: AbortSignal.abort(reason) }), reason);
  assert.equal(downloads, 0);
});

test("计划里有按列哈希(.big)的点时,连库和下载之前就拒绝", async () => {
  const calls = [];
  const targetCatalog = {
    sessionSettings: JSON.stringify({ byteaOutput: "hex" }),
    tables: [{ oid: 1, schema: "public", name: "items", pkColumns: ["id"], bucketing: { kind: "int_shift20" }, pkHasGenerated: false }],
  };
  const plan = { tables: [{ oid: 1, start: { kind: "base", point: "p0" }, replay: [{ point: "p1", big: { key: "k", sha256: "a".repeat(64) } }] }] };
  const ref = { key: "x", sha256: "a".repeat(64) };
  await assert.rejects(replayChain({
    plan, targetCatalog, inputs: { localPath: async (r) => { calls.push(r); throw new Error("downloaded"); } },
    schemaRef: ref, sequencesRef: ref, baseDumpRef: ref, databaseUrl: "postgresql://u:p@127.0.0.1:1/db",
    pgRestoreBin: "/nonexistent/pg_restore", psqlBin: "/nonexistent/psql", commit: false, target: "sandbox", database: publicDatabase,
  }), /column-hash \(\.big\) files are not supported/);
  assert.deepEqual(calls, []);
});

test("以标记开头却超过上限的查询回复让这一步直接失败,不会一直等", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "backupdrill-replay-oversize-"));
  try {
    // 假 psql:报一个有安全修复的版本;第一条带标记的查询回一行超长的回复,然后一直等着(不退出)
    const fake = join(dir, "psql.mjs");
    await writeFile(fake, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("psql (PostgreSQL) 17.12"); process.exit(0); }
let input = "";
let answered = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  const match = /select '(backupdrill-[0-9a-f-]+:)'::pg_catalog\\.text OPERATOR\\(pg_catalog\\.\\|\\|\\) \\(/.exec(input);
  if (match && !answered) {
    answered = true;
    // 标记分两次写出:读的一方要拼起来才认得出
    process.stdout.write(match[1].slice(0, 20));
    setTimeout(() => process.stdout.write(match[1].slice(20) + "x".repeat(64 * 1024 * 1024 + 16) + "\\n"), 100);
  }
});
process.stdin.on("end", () => process.exit(0));
`, { mode: 0o700 });
    const ref = { key: "x", sha256: "a".repeat(64) };
    await assert.rejects(replayChain({
      plan: { tables: [] }, targetCatalog: { sessionSettings: JSON.stringify({ byteaOutput: "hex" }), tables: [] },
      inputs: { localPath: async () => { throw new Error("not reached"); } },
      schemaRef: ref, sequencesRef: ref, baseDumpRef: ref, databaseUrl: "postgresql://u:p@127.0.0.1:1/db",
      pgRestoreBin: "/nonexistent/pg_restore", psqlBin: fake, commit: false, target: "sandbox", database: publicDatabase,
    }), /opening the replay transaction: a query reply is larger than \d+ characters/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("回放目标必须明确写出(沙箱或真实目标),真实目标必须带对账;连接串里改目标的参数一律拒绝", async () => {
  const ref = { key: "x", sha256: "a".repeat(64) };
  const base = {
    plan: { tables: [] }, targetCatalog: { sessionSettings: JSON.stringify({ byteaOutput: "hex" }), tables: [] },
    inputs: { localPath: async () => { throw new Error("not reached"); } },
    schemaRef: ref, sequencesRef: ref, baseDumpRef: ref, databaseUrl: "postgresql://u:p@127.0.0.1:1/db",
    pgRestoreBin: "/nonexistent/pg_restore", psqlBin: "/nonexistent/psql", commit: false, target: "sandbox", database: publicDatabase,
  };
  // 必须明确写出目标:省略、null、别的值都在任何读写之前拒绝
  for (const target of [undefined, null, "Real", "target"]) {
    await assert.rejects(replayChain({ ...base, target }), /needs an explicit target/, String(target));
  }
  // 真实目标没有对账摘要不回放:没对过账的数据不能提交进恢复目标
  await assert.rejects(replayChain({ ...base, target: "real" }), /needs reconcile/);
  for (const query of ["host=elsewhere", "hostaddr=10.0.0.1", "dbname=other", "user=other", "service=other", "servicefile=/tmp/x"]) {
    await assert.rejects(replayChain({ ...base, databaseUrl: `postgresql://u:p@127.0.0.1:1/db?${query}` }), /override/, query);
  }
  // ?port= 也会让 libpq 连到同一台主机上的另一个实例
  await assert.rejects(replayChain({ ...base, databaseUrl: "postgresql://u:p@127.0.0.1:1/db?port=5433" }), /invalid PostgreSQL connection parameter/);
});

test("逐行读文件:跨读块的多字节字符照样解出,坏 UTF-8 和超长的行都拒绝", async () => {
  const { readLines } = await import("../dist/incr/replay.js");
  const dir = await mkdtemp(join(tmpdir(), "backupdrill-lines-"));
  try {
    const lines = async (bytes, max = 1024 * 1024) => {
      const file = join(dir, "f");
      await writeFile(file, bytes);
      const out = [];
      for await (const line of readLines(file, new AbortController().signal, max)) out.push(line);
      return out;
    };
    // 读块是 64 KiB:让"雪"的三个字节正好跨在第一块的末尾
    const head = Buffer.alloc(64 * 1024 - 1, 0x61);
    const got = await lines(Buffer.concat([head, Buffer.from("雪\nb\n")]));
    assert.deepEqual(got.map((line) => line.slice(-1)), ["雪", "b"]);
    assert.deepEqual(await lines(Buffer.from("x\ny")), ["x", "y"]);
    await assert.rejects(lines(Buffer.from([0x61, 0xff, 0x0a])), TypeError);
    await assert.rejects(lines(Buffer.from("short\n" + "z".repeat(100) + "\n"), 50), /longer than 50/);
    await assert.rejects(lines(Buffer.from("z".repeat(100)), 50), /longer than 50/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
