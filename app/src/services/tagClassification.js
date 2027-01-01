// ============================================================
// tagClassification.js — 低正确率标签的持久分类规则
// 分类是真实状态：复习标签达到条件后直接归入新题标签，出题时不再另算临时视图。
// ============================================================

export const DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD = 60

// 设置只存一个整数百分比；0 明确表示关闭，不能当作缺省值回落到 60。
export function normalizeLowAccuracyReviewThreshold(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD
  const num = Number(value)
  if (!Number.isFinite(num)) return DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD
  return Math.max(0, Math.min(100, Math.round(num)))
}

// 按真实作对比例判断，不拿界面四舍五入后的百分比比较；恰好等于阈值不算低。
// 没有作答统计的标签不参与划转。
export function isLowAccuracyTag(meta, thresholdValue) {
  const threshold = normalizeLowAccuracyReviewThreshold(thresholdValue)
  if (!(threshold > 0) || !meta) return false
  const totalQ = Number(meta.totalQ)
  const correct = Number(meta.correct)
  return Number.isFinite(totalQ) && totalQ > 0 &&
    Number.isFinite(correct) && correct >= 0 && correct * 100 < threshold * totalQ
}

// 让当前分类直接符合阈值，不产生“复习 → 新题 → 复习”的临时往返：
// - 正确率低于阈值的复习标签从 reviewTags 移入 newTopicTags；
// - 新题标签练习后仍低于阈值，继续留在 newTopicTags；
// - 已不再低于阈值的新题标签回到 reviewTags（错题标签优先，不在此处改动）。
// 只重排分类数组，不改 tagMeta、题目或答案；顺序按原数组稳定保留。
export function reconcileLowAccuracyTagCategories(s, thresholdValue) {
  if (!s || typeof s !== 'object') return s
  const threshold = normalizeLowAccuracyReviewThreshold(thresholdValue)
  const meta = s.tagMeta || {}
  const errors = Array.isArray(s.errorTags) ? s.errorTags : []
  const reviews = Array.isArray(s.reviewTags) ? s.reviewTags : []
  const newTags = Array.isArray(s.newTopicTags) ? s.newTopicTags : []
  const errorSet = new Set(errors)
  const reviewSet = new Set()
  const review = []
  const addReview = (tag) => {
    if (reviewSet.has(tag)) return
    reviewSet.add(tag)
    review.push(tag)
  }

  // 先保留仍达到阈值的复习标签；低于阈值的稍后直接放入新题标签。
  for (const tag of reviews) {
    if (!tag || errorSet.has(tag) || reviewSet.has(tag)) continue
    if (!isLowAccuracyTag(meta[tag], threshold)) addReview(tag)
  }

  const newTopicTags = []
  const newSet = new Set()
  for (const tag of newTags) {
    if (!tag || errorSet.has(tag) || newSet.has(tag)) continue
    const m = meta[tag]
    const totalQ = m ? Number(m.totalQ) : 0
    const practiced = Number.isFinite(totalQ) && totalQ > 0
    if (!practiced || isLowAccuracyTag(m, threshold)) {
      newTopicTags.push(tag)
      newSet.add(tag)
    } else {
      addReview(tag)
    }
  }

  // 达到条件的复习标签真正转列：不在复习数组中保留副本，也不留“移到新题”标记。
  for (const tag of reviews) {
    if (!tag || errorSet.has(tag) || reviewSet.has(tag) || newSet.has(tag)) continue
    if (isLowAccuracyTag(meta[tag], threshold)) {
      newTopicTags.push(tag)
      newSet.add(tag)
    }
  }

  s.reviewTags = review
  s.newTopicTags = newTopicTags
  return s
}

export function reconcileAllChapterTagCategories(state, thresholdValue) {
  const chapters = state && state.chapters && typeof state.chapters === 'object' ? state.chapters : {}
  for (const cid of Object.keys(chapters)) {
    const s = chapters[cid] && chapters[cid].strategy
    if (s) reconcileLowAccuracyTagCategories(s, thresholdValue)
  }
  return state
}
