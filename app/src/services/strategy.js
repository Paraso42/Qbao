// ============================================================
// strategy.js — 出题策略与标签管理（自 legacy strategy.js 抽取，纯逻辑）
// UI 层（滑杆/数量选择器/标签拖拽）以 Vue 组件绑定到 strategy 对象。
// ============================================================
import { getChStrategy } from './persistence'
import { normalizeMultiSettings } from './questionSettings'

export const TAG_CATS = ['error', 'review', 'new']
export const DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD = 60
export const EXISTING_NEW_TOPIC_MAX_PER_TAG = 2

// 设置只存一个整数百分比；0 明确表示关闭，不能当作缺省值回落到 60。
export function normalizeLowAccuracyReviewThreshold(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD
  const num = Number(value)
  if (!Number.isFinite(num)) return DEFAULT_LOW_ACCURACY_REVIEW_THRESHOLD
  return Math.max(0, Math.min(100, Math.round(num)))
}

// 出题时的临时分类，不改写持久化的标签列表或历史统计。
// 判定用真实作对比例严格小于阈值（不拿四舍五入后的显示值比较）；没作答过的标签不划拨。
export function resolveStrategyTagRouting(s, thresholdValue) {
  const threshold = normalizeLowAccuracyReviewThreshold(thresholdValue)
  const src = s || {}
  const errorTags = Array.from(new Set((src.errorTags || []).map((t) => String(t)))).filter(Boolean)
  const existingNew = Array.from(new Set((src.newTopicTags || []).map((t) => String(t)))).filter(Boolean)
  const alreadyNew = new Set(existingNew)
  const reviewTags = []
  const routedReviewTags = []
  for (const raw of src.reviewTags || []) {
    const tag = String(raw)
    if (!tag || alreadyNew.has(tag) || reviewTags.includes(tag)) continue
    const m = src.tagMeta && src.tagMeta[tag]
    const totalQ = m ? Number(m.totalQ) : 0
    const correct = m ? Number(m.correct) : 0
    const low = threshold > 0 && Number.isFinite(totalQ) && totalQ > 0 &&
      Number.isFinite(correct) && correct >= 0 && correct * 100 < threshold * totalQ
    if (low) {
      routedReviewTags.push(tag)
      alreadyNew.add(tag)
    } else {
      reviewTags.push(tag)
    }
  }
  // 自动划拨的标签也是可供本轮出题的已有新题标签，但仍受每标签/合计名额约束。
  const newTopicTags = existingNew.concat(routedReviewTags)
  return { threshold, errorTags, reviewTags, newTopicTags, routedReviewTags }
}

// 新题里最多用多少道来出“已有新题标签”的题；剩下的必须继续找其他新考点。
// 1 道新题时可给该标签 1 道；2 道及以上最多用一半（向下取整，至少留 1 道探索），
// 且每个已有新题标签至多 2 道。这样既有新题标签不会独占整个新题配额。
export function existingNewTopicSlots(newTarget, existingCount) {
  if (!(Number.isFinite(newTarget) && newTarget > 0) || !(existingCount > 0)) return 0
  const count = Math.floor(existingCount)
  const target = Math.floor(newTarget)
  const budget = target <= 1 ? target : Math.max(1, Math.floor(target / 2))
  return Math.min(count * EXISTING_NEW_TOPIC_MAX_PER_TAG, budget)
}

// 已有标签按历史题量从少到多排给模型的“优先顺序”；不改标签列表或统计。
// 没有记录、无有效题量按 0 题处理；题量相同保持用户原来的顺序，结果稳定。
export function orderTagsByFewestQuestions(tags, tagMeta) {
  const meta = tagMeta && typeof tagMeta === 'object' ? tagMeta : {}
  const countOf = (tag) => {
    const n = Number(meta[tag] && meta[tag].totalQ)
    return Number.isFinite(n) && n > 0 ? n : 0
  }
  return (Array.isArray(tags) ? tags : [])
    .map((tag, index) => ({ tag, index, count: countOf(tag) }))
    .sort((a, b) => a.count - b.count || a.index - b.index)
    .map((item) => item.tag)
}

export function tagArr(s, cat) {
  return cat === 'new' ? (s.newTopicTags || []) : (s[cat + 'Tags'] || [])
}

export function addTagToCategory(state, chId, cat, name) {
  const s = getChStrategy(state, chId)
  if (!s) return
  const tag = String(name || '').trim()
  if (!tag) return
  const allTags = (s.errorTags || []).concat(s.reviewTags || [], s.newTopicTags || [])
  if (allTags.indexOf(tag) >= 0) return
  const arr = tagArr(s, cat)
  arr.push(tag)
  if (cat === 'new') s.newTopicTags = arr
  else s[cat + 'Tags'] = arr
  if (!s.tagMeta[tag]) s.tagMeta[tag] = { totalQ: 0, correct: 0 }
}

export function removeTagFromCategory(state, chId, cat, name) {
  const s = getChStrategy(state, chId)
  if (!s) return
  const arr = tagArr(s, cat)
  const idx = arr.indexOf(name)
  if (idx >= 0) arr.splice(idx, 1)
}

export function moveTagBetweenColumns(state, chId, tagName, fromCat, toCat) {
  const s = getChStrategy(state, chId)
  if (!s) return
  const fromArr = tagArr(s, fromCat)
  const toArr = tagArr(s, toCat)
  const idx = fromArr.indexOf(tagName)
  if (idx >= 0) fromArr.splice(idx, 1)
  if (toArr.indexOf(tagName) < 0) toArr.push(tagName)
}

export function mergeTagInCategory(state, chId, draggedTag, targetTag, cat) {
  const s = getChStrategy(state, chId)
  if (!s) return
  const ch = state.chapters[chId]
  const arr = tagArr(s, cat)
  const idx = arr.indexOf(draggedTag)
  if (idx >= 0) arr.splice(idx, 1)
  if (s.tagMeta[draggedTag] && s.tagMeta[targetTag]) {
    s.tagMeta[targetTag].totalQ += s.tagMeta[draggedTag].totalQ
    s.tagMeta[targetTag].correct += s.tagMeta[draggedTag].correct
  }
  delete s.tagMeta[draggedTag]
  ;(ch.quizSets || []).forEach(function (set) {
    set.questions.forEach(function (q) { if (q.tag === draggedTag) q.tag = targetTag })
  })
}

export function renameTag(state, chId, oldName, newName) {
  const clean = String(newName || '').trim()
  if (!clean || clean === oldName) return false
  const s = getChStrategy(state, chId)
  if (!s) return false
  const ch = state.chapters[chId]
  for (const cat of TAG_CATS) {
    const arr = tagArr(s, cat)
    const idx = arr.indexOf(oldName)
    if (idx >= 0) arr[idx] = clean
  }
  if (s.tagMeta[oldName]) { s.tagMeta[clean] = s.tagMeta[oldName]; delete s.tagMeta[oldName] }
  ;(ch.quizSets || []).forEach(function (set) {
    set.questions.forEach(function (q) { if (q.tag === oldName) q.tag = clean })
  })
  return true
}

// 章节策略占比直接输入：向右增减（语义同 legacy onChapterStrategyPctInput）
export function adjustStrategyPct(s, idx, newVal) {
  const pcts = [s.errPct || 0, s.reviewPct || 0, s.newPct || 0]
  newVal = Math.max(0, Math.min(100, newVal))
  const delta = newVal - pcts[idx]
  if (delta === 0) return pcts

  if (idx === 2) {
    pcts[1] -= delta
    pcts[2] += delta
  } else {
    pcts[idx + 1] -= delta
    pcts[idx] += delta
  }
  for (let i = 0; i < 3; i++) {
    if (pcts[i] < 0) {
      if (i < 2) { pcts[i + 1] += pcts[i]; pcts[i] = 0 }
      else { pcts[i - 1] += pcts[i]; pcts[i] = 0 }
    }
    if (pcts[i] > 100) pcts[i] = 100
  }
  const sum = pcts[0] + pcts[1] + pcts[2]
  if (sum !== 100) {
    pcts[1] = Math.max(0, 100 - pcts[0] - pcts[2])
    if (pcts[0] + pcts[1] + pcts[2] !== 100) {
      pcts[0] = Math.round(pcts[0] / sum * 100)
      pcts[1] = Math.round(pcts[1] / sum * 100)
      pcts[2] = 100 - pcts[0] - pcts[1]
    }
  }
  s.errPct = pcts[0]; s.reviewPct = pcts[1]; s.newPct = pcts[2]
  return pcts
}

// 双滑杆联动（err 滑块 + 累计滑块）语义同 legacy onChapterDualSlider
export function applyDualSlider(s, v1, v2) {
  if (v1 > v2) v2 = v1
  const rPct = v2 - v1
  const nPct = 100 - v2
  s.errPct = v1; s.reviewPct = rPct; s.newPct = nPct
  return { err: v1, review: rPct, newP: nPct }
}

// ===== 出题策略配额换算（生成提示词 / 策略符合度核算共用） =====
// err/review 按百分比取整、new 取余——顺序 clamp 防取整溢出为负数
// （如 5 题、错题50%+复习50% 时 round(2.5)+round(2.5)=6 > 5，旧逻辑会得到 -1 道）。
// 错题/复习标签为空时无从出"对应标签变式题"，该类配额并入新考点（提示词文案同步说明）。
export function computeStrategyTargets(totalQ, errPct, reviewPct, errorTags, reviewTags) {
  const errTarget = Math.max(0, Math.min(totalQ, Math.round(totalQ * (errPct || 0) / 100)))
  const reviewTarget = Math.max(0, Math.min(totalQ - errTarget, Math.round(totalQ * (reviewPct || 0) / 100)))
  let newTarget = totalQ - errTarget - reviewTarget
  const errMerged = errTarget > 0 && !(Array.isArray(errorTags) && errorTags.length > 0)
  const revMerged = reviewTarget > 0 && !(Array.isArray(reviewTags) && reviewTags.length > 0)
  let errOut = errTarget
  let reviewOut = reviewTarget
  if (errMerged) { newTarget += errOut; errOut = 0 }
  if (revMerged) { newTarget += reviewOut; reviewOut = 0 }
  return { error: errOut, review: reviewOut, new: newTarget, errMerged, revMerged }
}

// ===== 出题提示词（语义同 legacy generatePromptText） =====
export function generatePromptText(state, chId) {
  const s = getChStrategy(state, chId)
  if (!s) return ''
  const routed = resolveStrategyTagRouting(s, state.settings && state.settings.lowAccuracyReviewThreshold)
  const single = s.typeCounts.single || 0
  const judge = s.typeCounts.judge || 0
  const multi = s.typeCounts.multi || 0
  const term = s.typeCounts.term || 0
  const short = s.typeCounts.short || 0
  const totalQ = single + judge + multi + term + short
  if (totalQ === 0) return ''
  const errPct = s.errPct || 0
  const reviewPct = s.reviewPct || 0
  const multiSettings = normalizeMultiSettings(state.settings && state.settings.multiChoice)

  const parts = []
  if (single > 0) parts.push(single + ' 道单选题')
  if (judge > 0) parts.push(judge + ' 道判断题')
  if (multi > 0) parts.push(multi + ' 道不定项选择题')
  if (term > 0) parts.push(term + ' 道名词解释题')
  if (short > 0) parts.push(short + ' 道简答题')
  const qStr = parts.join('，')
  // 被自动划拨的低正确率复习标签不再留在复习池；若复习池因此为空，复习配额也按原规则并入新题。
  const allocation = computeStrategyTargets(totalQ, errPct, reviewPct, routed.errorTags, routed.reviewTags)
  const errTarget = allocation.error
  const reviewTarget = allocation.review
  const newTarget = allocation.new

  const errorTags = routed.errorTags
  const reviewTags = routed.reviewTags
  const newTopicTags = routed.newTopicTags
  const routedSet = new Set(routed.routedReviewTags)
  const meta = s.tagMeta || {}

  function tagWithRate(t) {
    const m = meta[t] || { totalQ: 0, correct: 0 }
    const rate = m.totalQ > 0 ? Math.round(m.correct / m.totalQ * 100) : 0
    return t + '(共' + m.totalQ + '题 正确率' + rate + '%)'
  }
  // 错题、复习和已有新题标签都用同一优先顺序：先练历史题量较少的标签。
  const orderedErrorTags = orderTagsByFewestQuestions(errorTags, meta)
  const orderedReviewTags = orderTagsByFewestQuestions(reviewTags, meta)
  const orderedNewTopicTags = orderTagsByFewestQuestions(newTopicTags, meta)
  const errStr = orderedErrorTags.length > 0 ? orderedErrorTags.map(tagWithRate).join('、') : '暂无'
  const revStr = orderedReviewTags.length > 0 ? orderedReviewTags.map(tagWithRate).join('、') : '暂无'
  const newStr = orderedNewTopicTags.length > 0 ? orderedNewTopicTags.map((t) => tagWithRate(t) + (routedSet.has(t) ? '（低正确率自动划入新题）' : '')).join('、') : '暂无'
  const existingSlots = existingNewTopicSlots(newTarget, newTopicTags.length)
  const freshSlots = Math.max(0, newTarget - existingSlots)

  let base = '重要：只输出JSON数组，不要包含任何其他文字、代码块标记或解释。\n'
  base += '请根据提供的学习资料生成题目。\n\n'
  base += '【当前标签分类】\n'
  base += '- 错题标签：' + errStr + '\n'
  base += '- 复习标签：' + revStr + '\n'
  base += '- 新知识点标签：' + newStr + '\n'
  base += '【按题量优先】以上三类已有标签均按“共N题”的历史题量从少到多排列；题量相同保持原顺序，没有题量记录的按0题。请先优先给题量较少的标签出题，不要总集中到题量较多的标签；错题/复习仍须符合对应策略，已有新题仍受下面的名额和上限约束。\n'
  if (routed.threshold > 0 && routed.routedReviewTags.length > 0) {
    base += '注意：正确率严格低于 ' + routed.threshold + '% 的复习标签，本次已自动列入上面的“新知识点标签”供新题使用，不再同时放入复习标签。此划分只影响本轮出题，不改写历史分类；正确率达到阈值后仍按复习标签使用。\n\n'
  } else if (routed.threshold > 0) {
    base += '注意：复习标签中正确率严格低于 ' + routed.threshold + '% 的会在本次自动列入新题标签；当前没有符合条件的复习标签。正确率达到阈值仍属于复习标签。\n\n'
  } else {
    base += '注意：低正确率复习标签自动划入新题的功能已关闭（阈值 0%）。复习标签和错题标签的正确率仅作为出题侧重参考，不是分类依据。\n\n'
  }
  base += '【出题要求】\n'
  base += '1. 题型与数量：' + qStr + '。\n'
  base += '2. 内容来源：必须严格基于提供的资料，不得编造资料中不存在的事实。\n'
  base += '3. 避免重复：同一知识点不得输出与资料示例或此前已出题目雷同的题，请变换问法、场景或数值（变式题）。\n'
  base += '4. 格式要求：只输出纯文本的 JSON 数组。含有数学符号、上下标、分式、根号、积分、求和等内容的题目，必须使用 $...$ 包裹行内公式（如 $E=mc^2$、$x_1$），使用 $$...$$ 包裹独立公式块（如 $$\\sum_{i=1}^{n} x_i$$）。\n'
  const activeTypes = []
  if (single > 0) activeTypes.push('single')
  if (judge > 0) activeTypes.push('judge')
  if (multi > 0) activeTypes.push('multi')
  if (term > 0) activeTypes.push('term')
  if (short > 0) activeTypes.push('short')
  base += '5. JSON 字段结构：所有题目必须包含 id, type("' + activeTypes.join('/') + '"), tag(知识点标签), question, explanation, strategy("error"/"review"/"new")' +
    (single + judge + multi > 0 ? '；客观题另含 options 与 answer' : '') + '。\n'
  if (single > 0) base += '   - 单选题(single)：options 为 4 个选项的数组，answer 为 0-3 的整数索引。\n'
  if (judge > 0) base += '   - 判断题(judge)：options 为 ["正确","错误"]，answer 为 0 或 1。\n'
  if (multi > 0) {
    const minCorrect = multiSettings.allowSingleCorrect ? 1 : 2
    const maxCorrect = multiSettings.allowAllCorrect ? multiSettings.optionCount : multiSettings.optionCount - 1
    const range = minCorrect === maxCorrect ? String(minCorrect) : (minCorrect + '~' + maxCorrect)
    base += '   - 不定项选择题(multi)：options 必须恰好 ' + multiSettings.optionCount + ' 个选项；answer 必须是从 0 开始的升序去重整数下标数组，' +
      '正确项数量为 ' + range + ' 个' +
      (!multiSettings.allowSingleCorrect ? '（不能只有 1 个正确项）' : '') +
      (!multiSettings.allowAllCorrect ? '（不能所有选项都正确）' : '') + '。\n'
    const exampleAnswer = []
    const exampleCount = Math.max(minCorrect, Math.min(maxCorrect, 2))
    for (let i = 0; i < exampleCount; i++) exampleAnswer.push(i)
    const exampleOptions = []
    for (let i = 0; i < multiSettings.optionCount; i++) exampleOptions.push('选项' + (i + 1))
    base += '     示例：' + JSON.stringify({ type: 'multi', question: '根据资料，下列说法正确的有哪些？', options: exampleOptions, answer: exampleAnswer, tag: '示例知识点', strategy: 'new', explanation: '正确项为 ' + exampleAnswer.map((i) => String.fromCharCode(65 + i)).join('、') + '。' }) + '\n'
  }
  if (term > 0) base += '   - 名词解释(term)：不需要 options 和 answer。\n'
  if (short > 0) base += '   - 简答题(short)：不需要 options 和 answer。\n'
  base += '   未列出的题型不要生成。输出顺序：' + activeTypes.map((t) => ({ single: '单选题', judge: '判断题', multi: '不定项选择题', term: '名词解释', short: '简答题' })[t]).join('→') + '。\n'
  if (multi > 0) {
    base += '   不定项选择题的 answer 只能是一个 JSON 数组（如 [0,2]），不要写成 "AC"、单个整数或布尔值。\n'
  }
  base += '6. 出题策略分配（数量已按当前标签实际情况换算，请严格遵循）：\n'
  if (allocation.errMerged) {
    base += '   - 当前没有错题标签 → 错题回顾的配额已并入下方"新考点探索"，无需再出 strategy="error" 的题。\n'
  }
  if (allocation.revMerged) {
    base += '   - 当前没有复习标签 → 滚动复习的配额已并入下方"新考点探索"，无需再出 strategy="review" 的题。\n'
  }
  if (errTarget > 0) {
    base += '   - 错题回顾 (error)：' + errTarget + ' 道 — 从错题标签范围出变式题，tag 使用对应错题标签；优先使用题量较少的标签\n'
  }
  if (reviewTarget > 0) {
    base += '   - 滚动复习 (review)：' + reviewTarget + ' 道 — 从复习标签范围出巩固题，tag 使用对应复习标签；优先使用题量较少的标签\n'
  }
  if (newTarget > 0) {
    base += '   - 新考点探索 (new)：' + newTarget + ' 道 — 从资料中挖掘尚未被以上标签覆盖的全新知识点\n'
  }
  base += '   每道题的 strategy 字段必须恰好是 "error"、"review"、"new" 之一。\n'
  if (newTarget > 0) {
    base += '   【新题配额的使用顺序】本轮新题总数为 ' + newTarget + ' 道，其中分两类，strategy 都必须是 "new"：\n'
    base += '   A. 已有新题标签（含自动划入的低正确率复习标签）：本轮合计最多使用 ' + existingSlots + ' 道，每个标签最多 ' + EXISTING_NEW_TOPIC_MAX_PER_TAG + ' 道。' +
      (newTopicTags.length > 0 ? '请先优先从这些已有新题标签中出题，其中题量较少的标签排在前面、优先考虑，到合计或单标签上限即停止。' : '当前没有已有新题标签，本类为 0 道。') + '\n'
    base += '   B. 其他全新考点：本轮至少 ' + freshSlots + ' 道，必须自行从资料中挖掘尚未被错题标签、复习标签和以上已有新题标签覆盖的知识点，并自由命名新的 tag。' +
      (freshSlots > 0 ? '即使已有新题标签列表非空，也不得把所有新题都写成这些已有标签；它们到上限后，剩余名额必须用于这类其他新考点，不得换个说法重复同名旧考点来凑数。' : '') +
      (freshSlots > 0 && existingSlots > 0 ? '如果 A 类没有用满上限，未用满的名额也必须由 B 类补足，使两类合计达到本轮新题总数。' : '') + '\n'
    base += '   只有 A 类可以使用新知识点标签列表中的已有标签；B 类的 tag 必须是另外的新知识点。两类合计必须按总题量和新题配额分配，不能因为 A 类列表存在就挤掉 B 类。\n'
  }
  base += '7. strategy="error"或"review"的题目，tag 应使用对应的已有标签；只有 strategy="new"的题目才创建新标签。\n'
  return base
}
