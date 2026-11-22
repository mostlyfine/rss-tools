import type { Feed } from "./feed";

export interface OutputItem {
  title: string;
  link: string;
  guid: string;
  pubDate?: string;
  description: string;
  /** 全文 (HTML) */
  content: string;
}

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
}

/** CDATA で囲む。本文中の "]]>" はセクションを分割して表現する */
export function cdata(s: string): string {
  // XML 1.0 で禁止されている制御文字を除去
  const clean = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
  return `<![CDATA[${clean.replaceAll("]]>", "]]]]><![CDATA[>")}]]>`;
}

/** ISO8601 等を RFC 822 (RSS 2.0 の pubDate 形式) に変換。解析できなければそのまま返す */
export function toRfc822(date: string): string {
  const t = Date.parse(date);
  return Number.isNaN(t) ? date : new Date(t).toUTCString();
}

export function buildRss(feed: Feed, items: OutputItem[], selfUrl: string): string {
  const body = items
    .map((it) => {
      const isPermaLink = it.guid === it.link;
      return [
        "    <item>",
        `      <title>${escapeXml(it.title)}</title>`,
        `      <link>${escapeXml(it.link)}</link>`,
        `      <guid isPermaLink="${isPermaLink}">${escapeXml(it.guid)}</guid>`,
        it.pubDate ? `      <pubDate>${escapeXml(toRfc822(it.pubDate))}</pubDate>` : "",
        `      <description>${cdata(it.description)}</description>`,
        `      <content:encoded>${cdata(it.content)}</content:encoded>`,
        "    </item>",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(feed.title)}</title>
    <link>${escapeXml(feed.link)}</link>
    <description>${escapeXml(feed.description)}</description>
    <atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>
    <generator>fulltext-rss</generator>
${body}
  </channel>
</rss>
`;
}
