/**
 * @input  依赖：canonical v26 数据库（assets / asset_links 已存在）
 * @output 导出：migrateVersionTwentySeven —— 重建 assets / asset_links 以放行 kind = 'video' 资产类型并无损迁移全部行、索引与触发器
 * @pos    v26→v27 视频资产支持：不改动外部表，外键启用状态下先删子表再重命名主表，保持引用完整性
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import type { DatabaseSync } from "node:sqlite";

export function migrateVersionTwentySeven(database: DatabaseSync, recordVersion = true): void {
  database.exec(`
    CREATE TABLE assets_v27 (
      id TEXT PRIMARY KEY,
      project_path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'model3d', 'document', 'archive')),
      mime TEXT NOT NULL,
      byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
      sha256 TEXT NOT NULL,
      storage_rel_path TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      origin_delegation_id TEXT REFERENCES work_item_delegations(id) ON DELETE SET NULL,
      origin_actor_id TEXT REFERENCES actor_identities(id),
      prompt TEXT,
      created_at TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE (project_path, sha256)
    );
    INSERT INTO assets_v27 (
      id, project_path, kind, mime, byte_size, sha256, storage_rel_path,
      width, height, origin_delegation_id, origin_actor_id, prompt, created_at, deleted_at
    )
    SELECT
      id, project_path, kind, mime, byte_size, sha256, storage_rel_path,
      width, height, origin_delegation_id, origin_actor_id, prompt, created_at, deleted_at
    FROM assets;

    CREATE TABLE asset_links_v27 (
      asset_id TEXT NOT NULL REFERENCES assets_v27(id) ON DELETE CASCADE,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('work_item', 'message', 'decision')),
      target_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('reference', 'output', 'final', 'brief')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (asset_id, target_kind, target_id, role)
    );
    INSERT INTO asset_links_v27 (asset_id, target_kind, target_id, role, created_at)
    SELECT asset_id, target_kind, target_id, role, created_at FROM asset_links;

    DROP TABLE asset_links;
    DROP TABLE assets;
    ALTER TABLE assets_v27 RENAME TO assets;
    ALTER TABLE asset_links_v27 RENAME TO asset_links;

    CREATE INDEX idx_assets_project_kind ON assets(project_path, kind, created_at);
    CREATE INDEX idx_asset_links_target ON asset_links(target_kind, target_id);

    CREATE TRIGGER trg_assets_revision_insert
      AFTER INSERT ON assets BEGIN
        UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
        UPDATE council_meta SET value = value + 1 WHERE key = 'content_revision';
      END;
    CREATE TRIGGER trg_assets_revision_update
      AFTER UPDATE ON assets BEGIN
        UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
        UPDATE council_meta SET value = value + 1 WHERE key = 'content_revision';
      END;
    CREATE TRIGGER trg_assets_revision_delete
      AFTER DELETE ON assets BEGIN
        UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
        UPDATE council_meta SET value = value + 1 WHERE key = 'content_revision';
      END;
    CREATE TRIGGER trg_asset_links_revision_insert
      AFTER INSERT ON asset_links BEGIN
        UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
        UPDATE council_meta SET value = value + 1 WHERE key = 'content_revision';
      END;
    CREATE TRIGGER trg_asset_links_revision_delete
      AFTER DELETE ON asset_links BEGIN
        UPDATE council_meta SET value = value + 1 WHERE key = 'revision';
        UPDATE council_meta SET value = value + 1 WHERE key = 'content_revision';
      END;
  `);

  if (recordVersion) {
    database
      .prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES (27, 'video-assets', ?)")
      .run(new Date().toISOString());
    database.exec("PRAGMA user_version = 27");
  }
}
