import { FeedError } from "./feed";
import { buildFullTextFeed } from "./fulltext";

const RESPONSE_TTL = 600; // 生成したRSSを Cache API に保持する秒数
const PARTIAL_RESPONSE_TTL = 60; // partial を含むレスポンスの Cache-Control (Cache API には保存しない)

function error(status: number, message: string): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** SSRF 対策: http(s) のみ許可し、ローカル / プライベートアドレスを拒否する */
export function validateFeedUrl(raw: string | null): URL | string {
  if (!raw) return "url パラメータを指定してください (例: /?url=https://example.com/feed.xml)";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "url が不正です";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "http / https の URL のみ指定できます";
  if (u.username || u.password) return "認証情報を含む URL は指定できません";

  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^(0|10|127)\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host === "::1" ||
    host === "::" ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe80:/.test(host) ||
    /^::ffff:/.test(host)
  ) {
    return "このホストは指定できません";
  }
  return u;
}

function clampLimit(raw: string | null, env: Env): number {
  const def = Number(env.DEFAULT_LIMIT ?? 20);
  const max = Number(env.MAX_LIMIT ?? 30);
  const n = raw === null ? def : Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(n, max);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return error(405, "Method Not Allowed");

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname !== "/") return error(404, "Not Found");

    const feedUrl = validateFeedUrl(reqUrl.searchParams.get("url"));
    if (typeof feedUrl === "string") return error(400, feedUrl);
    const limit = clampLimit(reqUrl.searchParams.get("limit"), env);

    // パラメータを正規化したキーでレスポンス全体をキャッシュ
    const cacheUrl = new URL(reqUrl.origin);
    cacheUrl.searchParams.set("url", feedUrl.toString());
    cacheUrl.searchParams.set("limit", String(limit));
    const cacheReq = new Request(cacheUrl.toString(), { method: "GET" });
    const cache = caches.default;
    const hit = await cache.match(cacheReq);
    if (hit) return hit;

    try {
      const { xml, items } = await buildFullTextFeed(feedUrl.toString(), request.url, env, {
        limit,
        maxPages: Number(env.MAX_PAGES ?? 5),
        subrequestBudget: Number(env.SUBREQUEST_BUDGET ?? 45),
      });
      const stats = items.reduce<Record<string, number>>((a, i) => ((a[i.status] = (a[i.status] ?? 0) + 1), a), {});
      // 続きのページが欠けた記事 (partial) を含むときは、完全版が取れ次第配信できるよう短くキャッシュする
      const hasPartial = items.some((i) => i.status === "partial");
      const res = new Response(xml, {
        headers: {
          "Content-Type": "application/rss+xml; charset=utf-8",
          "Cache-Control": `public, max-age=${hasPartial ? PARTIAL_RESPONSE_TTL : RESPONSE_TTL}`,
          "X-Fulltext-Stats": Object.entries(stats)
            .map(([k, v]) => `${k}=${v}`)
            .join(", "),
        },
      });
      if (!hasPartial) ctx.waitUntil(cache.put(cacheReq, res.clone()));
      return res;
    } catch (e) {
      const msg = e instanceof FeedError ? e.message : `フィードを取得できません: ${(e as Error).message}`;
      return error(502, msg);
    }
  },
} satisfies ExportedHandler<Env>;
