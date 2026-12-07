/**
 * 「校验没通过」时怎么把问题说清楚。
 *
 * 过去 coerce 只返回 null，修复提示词只能写一句「结构与约定不符」——
 * 模型不知道自己错在哪，只能原样再猜一遍，往往连错三次。
 * 现在允许 coerce 返回一个带具体问题的失败对象，修复提示词就能指名道姓：
 * 「scenes[2].branches 缺 to 字段」「characters 里没有主角」。
 *
 * 用一个专用标记而不是「有 issues 字段」来判定失败，因为因果校验官自己的产出
 * 就是 `{ issues: [...] }`——靠字段名判断会把它自己的合格输出当成失败。
 */
export interface CoerceFailure {
  __coerceFailed: true
  /** 具体哪里不合格，一条一句 */
  issues: string[]
}

/** 判定一个 coerce 的返回值是不是「失败」。 */
export function isCoerceFailure(value: unknown): value is CoerceFailure {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __coerceFailed?: unknown }).__coerceFailed === true &&
    Array.isArray((value as { issues?: unknown }).issues)
  )
}

/** 构造一个失败结果；空项会被丢掉，全空时给一条兜底说明。 */
export function coerceFail(...issues: (string | false | null | undefined)[]): CoerceFailure {
  const list = issues.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
  return { __coerceFailed: true, issues: list.length ? list : ['输出结构与约定不符'] }
}

/** 一次失败最多带几条问题（太多模型也读不完）。 */
export const MAX_COERCE_ISSUES = 8

/** 把问题清单压成一句人能读的话，给日志和最终报错用。 */
export function describeIssues(issues: string[]): string {
  return issues
    .slice(0, MAX_COERCE_ISSUES)
    .map((x) => (x.length > 120 ? `${x.slice(0, 120)}…` : x))
    .join('；')
}
