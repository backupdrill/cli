// 一次 npm 发版要把所有渠道带到同一个版本(RELEASING.md):插件里锁定的 CLI 版本必须就是 package.json 的版本。
// 版本号 PR 漏改一处,装插件或用定时备份模板的人就会跑到别的版本上
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

test("every CLI version pinned in the plugin is the package version", () => {
  const pins = [];
  for (const file of files(join(root, "plugin"))) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/backupdrill@(\d[^\s`'")]*)/g)) pins.push({ file: file.slice(root.length), pinned: match[1] });
  }
  assert.ok(pins.length > 0, "the plugin pins the CLI version somewhere");
  assert.deepEqual(pins.filter((pin) => pin.pinned !== version), [], `every pin must read backupdrill@${version}`);
});
