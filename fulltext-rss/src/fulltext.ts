import { parseFeed, type Feed, type FeedItem } from "./feed";
import { extractPage, fetchText, type Fetcher } from "./extract";
import { findRule, loadRules, type Rule } from "./rules";
import { buildRss, type OutputItem } from "./rss";

export interface Options {
  limit: number;
  fetcher?: Fetcher;
  concurrency?: number;
  feedTimeoutMs?: number;
  articleTimeoutMs?: number;
  /** KV に保存する抽出済み本文の TTL (秒) */
  cacheTtl?: number;
  /** 複数ページ記事で辿る最大ページ数 (1ページ目を含む) */
  maxPages?: number;
  /** 1リクエストで行う外部 fetch の上限 (Workers のサブリクエスト上限対策。フィード取得の1回を含む) */
  subrequestBudget?: number;
}

/**
 * - extracted: 取得・抽出して KV に保存した
 * - partial: 複数ページ記事の途中までしか取れなかった (サブリクエスト上限 / 2ページ目以降の失敗)。KV には保存しない
 * - skipped: サブリクエスト上限に達したため取得しなかった
 */
export type ItemStatus = "cache" | "extracted" | "partial" | "skipped" | "no-rule" | "not-found" | "error";

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * 外部 fetch の回数制限。各記事の1ページ目の分を予約しておき、
 * 2ページ目以降は予約を除いた残りがある場合だけ取得する (前の記事の続きページで後ろの記事が取れなくなるのを防ぐ)。
 */
export class SubrequestBudget {
  constructor(
    private remaining: number,
    private reserved: number,
  ) {}
  /** 記事の1ページ目 */
  takeFirst(): boolean {
    if (this.reserved > 0) this.reserved--;
    if (this.remaining <= 0) return false;
    this.remaining--;
    return true;
  }
  /** fetch しなかった記事 (キャッシュヒット) の予約を解放 */
  release(): void {
    if (this.reserved > 0) this.reserved--;
  }
  /** 2ページ目以降 */
  takeExtra(): boolean {
    if (this.remaining - this.reserved <= 0) return false;
    this.remaining--;
    return true;
  }
}

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 記事URLと抽出ルールの内容からキーを作る。ルールの XPath を変更すると自動的に再抽出される */
export function cacheKey(link: string, rule: Pick<Rule, "xpath" | "remove_xpath" | "next_xpath">): Promise<string> {
  return sha256(`${link}\n${rule.xpath}\n${rule.remove_xpath ?? ""}\n${rule.next_xpath ?? ""}`).then((h) => `body:${h}`);
}

/** 同時実行数を制限した map */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

type ResolvedOptions = Required<Omit<Options, "limit" | "subrequestBudget">>;

async function fullTextFor(
  item: FeedItem,
  rule: Rule,
  env: Env,
  opts: ResolvedOptions,
  budget: SubrequestBudget,
): Promise<{ content: string | null; status: ItemStatus }> {
  const key = await cacheKey(item.link, rule);
  const cached = await env.CACHE.get(key);
  if (cached !== null) {
    budget.release();
    return { content: cached, status: "cache" };
  }
  if (!budget.takeFirst()) return { content: null, status: "skipped" };

  const parts: string[] = [];
  const visited = new Set<string>();
  const host = hostOf(item.link);
  let url: string | null = item.link;
  let complete = true;

  for (let page = 1; url && page <= opts.maxPages; page++) {
    if (page > 1 && !budget.takeExtra()) {
      console.warn(`subrequest budget exhausted: ${item.link} truncated at page ${page - 1}`);
      complete = false;
      break;
    }
    visited.add(url);
    let res: { text: string; url: string };
    try {
      res = await fetchText(url, opts.fetcher, opts.articleTimeoutMs);
    } catch (e) {
      console.warn(`extract failed for ${url}: ${(e as Error).message}`);
      if (page === 1) return { content: null, status: "error" };
      complete = false;
      break;
    }
    visited.add(res.url);
    let extracted: ReturnType<typeof extractPage>;
    try {
      extracted = extractPage(res.text, res.url, rule);
    } catch (e) {
      // 不正な XPath やパーサの例外で 1 記事の失敗がフィード全体を落とさないようにする
      console.warn(`rule ${rule.id}: extraction threw for ${url}: ${(e as Error).message}`);
      if (page === 1) return { content: null, status: "error" };
      complete = false;
      break;
    }
    const { content, next } = extracted;
    if (!content) {
      if (page === 1) {
        console.warn(`rule ${rule.id}: xpath matched nothing for ${item.link}`);
        return { content: null, status: "not-found" };
      }
      break; // 続きページに本文がない = 最終ページを越えた
    }
    parts.push(content);
    // 同じホストの未訪問ページだけ辿る (ループ・他サイトへの遷移を防ぐ)
    url = next && !visited.has(next) && hostOf(next) === host ? next : null;
  }

  const content = parts.join("\n");
  if (!complete) return { content, status: "partial" };
  await env.CACHE.put(key, content, { expirationTtl: opts.cacheTtl });
  return { content, status: "extracted" };
}

export interface FullTextResult {
  feed: Feed;
  items: (OutputItem & { status: ItemStatus })[];
  xml: string;
}

export async function buildFullTextFeed(
  feedUrl: string,
  selfUrl: string,
  env: Env,
  options: Options,
): Promise<FullTextResult> {
  const opts = {
    fetcher: options.fetcher ?? ((i, init) => fetch(i, init)),
    concurrency: options.concurrency ?? 6,
    feedTimeoutMs: options.feedTimeoutMs ?? 10_000,
    articleTimeoutMs: options.articleTimeoutMs ?? 8_000,
    cacheTtl: options.cacheTtl ?? 60 * 60 * 24 * 7,
    maxPages: options.maxPages ?? 5,
  } satisfies ResolvedOptions;

  const [res, rules] = await Promise.all([
    fetchText(
      feedUrl,
      opts.fetcher,
      opts.feedTimeoutMs,
      "application/rss+xml, application/atom+xml, application/rdf+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8",
    ),
    loadRules(env.DB),
  ]);
  const feed = parseFeed(res.text, res.url);
  const targets = feed.items.slice(0, options.limit).map((item) => ({
    item,
    rule: item.link ? findRule(rules, item.link) : undefined,
  }));
  // フィード取得で 1 回使用済み。ルールのある記事の1ページ目分を予約する
  const budget = new SubrequestBudget(
    (options.subrequestBudget ?? 45) - 1,
    targets.filter((t) => t.rule).length,
  );

  const items = await mapLimit(targets, opts.concurrency, async ({ item, rule }) => {
    const { content, status } = rule
      ? await fullTextFor(item, rule, env, opts, budget)
      : { content: null, status: "no-rule" as const };
    return {
      title: item.title,
      link: item.link,
      guid: item.guid,
      pubDate: item.pubDate,
      description: item.description,
      // 抽出できなかった場合は元フィードの本文 / 要約を使う
      content: content ?? item.content ?? item.description,
      status,
    };
  });

  return { feed, items, xml: buildRss(feed, items, selfUrl) };
}
