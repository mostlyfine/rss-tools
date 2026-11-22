import { env } from "cloudflare:workers";
import { XMLParser } from "fast-xml-parser";
import { beforeEach, describe, expect, it } from "vitest";
import { buildFullTextFeed } from "../src/fulltext";
import { cdata } from "../src/rss";
import { validateFeedUrl } from "../src/index";

const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://ex.com/</link><description>D</description>
  <item><title>has rule</title><link>https://ex.com/p/1</link><description>summary1</description></item>
  <item><title>no rule</title><link>https://other.com/x</link><description>summary2</description></item>
  <item><title>404</title><link>https://ex.com/p/404</link><description>summary3</description></item>
  <item><title>nomatch</title><link>https://ex.com/p/empty</link><description>summary4</description></item>
  <item><title>over limit</title><link>https://ex.com/p/5</link><description>s5</description></item>
</channel></rss>`;

function makeFetcher() {
  const calls: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://ex.com/feed") return new Response(FEED, { headers: { "content-type": "application/rss+xml" } });
    if (url === "https://ex.com/p/1")
      return new Response('<html><body><article><p>FULL BODY ]]> <img src="/i.png"></p></article></body></html>', {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    if (url === "https://ex.com/p/empty") return new Response("<html><body><div>none</div></body></html>");
    return new Response("not found", { status: 404 });
  };
  return { fetcher, calls };
}

describe("buildFullTextFeed", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM rules");
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/p/", "//article").run();
  });

  it("本文を content:encoded に埋め込み、失敗時は要約にフォールバック。2回目はKVキャッシュ", async () => {
    const { fetcher, calls } = makeFetcher();
    const r1 = await buildFullTextFeed("https://ex.com/feed", "https://api/?url=x", env, { limit: 4, fetcher });
    expect(r1.items.map((i) => i.status)).toEqual(["extracted", "no-rule", "error", "not-found"]);
    expect(r1.items[0].content).toContain("FULL BODY");
    expect(r1.items[0].content).toContain('src="https://ex.com/i.png"');
    expect(r1.items[1].content).toBe("summary2");
    expect(calls).not.toContain("https://other.com/x");
    expect(calls).not.toContain("https://ex.com/p/5");

    // 出力が妥当な XML として再パースできる
    const parsed = new XMLParser().parse(r1.xml);
    const items = parsed.rss.channel.item;
    expect(items).toHaveLength(4);
    expect(items[0]["content:encoded"]).toContain("FULL BODY ]]&gt;");
    expect(items[0].description).toBe("summary1");

    const { fetcher: f2, calls: calls2 } = makeFetcher();
    const r2 = await buildFullTextFeed("https://ex.com/feed", "https://api/?url=x", env, { limit: 4, fetcher: f2 });
    expect(r2.items[0].status).toBe("cache");
    expect(calls2).not.toContain("https://ex.com/p/1");
  });

  it("ルールを更新するとキャッシュを使わず再抽出する", async () => {
    const { fetcher } = makeFetcher();
    await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 1, fetcher });
    await env.DB.exec("UPDATE rules SET xpath = '//article/p'");
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 1, fetcher });
    expect(r.items[0].status).toBe("extracted");
    expect(r.items[0].content.startsWith("<p>")).toBe(true);
  });
});

describe("cdata", () => {
  it("]]> を分割する", () => {
    expect(cdata("a]]>b")).toBe("<![CDATA[a]]]]><![CDATA[>b]]>");
  });
});

describe("validateFeedUrl", () => {
  it.each([
    [null, false],
    ["ftp://ex.com/", false],
    ["http://localhost/feed", false],
    ["http://127.0.0.1/", false],
    ["http://192.168.1.1/", false],
    ["http://[::1]/", false],
    ["http://user:pw@ex.com/", false],
    ["https://ex.com/feed.xml", true],
  ])("%s -> %s", (u, ok) => {
    expect(typeof validateFeedUrl(u) !== "string").toBe(ok);
  });
});
