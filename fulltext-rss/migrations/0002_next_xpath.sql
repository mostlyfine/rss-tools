-- 複数ページに分割された記事の「次ページ」リンクの XPath (LDRFullFeed の nextLink 相当 / 任意)
ALTER TABLE rules ADD COLUMN next_xpath TEXT;

DROP TRIGGER IF EXISTS rules_touch_updated_at;
CREATE TRIGGER rules_touch_updated_at AFTER UPDATE OF url_pattern, xpath, remove_xpath, next_xpath ON rules
BEGIN
  UPDATE rules SET updated_at = datetime('now') WHERE id = NEW.id;
END;
