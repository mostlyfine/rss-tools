-- 記事URL(正規表現)ごとの本文抽出ルール (LDRFullFeed / SITEINFO 方式)
CREATE TABLE rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  url_pattern  TEXT    NOT NULL,            -- 記事URLにマッチする JavaScript 正規表現
  xpath        TEXT    NOT NULL,            -- 本文要素の XPath (複数ノードにマッチした場合は連結)
  remove_xpath TEXT,                        -- 本文から除去する要素の XPath (広告など / 任意)
  priority     INTEGER NOT NULL DEFAULT 0,  -- 大きいほど優先
  enabled      INTEGER NOT NULL DEFAULT 1,
  note         TEXT,
  updated_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_rules_enabled ON rules (enabled, priority);

-- 更新時に updated_at を自動更新 (管理用。KV の本文キャッシュキーは xpath / remove_xpath から作るため、ルール変更時は自動的に再抽出される)
CREATE TRIGGER rules_touch_updated_at AFTER UPDATE OF url_pattern, xpath, remove_xpath ON rules
BEGIN
  UPDATE rules SET updated_at = datetime('now') WHERE id = NEW.id;
END;
