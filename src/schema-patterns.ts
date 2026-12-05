import type { Client } from "pg";

/**
 * 备份范围(BACKUPDRILL_SCHEMAS / --schema)的每一项都是 pg_dump 的 --schema 模式,不是 schema 名字:
 * 不加引号的字母折成小写,* 和 ? 是通配,双引号里按字面,双引号外别的正则字符原样交给 PostgreSQL。
 * manifest 的表清单、授权记录、体积估算以前直接拿这些字符串去比 pg_namespace.nspname,
 * 写了 "Public"、"app_*" 或 "\"Sales\"" 时就和 pg_dump 实际导出的对不上,漏表、漏授权。
 * 现在先在源库上把模式解析成 schema 名字,之后所有地方(含 pg_dump 自己)都只用这份名字。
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

/**
 * 在源库上解析备份范围,返回 pg_dump 会导出的 schema 名字(按模式的顺序,每个模式内按名字排序,去重)。
 * 和 pg_dump 一样逐个模式查 pg_namespace、用库的默认排序规则做正则匹配,不排除任何 schema:
 * 写 "*" 的话 pg_dump 也会把 pg_catalog 这些带上。一个都没匹配到就报错,pg_dump 这时也会拒绝导出。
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
  if (names.length === 0) {
    throw new Error(
      `No schema in this database matches ${patterns.map((p) => JSON.stringify(p)).join(", ")}, ` +
        `so there is nothing to back up. Check BACKUPDRILL_SCHEMAS / --schema.`
    );
  }
  return names;
}

/**
 * 解析出来的 schema 名字 → 只选中它自己的 --schema 参数。小写的普通名字原样写(默认的 public 和以前逐字一致),
 * 其余加双引号、引号加倍:引号里的字母不折小写、正则字符和 $ 都按字面,点也不再是分隔符
 */
export function schemaDumpArg(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}
