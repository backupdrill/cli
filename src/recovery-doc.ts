// RECOVERY.md 落桶(恢复闭环 PRD §5.9.2.1):每次备份把一份自包含恢复手册写进快照前缀。
// 设计约束:
//  - 自包含:即使 BackupDrill 服务与域名全部消失,凭这份文件 + 标准 PostgreSQL 工具
//    也能完成数据库恢复——这是 BYO bucket 独立性承诺的收尾。
//  - 零秘密:输入类型只收非秘密字段(对象键、桶名、端点、清单统计),函数签名上
//    就不给凭据留入口;测试钉住内容与 manifest 一致。
//  - 诚实边界:未覆盖项(Auth/秘密值/Edge Functions/平台配置)必须写明,
//    不把部分恢复表述成完整项目恢复(PRD §2.2 禁用表述)。
import type { Manifest } from "./manifest.js";
import { recoveryGrantsSql } from "./grants.js";
import { plainSchemaName, restorableAuthObjects } from "./auth-backup.js";
import { authRestoreNotes, CLEAR_PENDING_AUTH_SQL } from "./auth-restore.js";
import { SUPABASE_ROOT_CA } from "./supabase-ca.js";

/**
 * 原样写进 RECOVERY.md 的一段文字(例如 Auth 失败的原因,里面有从系统目录读来的约束名、索引名):放进代码段里,
 * Markdown 不再解释里面的任何东西(链接、强调、HTML,GFM 也不会把裸网址自动变成链接)。按 CommonMark 的规则,
 * 包住它的反引号要比里面最长的一串反引号多一个;两边各加一个空格,文字本身以反引号或空格开头结尾也不受影响。
 * 控制字符换成可见的转义,名字里的换行不会让这一段断开
 */
export function markdownCode(text: string): string {
  const visible = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  const longestRun = Math.max(0, ...[...visible.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence} ${visible} ${fence}`;
}

/**
 * 手册里列出的 schema 名字。2.12.1 起它们取自源库本身,可能带反引号、换行、Markdown 符号:
 * 小写普通名字原样写(和以前的手册一样),其余放进行内代码,控制字符转义、反引号用更长的围栏挡住
 */
function markdownSchemaName(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : markdownCode(name);
}

/** 生成手册所需的非秘密快照坐标。刻意不收连接串/密钥类型——签名即防线。 */
export interface RecoveryDocContext {
  snapshot: string; // 快照时间戳目录名
  bucket: string;
  endpoint?: string; // S3 兼容端点(R2/B2 需要;AWS 可省)
  region?: string; // 无原始配置可依时,签名区域错了 AWS/B2 直接失败
  prefix: string;
  projectName: string;
}

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const ereEscape = (s: string) => s.replace(/[.[\]{}()*+?^$|\\]/g, "\\$&");

/** 手动恢复连到目标的连接串:和引擎校验 Supabase 连接一样做 verify-full,根证书见 SAVE_CA_STEP */
const TARGET_URL_TEMPLATE =
  "postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt&gssencmode=disable";

/**
 * 连接串里 sslrootcert 指向的文件:Supabase 根证书(引擎校验源库用的同一张,所有 Supabase 项目共用)。
 * 放在第一次连目标的那一步里,不放第 1 步:authRecoveryText 的恢复步骤会被托管 worker 单独拿去拼 Drive 手册,
 * 证书得跟着命令走
 */
const SAVE_CA_STEP = `   Save Supabase's root certificate as \`supabase-ca.crt\` in the folder you run
   the restore from. The connection uses it to check the Session Pooler's
   certificate, as the BackupDrill CLI does:

\`\`\`bash
cat > supabase-ca.crt <<'PEM'
${SUPABASE_ROOT_CA.trim()}
PEM
\`\`\`
`;

/**
 * 生成 database.list 的几行 shell:主 dump 的目录里拿掉目标上已有 schema 的 CREATE SCHEMA 条目——一定已有的
 * public,以及第 2 步为装扩展先建好、又在备份范围里的 schema。和 CLI 的单事务恢复(restore-engine
 * prepareMainRestore)同一个道理:这些条目一执行就报"已存在",单事务里一条错误就整体回滚。
 * 目录行 "<id>; <oid> <oid> SCHEMA - <名字> <属主>" 里名字和属主都原样、都可能带空格,换行还被换成了空格,
 * 拆不准(属主叫 "archive owner" 的 app 会被认成 "app archive";按 "public " 前缀会连 "public archive" 一起拿掉)。
 * 所以和 CLI 一样让 pg_restore 把每条 schema 条目写成 SQL,按 CREATE SCHEMA 语句本身判断:从 "CREATE SCHEMA "
 * 开头的那行取到结尾,和 "<语句>\n" 比前缀(名字里有换行时语句跨行)。pg_dump 写标识符(fmtId)时,全是小写字母、
 * 数字、下划线且不以数字开头的照写,其余加双引号;关键字也加引号,所以两种写法都认。模式用 $'...' 写,
 * 名字里的制表符、换行这类字符写成转义,不把原字符放进手册(粘贴时会被改掉)。
 * 中间文件用 mktemp 起名、退出时删掉,写完才改名成 database.list:中途失败就没有清单,后面的恢复打不开清单、
 * 什么也不做;同一目录里同时跑两次也拿不到对方写了一半的文件
 */
function databaseListCommands(db: Manifest["database"]): string {
  const names = new Set(["public"]);
  for (const e of db.extensions ?? []) if (db.schemas.includes(e.schema)) names.add(e.schema);
  const patterns = [...names].flatMap((name) => [
    ...(/^[a-z_][a-z0-9_]*$/.test(name) ? [`CREATE SCHEMA ${name};`] : []),
    `CREATE SCHEMA ${quoteSqlIdent(name)};`,
  ]).map((statement) => `${ansiCQuote(statement + "\n")}*`);
  return [
    "rm -f database.list",
    "full_list=$(mktemp database.full.list.XXXXXX)",
    "entry_list=$(mktemp schema-entry.list.XXXXXX)",
    "new_list=$(mktemp database.list.XXXXXX)",
    'pg_restore -l dump.pgcustom > "$full_list"',
    "schema_entry='^[0-9]+; [0-9]+ [0-9]+ SCHEMA - '",
    "while IFS= read -r entry; do",
    "  if [[ $entry =~ $schema_entry ]]; then",
    "    printf '%s\\n' \"$entry\" > \"$entry_list\"",
    "    create=$(pg_restore -O -L \"$entry_list\" -f - dump.pgcustom | sed -n '/^CREATE SCHEMA /,$p')",
    `    case "$create" in ${patterns.join(" | ")}) continue ;; esac`,
    "  fi",
    "  printf '%s\\n' \"$entry\"",
    'done < "$full_list" > "$new_list"',
    'mv "$new_list" database.list',
  ].join("\n  ");
}

/** bash / zsh 的 $'...':反斜杠、单引号和控制字符写成转义,手册里只出现可见字符 */
function ansiCQuote(text: string): string {
  const escaped = text.replace(/[\\'\u0000-\u001f\u007f]/g, (ch) => {
    if (ch === "\\") return "\\\\";
    if (ch === "'") return "\\'";
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    return `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
  });
  return `$'${escaped}'`;
}



const AUTH_NOT_INCLUDED_TEXT: Record<string, string> = {
  no_permission: "the backup role couldn't read every row of the Auth tables",
  no_auth_schema: "the source database has no Supabase auth schema",
  unsupported_destination: "this destination couldn't hold the Auth archive",
  // 2.12.1 之前的快照:用了模式写法,算不清选中了哪些 schema
  schemas_not_plain:
    "the schema list used a pattern or a quoted name; the Auth users are in the database dump only if one of those patterns matched auth",
  schema_names_not_plain:
    "one of the selected schema names blocks `auth.dump`. Each name must start with `a`–`z` or `_` and use only `a`–`z`, `0`–`9` and `_`. The database dump excludes `auth`",
  too_large: "the Auth archive was larger than 2 GiB",
  snapshot_unavailable: "a consistent snapshot for the Auth export couldn't be set up",
  server_too_old: "the source database runs PostgreSQL 11, and a separate `auth.dump` requires PostgreSQL 12 or newer",
};

/** POSIX 安全的 shell 值引用:项目名/前缀里合法的空格与元字符不得拆散或改写命令。 */
function shellQuote(value: string): string {
  return /^[A-Za-z0-9._/:@=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 手册里的归档在哪。bucket = S3 兼容桶,写完整对象键;folder = 托管 worker 的 Google Drive 目标,
 * 手册就放在归档旁边,写文件名,name 是下载那一步说的"从哪里下"(如 "Google Drive folder")
 */
export type RecoveryDocPlace = { kind: "bucket" } | { kind: "folder"; name: string };

export interface AuthRecoveryText {
  /** "What this snapshot contains" 里 Auth 那一行(带换行);manifest 没有 auth 段时为空串 */
  contentsLine: string;
  /** 只有 Auth 为 included 的快照才有:替换"Not covered"整段和恢复的第 3、4 步 */
  included: { notCovered: string; restoreSteps: string } | null;
}

/**
 * RECOVERY.md 里和 Auth 用户有关的段落(2.10.0 起)。S3 版(renderRecoveryDoc)和托管 worker 的
 * Google Drive 版共用这一份:单事务恢复脚本里的空目标检查、清理待处理链接、行数核对,两边不能各写各的。
 * 没有 auth 字段的快照:included 为 null;contentsLine 只在备份范围选了 auth 时有一行(见 authMaybeInMainDump),否则为空,手册和 2.10.0 之前一样
 */
/**
 * 没有 auth.dump、备份范围却选了 auth 的快照:Auth 用户可能在主 dump 里。manifest 的表清单是转储前查的,
 * 证明不了归档里有(表归扩展所有、分区落在范围外、转储期间被删都会让归档里没有),手册只告诉读者怎么查,不担保
 */
export function authMaybeInMainDump(manifest: Manifest): boolean {
  if (manifest.auth?.status === "included") return false;
  return manifest.database.schemas.includes("auth") || manifest.auth?.reason === "schemas_include_auth";
}

export function authRecoveryText(manifest: Manifest, place: RecoveryDocPlace): AuthRecoveryText {
  const db = manifest.database;
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  // 只有 included 的快照带 auth.dump
  const auth = manifest.auth?.status === "included" ? manifest.auth : null;
  const dumpFile = place.kind === "bucket" ? manifest.dump.key : "dump.pgcustom";
  const authFile = place.kind === "bucket" ? (auth?.dump?.key ?? "auth.dump") : "auth.dump";
  const authListing = place.kind === "bucket" ? `\`${authFile}\`` : "`auth.dump` in this folder";
  const container = place.kind === "bucket" ? "bucket" : place.name;
  const authLine = auth
    ? `- **Supabase Auth users**: ${authListing}
  (pg_dump custom format, ${mb(auth.dump!.bytes)} MB, sha256 \`${auth.dump!.sha256}\`) — ${auth.rows!.users.toLocaleString("en-US")} users, ${auth.rows!.identities.toLocaleString("en-US")} sign-in identities
`
    : authMaybeInMainDump(manifest)
      ? `- **Supabase Auth users**: this snapshot has no separate \`auth.dump\`. The schema list selected \`auth\`, so the database dump may hold them. Before restoring Auth users, run \`pg_restore --list dump.pgcustom\` and look for \`TABLE DATA\` entries for \`auth.users\` and \`auth.identities\`.
`
      : manifest.auth
      ? `- **Supabase Auth users**: not in this snapshot (${AUTH_NOT_INCLUDED_TEXT[manifest.auth.reason ?? ""] ?? markdownCode(manifest.auth.reason ?? "not captured")})
`
      : "";
  // 空目标检查用的 schema 列表(SQL 字符串字面量,单引号按 SQL 规则加倍)
  // 含 Auth 的快照里 schemas 全是普通名字(备份端 planAuth 保证),按 pg_dump 的规则规范化后逐个比较
  // plainSchemaName 只放行 [a-z0-9_],拼进 SQL 字面量是安全的;万一出现别的(不该发生),整项不放进去
  const schemaListSql = db.schemas
    .map((name) => plainSchemaName(name))
    .filter((name): name is string => name !== null)
    .map((name) => `'${name}'`)
    .join(", ");
  // 自动补建的只有 restorableAuthObjects 认可的触发器(名字都是普通标识符,拼进命令也安全);
  // 其余写进下面的手工步骤
  const restorable = auth ? restorableAuthObjects({ triggers: auth.triggers!, policies: auth.policies! }, db.schemas) : null;
  const authObjects = restorable ? restorable.triggers.map((t) => `TRIGGER auth ${t.table} ${t.name}`) : [];
  const authObjectsGrep = authObjects.map((o) => ereEscape(o)).join("|");
  const authNotes = auth
    ? (() => {
        const { notes, manual } = authRestoreNotes(auth, db.schemas);
        return [
          ...notes.map((note) => `- ${note}`),
          ...manual.map(
            (note) => `- The ${note}. Its definition is in \`auth.dump\` (\`pg_restore --section=post-data -f - auth.dump\`).`
          ),
        ];
      })()
    : [];

  if (!auth) return { contentsLine: authLine, included: null };
  const notCovered = `Supabase **Auth sessions and MFA factors, Auth settings (sign-in providers,
SMTP, redirect URLs, email templates), secret values, Edge Function code and most
platform settings are NOT in this snapshot**. After restoring, reconfigure them
by hand; everyone signs in once more. The Auth users themselves (IDs, emails,
password hashes, sign-in identities) are in this snapshot and are restored in
step 4 below, together with the database.
${authNotes.length ? `\n${authNotes.join("\n")}\n` : ""}`;
  const restoreSteps = `3. Download \`${dumpFile}\` and \`${authFile}\` from this
   ${container}, then verify them:

\`\`\`bash
shasum -a 256 dump.pgcustom   # must print ${manifest.dump.sha256}
shasum -a 256 auth.dump       # must print ${auth.dump!.sha256}
\`\`\`

4. Restore the Auth users and the database **in one transaction**. First turn both
   archives into one SQL file, \`restore.sql\`; go on only if the last line prints
   \`restore.sql is complete\`:

\`\`\`bash
(
  set -euo pipefail
  trap 'rm -f "\${full_list:-}" "\${entry_list:-}" "\${new_list:-}" "\${auth_full:-}" "\${auth_objects:-}" "\${new_sql:-}"' EXIT
  rm -f restore.sql
  ${databaseListCommands(db)}
${authObjects.length ? `  auth_full=$(mktemp auth.full.list.XXXXXX)
  auth_objects=$(mktemp auth-objects.list.XXXXXX)
  pg_restore -l auth.dump > "$auth_full"
  grep -E '^[0-9]+; [0-9]+ [0-9]+ (${authObjectsGrep}) ' "$auth_full" > "$auth_objects"
  test "$(wc -l < "$auth_objects")" -eq ${authObjects.length}
` : ""}  new_sql=$(mktemp restore.sql.XXXXXX)
  {
    cat <<'SQL'
lock table auth.users, auth.identities in share row exclusive mode;
do $bd$ begin
  if exists (select 1 from auth.users) then
    raise exception 'auth.users is not empty: restore only into a new project';
  end if;
  if exists (select 1 from pg_trigger
              where tgrelid in ('auth.users'::regclass, 'auth.identities'::regclass) and not tgisinternal)
     or exists (select 1 from pg_policy where polrelid in ('auth.users'::regclass, 'auth.identities'::regclass)) then
    raise exception 'the Auth tables already have triggers or policies: restore only into a new project';
  end if;
  if exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = any (array[${schemaListSql}]) and c.relkind in ('r', 'p', 'v', 'm', 'f')
                and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')) then
    raise exception 'the target already has tables in the restored schemas: restore only into a new project';
  end if;
end $bd$;
SQL
    pg_restore --data-only --no-owner --no-privileges -n auth -t users -f - auth.dump
    pg_restore --data-only --no-owner --no-privileges -n auth -t identities -f - auth.dump
    cat <<'SQL'
${CLEAR_PENDING_AUTH_SQL}
do $bd$ begin
  if (select count(*) from auth.users) <> ${auth.rows!.users} or (select count(*) from auth.identities) <> ${auth.rows!.identities} then
    raise exception 'the Auth row counts differ from this snapshot';
  end if;
end $bd$;
SQL
    pg_restore --no-owner --no-privileges -L database.list -f - dump.pgcustom
${authObjects.length ? `    pg_restore --no-owner --no-privileges -L "$auth_objects" -f - auth.dump
` : ""}  } > "$new_sql"
  mv "$new_sql" restore.sql
  echo "restore.sql is complete"
)
\`\`\`

   Then run it against the empty target. pg_restore 17 and newer write
   \`SET transaction_timeout\`, which PostgreSQL 16 and older reject, so restore into
   a PostgreSQL 17+ project (new Supabase projects are) or generate the file with a
   pg_restore matching the target.
${SAVE_CA_STEP}
   Then run the restore; go on only if the last line prints \`restore committed\`.
   Enter the password at a hidden prompt so it never touches the URL, argv, or shell
   history:

\`\`\`bash
read -rs PGPASSWORD && export PGPASSWORD   # hidden prompt
psql -X --single-transaction -v ON_ERROR_STOP=1 \\
  --dbname "${TARGET_URL_TEMPLATE}" -f restore.sql && echo "restore committed"
unset PGPASSWORD
\`\`\`

The script stops if the target already has Auth users, triggers or policies on the
Auth tables, or tables in the restored schemas, so it never merges into an
existing project. The Auth users go in first, so foreign keys into
\`auth.users\` resolve, and their count is checked against this snapshot. Links
and codes for password resets, email confirmations and email or phone changes
that were pending at backup time are cleared. ${
        authObjects.length
          ? "Your triggers on the Auth tables are recreated at the end."
          : "There are no triggers of your own on the Auth tables to recreate."
      } An error before the commit rolls the restore back: the Auth users and the
snapshot's tables aren't left on the target, but the extensions from step 2 stay
installed, and a sequence that already existed there (such as one belonging to an
extension) can keep a new value. Fix the cause and run it again. If the connection
drops during the commit, reconnect and check whether the snapshot's tables (and,
for the Auth users, \`auth.users\`) are on the target before running it again. Do **not** use \`--clean\` against a Supabase project: it drops and
recreates \`public\`, and the grants Supabase put on it go with it.
`;
  return { contentsLine: authLine, included: { notCovered, restoreSteps } };
}

export function renderRecoveryDoc(manifest: Manifest, ctx: RecoveryDocContext): string {
  const base = manifest.dump.key.replace(/\/dump\.pgcustom$/, "");
  const db = manifest.database;
  const extensions = db.extensions ?? [];
  const storage = manifest.storage;
  // 授权 SQL 里有取自源库的 schema 和对象名,可能带反引号:围栏比 SQL 里最长的一串反引号还长,名字关不掉它
  const grantsSql = recoveryGrantsSql(db);
  let longestBacktickRun = 0;
  for (const run of grantsSql.matchAll(/`+/g)) longestBacktickRun = Math.max(longestBacktickRun, run[0].length);
  const sqlFence = "`".repeat(Math.max(3, longestBacktickRun + 1));
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  // 归档格式跟随 dump 工具版本(允许比服务端新):pg_restore 必须 ≥ 两者较大值,
  // 只按服务端版本指引会让 PG17 的 pg_restore 读不了 PG18 pg_dump 写的归档。
  // 解析口径与 backup.ts parsePgDumpMajor 一致(不 import:backup → recovery-doc 会成环)
  const dumpToolMajor =
    db.pgDumpVersion.match(/\(PostgreSQL\)\s+(\d+)/)?.[1] ??
    db.pgDumpVersion.match(/(\d+)(?:\.\d+)+/)?.[1];
  const requiredRestoreMajor = Math.max(
    Number(dumpToolMajor ?? 0),
    parseInt(db.serverVersion, 10) || 0
  );

  const extensionSql = extensions.length
    ? extensions
        .map(
          (e) =>
            `create schema if not exists ${quoteSqlIdent(e.schema)};\n` +
            `create extension if not exists ${quoteSqlIdent(e.name)} schema ${quoteSqlIdent(e.schema)} cascade;`
        )
        .join("\n")
    : "-- (this snapshot records no extensions)";

  // Auth 用户(2.10.0 起):没有 auth 字段的快照,下面用到的三段都和以前一样
  const authText = authRecoveryText(manifest, { kind: "bucket" });
  const auth = authText.included;

  // 2.0 形态:凭据只经环境变量(argv 对全机器可见);写入需要键入目标 ref 确认。
  // DB-only 快照不出现 Storage 凭据与旗标——不为用不上的能力索要宽权限 key
  const cliRestoreCommand = [
    `read -rs BACKUPDRILL_TARGET_DATABASE_URL && export BACKUPDRILL_TARGET_DATABASE_URL   # hidden prompt`,
    ...(storage
      ? [`read -rs BACKUPDRILL_TARGET_SERVICE_ROLE_KEY && export BACKUPDRILL_TARGET_SERVICE_ROLE_KEY`]
      : []),
    `backupdrill restore \\`,
    `  --snapshot ${shellQuote(ctx.snapshot)} \\`,
    `  --bucket ${shellQuote(ctx.bucket)} \\`,
    ...(ctx.endpoint ? [`  --endpoint ${shellQuote(ctx.endpoint)} \\`] : []),
    ...(ctx.region ? [`  --region ${shellQuote(ctx.region)} \\`] : []),
    `  --prefix ${shellQuote(ctx.prefix)} \\`,
    `  --project-name ${shellQuote(ctx.projectName)} \\`,
    `  --database \\`,
    ...(storage ? [`  --target-supabase-url https://<target-ref>.supabase.co \\`] : []),
    `  --confirm-target <target-ref>`,
  ].join("\n");

  // 没有 Auth 的快照:以下两段与 2.10.0 之前逐字一致。备份范围选了 auth 的快照另说:Auth 用户可能在主 dump 里,
  // 这里只列确实缺的东西,怎么查写在清单那一行
  const notCovered = auth
    ? auth.notCovered
    : authMaybeInMainDump(manifest)
    ? `Secret values, Edge Function code and most platform settings are **NOT in this
snapshot**. After restoring, reconfigure them by hand.
`
    : `Supabase **Auth users/sessions, secret values, Edge Function code and most
platform settings are NOT in this snapshot**. After restoring, reconfigure them
by hand. This is a database + Storage snapshot, not a full project image.
${
  db.schemas.includes("auth")
    ? ""
    : `
If a table in this snapshot has a foreign key into \`auth.users\` (a \`profiles.id\`
that references it, for example), copy the Auth users into the new project,
keeping their original IDs, **before** restoring. If any restored row points at a
user the new project doesn't have, PostgreSQL rejects that foreign key when the
restore adds it (unless the key was \`NOT VALID\` in the source), and the restore
stops before it commits. To see whether the dump has such keys, run
\`pg_restore --section=post-data -f - dump.pgcustom | grep -B1 -E 'REFERENCES "?auth"?\\."?users"?\\('\`.
If the old project and its users are gone for good, you can still restore the data
without those keys: the search shows each key's table (\`ALTER TABLE ONLY <table>\`)
and name (\`ADD CONSTRAINT <name>\`).
After step 4's first block writes \`database.list\`, delete the matching
\`FK CONSTRAINT <schema> <table> <name>\` lines from it before running the restore,
then add the keys back once the users exist, or as \`NOT VALID\` if some rows will
never have one. If PostgreSQL rejects \`NOT VALID\` on a partitioned table, leave
that key out until every row points to an existing user.
The CLI command under "Easiest path" below, run with \`--dry-run\` added (it needs
\`--database\` and the target connection string), checks those keys against the
new project: it reports how many rows point at users the new project doesn't have,
and any key it couldn't check.
Triggers on \`auth.users\` aren't in this snapshot either; recreate them afterwards.
`
}`;

  const restoreSteps = auth
    ? auth.restoreSteps
    : `3. Download \`${manifest.dump.key}\` from this bucket, then verify it:

\`\`\`bash
shasum -a 256 dump.pgcustom   # must print ${manifest.dump.sha256}
\`\`\`

4. Restore the database **in one transaction**. First write \`database.list\`, the
   archive's list without the \`CREATE SCHEMA\` entries for schemas the new project
   already has (\`public\`, and any created for extensions in step 2); go on only if
   the last line prints \`database.list is ready\`:

\`\`\`bash
(
  set -euo pipefail
  trap 'rm -f "\${full_list:-}" "\${entry_list:-}" "\${new_list:-}"' EXIT
  ${databaseListCommands(db)}
  echo "database.list is ready"
)
\`\`\`

   Then restore into the empty target, **without \`--clean\`**, with a \`pg_restore\`
   at least as new as the version listed above. pg_restore 17 and newer write
   \`SET transaction_timeout\`, which PostgreSQL 16 and older reject, so with those,
   check that the target runs PostgreSQL 17 or newer.
${SAVE_CA_STEP}
   Then run the restore; go on only if the last line prints \`restore committed\`.
   Enter the password at a hidden prompt so it never touches the URL, argv, or shell
   history:

\`\`\`bash
read -rs PGPASSWORD && export PGPASSWORD   # hidden prompt
pg_restore --single-transaction --exit-on-error --no-owner --no-privileges -L database.list \\
  --dbname "${TARGET_URL_TEMPLATE}" dump.pgcustom && echo "restore committed"
unset PGPASSWORD
\`\`\`

An error before the commit rolls the restore back: the snapshot's tables aren't
left on the target, but the extensions from step 2 stay installed, and a sequence
that already existed there (such as one belonging to an extension) can keep a new
value. Fix the cause and run it again. If the connection drops during the commit,
reconnect and check whether the snapshot's tables are on the target before running
it again. If a foreign key into \`auth.users\`
fails with \`is not present in table "users"\`, some restored rows point at users
the new project doesn't have: copy those users in first, keeping their IDs (see
"Not covered" above). If another foreign key fails the same way, rows in the
source point at a parent row the snapshot doesn't have: to restore the data
anyway, delete that key's \`FK CONSTRAINT\` line from \`database.list\`, run the
restore again, and add the key back after fixing those rows. \`backupdrill restore\`
adds such a key as \`NOT VALID\` instead when the snapshot has both tables, except
keys on partitioned tables, extension tables or generated columns. Do **not** use \`--clean\` against a Supabase project:
it drops and recreates \`public\`, and the grants Supabase put on it go with it.
`;

  const cliSection = auth
    ? `## The BackupDrill CLI

\`backupdrill restore\` 2.10.0 and newer does step 4 for you: the Auth users and the
database go in one transaction, and it checks the target before writing anything.
It needs \`psql\` from the same PostgreSQL client package as \`pg_restore\`.

\`\`\`bash
npm install -g backupdrill
${cliRestoreCommand}
\`\`\`

Add \`--dry-run\` first to preview every check without writing anything. (Skip the
\`read\` lines to have the CLI prompt you itself; \`unset\` the variables afterwards.)
If it's interrupted while committing, run \`backupdrill restore --status\` with the same
\`BACKUPDRILL_TARGET_DATABASE_URL\` on the same machine: it says whether the restore
committed. If it did and the grants or foreign keys after the commit didn't finish,
\`backupdrill restore --finish --confirm-target <target-ref>\` with the same settings
does them. \`--skip-auth\` restores the database without the Auth users.

`
    : `## Easiest path — the BackupDrill CLI

\`\`\`bash
npm install -g backupdrill
${cliRestoreCommand}
\`\`\`

Add \`--dry-run\` first to preview every check without writing anything. (Skip the
\`read\` lines to have the CLI prompt you itself; \`unset\` both variables afterwards.)
The CLI verifies the archive checksum, refuses non-empty targets, checks that rows
referenced outside the snapshot (such as \`auth.users\`) are on the target, installs
the extensions, restores the database in a single transaction through the same
engine the weekly drills use (an SQL error rolls it back and the extensions stay
installed; if the connection drops while it commits, check the target before
retrying), sets the grants above, verifies table counts and row presence afterwards, then rebuilds buckets, uploads the
Storage files back and reconciles every one against the target.

`;

  return `# BackupDrill recovery runbook — ${ctx.projectName} @ ${ctx.snapshot}

This file was written next to the snapshot it describes and is **self-contained**:
even if BackupDrill (the service and the website) is unreachable, everything below
works with standard PostgreSQL tools against this bucket alone.

## What this snapshot contains

- **Database dump**: \`${manifest.dump.key}\`
  (pg_dump custom format, ${mb(manifest.dump.bytes)} MB, sha256 \`${manifest.dump.sha256}\`)
  - schemas: ${db.schemas.map(markdownSchemaName).join(", ")} — ${db.tableCount} tables, ~${db.estimatedRowTotal.toLocaleString("en-US")} rows at backup time
  - source PostgreSQL ${db.serverVersion}, archive written by ${db.pgDumpVersion} — restore with pg_restore ${requiredRestoreMajor} or newer (the archive format follows the dump tool, not the server)
${
  extensions.length
    ? `  - extensions required: ${extensions.map((e) => `${e.name} (schema "${e.schema}")`).join(", ")}`
    : "  - no extensions recorded"
}
- **Storage files**: ${
    storage
      ? storage.partial
        ? `copied ${storage.partial.copied} of ${storage.partial.total} files (${mb(storage.totalBytes)} MB) to \`${base}/storage/<bucket>/<key>\`. ` +
          `See manifest.json for file checksums and \`storage.partial\` for skip counts by reason`
        : `${storage.fileCount} files, ${mb(storage.totalBytes)} MB under \`${base}/storage/<bucket>/<key>\` — per-file sha256 in manifest.json`
      : manifest.storageFailure
        ? `not in this snapshot — copying them failed (${manifest.storageFailure.reason}); the database part is complete`
        : "none (database-only snapshot)"
  }
${authText.contentsLine}- **Machine-readable inventory**: \`${base}/manifest.json\`

## Not covered — plan for these separately

${notCovered}
## Restore the database (into an EMPTY project)

1. Create a **fresh** Supabase project (never restore onto the source project),
   and use its **Session Pooler** connection string.
2. Install the required extensions first (the dump references their types):

\`\`\`sql
${extensionSql}
\`\`\`

${restoreSteps}
5. Set the grants for \`anon\`, \`authenticated\` and \`service_role\`. The dump
   carries none. With Supabase's new defaults, supabase-js requests to restored
   tables in \`public\` fail with \`42501 permission denied\` until you grant access. ${
     db.grants
       ? `Run this block in the SQL editor or psql. It first takes access away from
   these roles (and \`PUBLIC\`) on everything the restore created, then grants back
   what the source had at backup time (the same list is in manifest.json under
   \`database.grants\`). A grant whose object isn't in this restore is skipped with a warning:`
       : `This snapshot was taken before BackupDrill recorded grants. The statements below
   give the three roles Supabase's old default access to everything in \`public\`;
   afterwards, revoke it on any table you had kept private:`
   }

${sqlFence}sql
${grantsSql}
${sqlFence}

## Restore Storage files

Files live at \`${base}/storage/<original-bucket>/<original-key>\` in this
bucket. Recreate each bucket in the target project, then re-upload the files
${storage?.buckets ? "(bucket attributes — public flag, size and MIME limits — are recorded in manifest.json under `storage.buckets`)" : "(bucket attributes were not captured for this snapshot; recreate buckets with the settings you know)"}.

${cliSection}More: https://backupdrill.com/docs/restore
`;
}
