type Bucketing = { kind: "int_shift20" } | { kind: "md5_4096" };

// 与 worker/src/incr/delete-bucket.ts 中的函数保持逐字一致(两边的文本契约测试写的是同一串),否则回放会在不同的桶里删行。
export function deleteBucketSql(pkColumnsQuoted: string[], bucketing: Bucketing): string {
  if (pkColumnsQuoted.length === 0) throw new Error("deleteBucketSql needs at least one key column");
  if (bucketing.kind === "int_shift20") {
    // 与 deleteBucketOf 一样只接受单列整数主键,拼错时在这里就报,不静默只用第一列
    if (pkColumnsQuoted.length !== 1) throw new Error("int_shift20 needs one integer key");
    return `((${pkColumnsQuoted[0]})::pg_catalog.int8 OPERATOR(pg_catalog.>>) 20::pg_catalog.int4)`;
  }
  // 函数和运算符都写全 pg_catalog、常量带上类型:回放要先执行客户备份里的结构,别的 schema 里的同名函数(哪怕参数类型
  // 更贴合)不能顶替系统的。算出来的值和不写全时一样
  const text = (literal: string) => `'${literal}'::pg_catalog.text`;
  const parts = pkColumnsQuoted.map((c) =>
    `pg_catalog.octet_length(pg_catalog.format(${text("%s")}, ${c})) OPERATOR(pg_catalog.||) ${text(":")} OPERATOR(pg_catalog.||) pg_catalog.format(${text("%s")}, ${c})`);
  return `((${text("x")} OPERATOR(pg_catalog.||) pg_catalog.substr(pg_catalog.md5(pg_catalog.concat_ws(${text(",")}, ${parts.join(", ")})), ` +
    `1::pg_catalog.int4, 3::pg_catalog.int4))::bit(12)::int)::bigint`;
}
