import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { findRule, loadRules } from "../src/rules";

describe("rules", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM rules");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/", "//main"),
      env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/blog/", "//article"),
      env.DB.prepare("INSERT INTO rules (url_pattern, xpath, priority) VALUES (?, ?, 10)").bind("special", "//div[@id='s']"),
      env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("([invalid", "//x"),
      env.DB.prepare("INSERT INTO rules (url_pattern, xpath, enabled) VALUES (?, ?, 0)").bind("^https://off\\.com/", "//x"),
    ]);
  });

  it("priority → パターン長の順でマッチし、不正・無効なルールは除外", async () => {
    const rules = await loadRules(env.DB);
    expect(rules).toHaveLength(3);
    expect(findRule(rules, "https://ex.com/blog/1")?.xpath).toBe("//article");
    expect(findRule(rules, "https://ex.com/news/1")?.xpath).toBe("//main");
    expect(findRule(rules, "https://ex.com/blog/special")?.xpath).toBe("//div[@id='s']");
    expect(findRule(rules, "https://off.com/a")).toBeUndefined();
  });

  it("xpath を更新すると updated_at が変わる (トリガー)", async () => {
    await env.DB.exec("UPDATE rules SET updated_at = '2000-01-01 00:00:00'");
    await env.DB.prepare("UPDATE rules SET xpath = '//new' WHERE url_pattern = ?").bind("^https://ex\\.com/").run();
    const row = await env.DB.prepare("SELECT updated_at FROM rules WHERE xpath = '//new'").first<{ updated_at: string }>();
    expect(row?.updated_at).not.toBe("2000-01-01 00:00:00");
  });
});
