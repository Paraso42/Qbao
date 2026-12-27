<!-- AI 出题任务：只有一个服务端任务列表。任务完成由服务端落题库，无需导入。 -->
<template>
  <Modal :open="ai.queueDialogOpen" wide @close="ai.closeQueueDialog">
    <h3 class="tq-title">出题任务</h3>

    <div class="tq-server-head">
      <h4 class="tq-section">进行中</h4>
      <button class="btn btn-ghost btn-small" :disabled="ai.serverTasksLoading" @click="ai.refreshServerTasks">刷新</button>
    </div>
    <div class="tq-list">
      <EmptyState v-if="activeTasks.length === 0" icon="sparkle" title="没有正在出题的任务" hint="在章节页点击「开始出题」，任务会在服务端后台执行" />
      <div v-for="st in activeTasks" :key="st.id" class="task-item">
        <span class="task-dot" :class="'dot-' + st.status"></span>
        <div class="task-main">
          <div class="task-title">{{ chapterName(st) }}</div>
          <div v-if="st.error" class="task-error">{{ st.error }}</div>
          <div v-else class="task-sub">{{ taskText(st) }}</div>
        </div>
        <span class="pill" :class="'pill-' + pillType(st.status)">{{ statusText(st.status) }}</span>
        <button class="btn btn-ghost btn-small" @click="ai.cancelServerTask(st.id)">取消</button>
      </div>
    </div>

    <details v-if="historyTasks.length > 0" class="tq-history">
      <summary>最近完成（{{ historyTasks.length }}）</summary>
      <div class="tq-list">
        <div v-for="st in historyTasks" :key="st.id" class="task-item">
          <span class="task-dot" :class="'dot-' + st.status"></span>
          <div class="task-main">
            <div class="task-title">{{ chapterName(st) }}</div>
            <div v-if="st.error" class="task-error">{{ st.error }}</div>
            <div v-else class="task-sub">{{ taskText(st) }}</div>
          </div>
          <span class="pill" :class="'pill-' + pillType(st.status)">{{ statusText(st.status) }}</span>
          <button v-if="canOpenRound(st)" class="btn btn-secondary btn-small" @click="openRound(st)">进入本轮</button>
        </div>
      </div>
    </details>

    <div class="dialog-actions">
      <button class="btn btn-secondary btn-small" @click="ai.closeQueueDialog">关闭</button>
    </div>
  </Modal>
</template>

<script setup>
import { computed } from 'vue'
import { useAiStore } from '../../../stores/ai'
import { useDataStore } from '../../../stores/data'
import { useQuizStore } from '../../../stores/quiz'
import { useUiStore } from '../../../stores/ui'
import Modal from '../../ui/Modal.vue'
import EmptyState from '../../ui/EmptyState.vue'

const ai = useAiStore()
const data = useDataStore()
const quiz = useQuizStore()
const ui = useUiStore()

const serverTasks = computed(() => ai.serverTasks || [])
const activeTasks = computed(() => serverTasks.value.filter((st) => st.status === 'queued' || st.status === 'running'))
const historyTasks = computed(() => serverTasks.value.filter((st) => !['queued', 'running'].includes(st.status)))

function chapterName(st) {
  const ch = data.state.chapters[st.chapterId]
  return ch ? ch.name : '章节已删除'
}
function taskText(st) {
  const created = st.createdAt ? new Date(st.createdAt).toLocaleString('zh-CN') : ''
  if (st.status === 'queued' || st.status === 'running') return '创建于 ' + created
  if (st.status === 'completed') {
    const count = (st.result && st.result.questionCount) || 0
    const finished = st.finishedAt ? new Date(st.finishedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
    return '生成 ' + count + ' 题 · 完成于 ' + finished
  }
  return '创建于 ' + created
}
function statusText(status) {
  const map = { queued: '排队中', running: '出题中', completed: '已完成', failed: '失败', canceled: '已取消' }
  return map[status] || status
}
function pillType(status) {
  const map = { queued: 'queued', running: 'run', completed: 'ok', failed: 'fail', canceled: 'muted' }
  return map[status] || 'muted'
}
function canOpenRound(st) {
  if (st.status !== 'completed' || !st.resultRoundId) return false
  const ch = data.state.chapters[st.chapterId]
  return !!(ch && Array.isArray(ch.quizSets) && ch.quizSets.some((qs) => qs && qs._rid === st.resultRoundId))
}
function openRound(st) {
  const ch = data.state.chapters[st.chapterId]
  const qs = ch && ch.quizSets.find((s) => s && s._rid === st.resultRoundId)
  if (!qs) { ui.toast('题目尚未同步到本机，请稍候', 'info'); return }
  if (data.state.currentChapterId !== st.chapterId) {
    const subjects = data.state.subjects || {}
    const sid = Object.keys(subjects).find((id) => subjects[id] && Array.isArray(subjects[id].chapterIds) && subjects[id].chapterIds.includes(st.chapterId))
    if (sid) data.state.currentSubjectId = sid
    data.state.currentChapterId = st.chapterId
  }
  data.activateQuizSet(ch, qs)
  data.saveState()
  ai.closeQueueDialog()
  ui.showScreen('start')
  quiz.startSession()
}
</script>

<style scoped>
.tq-title { margin-bottom: var(--space-md); }
.tq-section { margin: 0; color: var(--text-secondary); }
.tq-server-head { display: flex; align-items: center; justify-content: space-between; margin: var(--space-md) 0 var(--space-sm); }
.tq-list { display: flex; flex-direction: column; gap: var(--space-sm); max-height: 320px; overflow-y: auto; padding-right: 4px; }
.tq-history { margin-top: var(--space-lg); }
.tq-history summary { cursor: pointer; color: var(--text-secondary); padding: var(--space-xs) 0; }
.tq-history .tq-list { margin-top: var(--space-sm); }
.task-item {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface-card);
}
.task-item:hover { border-color: var(--color-primary); }
.task-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--status-muted); }
.dot-running { background: var(--status-run); animation: pulse 1.2s infinite; }
.dot-queued { background: var(--status-queued); }
.dot-completed { background: var(--status-ok); }
.dot-failed { background: var(--status-fail); }
.task-main { flex: 1; min-width: 0; }
.task-title { font-size: var(--fs-base); font-weight: 500; }
.task-sub { font-size: var(--fs-xs); color: var(--text-muted); }
.task-error { font-size: var(--fs-xs); color: var(--color-danger); }
@keyframes pulse { 50% { opacity: 0.4; } }
@media (max-width: 768px) {
  .task-item { flex-wrap: wrap; }
  .task-main { flex: 1 1 60%; }
}
</style>
