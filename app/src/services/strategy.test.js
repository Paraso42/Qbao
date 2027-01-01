import { describe, it, expect } from 'vitest'
import {
  adjustStrategyPct, applyDualSlider, computeStrategyTargets, generatePromptText,
  normalizeLowAccuracyReviewThreshold, reconcileLowAccuracyTagCategories, existingNewTopicSlots, orderTagsByFewestQuestions,
} from './strategy'
import { getChStrategy } from './persistence'

describe('strategy pct', () => {
  it('adjustStrategyPct 向右增减且总和恒为100', () => {
    const s = { errPct: 20, reviewPct: 50, newPct: 30 }
    const pcts = adjustStrategyPct(s, 0, 40)
    expect(pcts[0] + pcts[1] + pcts[2]).toBe(100)
    expect(s.errPct).toBe(40)
    expect(s.reviewPct).toBe(30)
  })

  it('applyDualSlider 由累积值计算三段占比', () => {
    const s = {}
    const r = applyDualSlider(s, 30, 80)
    expect(r).toEqual({ err: 30, review: 50, newP: 20 })
    expect(s.newPct).toBe(20)
  })
})

describe('computeStrategyTargets 配额换算 (round4.2)', () => {
  it('常规比例：err/review 取整、new 取余且总数守恒', () => {
    const t = computeStrategyTargets(10, 20, 50, ['t1'], ['t2'])
    expect(t.error + t.review + t.new).toBe(10)
    expect(t.error).toBe(2)
    expect(t.review).toBe(5)
    expect(t.new).toBe(3)
    expect(t.errMerged).toBe(false)
    expect(t.revMerged).toBe(false)
  })

  it('取整溢出不为负：5 题 错题50%+复习50%（无配额给 new）→ 全部落到 err/review 且无负数', () => {
    const t = computeStrategyTargets(5, 50, 50, ['e1'], ['r1'])
    expect(t.error + t.review + t.new).toBe(5)
    expect(t.error).toBe(3)
    expect(t.review).toBe(2)
    expect(t.new).toBe(0)
    expect(t.new).toBeGreaterThanOrEqual(0)
  })

  it('无错题标签：err 配额并入 new（errMerged），总数守恒', () => {
    const t = computeStrategyTargets(10, 30, 30, [], ['r1'])
    expect(t.error).toBe(0)
    expect(t.review).toBe(3)
    expect(t.new).toBe(7)
    expect(t.errMerged).toBe(true)
    expect(t.revMerged).toBe(false)
  })

  it('错题与复习标签均为空：全部并入 new', () => {
    const t = computeStrategyTargets(8, 25, 25, null, undefined)
    expect(t.error).toBe(0)
    expect(t.review).toBe(0)
    expect(t.new).toBe(8)
  })

  it('0 题或全 0 比例：全 0 安全', () => {
    expect(computeStrategyTargets(0, 30, 30, ['e'], ['r']).new).toBe(0)
    const t = computeStrategyTargets(10, 0, 0, ['e'], ['r'])
    expect(t.error).toBe(0); expect(t.review).toBe(0); expect(t.new).toBe(10)
  })
})

describe('generatePromptText 提示词 (round4.2)', () => {
  function stateWith(patch = {}) {
    const state = {
      chapters: {
        c1: { id: 'c1', name: '章', questions: [], quizSets: [], strategy: { typeCounts: { single: 3, judge: 2, term: 0, short: 0 }, errPct: 60, reviewPct: 40, newPct: 0, errorTags: [], reviewTags: [], newTopicTags: [], tagMeta: {} } },
      },
    }
    Object.assign(state.chapters.c1.strategy, patch)
    return state
  }

  it('无任何标签时：配额全并入新考点，提示词不出现负数道数', () => {
    const text = generatePromptText(stateWith(), 'c1')
    expect(text).toContain('新考点探索 (new)：5 道')
    // 不出现负值道数（-1 道等）
    expect(text).not.toMatch(/\(error\)：-\d/)
    expect(text).not.toMatch(/\(review\)：-\d/)
    expect(text).not.toMatch(/\(new\)：-\d/)
    expect(text).toContain('已并入')
    expect(text).toContain('避免重复')
    expect(text).not.toContain('(error)：') // errPct60% 因无标签被并入（不出现 error 行）
  })

  it('不定项题量为 0 时整段提示词摘除；题量 > 0 时按设置生成', () => {
    const zero = generatePromptText(stateWith(), 'c1')
    expect(zero).not.toContain('不定项')
    expect(zero).not.toContain('(multi)')
    expect(zero).not.toContain('[0,2]')

    const state = stateWith({ typeCounts: { single: 0, judge: 0, multi: 3, term: 0, short: 0 } })
    state.settings = { multiChoice: { optionCount: 6, partialCredit: true, allowSingleCorrect: false, allowAllCorrect: false } }
    const text = generatePromptText(state, 'c1')
    expect(text).toContain('3 道不定项选择题')
    expect(text).toContain('options 必须恰好 6 个选项')
    expect(text).toContain('正确项数量为 2~5 个')
    expect(text).not.toContain('单选题(single)')
    expect(text).not.toContain('判断题(judge)')
    expect(text).not.toContain('名词解释(term)')
    expect(text).not.toContain('简答题(short)')
  })

  it('所有题型均为 0 时不生成提示词', () => {
    const state = stateWith({ typeCounts: { single: 0, judge: 0, multi: 0, term: 0, short: 0 } })
    expect(generatePromptText(state, 'c1')).toBe('')
  })

  it('题型声明和输出顺序固定为 选择→不定项→判断→名解→简答，缺少的题型跳过', () => {
    const full = generatePromptText(stateWith({
      typeCounts: { single: 1, multi: 2, judge: 3, term: 4, short: 5 },
      errPct: 0, reviewPct: 0, newPct: 100,
    }), 'c1')
    expect(full).toContain('1 道单选题，2 道不定项选择题，3 道判断题，4 道名词解释题，5 道简答题')
    expect(full).toContain('输出顺序：单选题→不定项选择题→判断题→名词解释→简答题')

    const subset = generatePromptText(stateWith({
      typeCounts: { single: 1, multi: 0, judge: 2, term: 0, short: 3 },
      errPct: 0, reviewPct: 0, newPct: 100,
    }), 'c1')
    expect(subset).toContain('1 道单选题，2 道判断题，3 道简答题')
    expect(subset).toContain('输出顺序：单选题→判断题→简答题')
    expect(subset).not.toContain('不定项')
    expect(subset).not.toContain('名词解释')
  })

  it('有错题/复习标签：按比例分配且提示词含标签清单', () => {
    const state = stateWith({ errorTags: ['牛顿定律'], reviewTags: ['电场'], tagMeta: { '牛顿定律': { totalQ: 4, correct: 1 }, '电场': { totalQ: 2, correct: 2 } } })
    const text = generatePromptText(stateWith({ errorTags: ['牛顿定律'], reviewTags: ['电场'], tagMeta: { '牛顿定律': { totalQ: 4, correct: 1 }, '电场': { totalQ: 2, correct: 2 } } }), 'c1')
    expect(text).toContain('错题回顾 (error)：3 道')
    expect(text).toContain('滚动复习 (review)：2 道')
    expect(text).toContain('错题标签：牛顿定律')
    expect(text).toContain('正确率25%')
    // new 配额为 0 时不出 new 行；任何分配行都不出现负数
    expect(text).not.toMatch(/\(error\)：-\d/)
    expect(text).not.toMatch(/\(review\)：-\d/)
    expect(text).not.toContain('(new)：')
  })
})

describe('低正确率复习标签直接归入新题标签', () => {
  it('默认60%；用真实正确率严格小于，不按四舍五入；恰好60%、更高和未作答都留在复习', () => {
    const s = {
      errorTags: ['错题'], reviewTags: ['低59', '临界60', '高61', '四舍五入59.5', '没做过'],
      newTopicTags: ['原本的新题'], tagMeta: {
        低59: { totalQ: 100, correct: 59 }, 临界60: { totalQ: 5, correct: 3 }, 高61: { totalQ: 100, correct: 61 },
        '四舍五入59.5': { totalQ: 1000, correct: 595 }, 没做过: { totalQ: 0, correct: 0 },
      },
    }
    const metaBefore = JSON.stringify(s.tagMeta)
    reconcileLowAccuracyTagCategories(s, 60)
    expect(s.reviewTags).toEqual(['临界60', '高61', '没做过'])
    expect(s.newTopicTags).toEqual(['原本的新题', '低59', '四舍五入59.5'])
    expect(s.errorTags).toEqual(['错题'])
    expect(JSON.stringify(s.tagMeta)).toBe(metaBefore)
    // 再次执行是同一分类，不产生重复或回流。
    reconcileLowAccuracyTagCategories(s, 60)
    expect(s.reviewTags).toEqual(['临界60', '高61', '没做过'])
    expect(s.newTopicTags).toEqual(['原本的新题', '低59', '四舍五入59.5'])
  })

  it('阈值0关闭；用户设为100时只有全对的复习标签留在复习', () => {
    const s = { errorTags: [], reviewTags: ['零分', '满分'], newTopicTags: [], tagMeta: { 零分: { totalQ: 2, correct: 0 }, 满分: { totalQ: 2, correct: 2 } } }
    reconcileLowAccuracyTagCategories(s, 0)
    expect(s.reviewTags).toEqual(['零分', '满分'])
    expect(s.newTopicTags).toEqual([])
    reconcileLowAccuracyTagCategories(s, 100)
    expect(s.reviewTags).toEqual(['满分'])
    expect(s.newTopicTags).toEqual(['零分'])
  })

  it('阈值规范化保留0；小数四舍五入为整数，非法值和缺省落回60', () => {
    expect(normalizeLowAccuracyReviewThreshold(undefined)).toBe(60)
    expect(normalizeLowAccuracyReviewThreshold('')).toBe(60)
    expect(normalizeLowAccuracyReviewThreshold('abc')).toBe(60)
    expect(normalizeLowAccuracyReviewThreshold(0)).toBe(0)
    expect(normalizeLowAccuracyReviewThreshold('0')).toBe(0)
    expect(normalizeLowAccuracyReviewThreshold(59.6)).toBe(60)
    expect(normalizeLowAccuracyReviewThreshold(-8)).toBe(0)
    expect(normalizeLowAccuracyReviewThreshold(180)).toBe(100)
  })

  function stateWith(patch = {}) {
    return {
      settings: { lowAccuracyReviewThreshold: 60 },
      chapters: { c1: { id: 'c1', name: '章', strategy: {
        typeCounts: { single: 6, judge: 0, multi: 0, term: 0, short: 0 }, errPct: 0, reviewPct: 0, newPct: 100,
        errorTags: [], reviewTags: [], newTopicTags: [], tagMeta: {}, ...patch,
      } } },
    }
  }
  const low = { totalQ: 5, correct: 2 }

  it('6道新题：一个低正确率标签只占2道，其余4道必须探索其他新考点', () => {
    const state = stateWith({ reviewTags: ['低分复习'], tagMeta: { 低分复习: low } })
    reconcileLowAccuracyTagCategories(state.chapters.c1.strategy, state.settings.lowAccuracyReviewThreshold)
    const text = generatePromptText(state, 'c1')
    expect(text).toContain('新考点探索 (new)：6 道')
    expect(text).toContain('已有新题标签：本轮合计最多使用 2 道，每个标签最多 2 道')
    expect(text).toContain('其他全新考点：本轮至少 4 道')
    expect(text).toContain('不得把所有新题都写成这些已有标签')
    expect(text).toContain('如果 A 类没有用满上限，未用满的名额也必须由 B 类补足')
    expect(text).toContain('低分复习(共5题 正确率40%')
    const reviewLine = text.split('\n').find((line) => line.startsWith('- 复习标签：'))
    const newLine = text.split('\n').find((line) => line.startsWith('- 新知识点标签：'))
    expect(reviewLine).not.toContain('低分复习')
    expect(newLine).toContain('低分复习(共5题 正确率40%)')
    expect(text).not.toContain('自动划入')
    expect(text).not.toContain('→新题')
  })

  it('多个已有新题标签合计也最多占一半；剩余至少一半仍必须找其他新考点', () => {
    const state = stateWith({ reviewTags: ['低分复习'], newTopicTags: ['已有甲', '已有乙'], tagMeta: { 低分复习: low } })
    reconcileLowAccuracyTagCategories(state.chapters.c1.strategy, state.settings.lowAccuracyReviewThreshold)
    const text = generatePromptText(state, 'c1')
    expect(text).toContain('本轮合计最多使用 3 道，每个标签最多 2 道')
    expect(text).toContain('其他全新考点：本轮至少 3 道')
    expect(text).toContain('新知识点标签：已有甲')
    expect(text).toContain('低分复习(共5题 正确率40%)')
    expect(text).not.toContain('自动划入')
    expect(text).not.toContain('→新题')
    expect(existingNewTopicSlots(6, 3)).toBe(3)
    expect(existingNewTopicSlots(6, 1)).toBe(2)
    expect(existingNewTopicSlots(2, 9)).toBe(1)
    expect(existingNewTopicSlots(1, 9)).toBe(1)
  })

  it('阈值0不划拨；临界60仍留复习；全部复习被划走时复习配额按原规则并入新题', () => {
    const base = stateWith({ errPct: 20, reviewPct: 50, newPct: 30, typeCounts: { single: 10, judge: 0, multi: 0, term: 0, short: 0 }, errorTags: ['错题'], reviewTags: ['低分复习', '临界复习'], tagMeta: { 低分复习: low, 临界复习: { totalQ: 5, correct: 3 } } })
    const offState = { ...base, settings: { lowAccuracyReviewThreshold: 0 } }
    reconcileLowAccuracyTagCategories(offState.chapters.c1.strategy, 0)
    const off = generatePromptText(offState, 'c1')
    expect(off).toContain('滚动复习 (review)：5 道')
    expect(off).toContain('新考点探索 (new)：3 道')
    expect(off).toContain('低分复习(共5题 正确率40%)')
    expect(off.split('\n').find((line) => line.startsWith('- 复习标签：'))).toContain('低分复习')
    expect(off).not.toContain('自动划入')

    // 错误池保留，复习池只剩恰好60%的临界标签，所以复习配额不合并，仍为5；低分标签进入已有新题池。
    reconcileLowAccuracyTagCategories(base.chapters.c1.strategy, 60)
    const on = generatePromptText(base, 'c1')
    expect(on).toContain('滚动复习 (review)：5 道')
    const reviewLine = on.split('\n').find((line) => line.startsWith('- 复习标签：'))
    expect(reviewLine).toContain('临界复习')
    expect(reviewLine).not.toContain('低分复习')
    expect(on).toContain('新考点探索 (new)：3 道')
    expect(on).toContain('本轮合计最多使用 1 道')
    expect(on).toContain('其他全新考点：本轮至少 2 道')

    const allMoved = stateWith({ errPct: 0, reviewPct: 40, newPct: 60, typeCounts: { single: 5, judge: 0, multi: 0, term: 0, short: 0 }, reviewTags: ['低分复习'], tagMeta: { 低分复习: low } })
    reconcileLowAccuracyTagCategories(allMoved.chapters.c1.strategy, 60)
    const merged = generatePromptText(allMoved, 'c1')
    expect(merged).toContain('当前没有复习标签')
    expect(merged).toContain('新考点探索 (new)：5 道')
    expect(merged).not.toContain('滚动复习 (review)：')
  })
})

describe('出题时优先历史题量较少的标签', () => {
  it('按totalQ从少到多稳定排序，不改输入；缺记录按0，非法值不参与制造优先或落后', () => {
    const tags = ['题多', '无记录', '题少', '同题量甲', '坏数据', '同题量乙', '负数']
    const meta = { 题多: { totalQ: 30 }, 题少: { totalQ: 2 }, 同题量甲: { totalQ: 5 }, 同题量乙: { totalQ: 5 }, 坏数据: { totalQ: 'bad' }, 负数: { totalQ: -3 } }
    const before = JSON.stringify({ tags, meta })
    expect(orderTagsByFewestQuestions(tags, meta)).toEqual(['无记录', '坏数据', '负数', '题少', '同题量甲', '同题量乙', '题多'])
    expect(orderTagsByFewestQuestions([], meta)).toEqual([])
    expect(JSON.stringify({ tags, meta })).toBe(before)
  })

  it('提示词把三类已有标签都按题量排序，并明确要求先出题量较少的标签，仍保留新题名额规则', () => {
    const state = {
      settings: { lowAccuracyReviewThreshold: 60 },
      chapters: { c1: { id: 'c1', strategy: {
        typeCounts: { single: 10, judge: 0, multi: 0, term: 0, short: 0 }, errPct: 50, reviewPct: 20, newPct: 30,
        errorTags: ['错题多', '错题少', '错题中'], reviewTags: ['复习多', '复习少'], newTopicTags: ['新题多', '新题少'],
        tagMeta: { 错题多: { totalQ: 28, correct: 10 }, 错题少: { totalQ: 2, correct: 1 }, 错题中: { totalQ: 9, correct: 5 }, 复习多: { totalQ: 16, correct: 12 }, 复习少: { totalQ: 3, correct: 2 }, 新题多: { totalQ: 6, correct: 2 }, 新题少: { totalQ: 0, correct: 0 } },
      } } },
    }
    const before = JSON.stringify(state)
    const text = generatePromptText(state, 'c1')
    expect(text).toContain('【按题量优先】以上三类已有标签均按“共N题”的历史题量从少到多排列')
    expect(text).toContain('优先使用题量较少的标签')
    const categoryLine = (prefix) => text.split('\n').find((line) => line.startsWith(prefix))
    const errLine = categoryLine('- 错题标签：')
    expect(errLine.indexOf('错题少')).toBeLessThan(errLine.indexOf('错题中'))
    expect(errLine.indexOf('错题中')).toBeLessThan(errLine.indexOf('错题多'))
    const reviewLine = categoryLine('- 复习标签：')
    expect(reviewLine.indexOf('复习少')).toBeLessThan(reviewLine.indexOf('复习多'))
    const newLine = categoryLine('- 新知识点标签：')
    expect(newLine.indexOf('新题少')).toBeLessThan(newLine.indexOf('新题多'))
    expect(text).toContain('其中题量较少的标签排在前面、优先考虑')
    expect(text).toContain('本轮合计最多使用 1 道，每个标签最多 2 道')
    expect(text).toContain('其他全新考点：本轮至少 2 道')
    expect(text).toContain('如果 A 类没有用满上限，未用满的名额也必须由 B 类补足')
    expect(JSON.stringify(state)).toBe(before)
  })
})
