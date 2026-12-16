// RECOVERY.md 落桶(恢复闭环 PRD §5.9.2.1):每次备份把一份自包含恢复手册写进快照前缀。
// 设计约束:
//  - 自包含:即使 BackupDrill 服务与域名全部消失,凭这份文件 + 标准 PostgreSQL 工具
//    也能完成数据库恢复——这是 BYO bucket 独立性承诺的收尾。
//  - 零秘密:输入类型只收非秘密字段(对象键、桶名、端点、清单统计),函数签名上
//    就不给凭据留入口;测试钉住内容与 manifest 一致。
//  - 诚实边界:未覆盖项(Auth/秘密值/Edge Functions/平台配置)必须写明,
//    不把部分恢复表述成完整项目恢复(PRD §2.2 禁用表述)。
import { extensionsInInstallOrder, type Manifest } from "./manifest.js";
import type { Catalog, IncrementalManifest } from "./incr/format.js";
import { reconcileSql } from "./incr/replay.js";
import { recoveryGrantsSql } from "./grants.js";
import { manualOnlyReason, recoveryStoragePoliciesSql } from "./storage-policies.js";
import { plainSchemaName, restorableAuthObjects } from "./auth-backup.js";
import { storagePolicyRoles } from "./policy-roles.js";
import { authRestoreNotes, CLEAR_PENDING_AUTH_SQL } from "./auth-restore.js";
import { SUPABASE_ROOT_CA } from "./supabase-ca.js";
import { PATCHED_CLIENT_LIST } from "./pgbin.js";

/**
 * 手册里提到的 CLI 最低版本。2.14.1 起 restore 和演练会拒绝没打 2026 年 11 月安全补丁的 pg_restore / psql
 * (pgbin.ts),和托管下载脚本打印的 "Use BackupDrill 2.14.1 or later" 一致
 */
const MIN_SAFE_CLI = "2.14.1";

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

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const ereEscape = (s: string) => s.replace(/[.[\]{}()*+?^$|\\]/g, "\\$&");

/**
 * 手动恢复连到目标的连接串:和引擎校验 Supabase 连接一样做 verify-full,根证书见 SAVE_CA_STEP。
 * 连目标的命令都在子 shell 里先 export PGGSSENCMODE=disable(和 CLI 一样不走 GSSAPI 加密绕开 TLS);
 * 用环境变量而不写进连接串:12 之前的 libpq 不认 gssencmode 参数,会直接拒绝连接串
 */
const TARGET_URL_TEMPLATE =
  "postgresql://postgres.<target-ref>@<target-pooler-host>:5432/postgres?sslmode=verify-full&sslrootcert=supabase-ca.crt";

/**
 * 第 4 步开头:先存 Supabase 根证书(引擎校验源库用的同一张,所有 Supabase 项目共用),后面每个连目标的块都用它。
 * 放在第 4 步而不是第 1 步:authRecoveryText 的恢复步骤会被托管 worker 单独拿去拼 Drive 手册,证书得跟着命令走
 */
const SAVE_CA_STEP = `   Save Supabase's root certificate as \`supabase-ca.crt\` in the folder you run
   the restore from. The connections below use it to check the Session Pooler's
   certificate, as the BackupDrill CLI does:

\`\`\`bash
cat > supabase-ca.crt <<'PEM'
${SUPABASE_ROOT_CA.trim()}
PEM
\`\`\`
`;

/** 子 shell 里读目标库密码:隐藏输入,不进连接串、命令行和 shell 历史;子 shell 结束密码就没了 */
const READ_TARGET_PASSWORD = [
  "IFS= read -rs PGPASSWORD || exit; export PGPASSWORD   # hidden prompt",
  // 和 CLI 一样:这些环境变量能把连接改到别的地址或项目(PGOPTIONS 里的 reference 会被 Supavisor 拿去路由)
  "unset PGHOSTADDR PGOPTIONS PGSERVICE PGSERVICEFILE",
  "export PGGSSENCMODE=disable",
];

/** 备份范围选了 auth、又没有单独 auth.dump 的快照:三种来源的开头都用这一句,只在这里改 */
const AUTH_IN_DUMP_OPENER = `This snapshot was set to include the
\`auth\` schema, which a new Supabase project already has: read the note at the
start of step 4 before restoring its database.`;

/** 新 Supabase 项目自带、而且里面已经有表的 schema:转储里带着它们的表,单事务恢复一定在建表时失败 */
const SUPABASE_SCHEMAS_WITH_TABLES = ["auth", "storage", "realtime"];

/**
 * 生成 database.list 的几行 shell(放在 set -euo pipefail 的子 shell 里):主 dump 的目录里拿掉目标上已经有的
 * schema 的 CREATE SCHEMA 条目——public、第 2 步为装扩展建好的,以及新项目自带的(比如 graphql)。和 CLI 的
 * 单事务恢复(restore-engine prepareMainRestore)同一个做法:问目标库有哪些 schema,这些条目一执行就报"已存在",
 * 单事务里一条错误就整体回滚。
 * 目录行 "<id>; <oid> <oid> SCHEMA - <名字> <属主>" 里名字和属主都原样、都可能带空格,换行还被换成了空格,拆不准。
 * 所以让 pg_restore 把每条 schema 条目写成 SQL,从 "CREATE SCHEMA " 那行取到结尾,交给目标库比:目标上某个 schema
 * 按 pg_dump 的写法(fmtId:全是小写字母、数字、下划线且不以数字开头的照写,其余加双引号)写出的语句加换行,
 * 是这段文字的开头,就说明它已经在。名字里有换行时语句跨行,照样比得上。
 * 中间文件都在 mktemp -d 建的目录里,退出时整个删掉;写完才改名成 database.list:中途失败就没有清单,
 * 后面的恢复打不开清单、什么也不做;同一目录里同时跑两次也拿不到对方的文件
 */
function databaseListLines(writeDatabaseList = true): string[] {
  return [
    "  work=$(mktemp -d backupdrill-restore.XXXXXX)",
    "  trap 'rm -rf \"$work\"' EXIT",
    ...(writeDatabaseList ? ["  rm -f database.list"] : []),
    ...READ_TARGET_PASSWORD.map((line) => `  ${line}`),
    '  pg_restore -l dump.pgcustom > "$work/full.list"',
    "  schema_entry='^[0-9]+; [0-9]+ [0-9]+ SCHEMA - '",
    "  while IFS= read -r entry; do",
    "    if [[ $entry =~ $schema_entry ]]; then",
    "      printf '%s\\n' \"$entry\" > \"$work/entry.list\"",
    "      create=$(pg_restore -O -L \"$work/entry.list\" -f - dump.pgcustom | sed -n '/^CREATE SCHEMA /,$p')",
    `      exists=$(psql -X -At -v ON_ERROR_STOP=1 -v create="$create" --dbname "${TARGET_URL_TEMPLATE}" <<'SQL'`,
    "select exists (select 1 from pg_namespace n,",
    "  lateral (values ('CREATE SCHEMA \"' || replace(n.nspname, '\"', '\"\"') || '\";'),",
    "                  (case when n.nspname ~ '^[a-z_][a-z0-9_]*$' then 'CREATE SCHEMA ' || n.nspname || ';' end)) c(s)",
    "  where starts_with(:'create', c.s || E'\\n'));",
    "SQL",
    "      )",
    '      if [ "$exists" = t ]; then continue; fi',
    "    fi",
    "    printf '%s\\n' \"$entry\"",
    '  done < "$work/full.list" > "$work/database.list"',
    ...(writeDatabaseList ? ['  mv "$work/database.list" database.list'] : []),
  ];
}

/**
 * 转储里带着新项目自带、已经有表的 schema(auth、storage、realtime)时,单事务恢复一定在建这些表时回滚。
 * 如实写出来,不让读者照做到失败才知道
 */
function supabaseSchemaConflict(manifest: Manifest): string {
  // auth 和开头用同一个判断(包括老 manifest 里 au* 这类模式加 schemas_include_auth 的情况)
  const conflicting = SUPABASE_SCHEMAS_WITH_TABLES.filter((name) =>
    name === "auth" ? authMaybeInMainDump(manifest) : schemaSelected(manifest, name)
  );
  if (!conflicting.length) return "";
  const quoted = conflicting.map((name) => `\`${name}\``);
  const names = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
  return `   This snapshot's schema list includes ${names}. A new Supabase project already
   has ${conflicting.length === 1 ? "that schema" : "those schemas"}, with tables of its own: if the dump creates any of those
   tables again, the restore rolls back there. If that happens, email
   support@backupdrill.com with the project name and the snapshot time.

`;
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
 * 手册就放在归档旁边,写文件名,name 是下载那一步说的"从哪里下"(如 "Google Drive folder");
 * download = 托管存储的下载(下载脚本建的文件夹:backupdrill-download.json 索引 + files/ 下的编号文件),
 * 写索引里的键 <快照名>/<文件名>
 */
export type RecoveryDocPlace = { kind: "bucket" } | { kind: "folder"; name: string };
/** 引擎内部多一种:托管存储的下载(只由 renderRunbook 传入;导出的 RecoveryDocPlace 保持原样,不破坏下游的穷举判断) */
type RunbookPlace = RecoveryDocPlace | { kind: "download"; snapshot: string };

export interface AuthRecoveryText {
  /** "What this snapshot contains" 里 Auth 那一行(带换行);manifest 没有 auth 段时为空串 */
  contentsLine: string;
  /** 只有 Auth 为 included 的快照才有:替换"Not covered"整段和恢复的第 3、4 步 */
  included: { notCovered: string; restoreSteps: string } | null;
}

/** 托管下载里的"取出归档"那一句(第 3 步开头):按索引里的键找到编号文件,复制成原文件名 */
function downloadGetArchives(snapshot: string, withAuth: boolean): string {
  return withAuth
    ? `3. Get both archives out of the download: in \`backupdrill-download.json\`, the
   entries whose \`key\` is \`${snapshot}/dump.pgcustom\` and \`${snapshot}/auth.dump\`
   each have a \`path\` (such as \`files/000002\`). Copy those two files to
   \`dump.pgcustom\` and \`auth.dump\`, then verify them:`
    : `3. Get the dump out of the download: in \`backupdrill-download.json\`, the entry
   whose \`key\` is \`${snapshot}/dump.pgcustom\` has a \`path\` (such as
   \`files/000002\`). Copy that file to \`dump.pgcustom\`, then verify it:`;
}

/**
 * RECOVERY.md 里和 Auth 用户有关的段落(2.10.0 起)。S3 版、托管 worker 的 Google Drive 版和托管存储版
 * 都由 renderRunbook 生成,共用这一份:单事务恢复脚本里的空目标检查、清理待处理链接、行数核对,不能各写各的。
 * 没有 auth 字段的快照:included 为 null;contentsLine 只在备份范围选了 auth 时有一行(见 authMaybeInMainDump),否则为空
 */
/**
 * 没有 auth.dump、备份范围却选了 auth 的快照:Auth 用户可能在主 dump 里。manifest 的表清单是转储前查的,
 * 证明不了归档里有(表归扩展所有、分区落在范围外、转储期间被删都会让归档里没有),手册只告诉读者怎么查,不担保
 */
export function authMaybeInMainDump(manifest: Manifest): boolean {
  if (manifest.auth?.status === "included") return false;
  return schemaSelected(manifest, "auth") || manifest.auth?.reason === "schemas_include_auth";
}

/** 2.12.1 之前的 manifest 记的是用户写的 --schema 模式,之后记的是在源库上解析出的真实名字(见 manifest.ts) */
function schemasArePatterns(manifest: Manifest): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(manifest.toolVersion);
  if (!m) return false;
  const [major, minor, patch] = m.slice(1).map(Number);
  return major < 2 || (major === 2 && (minor < 12 || (minor === 12 && patch < 1)));
}

/**
 * 备份范围里有没有选这个 schema。2.12.1 起记的是真实名字,只认完全相同(源库里可以真有一个叫 AUTH 的 schema);
 * 更早的 manifest 记的是模式:"auth"、AUTH(不加引号会折成小写)、带双引号的 "auth" 都算
 */
function schemaSelected(manifest: Manifest, name: string): boolean {
  const schemas = manifest.database.schemas;
  if (!schemasArePatterns(manifest)) return schemas.includes(name);
  return schemas.some((pattern) => pattern === name || pattern === `"${name}"` || plainSchemaName(pattern) === name);
}

/**
 * Storage 访问策略(storage.objects 上的策略)在不在转储里:选了 storage 就在;老 manifest 里有认不出的模式
 * (通配、带引号的其他写法)时说不准,手册教读者自己查,不下结论
 */
function storagePolicyCoverage(manifest: Manifest): "included" | "missing" | "unknown" {
  if (schemaSelected(manifest, "storage")) return "included";
  // 2.16.0 起另记在 manifest 里,恢复步骤里给出重建的 SQL
  if (manifest.storagePolicies?.status === "included") return "included";
  const unclear =
    schemasArePatterns(manifest) &&
    manifest.database.schemas.some((pattern) => plainSchemaName(pattern) === null && !/^"[^"]+"$/.test(pattern));
  return unclear ? "unknown" : "missing";
}

export function authRecoveryText(manifest: Manifest, place: RunbookPlace): AuthRecoveryText {
  const db = manifest.database;
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  // 只有 included 的快照带 auth.dump
  const auth = manifest.auth?.status === "included" ? manifest.auth : null;
  const authListing =
    place.kind === "bucket"
      ? `\`${auth?.dump?.key ?? "auth.dump"}\``
      : place.kind === "download"
        ? `\`${place.snapshot}/auth.dump\``
        : "`auth.dump` in this folder";
  const authLine = auth
    ? `- **Supabase Auth users**: ${authListing}
  (pg_dump custom format, ${mb(auth.dump!.bytes)} MB, sha256 \`${auth.dump!.sha256}\`) — ${auth.rows!.users.toLocaleString("en-US")} users, ${auth.rows!.identities.toLocaleString("en-US")} sign-in identities
`
    : authMaybeInMainDump(manifest)
      ? `- **Supabase Auth users**: this snapshot has no separate \`auth.dump\`. The schema list selected \`auth\`, so the database dump may hold them. To check, run \`pg_restore --list dump.pgcustom\` and look for \`TABLE DATA\` entries for \`auth.users\` and \`auth.identities\`.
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
  const storagePolicies = storagePolicyCoverage(manifest) === "missing" ? "Storage access policies, " : "";
  const notCovered = `Supabase **Auth sessions and MFA factors, Auth settings (sign-in providers,
SMTP, redirect URLs, email templates), ${storagePolicies}secret values, Edge Function
code and most platform settings aren't in this snapshot**. In the new project,
re-enter your secrets and redeploy your Edge Functions from your copies. Reapply
any other project settings your app depends on, and set up your sign-in providers,
SMTP, redirect URLs and email templates again.${storagePolicies ? " Recreate your policies on `storage.objects`." : ""} Sessions don't carry over, so users
sign in again, and users who had MFA enroll again. The Auth users themselves
(IDs, emails, password hashes, sign-in identities) are in this snapshot and are
restored in step 4 below, together with the database.
${authNotes.length ? `\n${authNotes.join("\n")}\n` : ""}`;
  const getArchives =
    place.kind === "download"
      ? downloadGetArchives(place.snapshot, true)
      : `3. Download \`${place.kind === "bucket" ? manifest.dump.key : "dump.pgcustom"}\` and \`${place.kind === "bucket" ? (auth.dump?.key ?? "auth.dump") : "auth.dump"}\` from this
   ${place.kind === "bucket" ? "bucket" : place.name}, then verify them:`;
  const restoreSteps = `${getArchives}

\`\`\`bash
shasum -a 256 dump.pgcustom   # must print ${manifest.dump.sha256}
shasum -a 256 auth.dump       # must print ${auth.dump!.sha256}
\`\`\`

4. Restore the Auth users and the database **in one transaction**.
${SAVE_CA_STEP}
   Check \`pg_restore --version\` and \`psql --version\` first, and use both from the
   same client package: pg_restore at least as new as the archive's minimum above,
   and both at least ${PATCHED_CLIENT_LIST} in their series (or a 19+ release).
   pg_restore 17 and newer write
   \`SET transaction_timeout\`, which PostgreSQL 16 and older reject, so with those,
   check that the target runs PostgreSQL 17 or newer.

   Then turn both archives into one SQL file, \`restore.sql\`. The block asks the
   target which schemas it already has: when the terminal pauses, type the target's
   database password and press Enter (nothing shows while you type, and the password
   stays out of the URL, the command line and your shell history). Go on only if the
   last line prints \`restore.sql is complete\`:

\`\`\`bash
(
  set -euo pipefail
  umask 077
  rm -f restore.sql
${databaseListLines(false).join("\n")}
${authObjects.length ? `  pg_restore -l auth.dump > "$work/auth.full.list"
  grep -E '^[0-9]+; [0-9]+ [0-9]+ (${authObjectsGrep}) ' "$work/auth.full.list" > "$work/auth-objects.list"
  test "$(wc -l < "$work/auth-objects.list")" -eq ${authObjects.length}
` : ""}  {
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
    pg_restore --no-owner --no-privileges -L "$work/database.list" -f - dump.pgcustom
${authObjects.length ? `    pg_restore --no-owner --no-privileges -L "$work/auth-objects.list" -f - auth.dump
` : ""}  } > "$work/restore.sql"
  mv "$work/restore.sql" restore.sql
  echo "restore.sql is complete"
)
\`\`\`

   Then run it against the empty target. Type the password again when the terminal
   pauses, and wait for \`restore committed\` before setting the grants:

\`\`\`bash
(
  set -euo pipefail
${READ_TARGET_PASSWORD.map((line) => `  ${line}`).join("\n")}
  psql -X --single-transaction -v ON_ERROR_STOP=1 \\
    --dbname "${TARGET_URL_TEMPLATE}" -f restore.sql
  echo "restore committed"
)
\`\`\`

The script stops if the target already has Auth users, triggers or policies on the
Auth tables, or tables in the restored schemas, so it never merges into an
existing project. It loads the Auth users first and keeps their original IDs, then
checks the \`auth.users\` and \`auth.identities\` row counts against this snapshot;
PostgreSQL can still reject a foreign key whose user isn't in the snapshot. Links and codes for password resets, email confirmations and email or
phone changes that were pending at backup time are cleared. ${
        authObjects.length
          ? "The script recreates the triggers on the Auth tables that it can; the notes under \"Not covered\" list any trigger or policy left for you to recreate."
          : "The script recreates no triggers on the Auth tables; the notes under \"Not covered\" list any trigger or policy left for you to recreate."
      } An error before the commit rolls the restore back: the Auth users and the
snapshot's tables aren't left on the target, but the extensions from step 2 stay
installed, and a sequence that already existed there (such as one belonging to an
extension) can keep a new value. Fix the cause and run it again. If the connection
drops during the commit, reconnect and check for one of the snapshot's tables that
wasn't on the target before${
        auth.rows!.users > 0
          ? `, or whether \`auth.users\`, empty before, now has ${auth.rows!.users} rows`
          : ""
      }. Run it again only once you've confirmed the restore rolled back. If a foreign
key reports a missing parent row, use the table and key values in the error to see
what the restore is missing; ${
        place.kind === "folder"
          ? "email support@backupdrill.com with the snapshot time and the constraint name from the error."
          : "`backupdrill restore` can add such a key as `NOT VALID` after the commit when the snapshot has both tables and their data. That excludes keys involving partitioned tables, extension tables or generated columns, and if the CLI can't match the foreign key definitions to the archive's list, it keeps all of them in the main transaction."
      } Do **not** use \`--clean\` against a Supabase project: it drops and
recreates \`public\`, and the grants Supabase put on it go with it.
`;
  return { contentsLine: authLine, included: { notCovered, restoreSteps } };
}

/**
 * 归档在哪、怎么拿到(手册里唯一随目标不同的部分)。
 *  - bucket:S3 兼容桶(CLI 写的 RECOVERY.md);CLI 命令用桶参数
 *  - drive:托管 worker 的 Google Drive 目标;开源 CLI 读不了 Drive,不给 CLI 命令
 *  - download:托管存储的下载(下载脚本建的文件夹);CLI 命令用 --from-dir(2.12.0 起)
 */
export type RecoveryDocSource =
  | { kind: "bucket"; bucket: string; endpoint?: string; region?: string; prefix: string }
  | { kind: "drive"; folderPath: string };

/** 托管存储的下载。单独一个类型:2.13.0 导出的 RecoveryDocSource 只有 bucket 和 drive,加进去会破坏下游的穷举判断 */
export type RecoveryDocDownloadSource = { kind: "download" };

export interface RunbookContext {
  snapshot: string;
  projectName: string;
  source: RecoveryDocSource;
}

/** 托管存储下载用的上下文;RunbookContext 保持 2.13.0 的样子,下游原有的赋值和判断照样编译 */
export interface DownloadRunbookContext {
  snapshot: string;
  projectName: string;
  source: RecoveryDocDownloadSource;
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

/** S3 兼容桶里的手册(CLI 每次备份写进快照前缀) */
export function renderRecoveryDoc(manifest: Manifest, ctx: RecoveryDocContext): string {
  return renderRunbook(manifest, {
    snapshot: ctx.snapshot,
    projectName: ctx.projectName,
    source: { kind: "bucket", bucket: ctx.bucket, endpoint: ctx.endpoint, region: ctx.region, prefix: ctx.prefix },
  });
}

/** 围栏比 SQL 里最长的一串反引号还长:SQL 里有取自源库的名字,可能带反引号,名字关不掉它 */
function sqlFenceFor(...sql: string[]): string {
  let longestBacktickRun = 2;
  for (const run of sql.join("\n").matchAll(/`+/g)) longestBacktickRun = Math.max(longestBacktickRun, run[0].length);
  return "`".repeat(longestBacktickRun + 1);
}

/** 手动恢复时先装扩展的 SQL;顺序和 CLI 恢复时一致 */
function installExtensionsSql(extensions: Array<{ name: string; schema: string }>): string {
  return extensionsInInstallOrder(extensions)
    .map(
      (e) =>
        `create schema if not exists ${quoteSqlIdent(e.schema)};\n` +
        `create extension if not exists ${quoteSqlIdent(e.name)} schema ${quoteSqlIdent(e.schema)} cascade;`
    )
    .join("\n");
}

/**
 * RECOVERY.md 全文。三种目标(自有桶、Google Drive、托管下载)共用这一份:恢复步骤、注意事项、授权 SQL
 * 完全相同,只有"文件在哪、怎么拿到"和 CLI 命令的来源参数不同。
 */
export function renderRunbook(manifest: Manifest, ctx: RunbookContext | DownloadRunbookContext): string {
  const source = ctx.source;
  // 快照目录,和 CLI 读 Storage 时一样从 dump 的键反推(snapshot-store storageBaseOf),写手册不能和读取各算各的
  const base = manifest.dump.key.replace(/\/dump\.pgcustom$/, "");
  // 清单这类和 dump 放在一起的文件:按 dump 所在目录拼;dump 在桶根时就在桶根(Storage 路径另按上面 CLI 的算法)
  const dumpDir = manifest.dump.key.includes("/") ? manifest.dump.key.slice(0, manifest.dump.key.lastIndexOf("/") + 1) : "";
  const db = manifest.database;
  const extensions = db.extensions ?? [];
  // Google Drive 备份只有数据库:manifest 里即使带了 Storage 段,Drive 版也一律按没有 Storage 写,不自相矛盾
  const storage = source.kind === "drive" ? null : manifest.storage;
  const grantsSql = recoveryGrantsSql(db);
  // Storage 访问规则(2.16.0 起):记下来了就在第 6 步给出重建的 SQL,表达式取自源库,同样可能带反引号
  const recordedPolicies = manifest.storagePolicies?.status === "included" ? manifest.storagePolicies : null;
  const policiesSql = recordedPolicies?.policies.length ? recoveryStoragePoliciesSql(recordedPolicies) : null;
  const manualOnly = recordedPolicies
    ? recordedPolicies.policies.flatMap((p) => {
        const reason = manualOnlyReason(p, recordedPolicies);
        return reason ? [`${JSON.stringify(p.name)} ${reason}`] : [];
      })
    : [];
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

  const extensionSql = extensions.length ? installExtensionsSql(extensions) : "-- (this snapshot records no extensions)";
  const sqlFence = sqlFenceFor(grantsSql, policiesSql ?? "", extensionSql);

  // 文件在哪:清单里怎么称呼一个文件,第 3 步怎么拿到 dump
  const fileRef = (name: string) =>
    source.kind === "bucket"
      ? `\`${name === "dump.pgcustom" ? manifest.dump.key : `${dumpDir}${name}`}\``
      : source.kind === "download"
        ? `\`${ctx.snapshot}/${name}\``
        : `\`${name}\` in this folder`;
  const storageLocation =
    source.kind === "bucket"
      ? `\`${base}/storage/<bucket>/<key>\``
      : source.kind === "download"
        ? `\`${ctx.snapshot}/storage/<bucket>/<key>\``
        : "`storage/<bucket>/<key>` in this folder";
  const place: RunbookPlace =
    source.kind === "bucket"
      ? { kind: "bucket" }
      : source.kind === "download"
        ? { kind: "download", snapshot: ctx.snapshot }
        : { kind: "folder", name: "Google Drive folder" };

  // Auth 用户(2.10.0 起):没有 auth 字段的快照,下面用到的三段都和以前一样
  const authText = authRecoveryText(manifest, place);
  const auth = authText.included;
  // 备份范围选了 auth:主 dump 里有整个 auth schema,新项目自带 auth schema,手动和 CLI 都恢复不了它,
  // 备份范围选了 auth、又没有单独 auth.dump:开头换成提醒先读第 4 步,不给 CLI 那一节(CLI 的空目标检查必然拦下);手动步骤照给
  const authInDump = authMaybeInMainDump(manifest);
  // 不给 CLI 那一节的地方(Drive;备份范围选了 auth 的快照,CLI 的空目标检查必然拦下),正文也不拿 CLI 当退路
  const hasCli = source.kind !== "drive" && !authMaybeInMainDump(manifest);
  const storagePolicies = storagePolicyCoverage(manifest) === "missing" ? "Storage access policies, " : "";

  // 2.0 形态:凭据只经环境变量(argv 对全机器可见);写入需要键入目标 ref 确认。
  // DB-only 快照不出现 Storage 凭据与旗标——不为用不上的能力索要宽权限 key
  const sourceArgs =
    source.kind === "bucket"
      ? [
          `  --snapshot ${shellQuote(ctx.snapshot)} \\`,
          `  --bucket ${shellQuote(source.bucket)} \\`,
          ...(source.endpoint ? [`  --endpoint ${shellQuote(source.endpoint)} \\`] : []),
          ...(source.region ? [`  --region ${shellQuote(source.region)} \\`] : []),
          `  --prefix ${shellQuote(source.prefix)} \\`,
          `  --project-name ${shellQuote(ctx.projectName)} \\`,
        ]
      : [`  --from-dir "<download folder>" \\`];
  const cliRestoreCommand = [
    `read -rs BACKUPDRILL_TARGET_DATABASE_URL && export BACKUPDRILL_TARGET_DATABASE_URL   # hidden prompt`,
    ...(storage
      ? [`read -rs BACKUPDRILL_TARGET_SERVICE_ROLE_KEY && export BACKUPDRILL_TARGET_SERVICE_ROLE_KEY`]
      : []),
    `backupdrill restore \\`,
    ...sourceArgs,
    `  --database \\`,
    ...(storage ? [`  --target-supabase-url https://<target-ref>.supabase.co \\`] : []),
    `  --confirm-target <target-ref>`,
  ].join("\n");
  const cliHeading = auth ? "The BackupDrill CLI" : "Easiest path — the BackupDrill CLI";

  const snapshotKind = storage
    ? storage.partial
      ? "This is a database snapshot with part of the Storage files (see above), not a full project image."
      : "This is a database + Storage snapshot, not a full project image."
    : "This is a database snapshot, not a full project image.";

  // 没有 Auth 的快照。备份范围选了 auth 的快照另说:Auth 用户在主 dump 里,这里只列确实缺的东西
  const notCovered = auth
    ? auth.notCovered
    : authInDump
    ? `Supabase **Auth settings (sign-in providers, SMTP, redirect URLs, email templates),
${storagePolicies}secret values, Edge Function code and most platform settings aren't
in this snapshot**. In the new project, re-enter your secrets and redeploy your Edge
Functions from your copies. Reapply any other project settings your app depends on,
and set up your sign-in providers, SMTP, redirect URLs and email templates again.${storagePolicies ? " Recreate your policies on `storage.objects`." : ""}
`
    : `Supabase **Auth users/sessions, ${storagePolicies}secret values, Edge Function code and
most platform settings aren't in this snapshot**. In the new project, re-enter your
secrets and redeploy your Edge Functions from your copies. Reapply your project
settings.${storagePolicies ? " Recreate your policies on `storage.objects`." : ""} ${snapshotKind}

If a table in this snapshot has a foreign key into \`auth.users\` (a \`profiles.id\`
that references it, for example), copy the Auth users into the new project,
keeping their original IDs, **before** restoring. When the restore adds such a key,
PostgreSQL checks the existing rows (it skips keys marked \`NOT VALID\` and, from
PostgreSQL 18, \`NOT ENFORCED\`): a row that points at a user the new project
doesn't have makes the restore stop before it commits. To see whether the dump has such keys, run
\`pg_restore --section=post-data -f - dump.pgcustom | grep -B1 -E 'REFERENCES "?auth"?\\."?users"?\\('\`.
If the old project and its users are gone for good, you can still restore the data
without those keys: the search shows each key's table (\`ALTER TABLE ONLY <table>\`)
and name (\`ADD CONSTRAINT <name>\`).
After the block in step 4 that writes \`database.list\`, delete the matching
\`FK CONSTRAINT <schema> <table> <name>\` lines from it, and the
\`COMMENT <schema> CONSTRAINT <name> ON <table>\` line of any key that has a comment,
before running the restore. Then add the keys back once the users exist, or as \`NOT VALID\` if some rows will
never have one. If PostgreSQL rejects \`NOT VALID\` on a partitioned table, leave
that key out until every row points to an existing user.${
        hasCli
          ? `
The CLI command under "${cliHeading}" below, run with \`--dry-run\` added (it needs
\`--database\` and the target connection string), checks those keys against the
new project: look for \`references outside the backup\` in its output. It reports
missing \`auth.users\` references for the keys PostgreSQL checks during the
restore, with row counts where it has them, and warns about checks it couldn't
complete.`
          : ""
      }
Triggers on \`auth.users\` aren't in this snapshot either; recreate them afterwards.
`;

  const getDump =
    source.kind === "download"
      ? downloadGetArchives(ctx.snapshot, false)
      : `3. Download \`${source.kind === "bucket" ? manifest.dump.key : "dump.pgcustom"}\` from this ${
          source.kind === "bucket" ? "bucket" : "Google Drive folder"
        }, then verify it:`;

  const restoreSteps = auth
    ? auth.restoreSteps
    : `${getDump}

\`\`\`bash
shasum -a 256 dump.pgcustom   # must print ${manifest.dump.sha256}
\`\`\`

4. Restore the database **in one transaction**.
${supabaseSchemaConflict(manifest)}${SAVE_CA_STEP}
   Then write \`database.list\`, the archive's list without the \`CREATE SCHEMA\`
   entries for schemas the target already has (\`public\`, the ones created for
   extensions in step 2, and any other the new project comes with). The block uses
   \`psql\` to ask the target which schemas it has: when the terminal pauses, type
   the target's database password and press Enter (nothing shows while you type, and
   the password stays out of the URL, the command line and your shell history). Go
   on only if the last line prints \`database.list is ready\`:

\`\`\`bash
(
  set -euo pipefail
${databaseListLines().join("\n")}
  echo "database.list is ready"
)
\`\`\`

   Then restore into the empty target, **without \`--clean\`**, with a \`pg_restore\`
   at least as new as the archive's minimum above and at least ${PATCHED_CLIENT_LIST}
   in its series (or a 19+ release). pg_restore 17 and newer write
   \`SET transaction_timeout\`, which PostgreSQL 16 and older reject, so with those,
   check that the target runs PostgreSQL 17 or newer. Type the password again when
   the terminal pauses, and wait for \`restore committed\` before setting the grants:

\`\`\`bash
(
  set -euo pipefail
${READ_TARGET_PASSWORD.map((line) => `  ${line}`).join("\n")}
  pg_restore --single-transaction --exit-on-error --no-owner --no-privileges -L database.list \\
    --dbname "${TARGET_URL_TEMPLATE}" dump.pgcustom
  echo "restore committed"
)
\`\`\`

An error before the commit rolls the restore back: the snapshot's tables aren't
left on the target, but the extensions from step 2 stay installed, and a sequence
that already existed there (such as one belonging to an extension) can keep a new
value. Fix the cause and run it again. If the connection drops during the commit,
reconnect and check for one of the snapshot's tables that wasn't on the target
before. Run it again only once you've confirmed the restore rolled back.
If a foreign key into \`auth.users\`
fails with \`is not present in table "users"\`, some restored rows point at users
the new project doesn't have: copy those users in first, keeping their IDs (see
"Not covered" above). If another foreign key reports a missing parent row, use the
table and key values in the error to see what the restore is missing. If you need
the data before you can fix that, delete that key's \`FK CONSTRAINT\` line from
\`database.list\` (and its \`COMMENT ... CONSTRAINT\` line, if the key has a
comment), run the restore again, and add the key back after fixing the reference.${
        hasCli
          ? " `backupdrill restore` can add such a key as `NOT VALID` after the commit when the snapshot has both tables and their data. That excludes keys involving partitioned tables, extension tables or generated columns, and if the CLI can't match the foreign key definitions to the archive's list, it keeps all of them in the main transaction."
          : ""
      } Do **not** use \`--clean\` against a Supabase project:
it drops and recreates \`public\`, and the grants Supabase put on it go with it.
`;

  // 前面空一行:接在 --status 的列表后面时,不空行会被 Markdown 并进最后一条
  const storageResume = storage
    ? `

If the Storage part is interrupted after the database restore committed, run the
same command again without \`--database\`, skipping the line that reads
\`BACKUPDRILL_TARGET_DATABASE_URL\`, to retry Storage alone. Files already in the
target whose size and SHA-256 match the snapshot are skipped; if one differs, the
CLI stops without writing anything.`
    : "";
  const dryRunLine = `Run the command with \`--dry-run\` first: it checks the archive and the target
without changing the target.`;

  const cliSection = !hasCli
    ? ""
    : auth
    ? `## ${cliHeading}

\`backupdrill restore\` ${MIN_SAFE_CLI} and newer does step 4 for you: the Auth users and the
database go in one transaction, and it checks the target before writing anything.
It needs \`psql\` from the same PostgreSQL client package as \`pg_restore\`.

\`\`\`bash
npm install -g backupdrill
${cliRestoreCommand}
\`\`\`

${dryRunLine} (Skip the \`read\` lines to have the CLI prompt you itself; \`unset\` the
variables afterwards.) \`--skip-auth\` restores the database without the Auth users.

If it's interrupted while committing, run \`backupdrill restore --status\` on the same
machine with the same \`BACKUPDRILL_TARGET_DATABASE_URL\`:

- \`in progress\`: wait and check again;
- \`aborted\`: the restore rolled back; fix the cause and run it again;
- \`committed\`: the database transaction committed; if it says the grants or foreign keys after the commit may be missing, run
  \`backupdrill restore${source.kind === "download" ? ' --from-dir "<download folder>"' : ""} --finish --confirm-target <target-ref>\` with the same settings${
        storage ? ". If Storage files are still missing, follow the Storage retry below" : ""
      };
- "This target isn't the database the record was written for": if
  \`BACKUPDRILL_TARGET_DATABASE_URL\` points somewhere else, set it to the target you
  restored into and run \`backupdrill restore --status\` again; if the database was
  recreated since, its contents can't tell you what happened to the old one: check
  that the replacement has nothing in the schemas you restore before starting a
  new restore there;
- \`unknown\`, or no record on this machine: connect to the target and check for one
  of the snapshot's tables that wasn't there before, and whether \`auth.users\` has
  this snapshot's users; run the restore again only once you've confirmed it rolled
  back.${storageResume}

`
    : `## ${cliHeading}

\`\`\`bash
npm install -g backupdrill
${cliRestoreCommand}
\`\`\`

${dryRunLine} (Skip the \`read\` lines to have the CLI prompt you itself; \`unset\` ${
        storage ? "both variables" : "the variable"
      } afterwards.)
The CLI verifies the dump checksum and checks for existing objects in the schemas
being restored. It checks foreign keys that point outside the snapshot, such as
references to \`auth.users\`, and warns when it can't check one. It
installs the extensions, then restores the database in one transaction with the
engine BackupDrill's restore drills use: an SQL error before the commit rolls it back and the
extensions stay installed (if the connection drops while it commits, check the
target before retrying). After the commit it sets the grants above, adds foreign
keys whose rows point at a missing parent row as \`NOT VALID\` (under the conditions
in step 4), and checks table counts and row presence${
        storage ? ", then restores the Storage files" : ""
      }.${storageResume}

`;

  const intro =
    source.kind === "bucket"
      ? authInDump
        ? `This file was written next to the snapshot it describes. ${AUTH_IN_DUMP_OPENER}`
        : `This file was written next to the snapshot it describes. The manual steps below use
standard PostgreSQL tools and the files in this bucket, and don't need the BackupDrill
service or website.`
      : source.kind === "drive"
        ? `This file sits in the same Google Drive folder as the backup it describes:
${markdownCode(source.folderPath)}.${
            authInDump
              ? ` ${AUTH_IN_DUMP_OPENER}`
              : " The manual steps below use standard PostgreSQL tools and the files in\nthis folder, and don't need the BackupDrill service or website."
          }`
        : `To get this backup, open the project in BackupDrill, find this backup and select
**Download**, then run the download script it gives you in a terminal. The folder
the script creates holds \`backupdrill-download.json\` and a \`files/\` folder: every
file of the backup is in \`files/\` under a number (its \`path\`), and
\`backupdrill-download.json\` gives each one's original name (its \`key\`, such as
\`${ctx.snapshot}/dump.pgcustom\`).${
            authInDump
              ? ` ${AUTH_IN_DUMP_OPENER}`
              : ` Once you have the download, the manual steps
below don't need the BackupDrill service or website.`
          }`;

  const storageSection = storage
    ? `## Restore Storage files

${
  source.kind === "download"
    ? `In \`backupdrill-download.json\`, each file's original name,
\`${ctx.snapshot}/storage/<original-bucket>/<original-key>\`, is its \`key\`; its \`path\`
is where the file is in this download.`
    : `Files live at \`${base}/storage/<original-bucket>/<original-key>\` in this
bucket.`
} Recreate each bucket in the target project, then re-upload the files
${storage.buckets ? "(bucket attributes — public flag, size and MIME limits — are recorded in manifest.json under `storage.buckets`)" : "(bucket attributes were not captured for this snapshot; recreate buckets with the settings you know)"}.${
        storage.partial
          ? ` Only ${storage.partial.copied} of the ${storage.partial.total} files were copied into this snapshot; \`storage.partial\` in manifest.json counts the rest by reason.`
          : ""
      }${
        storagePolicyCoverage(manifest) === "missing"
          ? " Storage access policies (the policies on `storage.objects`) aren't in this snapshot; recreate them in the new project."
          : storagePolicyCoverage(manifest) === "unknown"
            ? " This snapshot's schema list is written as patterns, so check whether it has the Storage access policies: run `pg_restore --list dump.pgcustom` and look for `POLICY` entries on `storage.objects`, then recreate the ones that are missing."
            : ""
      } Re-uploaded files don't keep their original owner (\`owner_id\`), so check that
policies based on the owner still give your users access.

`
    : "";

  const restoreDatabase = `## Restore the database (into an EMPTY project)

1. Create a **fresh** Supabase project (never restore onto the source project),
   and use its **Session Pooler** connection string.
2. Install the required extensions first (the dump references their types):

${sqlFence}sql
${extensionSql}
${sqlFence}

${restoreSteps}
5. Set the grants for \`anon\`, \`authenticated\` and \`service_role\`. The dump
   carries none. With Supabase's new defaults, supabase-js requests to restored
   tables in \`public\` fail with \`42501 permission denied\` until you grant access. ${
     db.grants
       ? `Run this block in the SQL editor or psql. It first takes access away from
   these roles (and \`PUBLIC\`) on everything the restore created, then grants back
   what the source had at backup time (the same list is in manifest.json under
   \`database.grants\`). A grant whose object isn't in this restore is skipped with a warning:`
       : `This snapshot was taken before BackupDrill recorded grants. If you kept any
   objects private, replace the statements below with grants that name the objects
   and privileges each role needs. As written, they give the three roles every
   privilege on all tables and sequences in \`public\` and \`EXECUTE\` on its
   functions, which is what new Supabase projects used to grant by default. If the
   Data API exposes \`public\`, these grants can let anyone with your project's anon
   key read or change rows wherever RLS is disabled or permits the operation. Views use their
   owner's rights by default and can show rows a caller couldn't read directly if the
   owner bypasses RLS; a \`security_invoker\` view uses the caller's rights. Schemas
   other than \`public\` get no grants here:`
   }

${sqlFence}sql
${grantsSql}
${sqlFence}
${
  policiesSql
    ? `
6. Recreate the Storage access rules (the policies on \`storage.objects\` and the other
   Storage tables, which decide who can read and upload which files). They aren't in
   the dump; BackupDrill recorded them at backup time (manifest.json,
   \`storagePolicies\`). Run this in the SQL editor or psql. It stops without changing
   anything if the new project already has policies on its Storage tables.${
     manualOnly.length
       ? `
   Some of these rules read columns that a restore doesn't bring back as they were:
   ${manualOnly.join("; ")}. Upload the files first, set those columns on the
   restored rows (\`owner\` and \`owner_id\` come back empty) and check them, and only
   then run this SQL.`
       : ""
   }

${sqlFence}sql
${policiesSql}
${sqlFence}
`
    : ""
}
`;

  return `# BackupDrill recovery runbook — ${ctx.projectName} @ ${ctx.snapshot}

${intro}

## What this snapshot contains

- **Database dump**: ${fileRef("dump.pgcustom")}
  (pg_dump custom format, ${mb(manifest.dump.bytes)} MB, sha256 \`${manifest.dump.sha256}\`)
  - schemas: ${db.schemas.map(markdownSchemaName).join(", ")} — ${db.tableCount} tables, ~${db.estimatedRowTotal.toLocaleString("en-US")} rows at backup time
  - source PostgreSQL ${db.serverVersion}, archive written by ${db.pgDumpVersion} — restore with pg_restore ${requiredRestoreMajor} or newer (the archive format follows the dump tool, not the server)
  - before running any \`pg_restore\` or \`psql\` command below, check \`pg_restore --version\` (and \`psql --version\`): use a PostgreSQL client package of at least ${PATCHED_CLIENT_LIST} in its series, or a 19+ release. Before the November 2026 fix (CVE-2026-116314), a crafted archive could run code on your machine through pg_restore; the August 2026 fix (CVE-2026-18408) closed a separate way to run code through psql during a restore
${
  extensions.length
    ? `  - extensions required: ${extensions.map((e) => `${e.name} (schema "${e.schema}")`).join(", ")}`
    : "  - no extensions recorded"
}
- **Storage files**: ${
    source.kind === "drive"
      ? "none. Google Drive backups contain the database only."
      : storage
      ? storage.partial
        ? `copied ${storage.partial.copied} of ${storage.partial.total} files (${mb(storage.totalBytes)} MB) to ${storageLocation}. ` +
          `See manifest.json for file checksums and \`storage.partial\` for skip counts by reason`
        : `${storage.fileCount} files, ${mb(storage.totalBytes)} MB under ${storageLocation} — per-file sha256 in manifest.json`
      : manifest.storageFailure
        ? `not in this snapshot — copying them failed (${markdownCode(manifest.storageFailure.reason)}); the database part is complete`
        : "none (database-only snapshot)"
  }
${authText.contentsLine}- **Machine-readable inventory**: ${fileRef("manifest.json")}

## Not covered — plan for these separately

${notCovered}
${rolesNote(manifest, hasCli ? cliHeading : null)}${restoreDatabase}${storageSection}${authInDump ? "" : cliSection}More: https://backupdrill.com/docs/restore
`;
}

/**
 * 访问规则点名的自建角色(manifest database.roles,见 policy-roles.ts):转储里没有角色,恢复前目标上要先有。
 * 含 Auth 和不含 Auth 的手册都看得到,所以放在两种恢复步骤前面
 */
function rolesNote(manifest: Manifest, cliHeading: string | null): string {
  const roles = manifest.database.roles ?? [];
  const storageOnly = storagePolicyRoles(manifest).filter((role) => !roles.includes(role));
  if (!roles.length && !storageOnly.length) return "";
  const names = (list: string[]) => list.map(markdownCode).join(", ");
  const databasePart = roles.length
    ? `The access rules in this snapshot name roles made on the source project: ${names(roles)}.
(A rule added while the backup ran can add a name the dump doesn't use.)
A database dump doesn't include roles, and the snapshot keeps their names but not their members.
Create them on the target before restoring, with the same members as on the source, so the
rules apply to the same people. If one the dump uses is missing, the restore stops with
\`role "…" does not exist\` and rolls back.${cliHeading ? `
The CLI command under "${cliHeading}" below, run with \`--dry-run\` added,
lists the ones the target doesn't have.` : ""}
`
    : "";
  const storagePart = !storageOnly.length
    ? ""
    : roles.length
      ? `
The Storage access rules also name ${names(storageOnly)}. Create ${storageOnly.length === 1 ? "it" : "them"} the same way before
recreating those rules.
`
      : `The Storage access rules in this snapshot name roles made on the source project: ${names(storageOnly)}.
The snapshot keeps their names but not their members. Create them on the target before
recreating those rules, with the same members as on the source, so the rules apply to the
same people.
`;
  return `
## Before restoring: roles the access rules use

${databasePart}${storagePart}
`;
}

/**
 * 能恢复增量点的最低 CLI 版本(这一版起 restore 会认 v3 manifest)。更早的 CLI 读到增量点的 manifest 会说"CLI 太旧"
 */
export const MIN_INCREMENTAL_RESTORE_CLI = "2.18.0";

/**
 * 增量点目录里的 RECOVERY.md(PRD 增补「大库增量备份」§3.7 末「手工恢复」)。
 * 增量点自己没有完整的 dump:新版 CLI 一条命令从基线回放到这个点;旧版 CLI 和裸 pg_restore 只能恢复基线
 * (基线目录里有它自己的 RECOVERY.md)。手工回放按 §3.7 的顺序写出步骤和每一步用到的文件。
 * 和 renderRecoveryDoc 一样零秘密:只收对象键、桶名、端点这类坐标
 */
export function renderIncrementalRecoveryDoc(
  manifest: IncrementalManifest,
  ctx: RecoveryDocContext,
  /** 这个点的目录(写端刚写的 catalog.json.gz 解析结果):给了就列出每张表的核对查询 */
  catalog?: Pick<Catalog, "tables">
): string {
  const chain = manifest.chain;
  const baseDir = chain.base.manifestKey.replace(/\/manifest\.json$/, "");
  const pointDir = `${ctx.prefix}/${ctx.projectName}/${ctx.snapshot}`;
  const auth = manifest.auth as { status?: string; dump?: { key: string; sha256: string } } | null;
  const authIncluded = auth?.status === "included" && !!auth.dump;
  const storage = manifest.storage as { files?: unknown[] } | null;
  const hasStorageFiles = !!storage && Array.isArray(storage.files) && storage.files.length > 0;
  const schemas = manifest.database.schemas.map(markdownSchemaName).join(", ");
  const sourceArgs = [
    `  --snapshot ${shellQuote(ctx.snapshot)} \\`,
    `  --bucket ${shellQuote(ctx.bucket)} \\`,
    ...(ctx.endpoint ? [`  --endpoint ${shellQuote(ctx.endpoint)} \\`] : []),
    ...(ctx.region ? [`  --region ${shellQuote(ctx.region)} \\`] : []),
    `  --prefix ${shellQuote(ctx.prefix)} \\`,
    `  --project-name ${shellQuote(ctx.projectName)} \\`,
  ];
  const command = [
    "read -rs BACKUPDRILL_TARGET_DATABASE_URL && export BACKUPDRILL_TARGET_DATABASE_URL   # hidden prompt",
    `backupdrill restore \\`,
    ...sourceArgs,
    "  --database \\",
    "  --confirm-target <target-ref>",
  ].join("\n");
  // 有目录时给出每张表的核对查询(和 CLI 提交前在事务里跑的是同一句);没有目录只给写法
  const keyed = catalog?.tables.filter((table) => table.pkColumns?.length && table.bucketing) ?? [];
  const checkQueries = keyed.length
    ? "\n\n" + keyed.map((table) => {
        const query = reconcileSql(table);
        const fence = sqlFenceFor(query);
        return `   Table OID ${table.oid}, ${markdownCode(`${table.schema}.${table.name}`)}:\n\n${fence}sql\n${query};\n${fence}`;
      }).join("\n\n")
    : "\n   The query per table: `select <bucket of t>, count(*), sum(hashtextextended(row(<pk columns>)::text, 1)::numeric), " +
      "sum(hashtextextended(row(<pk columns>)::text, 3)::numeric) from only <table> t group by 1`.";
  const extensionSql = installExtensionsSql(manifest.database.extensions);
  const extensionFence = sqlFenceFor(extensionSql);
  const fullTables = manifest.tables.filter((t) => t.mode === "full").length;
  const rowsTables = manifest.tables.length - fullTables;

  return `# Recovering incremental restore point ${ctx.snapshot}

This folder is an **incremental restore point** of project \`${ctx.projectName}\`.
It doesn't hold a full copy of the database: it holds the changes since the
previous point (${markdownCode(chain.parent.name)}), and together with the points
before it, back to the baseline ${markdownCode(chain.base.name)}, it rebuilds the
database as it was at ${markdownCode(ctx.snapshot)}. It is ${chain.depth} step(s) after the baseline.

What's here: ${manifest.tables.length} table(s) in schema(s) ${schemas}
(${rowsTables} with changed rows only, ${fullTables} copied in full), the sequence
values${authIncluded ? ", and the Supabase Auth users (`auth.dump`)" : ""}.${
    hasStorageFiles ? "" : " Storage files aren't part of an incremental point: restore them from the baseline."
  }

## Easiest path: the BackupDrill CLI ${MIN_INCREMENTAL_RESTORE_CLI} or later

One command downloads the baseline and every point up to this one, checks each
file's SHA-256, replays them into the target **in one transaction**, compares
every table's row count and key checksums with this point, and commits only if
they all match. Anything else rolls back and leaves the target as it was.

\`\`\`bash
npm install -g backupdrill
${command}
\`\`\`

Run it with \`--dry-run\` instead of \`--confirm-target\` first: it checks the chain,
downloads and verifies the files, and checks the target without writing anything.
If it's interrupted while committing, \`backupdrill restore --status\` on the same
machine says whether it committed; if it did, \`backupdrill restore --finish
--confirm-target <target-ref>\` with the same settings sets the grants.

The target must be:

- a **new, empty** Supabase project (the restore refuses a target that already has
  tables in ${schemas}${authIncluded ? " or any Auth users" : ""});
- on the **same PostgreSQL major version** as the source, with UTF8 encoding. If
  it isn't, restore the baseline instead (below): a full snapshot also restores
  into a newer version.

${authIncluded ? "The Auth users are restored in the same transaction as the database; pass `--skip-auth` to leave them out.\n\n" : ""}## Older CLI or plain pg_restore: restore the baseline

A CLI older than ${MIN_INCREMENTAL_RESTORE_CLI}, or \`pg_restore\` on its own, can't
read an incremental point. They **can** restore its baseline, a regular full
snapshot: follow \`${baseDir}/RECOVERY.md\` (or pass \`--snapshot ${shellQuote(chain.base.name)}\`).

Restoring the baseline gives you the database as it was at
${markdownCode(chain.base.name)}: **changes made after that are not in it.** If
there's a newer baseline in \`${ctx.prefix}/${ctx.projectName}/\` (a folder with a
\`dump.pgcustom\`), it's closer to now.

## Check the point before you rely on it

\`${ctx.prefix}/${ctx.projectName}/.incr/status/${ctx.snapshot}.json\` says whether this point
is still sound. No file, or \`"state": "ok"\`, means it is. \`"verify_failed"\` with
\`"reason": "data_mismatch"\` means the data didn't check out: neither that point nor any
point after it in the chain can be restored. Any other \`"verify_failed"\` or
\`"unavailable"\` lists the files in \`failedObjects\`: only points that need one of those
files are affected. The CLI reads these files and refuses an affected point; use an
earlier point or the baseline.

## Replaying by hand

The CLI does exactly the steps below; doing them by hand is slow and easy to get
wrong, so prefer it. You need \`psql\`, \`pg_restore\` and \`gunzip\` for the source's
PostgreSQL major version. Every file is listed in a point's \`manifest.json\` with its
\`key\` and \`sha256\`: download it and check it with \`shasum -a 256\` before using it.

**First, outside the database**, turn the archives into plain SQL files:

\`\`\`bash
pg_restore -l schema.pgcustom > schema.list            # this point's ${chain.meta.schema.key.replace(/[\r\n]/g, " ")}
# CREATE SCHEMA goes first, with IF NOT EXISTS: public and the extensions' schemas are already there
awk '$2 == 2615 && $4 == "SCHEMA"' schema.list > create-schemas.list
awk '!($2 == 2615 && $4 == "SCHEMA")' schema.list > other-objects.list
pg_restore --no-owner --no-privileges -L create-schemas.list -f - schema.pgcustom | sed 's/^CREATE SCHEMA /CREATE SCHEMA IF NOT EXISTS /' > pre-data.sql
pg_restore --no-owner --no-privileges -L other-objects.list --section=pre-data -f - schema.pgcustom >> pre-data.sql
pg_restore --no-owner --no-privileges --section=post-data -f post-data.sql schema.pgcustom
gunzip -k *.copy.gz                                     # the full / rows / pk files you downloaded
\`\`\`

**Then, in one \`psql\` session** connected to the empty target, run everything
between \`BEGIN\` and a \`COMMIT\` you type yourself once step 7 passes. Nothing is
visible to anyone else until then, and \`ROLLBACK\` (or closing \`psql\`) undoes all of it:

1. **Chain.** From this point, follow \`chain.parent.manifestKey\` in each
   \`manifest.json\` back to the baseline (${markdownCode(chain.base.manifestKey)}). Each parent's
   \`manifest.json\` must hash to the \`chain.parent.manifestSha256\` written in the
   point after it. Check every point's status file as described above.
2. **Tables.** \`BEGIN;\`${
     manifest.database.extensions.length
       ? ` Install the extensions first (the tables and views use their types and functions):

${extensionFence}sql
${extensionSql}
${extensionFence}

  `
       : ""
   }${
     authIncluded
       ? ` ${manifest.database.extensions.length ? "Then" : "First"} the Auth users, before anything that points at them: write them out
   with \`pg_restore -a -n auth -t users -t identities -f auth.sql auth.dump\` (outside the
   session; ${markdownCode(auth!.dump!.key)}), then \`\\i auth.sql\` and the SQL below, which voids
   password-reset and email-change links sent before the backup:

\`\`\`sql
${CLEAR_PENDING_AUTH_SQL.trim()}
\`\`\`

  `
       : ""
   } Then \`\\i pre-data.sql\`. Drop the CHECK constraints it
   created on the restored tables (you add them back in step 6), and add only the
   \`PRIMARY KEY\` constraints from \`post-data.sql\`.
3. **Starting copy of each table.** The tables to restore are the ones in this
   point's catalog (${markdownCode(chain.meta.catalog.key)}, gzip'd JSON), not only the ones
   in its \`tables\` list: a table that didn't change has no entry here. Match tables
   across points by \`oid\`, since a table may have been renamed. For each one, walk
   back from this point to the newest point whose \`tables\` has a \`full\` file for
   that \`oid\`, or to the baseline. A \`full\` file is a \`COPY\` body:
   \`\\copy <table> (<full.columns>) from '<file>'\`. From the baseline, look the
   \`oid\` up in the baseline's catalog (${markdownCode(chain.base.catalog.key)}) to get the
   table's name then, write its data out
   (\`pg_restore -a -n <schema then> -t <name then> -f <table>.sql ${baseDir}/dump.pgcustom\`,
   outside the session), change the table name in its \`COPY\` line to today's name,
   and \`\\i\` it.
4. **Changes, oldest first.** For every point after that start that lists the table's \`oid\` as
   \`rows\` (the bucket of a row is computed the same way as in step 7):

\`\`\`sql
create temp table _bd_rows as select <rows.columns> from only <table> with no data;
\\copy _bd_rows (<rows.columns>) from '<rows file>'
delete from only <table> t using _bd_rows d where (t.<pk>) = (d.<pk>);
create temp table _bd_keep (b bigint, <pk columns>);
\\copy _bd_keep from '<pk file>'
delete from only <table> t
 where <bucket of t> = any ('{<pk.buckets>}'::bigint[])
   and not exists (select 1 from _bd_keep k where (k.<pk>) = (t.<pk>));
insert into <table> (<rows.columns>) overriding system value select <rows.columns> from _bd_rows;
drop table _bd_rows; drop table _bd_keep;
\`\`\`

5. **The rest of the structure.** The rest of \`post-data.sql\`: indexes, unique
   constraints, triggers, policies, foreign keys.
6. **CHECK constraints** you dropped in step 2, then the sequence values from
   ${markdownCode(manifest.sequences.key)} (each line sets one sequence), then the grants for
   \`anon\`, \`authenticated\` and \`service_role\` recorded in \`database.grants\` of this
   \`manifest.json\`.${
     authIncluded
       ? `
   Your own triggers on \`auth.users\` aren't recreated by these steps: add them back now.`
       : ""
   }
7. **Compare before you commit.** \`gunzip\` ${markdownCode(chain.meta.digests.key)}: for each
   table with a primary key, \`tables.<oid>.buckets\` maps each bucket to its row count
   \`n\` and two key sums \`pk1\`/\`pk2\`. Run the query below for the table and compare
   every bucket; a bucket missing on either side is a difference. For a table
   without a primary key, compare \`count(*)\` with its \`rowCount\` in
   ${markdownCode(chain.meta.catalog.key)}.${checkQueries}

   If anything differs, type \`ROLLBACK\`, not \`COMMIT\`.
`;
}
