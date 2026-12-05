type Bucketing = { kind: "int_shift20" } | { kind: "md5_4096" };

// 与 worker/src/incr/delete-bucket.ts 中的函数保持逐字一致,否则回放会在不同的桶里删行。
export function deleteBucketSql(pkColumnsQuoted: string[], bucketing: Bucketing): string {
  if (pkColumnsQuoted.length === 0) throw new Error("deleteBucketSql needs at least one key column");
  if (bucketing.kind === "int_shift20") {
    // 与 deleteBucketOf 一样只接受单列整数主键,拼错时在这里就报,不静默只用第一列
    if (pkColumnsQuoted.length !== 1) throw new Error("int_shift20 needs one integer key");
    return `((${pkColumnsQuoted[0]})::bigint >> 20)`;
  }
  const parts = pkColumnsQuoted.map((c) => `octet_length(format('%s', ${c})) || ':' || format('%s', ${c})`);
  return `(('x' || substr(md5(concat_ws(',', ${parts.join(", ")})), 1, 3))::bit(12)::int)::bigint`;
}
