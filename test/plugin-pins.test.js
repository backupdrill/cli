// 一次 npm 发版要把所有渠道带到同一个版本(RELEASING.md):插件里锁定的 CLI 版本必须就是 package.json 的版本。
// 版本号 PR 漏改一处,或者哪条命令写成不带版本 / @latest,装插件或用定时备份模板的人就会跑到别的版本上
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath 而不是 .pathname:路径里有空格时 .pathname 会留着 %20,读文件就 ENOENT
const root = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

test("every CLI version pinned in the plugin is the package version, and every npx call is pinned", () => {
  const wrong = [];
  let pins = 0;
  for (const file of files(join(root, "plugin"))) {
    const text = readFileSync(file, "utf8");
    const where = file.slice(root.length);
    for (const match of text.matchAll(/backupdrill@(\d[^\s`'")]*)/g)) {
      pins++;
      if (match[1] !== version) wrong.push(`${where}: backupdrill@${match[1]}`);
    }
    // 跑 CLI 的每条 npx 命令都要带上确切版本(不带版本或 @latest 会跟着 npm 的默认版本变)
    for (const match of text.matchAll(/npx(?:\s+-\S+)*\s+backupdrill(?:@([^\s`'"),]+))?(?=[\s`'"),]|$)/gm)) {
      if (match[1] !== version) wrong.push(`${where}: ${match[0]}`);
    }
  }
  assert.ok(pins > 0, "the plugin pins the CLI version somewhere");
  assert.deepEqual(wrong, [], `every pin must read backupdrill@${version}`);
});
