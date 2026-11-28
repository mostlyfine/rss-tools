import { parseFeed, type Feed, type FeedItem } from "./feed";
import { extractPage, fetchText, type Fetcher } from "./extract";
import { findRule, loadRules, type Rule } from "./rules";
import { buildRss, escapeXml, type OutputItem } from "./rss";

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
 * - partial: 複数ページ記事の途中までしか取れなかった (サブリクエスト上限 / 2ページ目以降の取得・抽出の失敗、1回再試行後)。
 *   取れた分に注記を付けて返し、KV には保存しない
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

type PageResult =
  | { ok: true; content: string; next: string | null; url: string }
  | { ok: false; reason: string; empty?: boolean };

function describeError(e: unknown): string {
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return `timeout (${err.message})`;
  return err?.message ?? String(e);
}

/** 1 ページを取得して抽出する。例外は投げず、失敗理由を返す */
async function loadPage(url: string, rule: Rule, opts: ResolvedOptions): Promise<PageResult> {
  let res: { text: string; url: string };
  try {
    res = await fetchText(url, opts.fetcher, opts.articleTimeoutMs);
  } catch (e) {
    return { ok: false, reason: `fetch failed: ${describeError(e)}` };
  }
  try {
    const { content, next } = extractPage(res.text, res.url, rule);
    if (!content) return { ok: false, reason: `xpath matched nothing (final url ${res.url})`, empty: true };
    return { ok: true, content, next, url: res.url };
  } catch (e) {
    // 不正な XPath やパーサの例外で 1 記事の失敗がフィード全体を落とさないようにする
    return { ok: false, reason: `extraction threw: ${describeError(e)}` };
  }
}

/** 続きのページを取得できなかったときに本文末尾へ付ける注記 */
export function partialNotice(page: number, url: string): string {
  return `<hr><p>※ ${page} ページ目以降を取得できませんでした。<a href="${escapeXml(url)}">元記事で続きを読む</a></p>`;
}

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

  // 1 ページ目: 失敗したら元フィードの本文/要約にフォールバックする
  const first = await loadPage(item.link, rule, opts);
  if (!first.ok) {
    console.warn(`rule ${rule.id}: page 1 of ${item.link}: ${first.reason}`);
    return { content: null, status: first.empty ? "not-found" : "error" };
  }

  const parts: string[] = [first.content];
  const visited = new Set<string>([item.link, first.url]);
  const host = hostOf(item.link);
  /** 同じホストの未訪問ページだけ辿る (ループ・他サイトへの遷移を防ぐ) */
  const follow = (next: string | null) => (next && !visited.has(next) && hostOf(next) === host ? next : null);
  let url = follow(first.next);
  let missing: { page: number; url: string } | null = null;

  for (let page = 2; url && page <= opts.maxPages; page++) {
    if (!budget.takeExtra()) {
      console.warn(`subrequest budget exhausted: ${item.link} truncated before page ${page} (${url})`);
      missing = { page, url };
      break;
    }
    visited.add(url);
    let result = await loadPage(url, rule, opts);
    // 2 ページ目以降は一時的な失敗 (タイムアウト・5xx・一時的なエラーページ) に備えて 1 回だけ再試行する
    if (!result.ok && budget.takeExtra()) {
      console.warn(`rule ${rule.id}: page ${page} of ${item.link} (${url}): ${result.reason}; retrying`);
      result = await loadPage(url, rule, opts);
    }
    if (!result.ok) {
      // next_xpath で辿ったページが取れない / 本文がない = 欠けた版。「最終ページ」とはみなさない
      console.warn(`rule ${rule.id}: page ${page} of ${item.link} (${url}): ${result.reason}; giving up`);
      missing = { page, url };
      break;
    }
    visited.add(result.url);
    parts.push(result.content);
    url = follow(result.next);
  }

  if (missing) {
    // 取れた分に注記を付けて返す。欠けた版は KV に保存しない (次回のリクエストで取り直す)
    parts.push(partialNotice(missing.page, missing.url));
    return { content: parts.join("\n"), status: "partial" };
  }
  const content = parts.join("\n");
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
