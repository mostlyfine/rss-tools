import { parseHTML } from "linkedom";
import xpath from "xpath";

export const USER_AGENT =
  "Mozilla/5.0 (compatible; FullTextRSS/1.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface ExtractRule {
  xpath: string;
  remove_xpath?: string | null;
  /** 複数ページに分割された記事の「次ページ」リンクの XPath (a 要素 / href 属性 / URL 文字列) */
  next_xpath?: string | null;
}

export interface ExtractedPage {
  content: string | null;
  /** 次ページの絶対 URL (next_xpath が未指定・マッチしない場合は null) */
  next: string | null;
}

/** バイト列を Content-Type / <meta charset> に従ってデコードする */
export function decodeHtml(bytes: ArrayBuffer, contentType: string | null): string {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType ?? "")?.[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(bytes.slice(0, 4096));
    charset =
      /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ??
      /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export async function fetchText(
  url: string,
  fetcher: Fetcher,
  timeoutMs: number,
  accept = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
): Promise<{ text: string; url: string }> {
  const res = await fetcher(url, {
    headers: { "User-Agent": USER_AGENT, Accept: accept },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  return { text: decodeHtml(bytes, res.headers.get("content-type")), url: res.url || url };
}

// linkedom の DOM のうち使用する部分の最小限の型 (Workers の型には lib.dom が含まれないため)
interface DomNode {
  nodeType: number;
  nodeValue: string | null;
  remove?(): void;
}
interface DomElement extends DomNode {
  localName: string;
  outerHTML: string;
  attributes: ArrayLike<{ name: string; value: string }>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  remove(): void;
}

const DROP_TAGS = ["script", "style", "noscript", "iframe", "object", "embed", "form"];
const URL_ATTRS = ["href", "src", "poster"];
/** 遅延読み込みライブラリが実URLを入れる属性 (data-src, data-lazy-src, data-sco-src, data-original など) */
const LAZY_SRC = /^data-(?:[a-z0-9]+-)*(?:src|original)$/;
const LAZY_SRCSET = /^data-(?:[a-z0-9]+-)*srcset$/;

function select(expr: string, node: unknown): unknown {
  // isHtml: HTML名前空間を無視し、要素名を大文字小文字区別なしでマッチさせる
  return xpath.parse(expr).select({ node, isHtml: true });
}

function absolutize(url: string, base: string): string {
  try {
    return new URL(url.trim(), base).toString();
  } catch {
    return url;
  }
}

function cleanElement(el: DomElement, base: string) {
  const all: DomElement[] = [el, ...Array.from(el.querySelectorAll("*"))];
  for (const e of all) {
    // 遅延読み込み画像: data-src / data-lazy-src / data-sco-src / data-original 等を src に昇格
    if (e.localName === "img" || e.localName === "source") {
      for (const attr of Array.from(e.attributes)) {
        const name = attr.name.toLowerCase();
        if (!attr.value.trim()) continue;
        if (LAZY_SRC.test(name)) e.setAttribute("src", attr.value);
        else if (LAZY_SRCSET.test(name)) e.setAttribute("srcset", attr.value);
      }
    }
    for (const attr of Array.from(e.attributes)) {
      const name = attr.name.toLowerCase();
      // on*: スクリプト。class / data-*: RSS リーダーでは使われず、Tailwind 系のサイトでは本文の数倍のサイズになる
      // (遅延読み込みの data-*-src は上で src に昇格済み)
      if (name.startsWith("on") || name === "class" || name.startsWith("data-")) {
        e.removeAttribute(attr.name);
      } else if (URL_ATTRS.includes(name)) {
        if (/^\s*javascript:/i.test(attr.value)) e.removeAttribute(attr.name);
        else e.setAttribute(attr.name, absolutize(attr.value, base));
      } else if (name === "srcset") {
        e.setAttribute(attr.name, absolutizeSrcset(attr.value, base));
      }
    }
  }
}

/**
 * タイトル付きの埋め込み (iframe) をリンクに置き換える。iframe は RSS では除去するため、
 * ブログカード (はてなブログの hatenablog-parts.com など) や動画の埋め込みが消えてしまうのを防ぐ。
 * src のクエリに url=<http(s) URL> があればそれ (埋め込み先の実ページ) をリンク先にする。
 */
function embedsToLinks(document: any, base: string) {
  for (const f of Array.from(document.querySelectorAll("iframe[src][title]") as ArrayLike<any>)) {
    const title = (f.getAttribute("title") ?? "").trim();
    let href = absolutize(f.getAttribute("src") ?? "", base);
    try {
      const inner = new URL(href).searchParams.get("url");
      if (inner && /^https?:\/\//i.test(inner)) href = inner;
    } catch {
      continue;
    }
    if (!title || !/^https?:\/\//i.test(href)) continue;
    const a = document.createElement("a");
    a.setAttribute("href", href);
    a.textContent = title;
    f.replaceWith(a);
  }
}

/**
 * srcset の各候補の URL を絶対化する。
 * URL 自体にカンマを含む場合 (WordPress/Jetpack の "?resize=1536,882" など) があるため、
 * 単純な split(",") ではなく HTML 仕様の手順どおり「空白までが URL、続く記述子はカンマまで」と解釈する。
 */
export function absolutizeSrcset(srcset: string, base: string): string {
  const out: string[] = [];
  let i = 0;
  const s = srcset;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (i >= s.length) break;
    let j = i;
    while (j < s.length && !/\s/.test(s[j])) j++;
    let url = s.slice(i, j);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      const k = s.indexOf(",", j);
      descriptor = s.slice(j, k === -1 ? s.length : k).trim();
      j = k === -1 ? s.length : k + 1;
    }
    i = j;
    if (url) out.push(descriptor ? `${absolutize(url, base)} ${descriptor}` : absolutize(url, base));
  }
  return out.join(", ");
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

/**
 * HTML から XPath で本文を抽出する。
 * マッチしなかった場合は null を返す。
 */
export function extractContent(html: string, baseUrl: string, rule: ExtractRule): string | null {
  return extractPage(html, baseUrl, rule).content;
}

let attrPatched = false;
/**
 * linkedom の Attr.nodeValue は常に null を返す。xpath ライブラリは属性の文字列値を `value || nodeValue` で取るため、
 * class="" のような空の属性があると null になり normalize-space(@class) などが例外を投げる。
 * nodeValue が value を返すようにする (DOM 仕様どおりの挙動)。
 */
function patchAttrNodeValue(Attr: unknown) {
  if (attrPatched || typeof Attr !== "function") return;
  Object.defineProperty((Attr as { prototype: object }).prototype, "nodeValue", {
    configurable: true,
    get(this: { value: string }) {
      return this.value;
    },
    set(this: { value: string }, v: string) {
      this.value = v;
    },
  });
  attrPatched = true;
}

/** next_xpath の評価結果から URL を取り出す */
function nextUrl(result: unknown, base: string): string | null {
  let raw: string | null | undefined;
  if (typeof result === "string") raw = result;
  else if (Array.isArray(result) && result.length > 0) {
    const n = result[0] as DomNode & Partial<DomElement> & { value?: string };
    if (n.nodeType === 1) raw = n.getAttribute?.("href");
    else raw = n.value ?? n.nodeValue;
  }
  raw = raw?.trim();
  if (!raw || /^\s*javascript:/i.test(raw) || raw.startsWith("#")) return null;
  return absolutize(raw, base);
}

/**
 * HTML から XPath で本文を抽出する。マッチしなかった場合 content は null。
 * rule.next_xpath があれば次ページの URL も返す。
 */
export function extractPage(html: string, baseUrl: string, rule: ExtractRule): ExtractedPage {
  // linkedom では DOCTYPE ノードの nextSibling が null になり XPath の走査が途切れるため除去する
  const { document, Attr } = parseHTML(html.replace(/<!doctype[^>]*>/gi, ""));
  patchAttrNodeValue(Attr);

  // <base href> があれば相対URLの基準にする
  const baseHref = document.querySelector("base[href]")?.getAttribute("href");
  const base = baseHref ? absolutize(baseHref, baseUrl) : baseUrl;

  // 次ページのリンクは remove_xpath で消される前に取得する
  const next = rule.next_xpath ? nextUrl(select(rule.next_xpath, document), base) : null;

  if (rule.remove_xpath) {
    const removed = select(rule.remove_xpath, document);
    if (Array.isArray(removed)) for (const n of removed) (n as DomNode).remove?.();
  }
  embedsToLinks(document, base);
  for (const el of Array.from(document.querySelectorAll(DROP_TAGS.join(",")) as ArrayLike<DomElement>)) el.remove();
  // linkedom は文字参照ごとにテキストノードを分割するので、text() が期待通り動くよう結合する
  document.documentElement?.normalize();

  const result = select(rule.xpath, document);
  if (typeof result === "string") return { content: result.trim() ? `<p>${escapeHtml(result)}</p>` : null, next };
  if (!Array.isArray(result) || result.length === 0) return { content: null, next };

  const parts: string[] = [];
  for (const node of result as DomNode[]) {
    if (node.nodeType === 1) {
      cleanElement(node as DomElement, base);
      parts.push((node as DomElement).outerHTML);
    } else if (node.nodeType === 3 || node.nodeType === 2) {
      const t = ((node as { value?: string }).value ?? node.nodeValue ?? "").trim();
      if (t) parts.push(escapeHtml(t));
    }
  }
  const out = parts.join("\n").trim();
  return { content: out || null, next };
}
