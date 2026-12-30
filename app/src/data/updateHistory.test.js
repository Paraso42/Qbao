import { describe, expect, it } from 'vitest'
import pkg from '../../package.json'
import { UPDATE_HISTORY, UPDATE_TYPE_LABEL, releaseNotesFor } from './updateHistory'

describe('updateHistory', () => {
  it('包含当前版本，且版本号与 package.json 对齐', () => {
    expect(UPDATE_HISTORY[0].version).toBe(pkg.version)
    expect(UPDATE_HISTORY.some((entry) => entry.version === pkg.version)).toBe(true)
  })

  it('每条记录都有合法版本、日期、类型和可见的更新说明', () => {
    for (const entry of UPDATE_HISTORY) {
      expect(entry.version).toMatch(/^\d+\.\d+\.\d+$/)
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(Object.keys(UPDATE_TYPE_LABEL)).toContain(entry.type)
      expect(entry.title.length).toBeGreaterThan(0)
      expect(entry.sections.length).toBeGreaterThan(0)
      for (const section of entry.sections) {
        expect(section.title.length).toBeGreaterThan(0)
        expect(section.items.length).toBeGreaterThan(0)
      }
    }
  })

  it('当前版本的内容更新说明可直接用于清单', () => {
    const notes = releaseNotesFor(pkg.version)
    expect(notes.title.length).toBeGreaterThan(0)
    expect(notes.changes.length).toBeGreaterThan(0)
  })
})
