<!-- 好友题包导入：选择自己的任意章节，新建/复用一轮 -->
<template>
  <Modal :open="st.open" @close="sharedQuiz.closeImport">
    <h3 class="imp-title">导入到我的章节</h3>
    <div class="imp-pack">
      <div class="imp-pack-name">《{{ st.title }}》</div>
      <div class="imp-pack-meta">{{ st.questions.length }} 题{{ completed ? ' · 已完成的答题结果会一并导入' : '' }}</div>
    </div>
    <div class="imp-list">
      <div v-for="subj in subjectList" :key="subj.id" class="imp-subject">
        <div class="imp-subject-name">{{ subj.name }}</div>
        <button
          v-for="ch in subj.chapters"
          :key="ch.id"
          type="button"
          class="imp-chapter"
          @click="importTo(ch)"
        >
          <span class="imp-ch-name">{{ ch.name }}</span>
          <span v-if="ch.current" class="imp-current">当前</span>
          <span class="imp-arrow">导入</span>
        </button>
        <div v-if="subj.chapters.length === 0" class="imp-empty">这个科目还没有章节</div>
      </div>
      <div v-if="subjectList.length === 0" class="imp-empty">还没有可导入的章节，请先在主页创建科目和章节</div>
    </div>
    <div class="imp-actions">
      <button class="btn btn-secondary btn-small" @click="sharedQuiz.closeImport">取消</button>
    </div>
  </Modal>
</template>

<script setup>
import { computed } from 'vue'
import Modal from '../../ui/Modal.vue'
import { useSharedQuizStore } from '../../../stores/sharedQuiz'
import { useDataStore } from '../../../stores/data'

const sharedQuiz = useSharedQuizStore()
const data = useDataStore()

const st = computed(() => sharedQuiz.importState)
const completed = computed(() => !!(st.value.attempt && st.value.attempt.status === 'completed'))
const subjectList = computed(() => {
  const subjects = data.state.subjects || {}
  const chapters = data.state.chapters || {}
  const order = Array.isArray(data.state.subjectOrder) && data.state.subjectOrder.length
    ? data.state.subjectOrder
    : Object.keys(subjects)
  return order.map((sid) => {
    const subj = subjects[sid]
    if (!subj) return null
    const ids = Array.isArray(subj.chapterIds) ? subj.chapterIds : []
    return {
      id: sid,
      name: subj.name || '未命名科目',
      chapters: ids.map((cid) => {
        const ch = chapters[cid]
        if (!ch) return null
        return { id: cid, name: ch.name || '未命名章节', current: data.state.currentChapterId === cid }
      }).filter(Boolean)
    }
  }).filter(Boolean)
})

function importTo(ch) {
  sharedQuiz.importToChapter(ch.id)
}
</script>

<style scoped>
.imp-title { margin-bottom: var(--space-md); }
.imp-pack { margin-bottom: var(--space-md); padding: var(--space-sm) var(--space-md); border-radius: var(--radius-md); background: var(--surface-hover); }
.imp-pack-name { font-size: var(--fs-sm); font-weight: 600; line-height: 1.5; word-break: break-word; }
.imp-pack-meta { margin-top: 3px; font-size: var(--fs-xs); color: var(--text-muted); line-height: 1.5; }
.imp-list { max-height: 52vh; overflow-y: auto; }
.imp-subject { margin-bottom: var(--space-md); }
.imp-subject-name { padding: 4px 2px 6px; font-size: var(--fs-xs); color: var(--text-muted); }
.imp-chapter {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 10px 12px; margin-bottom: 4px; border: 1px solid var(--border-light);
  border-radius: var(--radius-md); background: var(--surface-card); color: var(--text-primary);
  font-family: inherit; font-size: var(--fs-sm); text-align: left; cursor: pointer;
  transition: border-color .15s ease, background .15s ease;
}
.imp-chapter:hover { border-color: var(--color-primary); background: var(--color-primary-light); }
.imp-ch-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.imp-current { flex-shrink: 0; padding: 1px 6px; border-radius: 99px; background: var(--surface-hover); color: var(--text-secondary); font-size: 10px; }
.imp-arrow { flex-shrink: 0; color: var(--color-primary); font-size: var(--fs-xs); }
.imp-empty { padding: var(--space-sm) var(--space-md); color: var(--text-muted); font-size: var(--fs-sm); }
.imp-actions { display: flex; justify-content: flex-end; margin-top: var(--space-md); }
</style>
