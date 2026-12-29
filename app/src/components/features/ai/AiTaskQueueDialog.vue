<!-- AI 出题任务：只有一个服务端任务列表。任务完成由服务端落题库，无需导入。 -->
<template>
  <Modal :open="ai.queueDialogOpen" wide @close="ai.closeQueueDialog">
    <h3 class="tq-title">出题任务</h3>

    <template v-if="failedTasks.length > 0">
      <div class="tq-server-head">
        <h4 class="tq-section tq-fail-heading"><Icon name="warning" :size="14" /> 失败（{{ failedTasks.length }}）</h4>
      </div>
      <div class="tq-list tq-fail-list">
        <div v-for="st in failedTasks" :key="st.id" class="task-item task-item-failed">
          <span class="task-fail-icon" aria-hidden="true"><Icon name="warning" :size="16" /></span>
          <div class="task-main">
            <div class="task-title">{{ chapterName(st) }}</div>
            <div class="task-error">{{ st.error || '服务端未提供具体原因' }}</div>
          </div>
          <span class="pill pill-fail">失败</span>
          <button class="btn btn-secondary btn-small" :disabled="!chapterExists(st)" @click="openChapter(st)">查看章节</button>
        </div>
      </div>
    </template>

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
      <summary>历史任务（{{ historyTasks.length }}）</summary>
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
import Icon from '../../ui/Icon.vue'

const ai = useAiStore()
const data = useDataStore()
const quiz = useQuizStore()
const ui = useUiStore()

const serverTasks = computed(() => ai.serverTasks || [])
const failedTasks = computed(() => serverTasks.value.filter((st) => st.status === 'failed'))
const activeTasks = computed(() => serverTasks.value.filter((st) => st.status === 'queued' || st.status === 'running'))
const historyTasks = computed(() => serverTasks.value.filter((st) => !['queued', 'running', 'failed'].includes(st.status)))

function chapterName(st) {
  const ch = data.state.chapters[st.chapterId]
  return ch ? ch.name : '章节已删除'
}
function chapterExists(st) {
  return !!(data.state.chapters && data.state.chapters[st.chapterId])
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
function openChapter(st) {
  const ch = data.state.chapters[st.chapterId]
  if (!ch) { ui.toast('章节已删除', 'info'); return }
  if (data.state.currentChapterId !== st.chapterId) {
    const subjects = data.state.subjects || {}
    const sid = Object.keys(subjects).find((id) => subjects[id] && Array.isArray(subjects[id].chapterIds) && subjects[id].chapterIds.includes(st.chapterId))
    if (sid) data.state.currentSubjectId = sid
    data.state.currentChapterId = st.chapterId
    data.saveState()
  }
  ai.closeQueueDialog()
  ui.showScreen('start')
}
</script>

<style scoped>
.tq-title { margin-bottom: var(--space-md); }
.tq-section { margin: 0; color: var(--text-secondary); }
.tq-server-head { display: flex; align-items: center; justify-content: space-between; margin: var(--space-lg) 0 var(--space-sm); }
.tq-title + .tq-server-head { margin-top: var(--space-md); }
.tq-fail-heading { display: inline-flex; align-items: center; gap: 6px; color: var(--color-danger); }
.tq-fail-list .task-error { line-height: 1.45; overflow-wrap: anywhere; }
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
.task-item-failed {
  border-color: rgba(239, 68, 68, 0.3);
  background: var(--color-danger-light);
}
.task-item-failed:hover { border-color: var(--color-danger); }
.task-item-failed .task-title { color: var(--text-primary); }
.task-fail-icon { display: inline-flex; color: var(--color-danger); flex-shrink: 0; }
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
