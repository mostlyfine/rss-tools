import { describe, expect, it } from "vitest";
import { parseFeed } from "../src/feed";

describe("parseFeed", () => {
  it("RSS 2.0", () => {
    const f = parseFeed(
      `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
        <title>Blog &amp; News</title><link>https://ex.com/</link><description>d</description>
        <item><title>A</title><link>/a</link><guid>g1</guid><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate>
          <description><![CDATA[<p>sum</p>]]></description><content:encoded><![CDATA[<p>full</p>]]></content:encoded></item>
      </channel></rss>`,
      "https://ex.com/feed",
    );
    expect(f.title).toBe("Blog & News");
    expect(f.items).toHaveLength(1);
    expect(f.items[0]).toMatchObject({ title: "A", link: "https://ex.com/a", guid: "g1", description: "<p>sum</p>", content: "<p>full</p>" });
  });

  it("RSS 1.0 (RDF)", () => {
    const f = parseFeed(
      `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel rdf:about="https://ex.com/"><title>R</title><link>https://ex.com/</link><description>x</description></channel>
        <item rdf:about="https://ex.com/1"><title>One</title><link>https://ex.com/1</link><dc:date>2024-01-02T03:04:05+09:00</dc:date><description>s1</description></item>
        <item rdf:about="https://ex.com/2"><title>Two</title><link>https://ex.com/2</link></item>
      </rdf:RDF>`,
      "https://ex.com/rdf",
    );
    expect(f.title).toBe("R");
    expect(f.items.map((i) => i.link)).toEqual(["https://ex.com/1", "https://ex.com/2"]);
    expect(f.items[0].pubDate).toBe("2024-01-02T03:04:05+09:00");
  });

  it("Atom", () => {
    const f = parseFeed(
      `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>At</title>
        <link rel="self" href="https://ex.com/atom"/><link href="https://ex.com/"/>
        <entry><title type="html">E1</title><id>urn:1</id><updated>2024-01-01T00:00:00Z</updated>
          <link rel="replies" href="https://ex.com/e1#c"/><link rel="alternate" href="https://ex.com/e1"/>
          <summary>S</summary></entry>
      </feed>`,
      "https://ex.com/atom",
    );
    expect(f.link).toBe("https://ex.com/");
    expect(f.items[0]).toMatchObject({ title: "E1", link: "https://ex.com/e1", guid: "urn:1", description: "S" });
  });

  it("Atom 0.3 (livedoor ブログ): issued / tagline", () => {
    const f = parseFeed(
      `<?xml version="1.0" encoding="UTF-8"?><feed version="0.3" xmlns="http://purl.org/atom/ns#" xml:lang="ja">
        <title>山めし</title><link rel="alternate" type="text/html" href="https://ex.doorblog.jp/" />
        <link rel="self" href="https://ex.doorblog.jp/atom.xml" /><tagline>説明</tagline>
        <entry><title>E</title><link rel="alternate" type="text/html" href="https://ex.doorblog.jp/archives/1.html" />
          <modified>2026-06-20T08:05:15Z</modified><issued>2026-06-20T17:05:51+09:00</issued><id>tag:x</id>
          <summary type="text/plain">要約</summary><content type="text/html" mode="escaped"><![CDATA[本文<br />]]></content></entry>
      </feed>`,
      "https://ex.doorblog.jp/atom.xml",
    );
    expect(f).toMatchObject({ title: "山めし", link: "https://ex.doorblog.jp/", description: "説明" });
    expect(f.items[0]).toMatchObject({
      link: "https://ex.doorblog.jp/archives/1.html",
      pubDate: "2026-06-20T17:05:51+09:00",
      description: "要約",
      content: "本文<br />",
    });
  });

  it("不正なフィードはエラー", () => {
    expect(() => parseFeed("<html><body>no</body></html>", "https://ex.com/")).toThrow();
  });
});
