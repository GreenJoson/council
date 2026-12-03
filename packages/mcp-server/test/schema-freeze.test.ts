/**
 * @input  依赖：schema-migrator 的逐版本权威重放与已发布版本指纹
 * @output 验证：v2–v25 已发布迁移文本不可改、新版本必须补指纹、v5 为纯数据迁移
 * @pos    把「已落库的迁移 DDL 冻结」从口头规则变成会红的测试
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  COUNCIL_SCHEMA_VERSION,
  canonicalSchemaDigest,
} from "../src/schema-migrator.js";

/**
 * 每个已发布版本的**全量** schema 对象指纹。真实用户库就是按这些文本迁移出来的，
 * 改动其中任何一条，旧库都会在 assertCanonicalSchema 处打不开——现场表现是
 * 桌面端整个起不来。要改结构就新增一个版本，不要动这里已有的行。
 *
 * v12 起口径从「必需对象投影」改为「全量对象」：投影用的 REQUIRED_* 清单描述的是
 * 当前版本必须存在什么，每次增删索引都会变，拿它筛历史版本会让全部旧指纹一起漂移，
 * 冻结测试便再也指认不出到底是谁被改了。换口径后 v3–v11 的指纹逐字节不变，
 * 只有 v2 变化——它当时确实存在 `agent_settings` 等后来被删除的对象，
 * 投影口径把这些真实存在过的表漏掉了。
 */
const FROZEN_SCHEMA_DIGESTS: ReadonlyMap<number, string> = new Map([
  [2, "dbb093693bf51577342c6844768577a1ec2b646a5e1e158b8b9cfc54d1eea383"],
  [3, "e69e4843727bb39bfdde584eda02c1306a53b3b126166b152efa28f3980ee885"],
  [4, "b53a7b9dfd74068cec951d43f83697e902cd6921bc322e509ebc733f14e73771"],
  [5, "b53a7b9dfd74068cec951d43f83697e902cd6921bc322e509ebc733f14e73771"],
  [6, "51f8a6684fd07a0ccd768cbce7c78a7a60718d2024217f382fb656d0a1a1cd34"],
  [7, "10f07f206328eec7845623786586e0e005ea8e15b80626c0fb72d21e3302f43e"],
  [8, "7b99a20dff08fef3edce8e344ac15d8ae7ab46d18b49e338f4d3f7cd95306ef1"],
  [9, "3ae0a6d0f5b4b9b074d224ac900e1be332b552141261d4274da6bb5bfe3b7645"],
  [10, "0ce9899af697da39ef32f78d280b92587644044a1766b178770840b2a87d8f2d"],
  [11, "582ae481713139587c4529bcd7007f70fbf45f23c53a9c215fb708d369928ca4"],
  [12, "812e2610d61e967496da91d61d8d4b4395c8a8610fb9a629da492d95d8bab4b5"],
  [13, "747b64f5b7e80a518ca0f8659f7f807f7702cc2ef9ffc2f1bd1ddc79495bc9e9"],
  [14, "30f1c1f68e35b44dde8e024cb23ef6e75b707ff568a58d340165d26c0a4c8344"],
  [15, "1fbf3f2581c99d683209af9265c99461e57a66f2b7ef094a56602d79e4c2a626"],
  [16, "474fa8932290be23e938eb9d8165d964f57fd3d9a02003a483bb84d4009cd8d7"],
  [17, "5f08e222ceb954ce2b788f985804f4d8073bdba628409f61c8ade45e9ec1c6c9"],
  [18, "6e5ec98094fd3187858c35b984a38e64aed04ddd149141a1aee44da4f39fb099"],
  [19, "76d92d37dd1bf49fc4104577842d1449ba6269e55fbd36eefaa2df71483ee7e4"],
  [20, "4b6ce95b7a3630539805b6afc4789f8e1d392b65bc5023750c5c7f1f4f809426"],
  [21, "502bac65d5d8d1eb023b0f6f826c75c7a8d3cde3d8118ee6a65ab6ec50b5d7ef"],
  [22, "3f538b10e55d38ac7029d037438046efc2d6bc0dca64bc4ca3bcdc768227f986"],
  [23, "386924e4fe264aa8dd7bf23a52678543cf3e53ccbc0cc8a0e7b5be2790e4779d"],
  [24, "516b125614a32951a7d9f83a85e25177988982279912393566191883f54a830e"],
  [25, "0f069a119cc08fc1079025ccf55a262bbc9f5451604db01f99fb6e169fa8d01e"],
  [26, "2548371d15a9a0ce466b4d39f1c2cb3ac3dc17a444e7e23743e03a477a74bdf3"],
  [27, "94115d7f1897a814dcc69584b569235d0449db65d9c6d74aea3ef9b555e9c944"],
]);

test("已发布迁移的 schema 文本被冻结", () => {
  for (const [version, expected] of FROZEN_SCHEMA_DIGESTS) {
    assert.equal(
      canonicalSchemaDigest(version),
      expected,
      `v${String(version)} 的 schema 文本被改动了。已经按旧文本迁移过的库将无法打开；`
      + "请改为新增一个迁移版本，而不是修改这一版。",
    );
  }
});

test("每个已发布版本都必须留下指纹", () => {
  for (let version = 2; version <= COUNCIL_SCHEMA_VERSION; version += 1) {
    assert.ok(
      FROZEN_SCHEMA_DIGESTS.has(version),
      `v${String(version)} 没有冻结指纹；新增迁移时必须同时补上。`,
    );
  }
  const newest = Math.max(...FROZEN_SCHEMA_DIGESTS.keys());
  assert.equal(newest, COUNCIL_SCHEMA_VERSION, "指纹表的最高版本必须等于当前 schema 版本。");
});

test("v5 是纯数据迁移，不改动 schema", () => {
  // 指纹相同不是切片漏了 migrateVersionFive，而是它只解绑固定 seed、不碰 DDL。
  // 这条断言让「以后有人给 v5 加 DDL」立刻暴露，而不是悄悄让指纹表失去区分度。
  assert.equal(canonicalSchemaDigest(5), canonicalSchemaDigest(4));
});
