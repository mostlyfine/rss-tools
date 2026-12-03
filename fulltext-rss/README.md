# fulltext-rss

Cloudflare Workers で動く「全文RSS」API。
フィードURLを渡すと、各記事ページを取得し、D1 に登録した XPath で本文を抽出して `content:encoded` に全文を入れた RSS 2.0 を返します（LDRFullFeed / SITEINFO 方式）。

## 本番環境

- URL: https://fulltext-rss.mostlyfine.workers.dev
- Cloudflare: Worker `fulltext-rss` / D1 `fulltext-rss` / KV `CACHE`（ID は `wrangler.toml`）

登録済みフィードの全文 RSS（フィードリーダーに登録する URL）:

| サイト | 全文 RSS |
| --- | --- |
| SBAPP | https://fulltext-rss.mostlyfine.workers.dev/?url=https://sbapp.net/feed |
| Greenkeys | https://fulltext-rss.mostlyfine.workers.dev/?url=https://green-keys.info/feed/ |
| ロケットニュース24 | https://fulltext-rss.mostlyfine.workers.dev/?url=https://rocketnews24.com/feed/ |
| CAMP HACK | https://fulltext-rss.mostlyfine.workers.dev/?url=https://camphack.nap-camp.com/feed |
| Addy Osmani | https://fulltext-rss.mostlyfine.workers.dev/?url=https://addyosmani.com/rss.xml |
| 山めし礼讃 | https://fulltext-rss.mostlyfine.workers.dev/?url=https://yamameshi.doorblog.jp/index.rdf |
| Bike News Mag | https://fulltext-rss.mostlyfine.workers.dev/?url=https://bikenewsmag.com/feed/ |
| kawarimidoll.com | https://fulltext-rss.mostlyfine.workers.dev/?url=https://kawarimidoll.com/rss.xml |
| TALPKEYBOARD BLOG | https://fulltext-rss.mostlyfine.workers.dev/?url=https://www.talpkeyboard.com/rss |
| 将棋マダムのブログ（Ameba） | https://fulltext-rss.mostlyfine.workers.dev/?url=https://rssblog.ameba.jp/shogimadame/rss20.xml |

Ameba は元フィードに全文が含まれているためルール不要（ルールのない記事は元フィードの本文をそのまま `content:encoded` に入れる）。

ルールの追加・変更は `seeds/rules.sql` を編集して `npx wrangler d1 execute fulltext-rss --remote --file seeds/rules.sql`（Worker の再デプロイは不要）。コードの変更は `npx wrangler deploy`。

## API

```
GET /?url=<フィードURL>[&limit=20]
```

| パラメータ | 説明 |
| --- | --- |
| `url` | 元フィードのURL（RSS 2.0 / RSS 1.0(RDF) / Atom 1.0 / Atom 0.3） |
| `limit` | 本文を取得する記事数。デフォルト `DEFAULT_LIMIT`(20)、上限 `MAX_LIMIT`(30) |

- 200: `application/rss+xml`。`<description>` に元の要約、`<content:encoded>` に抽出した本文
- 400: url 未指定 / 不正 / プライベートアドレス、404: `/` 以外のパス、502: フィードの取得・解析に失敗
- レスポンスヘッダ `X-Fulltext-Stats` に各記事の処理結果の件数（例: `extracted=8, cache=10, no-rule=2`）

| status | 意味 |
| --- | --- |
| `extracted` | 記事を取得して抽出し、KV に保存した（複数ページ記事は全ページを連結） |
| `cache` | KV の抽出済み本文を使った |
| `partial` | 複数ページ記事の途中までしか取れなかった（サブリクエスト上限 / 2ページ目以降の取得・抽出の失敗。失敗時は 1 回再試行）。取れた分の末尾に「※ N ページ目以降を取得できませんでした。元記事で続きを読む」を付けて返す。KV にも Cache API にも保存せず（`Cache-Control: max-age=60`）、次のリクエストで取り直す |
| `skipped` | サブリクエスト上限に達したため取得しなかった（元フィードの本文/要約を使用） |
| `no-rule` | マッチするルールがない（元フィードの本文/要約を使用） |
| `not-found` | XPath が何にもマッチしなかった（同上） |
| `error` | 記事の取得失敗・タイムアウト・XPath の評価エラー（同上） |

### キャッシュ
- **レスポンス全体**: Cache API に 10 分（`Cache-Control: public, max-age=600`）
- **partial を含むレスポンス**: Cache API に保存しない（`max-age=60`）
- **抽出済み本文**: KV に 7 日。キーは `記事URL + xpath + remove_xpath + next_xpath` のハッシュなので、ルールの XPath を変更すると自動的に再抽出されます

## ルール (D1 `rules` テーブル)

| カラム | 説明 |
| --- | --- |
| `url_pattern` | 記事URLにマッチする JavaScript 正規表現 |
| `xpath` | 本文要素の XPath 1.0。複数ノードにマッチした場合は連結 |
| `remove_xpath` | 除去したい要素（広告・関連記事など）の XPath。任意 |
| `next_xpath` | 複数ページに分割された記事の「次ページ」リンクの XPath（`a` 要素 / `@href` / URL 文字列）。任意。同じホストの未訪問ページを最大 `MAX_PAGES`(5) ページまで辿って本文を連結 |
| `priority` | 大きいほど優先（同じ場合はパターンが長いものを優先） |
| `enabled` | 0 で無効 |

```sh
# 追加
npx wrangler d1 execute fulltext-rss --remote --command \
  "INSERT INTO rules (url_pattern, xpath, remove_xpath, note)
   VALUES ('^https://example\.com/articles/', '//div[@class=\"article-body\"]', '//div[contains(@class,\"ad\")]', 'example')"

# 一覧
npx wrangler d1 execute fulltext-rss --remote --command "SELECT * FROM rules"

# 同梱のサイト別ルール (seeds/rules.sql) をまとめて登録
npx wrangler d1 execute fulltext-rss --remote --file seeds/rules.sql
```

登録済みのサイト (`seeds/rules.sql`):

| サイト | フィード | 本文 | 除去 |
| --- | --- | --- | --- |
| SBAPP | https://sbapp.net/feed | `div.entry-content` | `div.code-block`（Amazon 広告） |
| Greenkeys | https://green-keys.info/feed/ | `article` 内の `div[@class="post_content"]`（完全一致） | 広告枠・定型パーツ・関連記事・いいね・Google 優先ソース誘導 |
| ロケットニュース24 | https://rocketnews24.com/feed/ | `div.entry-content` | 連載の前回/第1回ナビ（セール記事の商品一覧になっているアフィリエイトボックスは残す） |
| CAMP HACK | https://camphack.nap-camp.com/feed | `main` 内の `div[@class="content"]`（複数ページを `rel="next"` で連結） | モバイル用の重複表示（`md:hidden`）・次ページ誘導・「全部見る/続きを読む」ボタン・おすすめ記事 |
| Addy Osmani | https://addyosmani.com/rss.xml | `article` 内の `section#post-body` | なし（共有ボタン・Substack 登録は本文の外） |
| 山めし礼讃（livedoor ブログ） | https://yamameshi.doorblog.jp/index.rdf （/atom.xml も可） | `div#articlebody` 内の `div.main` + `div.mainmore`（「続きを読む」以降も含めて連結） | なし |
| Bike News Mag | https://bikenewsmag.com/feed/ | `main` 内 `ct-container` 直下の `article` の `div.entry-content`（ヘッダー等の entry-content を除外） | Google AdSense 枠と広告だけのグループ |
| kawarimidoll.com | https://kawarimidoll.com/rss.xml | `article` 内の `div.post-content` | 前後記事ナビ・「← All posts」（記事中のリンクカードは残す） |
| TALPKEYBOARD BLOG（はてなブログ） | https://www.talpkeyboard.com/rss （/feed も可） | `article` 内の `div.entry-content` | ブログカードの後に残るドメイン名だけの引用（`cite.hatena-citation`） |

XPath の注意点:
- HTML として評価するので、要素名は大文字/小文字を区別せず、名前空間の指定も不要です（`//DIV` も `//div` もマッチ）
- class が複数ある場合は `contains(concat(" ", normalize-space(@class), " "), " entry-body ")` が確実です
- `script / style / noscript / iframe / object / embed / form` と `on*` 属性、`javascript:` URL は自動で除去されます
- タイトル付きの `iframe`（はてなブログのブログカード、YouTube の埋め込みなど）は、除去する前にタイトルを文字にしたリンクへ置き換えます。`src` のクエリに `url=<http(s) URL>` があれば、その URL（埋め込み先の実ページ）をリンク先にします
- 出力では `class` と `data-*` 属性を削除します（RSS リーダーでは使われず、Tailwind 系のサイトでは本文の数倍のサイズになるため）。XPath の評価は削除前に行うので、ルールでは class を使えます
- `href / src / srcset / poster` は絶対URLに変換します。srcset は URL 内のカンマ（`?resize=1536,882` など）を壊さないよう仕様どおりに解析します
- 遅延読み込み画像は `data-src` / `data-lazy-src` / `data-sco-src` / `data-original` など `data-*-src` 形式の属性を `src` に、`data-*-srcset` を `srcset` に昇格させます

## セットアップ

```sh
npm install

# リソース作成 → 出力された ID を wrangler.toml の database_id / id に設定
npx wrangler d1 create fulltext-rss
npx wrangler kv namespace create CACHE

npx wrangler d1 migrations apply fulltext-rss --remote   # 0001_init / 0002_next_xpath
npx wrangler d1 execute fulltext-rss --remote --file seeds/rules.sql
npx wrangler deploy
```

ローカル開発:

```sh
npx wrangler d1 migrations apply fulltext-rss --local
npm run dev   # http://localhost:8787/?url=...
npm test
npm run typecheck
```

## 制限・設計メモ
- Workers Logs を有効にしている（`wrangler.toml` の `[observability]`）。ページの取得失敗・予算切れ・抽出失敗は `console.warn` で URL と理由（HTTP ステータス / タイムアウト）を出すので、Cloudflare ダッシュボードの Workers → fulltext-rss → Logs で確認できる
- Workers のサブリクエスト数の上限（Free プランは 1 リクエストあたり 50）に収まるよう、外部 fetch は 1 リクエストあたり `SUBREQUEST_BUDGET`(45) 回までにしています（フィード取得を含む）。各記事の 1 ページ目の分を先に確保し、複数ページ記事の 2 ページ目以降は残りがある場合だけ取得します。Paid プランなら `wrangler.toml` で増やせます
- 記事数の上限は `MAX_LIMIT`(30)、複数ページ記事のページ数上限は `MAX_PAGES`(5)
- 記事の取得は同時に 6 件まで、1 件 8 秒でタイムアウト。1 記事が失敗してもフィード全体は失敗させず、元の本文/要約にフォールバックします
- SSRF 対策として localhost・プライベート IP・`.local` / `.internal` などのホストは拒否します
- 文字コードは `Content-Type` → `<meta charset>` の順に判定します（Shift_JIS / EUC-JP 対応）
- HTML の DOM には `linkedom`、XPath の評価には `xpath` を使っています。組み合わせの不具合を `src/extract.ts` で回避しています:
  - DOCTYPE があると XPath の走査が途切れる → パース前に DOCTYPE を除去
  - linkedom の `Attr.nodeValue` が常に null で、`class=""` のような空属性があると `normalize-space(@class)` が例外になる → `nodeValue` が `value` を返すよう補正
