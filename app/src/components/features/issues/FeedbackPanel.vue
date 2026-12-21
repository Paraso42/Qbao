<!--
  FeedbackPanel.vue — 用户端「我的反馈」列表 + 新建（对应 legacy feedback.js：
  fbRenderUserBubbleCard / fbRenderUserIssueList / fbSubmitIssue / fbShowRenameDialog / fbDoRename）
-->
<template>
  <div class="fb-card-content">
    <div class="fb-list-pane">
      <div class="fb-card-header">
        <span>我的反馈</span>
        <span class="fb-count">{{ store.issues.length }}</span>
      </div>
      <div class="fb-issue-list">
        <div v-if="store.issues.length === 0" class="fb-issue-list-empty">
          暂无反馈记录<br>在提交框里写下第一个问题
        </div>
        <template v-else>
          <!-- 已完成（closed）— 最上方 -->
          <div v-if="groups.closed.length > 0" class="fb-collapse-section">
            <div class="fb-collapse-header" @click="showClosed = !showClosed">
              <span class="fb-collapse-arrow">{{ showClosed ? '▼' : '▶' }}</span>
              <span>已完成 ({{ groups.closed.length }})</span>
            </div>
            <div v-if="showClosed" class="fb-collapse-body">
              <IssueListItem v-for="issue in groups.closed" :key="issue.id" :issue="issue" @open="open(issue)" @rename="onRename(issue)" />
            </div>
          </div>
          <!-- 处理完毕（resolved）— 中间 -->
          <div v-if="groups.resolved.length > 0" class="fb-collapse-section">
            <div class="fb-collapse-header" @click="showResolved = !showResolved">
              <span class="fb-collapse-arrow">{{ showResolved ? '▼' : '▶' }}</span>
              <span>处理完毕 · 待验证 ({{ groups.resolved.length }})</span>
            </div>
            <div v-if="showResolved" class="fb-collapse-body">
              <IssueListItem v-for="issue in groups.resolved" :key="issue.id" :issue="issue" @open="open(issue)" @rename="onRename(issue)" />
            </div>
          </div>
          <!-- 活跃（unread/read）— 最下方 -->
          <IssueListItem v-for="issue in groups.active" :key="issue.id" :issue="issue" @open="open(issue)" @rename="onRename(issue)" />
        </template>
      </div>
    </div>

    <div class="fb-compose-pane">
      <div class="fb-compose-head">
        <h4>提交反馈</h4>
        <p>描述你遇到的问题或建议，处理进度和管理员回复会显示在反馈列表中。</p>
      </div>
      <div class="fb-issue-options">
        <label>
          <span>问题性质</span>
          <select v-model="category" class="select fb-issue-select" aria-label="反馈类别">
            <option v-for="item in categories" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
        </label>
        <label>
          <span>影响程度</span>
          <select v-model="severity" class="select fb-issue-select" aria-label="影响程度">
            <option value="normal">一般</option>
            <option value="blocking">影响使用</option>
          </select>
        </label>
      </div>
      <textarea v-model="draft" class="textarea fb-input-textarea" placeholder="请尽量写清楚：在哪个页面、做了什么、看到了什么、期望是什么..."></textarea>
      <button class="btn btn-primary fb-input-submit" :disabled="!draft.trim() || submitting" @click="onSubmit">
        {{ submitting ? '发送中…' : '提交反馈' }}
      </button>
      <p class="fb-compose-note">提交时会自动附带当前页面与客户端版本，方便定位问题。</p>
    </div>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import { useIssuesStore } from '../../../stores/issues'
import { useUiStore } from '../../../stores/ui'
import { ISSUE_CATEGORIES } from './helpers'
import { buildIssueContext } from '../../../services/appContext'
import IssueListItem from './IssueListItem.vue'

const store = useIssuesStore()
const ui = useUiStore()

const categories = ISSUE_CATEGORIES
const category = ref('other')
const severity = ref('normal')
const submitting = ref(false)
const draft = ref('')
const showClosed = ref(false)
const showResolved = ref(false)

const SCREEN_LABELS = { start: '开始页', history: '答题历史', 'subject-dash': '科目总览' }

const groups = computed(() => store.userGroups)

function open(issue) { store.openDetail(issue.id) }

async function onRename(issue) {
  const title = await ui.openPrompt('修改标题', issue.title)
  if (title == null) return
  if (!title) { ui.toast('标题不能为空', 'err'); return }
  if (title.length > 500) { ui.toast('标题不能超过500字', 'err'); return }
  try {
    await store.rename(issue.id, title)
    ui.toast('标题已更新', 'ok')
  } catch (e) { ui.toast(e.message, 'err') }
}

async function onSubmit() {
  if (!draft.value.trim() || submitting.value) return
  submitting.value = true
  try {
    const page = SCREEN_LABELS[ui.activeScreen] || ui.activeScreen || '应用内'
    await store.submitIssue(draft.value, {
      category: category.value,
      severity: severity.value,
      context: buildIssueContext(page)
    })
    draft.value = ''
    ui.toast('反馈已提交', 'ok')
  } catch (e) { ui.toast(e.message, 'err') }
  finally { submitting.value = false }
}
</script>

<style scoped>
.fb-card-content {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(270px, 0.85fr);
  height: min(560px, calc(86vh - 170px));
  min-height: 360px;
}
.fb-list-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border-light);
}
.fb-card-header {
  flex-shrink: 0;
  padding: 14px 16px 10px;
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-primary);
  border-bottom: 1px solid var(--border-light);
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.fb-count {
  min-width: 22px;
  padding: 0 7px;
  line-height: 20px;
  text-align: center;
  border-radius: var(--radius-full);
  background: var(--surface-hover);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 500;
}
.fb-issue-list { flex: 1; overflow-y: auto; min-height: 0; }
.fb-issue-list-empty {
  padding: var(--space-3xl) var(--space-lg);
  text-align: center;
  font-size: var(--fs-sm);
  color: var(--text-muted);
  line-height: var(--lh-relaxed);
}
.fb-collapse-section { border-top: 1px solid var(--border-light); }
.fb-collapse-section:first-child { border-top: none; }
.fb-collapse-header {
  padding: 10px 14px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  user-select: none;
  transition: background var(--transition-fast);
}
.fb-collapse-header:hover { background: var(--surface-hover); }
.fb-collapse-arrow { font-size: 10px; width: 14px; text-align: center; }
.fb-collapse-body { border-top: 1px solid var(--border-light); }
.fb-compose-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-md);
  min-height: 0;
  padding: 16px;
  background: var(--surface-bg);
  overflow-y: auto;
}
.fb-compose-head h4 { margin: 0 0 4px; font-size: var(--fs-base); }
.fb-compose-head p { margin: 0; font-size: var(--fs-xs); color: var(--text-muted); line-height: 1.55; }
.fb-issue-options { display: flex; gap: var(--space-sm); }
.fb-issue-options label { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--text-muted); }
.fb-issue-select { width: 100%; min-width: 0; font-size: var(--fs-xs); height: 32px; padding: 0 var(--space-sm); }
.fb-input-textarea { flex: 1; min-height: 140px; resize: none; }
.fb-input-submit { align-self: stretch; justify-content: center; min-height: 38px; }
.fb-compose-note { margin: 0; font-size: 10px; color: var(--text-muted); line-height: 1.45; }
@media (max-width: 700px) {
  .fb-card-content {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) auto;
    height: min(74vh, 640px);
  }
  .fb-list-pane { border-right: none; border-bottom: 1px solid var(--border-light); }
  .fb-compose-pane { padding: 12px 14px; }
  .fb-input-textarea { min-height: 74px; flex: none; }
}
</style>
