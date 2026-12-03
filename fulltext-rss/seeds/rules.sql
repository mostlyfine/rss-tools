-- サイト別の本文抽出ルール
-- 適用: npx wrangler d1 execute fulltext-rss --remote --file seeds/rules.sql  (ローカルは --local)

-- SBAPP (https://sbapp.net/feed) — WordPress。本文は div.entry-content、Amazon 広告は div.code-block
DELETE FROM rules WHERE note = 'sbapp';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://sbapp\.net/appnews/',
  '//div[contains(concat(" ", normalize-space(@class), " "), " entry-content ")]',
  '//div[contains(concat(" ", normalize-space(@class), " "), " code-block ")]',
  'sbapp'
);

-- Greenkeys (https://green-keys.info/feed/) — WordPress + SWELL テーマ。
-- 本文は class がちょうど "post_content" の div (目次 p-toc や定型パーツ p-blogParts も post_content を持つため完全一致で絞る)。
-- 除去: 広告枠 / 定型パーツ / 関連記事 / 多言語関連リンクカード / いいねボタン / Google 優先ソース誘導。
-- 「PR 商品レビュー」の位置づけボックスと利益相反の記載は開示情報なので残す。
DELETE FROM rules WHERE note = 'green-keys';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://green-keys\.info/',
  '//article//div[@class="post_content"]',
  '//div[contains(concat(" ", normalize-space(@class), " "), " green-entity-placement ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " p-blogParts ")]'
    || ' | //section[contains(concat(" ", normalize-space(@class), " "), " gk-related-posts ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " gk-ml-related ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " wpulike ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " gk-google-preferred-source-wrap ")]',
  'green-keys'
);

-- ロケットニュース24 (https://rocketnews24.com/feed/) — WordPress。本文は div.entry-content。
-- 画像は data-sco-src / data-sco-srcset で遅延読み込み (extract.ts が src / srcset に昇格)。
-- 除去: 連載の「前回へ / 第1回から読む」ナビ。
-- 残す: 記事末の extra-content (メニュー画像など)、記事リンクカード (aside.linkbox)、
--       アフィリエイトボックス (aside.affibox)。セール紹介記事では商品・価格の一覧そのものが affibox なので除去しない。
DELETE FROM rules WHERE note = 'rocketnews24';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://rocketnews24\.com/\d{4}/\d{2}/\d{2}/\d+/',
  '//div[contains(concat(" ", normalize-space(@class), " "), " entry-content ")]',
  '//nav[contains(concat(" ", normalize-space(@class), " "), " links-in-same-term ")]',
  'rocketnews24'
);

-- CAMP HACK (https://camphack.nap-camp.com/feed) — WordPress (独自テーマ / Tailwind)。本文は main 内の div.content。
-- 記事は複数ページに分割されている (/14214 → /14214/2)。次ページは記事下ページャーの rel="next" リンクで辿る。
-- 除去: モバイル用の重複表示 (md:hidden — 商品スペック表・購入ボタンが PC 用と二重に出る)、「次ページ」誘導ボックス、
--       「全部見る」「続きを読む」ボタン、記事末の「こちらの記事もおすすめ」見出しと関連記事カード。
-- 商品ブロック (スペック・価格・購入リンク) はレビュー対象の情報なので残す。
DELETE FROM rules WHERE note = 'camphack';
INSERT INTO rules (url_pattern, xpath, remove_xpath, next_xpath, note) VALUES (
  '^https://camphack\.nap-camp\.com/\d+',
  '//main//div[@class="content"]',
  '//*[contains(concat(" ", normalize-space(@class), " "), " md:hidden ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " cb__nextpage ")]'
    || ' | //div[@class="content"]//button'
    || ' | //a[contains(concat(" ", normalize-space(@class), " "), " af-product-details-show-all-button ")]'
    || ' | //*[self::h2 or self::h3][contains(., "こちらの記事もおすすめ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " cb__relatedpost ")]',
  '//div[@class="paging-article"]//a[@rel="next"]',
  'camphack'
);

-- Addy Osmani (https://addyosmani.com/rss.xml) — Netlify の静的サイト。フィードは 1 行の要約のみ。
-- 本文は article 内の section#post-body。共有ボタン・Substack 登録などは post-body の外にあるので除去指定は不要。
DELETE FROM rules WHERE note = 'addyosmani';
INSERT INTO rules (url_pattern, xpath, note) VALUES (
  '^https://addyosmani\.com/blog/',
  '//article//section[@id="post-body"]',
  'addyosmani'
);

-- 山めし礼讃 (https://yamameshi.doorblog.jp/index.rdf または /atom.xml) — livedoor ブログ (独自ドメイン)。
-- フィードの content:encoded は「続きを読む」より前 (div.main) だけなので、続き (div.mainmore) と合わせて取得する。
-- 本文中は文章と画像のみで除去指定は不要。
DELETE FROM rules WHERE note = 'yamameshi';
INSERT INTO rules (url_pattern, xpath, note) VALUES (
  '^https://yamameshi\.doorblog\.jp/archives/\d+\.html',
  '//div[@id="articlebody"]//div[@class="main" or @class="mainmore"]',
  'yamameshi'
);

-- Bike News Mag (https://bikenewsmag.com/feed/) — WordPress (Blocksy テーマ)。
-- ページ内にヘッダー・ポップアップ・テンプレート部品の entry-content が複数あるため、
-- main 内 ct-container 直下の記事 (article#post-<ID>) の entry-content に絞る。
-- 除去: Google AdSense 枠 (ins.adsbygoogle) と、広告だけを包む wp-block-group (本文・画像を含むグループは残す)。
-- フィードの記事リンクには ?utm_source=rss... が付くので、url_pattern はクエリ文字列付きも許可する。
DELETE FROM rules WHERE note = 'bikenewsmag';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://bikenewsmag\.com/\d{4}/\d{2}/\d{2}/[^/?#]+/?(?:[?#]|$)',
  '//main//div[contains(concat(" ", normalize-space(@class), " "), " ct-container ")]/article[starts-with(@id, "post-")]'
    || '/div[contains(concat(" ", normalize-space(@class), " "), " entry-content ")]',
  '//div[contains(concat(" ", normalize-space(@class), " "), " wp-block-group ")]'
    || '[.//ins[contains(concat(" ", normalize-space(@class), " "), " adsbygoogle ")]][not(.//p or .//img)]'
    || ' | //ins[contains(concat(" ", normalize-space(@class), " "), " adsbygoogle ")]',
  'bikenewsmag'
);

-- kawarimidoll.com (https://kawarimidoll.com/rss.xml) — Astro の静的サイト。フィードは 1 行の要約のみ (全記事 488 件)。
-- 本文は article 内の div.post-content。末尾の前後記事ナビ (nav.post-nav) と「← All posts」(div.back-to-list) を除去。
-- 著者が記事中に置いたリンクカード (og-card) は記事内容なので残す。
DELETE FROM rules WHERE note = 'kawarimidoll';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://kawarimidoll\.com/posts/',
  '//article//div[contains(concat(" ", normalize-space(@class), " "), " post-content ")]',
  '//nav[contains(concat(" ", normalize-space(@class), " "), " post-nav ")]'
    || ' | //div[contains(concat(" ", normalize-space(@class), " "), " back-to-list ")]',
  'kawarimidoll'
);

-- TALPKEYBOARD BLOG (https://www.talpkeyboard.com/rss または /feed) — はてなブログ (独自ドメイン)。フィードは約 400 文字の要約のみ。
-- 本文は article 内の div.entry-content。関連記事・タグ・フッターのモジュールは entry-content の外。
-- 記事中のブログカード (iframe) は extract.ts がタイトル付きリンクに置き換えるので、
-- その直後に残るドメイン名だけの引用 (cite.hatena-citation) を除去する。
-- フィードの記事リンクには ?utm_source=feed が付くが、前方一致なのでそのまま一致する。
DELETE FROM rules WHERE note = 'talpkeyboard';
INSERT INTO rules (url_pattern, xpath, remove_xpath, note) VALUES (
  '^https://www\.talpkeyboard\.com/entry/',
  '//article//div[contains(concat(" ", normalize-space(@class), " "), " entry-content ")]',
  '//cite[contains(concat(" ", normalize-space(@class), " "), " hatena-citation ")]',
  'talpkeyboard'
);
