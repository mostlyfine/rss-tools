import { describe, expect, it } from "vitest";
import { absolutizeSrcset, decodeHtml, extractContent } from "../src/extract";

const html = `<!doctype html><html><head><title>t</title></head><body>
  <header>nav</header>
  <div class="entry-body">
    <p onclick="evil()">本文1 <a href="/rel">link</a> <a href="javascript:alert(1)">x</a></p>
    <img data-src="img/lazy.png" src="data:image/gif;base64,AAAA" srcset="a.png 1x, /b.png 2x">
    <script>alert(1)</script>
    <div class="ad">広告</div>
    <p>本文2</p>
  </div>
  <div class="entry-body"><p>続き</p></div>
</body></html>`;

describe("extractContent", () => {
  it("XPath にマッチした要素を連結し、URL絶対化・サニタイズする", () => {
    const out = extractContent(html, "https://ex.com/2024/01/post.html", {
      xpath: '//div[contains(concat(" ",normalize-space(@class)," ")," entry-body ")]',
      remove_xpath: '//div[@class="ad"]',
    })!;
    expect(out).toContain("本文1");
    expect(out).toContain("本文2");
    expect(out).toContain("続き");
    expect(out).not.toContain("広告");
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("javascript:");
    expect(out).toContain('href="https://ex.com/rel"');
    expect(out).toContain('src="https://ex.com/2024/01/img/lazy.png"');
    expect(out).toContain('srcset="https://ex.com/2024/01/a.png 1x, https://ex.com/b.png 2x"');
    expect(out).not.toContain("nav");
    // class / data-* は出力しない (遅延読み込みの data-src は src に昇格済み)
    expect(out).not.toMatch(/\sclass=|\sdata-/);
  });

  it("大文字のXPath・id()・位置指定も使える", () => {
    expect(extractContent(html, "https://ex.com/", { xpath: "//BODY/DIV[2]/P" })).toBe("<p>続き</p>");
  });

  it("data-sco-src / data-sco-srcset などの遅延読み込み属性を src / srcset に昇格", () => {
    const out = extractContent(
      `<div id="b"><img src="data:image/svg+xml;base64,AAAA" data-sco-src="/u/a.jpg" data-sco-srcset="/u/a.jpg 1536w, /u/a-s.jpg 113w">
        <img src="x.png" data-lazy-src="">
        <picture><source data-srcset="/u/b.webp"></picture></div>`,
      "https://ex.com/p/1",
      { xpath: '//div[@id="b"]' },
    )!;
    expect(out).toContain('src="https://ex.com/u/a.jpg"');
    expect(out).toContain('srcset="https://ex.com/u/a.jpg 1536w, https://ex.com/u/a-s.jpg 113w"');
    expect(out).not.toContain('src="data:');
    expect(out).toContain('src="https://ex.com/p/x.png"'); // 空の遅延属性では上書きしない
    expect(out).toMatch(/<source[^>]* srcset="https:\/\/ex\.com\/u\/b\.webp"/);
  });

  it("srcset の URL にカンマを含んでも壊さない (Jetpack の ?resize=w,h)", () => {
    expect(
      absolutizeSrcset("/a.jpg?resize=1536,882 1536w, /a.jpg?resize=783,450 783w,/b.jpg 2x, c.jpg", "https://ex.com/p/"),
    ).toBe(
      "https://ex.com/a.jpg?resize=1536,882 1536w, https://ex.com/a.jpg?resize=783,450 783w, https://ex.com/b.jpg 2x, https://ex.com/p/c.jpg",
    );
    // 仕様上、空白を挟まないカンマは URL の一部 (末尾のカンマのみ区切りとして扱う)
    expect(absolutizeSrcset("a.jpg, b.jpg?x=1,2 2x", "https://ex.com/")).toBe("https://ex.com/a.jpg, https://ex.com/b.jpg?x=1,2 2x");
  });

  it("タイトル付きの iframe (ブログカード等) はリンクに置き換え、url= パラメータがあればそれを使う", () => {
    const html = `<div id="b"><p><iframe src="https://hatenablog-parts.com/embed?url=https%3A%2F%2Fex.com%2Fentry%2Fa" title="記事A - Blog" class="embed-card"></iframe></p>
      <iframe src="/embed/video1" title="動画"></iframe><iframe src="https://ads.example/x"></iframe><iframe src="javascript:alert(1)" title="x"></iframe></div>`;
    const out = extractContent(html, "https://ex.com/p/1", { xpath: '//div[@id="b"]' })!;
    expect(out).toContain('<a href="https://ex.com/entry/a">記事A - Blog</a>');
    expect(out).toContain('<a href="https://ex.com/embed/video1">動画</a>');
    expect(out).not.toContain("<iframe");
    expect(out).not.toContain("ads.example");
    expect(out).not.toContain("javascript:");
  });

  it("マッチしなければ null", () => {
    expect(extractContent(html, "https://ex.com/", { xpath: '//*[@id="nothing"]' })).toBeNull();
  });

  it("text() は エスケープしたテキストを返す", () => {
    expect(extractContent("<p>a &lt;b&gt;</p>", "https://ex.com/", { xpath: "//p/text()" })).toBe("a &lt;b&gt;");
  });
});

describe("decodeHtml", () => {
  it("meta charset の Shift_JIS をデコード", () => {
    // "日本" in Shift_JIS = 93 FA 96 7B
    const prefix = new TextEncoder().encode('<meta charset="Shift_JIS"><p>');
    const bytes = new Uint8Array([...prefix, 0x93, 0xfa, 0x96, 0x7b]);
    expect(decodeHtml(bytes.buffer, "text/html")).toContain("日本");
  });

  it("Content-Type の charset を優先", () => {
    const bytes = new Uint8Array([0xc6, 0xfc, 0xcb, 0xdc]); // "日本" in EUC-JP
    expect(decodeHtml(bytes.buffer, "text/html; charset=EUC-JP")).toBe("日本");
  });
});

describe("linkedom 互換", () => {
  it('class="" のような空の属性があっても normalize-space(@class) が例外を投げない', () => {
    const html = '<div class=""><p>empty</p></div><div class="body main"><p>本文</p></div>';
    expect(
      extractContent(html, "https://ex.com/", { xpath: '//div[contains(concat(" ", normalize-space(@class), " "), " body ")]' }),
    ).toBe("<div><p>本文</p></div>");
  });
});
