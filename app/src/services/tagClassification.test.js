import { describe, it, expect } from 'vitest'
import {
  isLowAccuracyTag,
  reconcileLowAccuracyTagCategories,
} from './tagClassification'
import { reclassifyTagsByRound, syncSingleAnswerToTagMeta } from './questions'

describe('低正确率标签的持久分类', () => {
  it('按真实作对比例严格小于阈值，恰好等于、未作答和关闭都不算低', () => {
    expect(isLowAccuracyTag({ totalQ: 5, correct: 2 }, 60)).toBe(true)
    expect(isLowAccuracyTag({ totalQ: 5, correct: 3 }, 60)).toBe(false)
    expect(isLowAccuracyTag({ totalQ: 100, correct: 59 }, 60)).toBe(true)
    expect(isLowAccuracyTag({ totalQ: 100, correct: 60 }, 60)).toBe(false)
    expect(isLowAccuracyTag({ totalQ: 0, correct: 0 }, 60)).toBe(false)
    expect(isLowAccuracyTag({ totalQ: 5, correct: 0 }, 0)).toBe(false)
    expect(isLowAccuracyTag(undefined, 100)).toBe(false)
  })

  it('复习标签直接移入新题且不在复习保留副本，统计与错题分类不变', () => {
    const s = {
      errorTags: ['错题'],
      reviewTags: ['低分', '临界', '未做'],
      newTopicTags: ['全新'],
      tagMeta: {
        错题: { totalQ: 2, correct: 0 }, 低分: { totalQ: 5, correct: 2 },
        临界: { totalQ: 5, correct: 3 }, 未做: { totalQ: 0, correct: 0 },
        全新: { totalQ: 0, correct: 0 },
      },
    }
    const metaBefore = JSON.stringify(s.tagMeta)
    reconcileLowAccuracyTagCategories(s, 60)
    expect(s.reviewTags).toEqual(['临界', '未做'])
    expect(s.newTopicTags).toEqual(['全新', '低分'])
    expect(s.errorTags).toEqual(['错题'])
    expect(JSON.stringify(s.tagMeta)).toBe(metaBefore)
    expect(s).not.toHaveProperty('routedReviewTags')
    expect(s).not.toHaveProperty('tagClassificationNotes')
  })

  it('新题标签本轮全对但累计正确率仍低，直接留在新题，不先归复习再移回来', () => {
    const s = {
      errorTags: [], reviewTags: [], newTopicTags: ['新薄弱'],
      tagMeta: { 新薄弱: { totalQ: 5, correct: 2 } },
      _roundTagStats: { 新薄弱: { total: 1, correct: 1, wrong: 0 } },
    }
    reclassifyTagsByRound(s, 60)
    expect(s.newTopicTags).toEqual(['新薄弱'])
    expect(s.reviewTags).toEqual([])
    expect(s.errorTags).toEqual([])
  })

  it('新题标签达到阈值后进入复习；本轮有错则进入错题并移出新题', () => {
    const crossed = {
      errorTags: [], reviewTags: [], newTopicTags: ['已达标'],
      tagMeta: { 已达标: { totalQ: 8, correct: 6 } },
      _roundTagStats: { 已达标: { total: 4, correct: 4, wrong: 0 } },
    }
    reclassifyTagsByRound(crossed, 60)
    expect(crossed.reviewTags).toEqual(['已达标'])
    expect(crossed.newTopicTags).toEqual([])

    const wrong = {
      errorTags: [], reviewTags: [], newTopicTags: ['答错了'],
      tagMeta: { 答错了: { totalQ: 5, correct: 1 } },
      _roundTagStats: { 答错了: { total: 1, correct: 0, wrong: 1 } },
    }
    reclassifyTagsByRound(wrong, 60)
    expect(wrong.errorTags).toEqual(['答错了'])
    expect(wrong.newTopicTags).toEqual([])
    expect(wrong.reviewTags).toEqual([])
  })

  it('单题作答后用当前设置阈值归类：低分复习离开复习列，低分新题继续留列', () => {
    const state = {
      settings: { lowAccuracyReviewThreshold: 60 },
      chapters: { c1: { strategy: {
        errorTags: [], reviewTags: ['低分复习'], newTopicTags: [], tagMeta: { 低分复习: { totalQ: 4, correct: 1 } },
        _roundTagStats: { 低分复习: { total: 0, correct: 0, wrong: 0 } },
      } } },
    }
    syncSingleAnswerToTagMeta(state, 'c1', { type: 'single', answer: 0, tag: '低分复习' }, 0)
    const s = state.chapters.c1.strategy
    expect(s.tagMeta.低分复习).toEqual({ totalQ: 5, correct: 2, lastAnswer: expect.any(Number) })
    expect(s.reviewTags).toEqual([])
    expect(s.newTopicTags).toEqual(['低分复习'])

    const fresh = { ...s, reviewTags: [], newTopicTags: ['新薄弱'], tagMeta: { 新薄弱: { totalQ: 4, correct: 1 } }, _roundTagStats: { 新薄弱: { total: 0, correct: 0, wrong: 0 } } }
    state.chapters.c1.strategy = fresh
    syncSingleAnswerToTagMeta(state, 'c1', { type: 'single', answer: 0, tag: '新薄弱' }, 0)
    expect(fresh.tagMeta.新薄弱.totalQ).toBe(5)
    expect(fresh.tagMeta.新薄弱.correct).toBe(2)
    expect(fresh.newTopicTags).toEqual(['新薄弱'])
    expect(fresh.reviewTags).toEqual([])
  })

  it('关闭阈值时已练习的自动归类标签回到复习，尚未练习的新标签保留', () => {
    const s = {
      errorTags: [], reviewTags: ['达标'], newTopicTags: ['未练', '低分已练'],
      tagMeta: { 达标: { totalQ: 5, correct: 3 }, 未练: { totalQ: 0, correct: 0 }, 低分已练: { totalQ: 5, correct: 2 } },
    }
    reconcileLowAccuracyTagCategories(s, 0)
    expect(s.reviewTags).toEqual(['达标', '低分已练'])
    expect(s.newTopicTags).toEqual(['未练'])
  })
})
