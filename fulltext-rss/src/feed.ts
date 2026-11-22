import { XMLParser } from "fast-xml-parser";

export interface FeedItem {
  title: string;
  link: string;
  guid: string;
  pubDate?: string;
  /** 元フィードの要約 (description / summary) */
  description: string;
  /** 元フィードにあった本文 (content:encoded / atom content) — 抽出失敗時のフォールバック */
  content?: string;
}

export interface Feed {
  title: string;
  link: string;
  description: string;
  items: FeedItem[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: true,
  isArray: (name) => ["item", "entry", "link"].includes(name),
});

/** fast-xml-parser のノードから文字列を取り出す ({#text}, 配列, 文字列のいずれにも対応) */
function text(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number" || typeof node === "boolean") return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object") {
    const o = node as Record<string, unknown>;
    if ("#text" in o) return text(o["#text"]);
    if ("@_href" in o) return text(o["@_href"]);
    if ("@_rdf:about" in o) return text(o["@_rdf:about"]);
  }
  return "";
}

function resolve(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

/** Atom の link[] から rel=alternate (なければ rel 無し) の href を選ぶ */
function atomLink(links: unknown, base: string): string {
  if (!Array.isArray(links)) return text(links);
  const pick =
    links.find((l) => typeof l === "object" && (l["@_rel"] ?? "alternate") === "alternate" && l["@_href"]) ??
    links.find((l) => typeof l === "object" && l["@_href"]) ??
    links[0];
  return resolve(text(pick), base);
}

export function parseFeed(xml: string, feedUrl: string): Feed {
  let doc: Record<string, any>;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    throw new FeedError(`フィードのXMLを解析できません: ${(e as Error).message}`);
  }

  // RSS 2.0
  if (doc.rss?.channel) {
    const ch = Array.isArray(doc.rss.channel) ? doc.rss.channel[0] : doc.rss.channel;
    return {
      title: text(ch.title),
      link: resolve(text(ch.link), feedUrl),
      description: text(ch.description),
      items: (ch.item ?? []).map((it: any): FeedItem => {
        const link = resolve(text(it.link), feedUrl);
        return {
          title: text(it.title),
          link,
          guid: text(it.guid) || link,
          pubDate: text(it.pubDate) || text(it["dc:date"]) || undefined,
          description: text(it.description),
          content: text(it["content:encoded"]) || undefined,
        };
      }),
    };
  }

  // RSS 1.0 (RDF)
  if (doc["rdf:RDF"]) {
    const rdf = doc["rdf:RDF"];
    const ch = rdf.channel ?? {};
    return {
      title: text(ch.title),
      link: resolve(text(ch.link), feedUrl),
      description: text(ch.description),
      items: (rdf.item ?? []).map((it: any): FeedItem => {
        const link = resolve(text(it.link) || text(it), feedUrl);
        return {
          title: text(it.title),
          link,
          guid: link,
          pubDate: text(it["dc:date"]) || undefined,
          description: text(it.description),
          content: text(it["content:encoded"]) || undefined,
        };
      }),
    };
  }

  // Atom
  if (doc.feed) {
    const f = doc.feed;
    return {
      title: text(f.title),
      link: atomLink(f.link, feedUrl),
      description: text(f.subtitle) || text(f.tagline), // tagline: Atom 0.3
      items: (f.entry ?? []).map((e: any): FeedItem => {
        const link = atomLink(e.link, feedUrl);
        return {
          title: text(e.title),
          link,
          guid: text(e.id) || link,
          // issued / modified / created: Atom 0.3 (livedoor ブログなど)
          pubDate:
            text(e.published) || text(e.updated) || text(e.issued) || text(e.modified) || text(e.created) || text(e["dc:date"]) || undefined,
          description: text(e.summary) || text(e.content),
          content: text(e.content) || undefined,
        };
      }),
    };
  }

  throw new FeedError("RSS / RDF / Atom として認識できないフィードです");
}

export class FeedError extends Error {}
