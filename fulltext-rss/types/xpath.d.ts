// xpath 公式の型定義は lib.dom を参照し Workers の型と衝突するため、使用する API のみを宣言する
declare const xpath: {
  parse(expression: string): {
    select(options: { node: unknown; isHtml?: boolean }): unknown;
  };
};
export default xpath;
