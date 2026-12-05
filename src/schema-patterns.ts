import type { Client } from "pg";
import { quotedName } from "./auth-backup.js";

/**
 * 备份范围(BACKUPDRILL_SCHEMAS / --schema)的每一项都是 pg_dump 的 --schema 模式,不是 schema 名字:
 * 不加引号的字母折成小写,* 和 ? 是通配,双引号里按字面,双引号外别的正则字符原样交给 PostgreSQL。
 * manifest 的表清单、授权记录、体积估算以前直接拿这些字符串去比 pg_namespace.nspname,
 * 写了 "Public"、"app_*" 或 "\"Sales\"" 时就和 pg_dump 实际导出的对不上,漏表、漏授权。
 * 现在先在源库上把模式解析成 schema 名字,manifest、授权、Auth 判断都用这份名字。
 * pg_dump 自己仍拿用户写的模式:换成解析出的名字的话,解析和转储之间改了名的 schema 会整个漏掉,
 * 客户端编码不是 UTF-8 时名字也可能对不上;转储前后各解析一次、不一致就让备份失败(见 runBackup)。
 */

/** 数据库名.schema 这种写法:pg_dump 有自己的一套规则,我们不跟着猜,直接拒绝 */
export class SchemaPatternError extends Error {}

/**
 * 把一个 --schema 模式转成 pg_dump 在服务端拿来匹配 nspname 的正则。
 * 逐字照搬 PostgreSQL 的 patternToSQLRegex(src/fe_utils/string_utils.c,force_escape = false):
 *  - 双引号切换"按字面"状态,引号里的 "" 是一个双引号;
 *  - 引号外的 ASCII 大写字母折成小写,* → .*,? → .;
 *  - $ 不管在不在引号里都按字面(它在标识符里合法,模式又自动加了首尾锚点);
 *  - 引号里的正则特殊字符加反斜杠;引号外的原样传过去(可以写正则),只有紧跟 ] 的 [ 转义;
 *  - 结果包在 ^( … )$ 里。
 * 引号外的点在 pg_dump 里是"数据库名.schema"的分隔符,这里不支持,抛 SchemaPatternError。
 */
export function schemaPatternRegex(pattern: string): string {
  let re = "^(";
  let quoted = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '"') {
      if (quoted && pattern[i + 1] === '"') {
        re += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && ch >= "A" && ch <= "Z") {
      re += ch.toLowerCase();
    } else if (!quoted && ch === "*") {
      re += ".*";
    } else if (!quoted && ch === "?") {
      re += ".";
    } else if (!quoted && ch === ".") {
      throw new SchemaPatternError(
        `The schema entry ${JSON.stringify(pattern)} has a dot outside double quotes, which pg_dump reads as ` +
          `database.schema. BackupDrill doesn't support that form: list the schema on its own, ` +
          `or put the name in double quotes if the dot is part of it.`
      );
    } else if (ch === "$") {
      re += "\\$";
    } else {
      if (quoted && "|*+?()[]{}.^$\\".includes(ch)) re += "\\";
      else if (ch === "[" && pattern[i + 1] === "]") re += "\\";
      re += ch;
    }
  }
  return `${re})$`;
}

/** PostgreSQL 自己的 schema:pg_dump 遇到能匹配它们的模式会照样导出,但这样的归档恢复不到任何库里 */
function isSystemSchema(name: string): boolean {
  return name.startsWith("pg_") || name === "information_schema";
}

/**
 * 在源库上解析备份范围,返回 pg_dump 会导出的 schema 名字(按模式的顺序,每个模式内按名字排序,去重)。
 * 和 pg_dump 一样逐个模式查 pg_namespace、用库的默认排序规则做正则匹配。
 * 一个都没匹配到就报错,pg_dump 这时也会拒绝导出。
 * 匹配到 pg_catalog、information_schema 这些系统 schema 也报错:pg_dump 会把它们导出来,
 * 可任何目标库里它们都已经有内容,恢复的空库检查一定不过,等于备了一份恢复不了的快照
 */
export async function resolveSchemaPatterns(client: Client, patterns: string[]): Promise<string[]> {
  const names: string[] = [];
  for (const pattern of patterns) {
    const regex = schemaPatternRegex(pattern);
    let rows: Array<{ name: string }>;
    try {
      ({ rows } = await client.query<{ name: string }>(
        `select n.nspname::text as name
           from pg_catalog.pg_namespace n
          where n.nspname operator(pg_catalog.~) ($1::text collate pg_catalog."default")
          order by 1`,
        [regex]
      ));
    } catch (error) {
      // 2201B = invalid_regular_expression:模式本身写错了(比如括号不配对),pg_dump 也会拒绝。连接断了这类照原样抛
      if ((error as { code?: string }).code !== "2201B") throw error;
      throw new Error(`The schema entry ${JSON.stringify(pattern)} isn't a valid pattern: ${(error as Error).message}`);
    }
    for (const { name } of rows) if (!names.includes(name)) names.push(name);
  }
  const system = names.filter(isSystemSchema);
  if (system.length) {
    throw new Error(
      `The schema patterns select PostgreSQL's own schemas (${schemaNamesText(system)}), ` +
        `and a backup that holds them can't be restored. List your schemas by name, or narrow the wildcard.`
    );
  }
  if (names.length === 0) {
    throw new Error(
      `No schema matches ${patterns.map((p) => JSON.stringify(p)).join(", ")}. ` +
        `Check the patterns in BACKUPDRILL_SCHEMAS or --schema.`
    );
  }
  return names;
}


/**
 * 把 schema 名字列给人看(终端、报错)。2.12.1 起 manifest 里的名字取自源库本身,建 schema 的人
 * 可以在名字里放换行、引号、控制字符;小写普通名字原样显示,其余一律加引号并把控制字符转义,
 * 不让一个名字改写终端里的其他内容或伪造出另一行输出
 */
export function schemaNamesText(names: string[]): string {
  return names.map((name) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : quotedName(name))).join(", ");
}
