import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useSubjectStore } from './subjects'
import { useDataStore } from './data'

function makeLocalStorageStub(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
    removeItem: (k) => { map.delete(k) },
    _map: map,
  }
}

function seedState() {
  return {
    subjects: { s1: { id: 's1', name: '科目', chapterIds: ['c1', 'c2'], collapsed: false } },
    subjectOrder: ['s1'],
    currentSubjectId: 's1',
    currentChapterId: 'c2',
    chapters: {
      c1: { id: 'c1', name: '章一', questions: [], userAnswers: [], quizSets: [] },
      c2: { id: 'c2', name: '章二', questions: [], userAnswers: [], quizSets: [] },
    },
    history: [], lastScreen: 'start', generatedExams: {}, currentExamId: null,
    settings: { darkMode: false }, aiConfig: {},
  }
}

describe('科目/章节删除墓碑', () => {
  let storage

  beforeEach(() => {
    storage = makeLocalStorageStub({})
    globalThis.localStorage = storage
    storage.setItem('qbao_user', JSON.stringify({ id: 'u1', username: 'a' }))
    storage.setItem('quizEngineState_cloud_u1', JSON.stringify(seedState()))
    setActivePinia(createPinia())
  })

  afterEach(() => { delete globalThis.localStorage })

  it('删除章节写入墓碑并移除科目引用；新建章节不会带上旧墓碑', () => {
    useDataStore()
    const subjects = useSubjectStore()
    subjects.deleteChapter('c2')
    expect(subjects.list[0].chapterIds).toEqual(['c1'])
    expect(subjects.list[0].chapterIds).not.toContain('c2')
    expect(useDataStore().state.deletedChapterIds).toEqual(['c2'])
    const newId = subjects.createChapter('s1', '新章')
    expect(useDataStore().state.deletedChapterIds).not.toContain(newId)
    expect(subjects.list[0].chapterIds).toContain(newId)
  })

  it('删除整个科目为所属章节和科目都写墓碑，并保留一个默认科目', () => {
    useDataStore()
    const subjects = useSubjectStore()
    subjects.remove('s1')
    const data = useDataStore()
    expect(data.state.subjects.s1).toBeUndefined()
    expect(data.state.chapters.c1).toBeUndefined()
    expect(data.state.chapters.c2).toBeUndefined()
    expect(data.state.deletedSubjectIds).toContain('s1')
    expect(data.state.deletedChapterIds).toEqual(expect.arrayContaining(['c1', 'c2']))
    expect(Object.keys(data.state.subjects)).toHaveLength(1)
    expect(data.state.currentSubjectId).toBeTruthy()
  })
})
