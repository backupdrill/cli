import test from "node:test";
import assert from "node:assert/strict";
import { revokeApiAccessSql } from "../dist/incr/restore-point.js";

// schema 名来自桶里的 manifest:任何名字都不能结束 DO 块的定界符或带出 SQL
test("revoke SQL carries schema names as hex, so no name can break out of the DO body", () => {
  const hostile = ["public", "x$bd_revoke$; drop table public.t; $bd_revoke$", "it's", "名字"];
  const sql = revokeApiAccessSql(hostile);
  assert.equal(sql.split("$bd_revoke$").length, 3, "only the opening and closing delimiters");
  for (const name of hostile) {
    assert.ok(!sql.includes(name) || name === "public" && !sql.includes("'public'"), `raw name leaked: ${name}`);
    assert.ok(sql.includes(Buffer.from(name, "utf8").toString("hex")));
  }
  assert.ok(!sql.includes("drop table"));
});
