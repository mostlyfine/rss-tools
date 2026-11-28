import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { extractPage } from "../src/extract";
import { buildFullTextFeed } from "../src/fulltext";

const page = (body: string, next?: string) =>
  `<!DOCTYPE html><html><body><div class="content">${body}</div>` +
  (next ? `<div class="pager"><a rel="next" href="${next}">次へ</a></div>` : "") +
  `</body></html>`;

describe("extractPage next_xpath", () => {
  it("a 要素 / @href / 相対URL から次ページURLを得る。remove_xpath で消す要素からも取れる", () => {
    const html = page("<p>1</p>", "/a/2");
    const rule = { xpath: '//div[@class="content"]', remove_xpath: '//div[@class="pager"]' };
    expect(extractPage(html, "https://ex.com/a/", { ...rule, next_xpath: '//a[@rel="next"]' }).next).toBe("https://ex.com/a/2");
    expect(extractPage(html, "https://ex.com/a/", { ...rule, next_xpath: '//a[@rel="next"]/@href' }).next).toBe("https://ex.com/a/2");
    expect(extractPage(page("<p>1</p>"), "https://ex.com/a/", { ...rule, next_xpath: '//a[@rel="next"]' }).next).toBeNull();
    expect(extractPage(html, "https://ex.com/a/", rule).next).toBeNull();
  });
});

function feedOf(links: string[]) {
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://ex.com/</link><description>D</description>${links
    .map((l, i) => `<item><title>i${i}</title><link>${l}</link><description>sum${i}</description></item>`)
    .join("")}</channel></rss>`;
}

function site(pages: Record<string, string>) {
  const calls: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    return url in pages ? new Response(pages[url]) : new Response("nf", { status: 404 });
  };
  return { fetcher, calls };
}

describe("複数ページ記事", () => {
  beforeEach(async () => {
    await env.DB.exec("DELETE FROM rules");
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath, remove_xpath, next_xpath) VALUES (?, ?, ?, ?)")
      .bind("^https://ex\\.com/", '//div[@class="content"]', '//div[@class="pager"]', '//a[@rel="next"]')
      .run();
  });

  it("次ページを辿って連結し、ループ・他ホストで止まる", async () => {
    const { fetcher, calls } = site({
      "https://ex.com/feed": feedOf(["https://ex.com/a", "https://ex.com/loop", "https://ex.com/ext"]),
      "https://ex.com/a": page("<p>P1</p>", "/a/2"),
      "https://ex.com/a/2": page("<p>P2</p>", "/a/3"),
      "https://ex.com/a/3": page("<p>P3</p>"),
      "https://ex.com/loop": page("<p>L1</p>", "/loop/2"),
      "https://ex.com/loop/2": page("<p>L2</p>", "/loop"),
      "https://ex.com/ext": page("<p>E1</p>", "https://evil.example/2"),
    });
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher });
    expect(r.items.map((i) => i.status)).toEqual(["extracted", "extracted", "extracted"]);
    expect(r.items[0].content).toMatch(/P1[\s\S]*P2[\s\S]*P3/);
    expect(r.items[0].content).not.toContain("次へ");
    expect(r.items[1].content).toMatch(/L1[\s\S]*L2/);
    expect(r.items[2].content).toContain("E1");
    expect(calls).not.toContain("https://evil.example/2");
    expect(calls.filter((c) => c === "https://ex.com/loop")).toHaveLength(1);
  });

  it("maxPages で打ち切る", async () => {
    const pages: Record<string, string> = { "https://ex.com/feed": feedOf(["https://ex.com/p/1"]) };
    for (let i = 1; i <= 10; i++) pages[`https://ex.com/p/${i}`] = page(`<p>N${i}</p>`, `/p/${i + 1}`);
    const { fetcher } = site(pages);
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher, maxPages: 3 });
    expect(r.items[0].status).toBe("extracted");
    expect(r.items[0].content).toContain("N3");
    expect(r.items[0].content).not.toContain("N4");
  });

  it("サブリクエスト上限: 各記事の1ページ目を優先し、続きを取りきれない記事は partial でキャッシュしない", async () => {
    const pages: Record<string, string> = {
      "https://ex.com/feed": feedOf(["https://ex.com/x", "https://ex.com/y", "https://ex.com/z"]),
      "https://ex.com/z": page("<p>Z1</p>"),
    };
    for (const k of ["x", "y"]) {
      pages[`https://ex.com/${k}`] = page(`<p>${k}1</p>`, `/${k}/2`);
      pages[`https://ex.com/${k}/2`] = page(`<p>${k}2</p>`);
    }
    // 予算 5 = フィード1 + 1ページ目3 + 続き1
    const { fetcher, calls } = site(pages);
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher, subrequestBudget: 5, concurrency: 1 });
    expect(calls).toHaveLength(5);
    expect(r.items.map((i) => i.status)).toEqual(["extracted", "partial", "extracted"]);
    expect(r.items[1].content).toContain("y1");
    expect(r.items[1].content).toContain('※ 2 ページ目以降を取得できませんでした。<a href="https://ex.com/y/2">元記事で続きを読む</a>');

    // partial はキャッシュされていないので次回は取り直す
    const { fetcher: f2 } = site(pages);
    const r2 = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher: f2 });
    expect(r2.items.map((i) => i.status)).toEqual(["cache", "extracted", "cache"]);
    expect(r2.items[1].content).toMatch(/y1[\s\S]*y2/);
  });

  it("2 ページ目の一時的な失敗 (500 / 例外) は 1 回再試行して連結し、KV に保存する", async () => {
    for (const failure of ["500", "throw"] as const) {
      const pages: Record<string, string> = {
        "https://ex.com/feed": feedOf([`https://ex.com/r-${failure}`]),
        [`https://ex.com/r-${failure}`]: page("<p>R1</p>", `/r-${failure}/2`),
        [`https://ex.com/r-${failure}/2`]: page("<p>R2</p>"),
      };
      const calls: string[] = [];
      let failedOnce = false;
      const fetcher = async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/2") && !failedOnce) {
          failedOnce = true;
          if (failure === "throw") throw new Error("The operation was aborted due to timeout");
          return new Response("busy", { status: 500 });
        }
        return url in pages ? new Response(pages[url]) : new Response("nf", { status: 404 });
      };
      const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher });
      expect(r.items[0].status).toBe("extracted");
      expect(r.items[0].content).toMatch(/R1[\s\S]*R2/);
      expect(r.items[0].content).not.toContain("取得できませんでした");
      expect(calls.filter((c) => c.endsWith("/2"))).toHaveLength(2);
      // 完全版なので KV に保存され、次回はキャッシュから返る
      const r2 = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher: site(pages).fetcher });
      expect(r2.items[0].status).toBe("cache");
    }
  });

  it("2 ページ目が再試行しても取れない / 本文がない場合は partial (注記付き、KV に保存しない)", async () => {
    const pages: Record<string, string> = {
      "https://ex.com/feed": feedOf(["https://ex.com/f", "https://ex.com/e"]),
      "https://ex.com/f": page("<p>F1</p>", "/f/2"), // /f/2 は常に 404
      "https://ex.com/e": page("<p>E1</p>", "/e/2"),
      "https://ex.com/e/2": "<html><body><p>メンテナンス中</p></body></html>", // 200 だが本文の要素がない
    };
    const { fetcher, calls } = site(pages);
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher, concurrency: 1 });
    expect(r.items.map((i) => i.status)).toEqual(["partial", "partial"]);
    expect(calls.filter((c) => c === "https://ex.com/f/2")).toHaveLength(2);
    expect(calls.filter((c) => c === "https://ex.com/e/2")).toHaveLength(2);
    expect(r.items[0].content).toMatch(/F1[\s\S]*<a href="https:\/\/ex\.com\/f\/2">元記事で続きを読む<\/a>/);
    expect(r.items[1].content).toContain('<a href="https://ex.com/e/2">');
    expect(r.items[1].content).not.toContain("メンテナンス中");

    // 2 ページ目が取れるようになれば、次のリクエストで完全版になる (欠けた版は保存されていない)
    pages["https://ex.com/f/2"] = page("<p>F2</p>");
    pages["https://ex.com/e/2"] = page("<p>E2</p>");
    const r2 = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher: site(pages).fetcher });
    expect(r2.items.map((i) => i.status)).toEqual(["extracted", "extracted"]);
    expect(r2.items[0].content).toMatch(/F1[\s\S]*F2/);
    expect(r2.items[0].content).not.toContain("取得できませんでした");
  });

  it("予算が1ページ目にも足りない記事は skipped (要約にフォールバック)", async () => {
    const { fetcher } = site({
      "https://ex.com/feed": feedOf(["https://ex.com/s1", "https://ex.com/s2"]),
      "https://ex.com/s1": page("<p>S1</p>"),
      "https://ex.com/s2": page("<p>S2</p>"),
    });
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher, subrequestBudget: 2, concurrency: 1 });
    expect(r.items.map((i) => i.status)).toEqual(["extracted", "skipped"]);
    expect(r.items[1].content).toBe("sum1");
  });
});

describe("抽出時の例外", () => {
  it("1 記事の XPath エラーでフィード全体を失敗させない", async () => {
    await env.DB.exec("DELETE FROM rules");
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/bad", "//div[").run();
    await env.DB.prepare("INSERT INTO rules (url_pattern, xpath) VALUES (?, ?)").bind("^https://ex\\.com/ok", '//div[@class="content"]').run();
    const { fetcher } = site({
      "https://ex.com/feed": feedOf(["https://ex.com/bad", "https://ex.com/ok"]),
      "https://ex.com/bad": page("<p>B</p>"),
      "https://ex.com/ok": page("<p>OK</p>"),
    });
    const r = await buildFullTextFeed("https://ex.com/feed", "s", env, { limit: 10, fetcher });
    expect(r.items.map((i) => i.status)).toEqual(["error", "extracted"]);
    expect(r.items[0].content).toBe("sum0");
  });
});
