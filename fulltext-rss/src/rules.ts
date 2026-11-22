export interface RuleRow {
  id: number;
  url_pattern: string;
  xpath: string;
  remove_xpath: string | null;
  next_xpath: string | null;
  priority: number;
  updated_at: string;
}

export interface Rule extends RuleRow {
  regex: RegExp;
}

/** 有効なルールを優先度順 (priority DESC → パターンが長い順) に読み込む。不正な正規表現は除外。 */
export async function loadRules(db: D1Database): Promise<Rule[]> {
  const { results } = await db
    .prepare(
      `SELECT id, url_pattern, xpath, remove_xpath, next_xpath, priority, updated_at
         FROM rules
        WHERE enabled = 1
        ORDER BY priority DESC, length(url_pattern) DESC, id ASC`,
    )
    .all<RuleRow>();

  const rules: Rule[] = [];
  for (const row of results) {
    try {
      rules.push({ ...row, regex: new RegExp(row.url_pattern) });
    } catch {
      console.warn(`rule ${row.id}: invalid url_pattern ${JSON.stringify(row.url_pattern)}`);
    }
  }
  return rules;
}

export function findRule(rules: Rule[], url: string): Rule | undefined {
  return rules.find((r) => r.regex.test(url));
}
