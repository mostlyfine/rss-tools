import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Blog</title><link href="https://ex.com/"/>
  <entry><title>E1</title><id>urn:e1</id><updated>2024-05-01T12:00:00Z</updated><link href="https://ex.com/e1"/><summary>sum</summary></entry>
</feed>`;

describe("worker", () => {
  const calls: string[] = [];
  beforeEach(async () => {
    calls.length = 0;
    await env.DB.exec("DELETE FROM rules");
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/", '//div[@id="body"]').run();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url === "https://ex.com/atom.xml") return new Response(FEED);
      if (url === "https://ex.com/e1") return new Response('<!DOCTYPE html><html><body><div id="body"><p>全文です</p></div></body></html>');
      return new Response("", { status: 404 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("url 未指定は 400", async () => {
    const res = await exports.default.fetch("https://api.test/");
    expect(res.status).toBe(400);
  });

  it("不明なパスは 404 / プライベートホストは 400", async () => {
    expect((await exports.default.fetch("https://api.test/foo?url=https://ex.com/")).status).toBe(404);
    expect((await exports.default.fetch("https://api.test/?url=http://10.0.0.1/feed")).status).toBe(400);
  });

  it("フィード取得失敗は 502", async () => {
    const res = await exports.default.fetch("https://api.test/?url=https://ex.com/missing.xml");
    expect(res.status).toBe(502);
  });

  it("Atom を全文入り RSS 2.0 に変換し、2回目は Cache API から返す", async () => {
    const url = "https://api.test/?url=" + encodeURIComponent("https://ex.com/atom.xml");
    const res = await exports.default.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/rss+xml");
    expect(res.headers.get("x-fulltext-stats")).toBe("extracted=1");
    const xml = await res.text();
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain("<content:encoded><![CDATA[<div id=\"body\"><p>全文です</p></div>]]></content:encoded>");
    expect(xml).toContain("<pubDate>Wed, 01 May 2024 12:00:00 GMT</pubDate>");

    // waitUntil の cache.put 完了を待ってから再リクエスト
    await new Promise((r) => setTimeout(r, 50));
    calls.length = 0;
    const res2 = await exports.default.fetch(url);
    expect(await res2.text()).toBe(xml);
    expect(calls).toEqual([]);
  });

  it("続きのページが欠けた記事 (partial) を含むレスポンスは Cache API に保存せず max-age=60", async () => {
    await env.DB.exec("DELETE FROM rules");
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath, next_xpath) VALUES (?, ?, ?)")
      .bind("^https://ex\\.com/", '//div[@id="body"]', '//a[@rel="next"]')
      .run();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url === "https://ex.com/multi.xml") return new Response(FEED.replace("https://ex.com/e1", "https://ex.com/m1"));
      if (url === "https://ex.com/m1")
        return new Response('<html><body><div id="body"><p>1ページ目</p></div><a rel="next" href="/m1/2">次へ</a></body></html>');
      return new Response("", { status: 503 }); // /m1/2 は取得できない
    });
    const url = "https://api.test/?url=" + encodeURIComponent("https://ex.com/multi.xml");
    const res = await exports.default.fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-fulltext-stats")).toBe("partial=1");
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const xml = await res.text();
    expect(xml).toContain("1ページ目");
    expect(xml).toContain('※ 2 ページ目以降を取得できませんでした。<a href="https://ex.com/m1/2">元記事で続きを読む</a>');

    await new Promise((r) => setTimeout(r, 50));
    calls.length = 0;
    await (await exports.default.fetch(url)).text();
    expect(calls).toContain("https://ex.com/m1/2"); // キャッシュされていないので取り直す
  });
});
