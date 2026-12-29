<!-- 侧栏：科目树 + 导航区 + 账号区（操作收进行尾菜单，避免覆盖内容） -->
<template>
  <aside id="sidebar" :class="{ 'mobile-open': ui.sidebarOpen }">
    <div id="sidebar-header">
      <h2>科目</h2>
      <button class="side-add-btn" type="button" @click="addSubject"><Icon name="plus" :size="13" /> 科目</button>
    </div>

    <div id="sidebar-body" @scroll.passive="closeRowMenu">
      <EmptyState v-if="subjects.list.length === 0" icon="book" title="暂无科目" hint="点击「+ 科目」开始" />
      <div v-else class="subject-list">
        <div v-for="s in subjects.list" :key="s.id" class="subject-group" :class="{ collapsed: s.collapsed }">
          <div class="subject-header" :class="{ active: s.id === data.state.currentSubjectId }" @click="toggleExpand(s.id)">
            <span class="subj-arrow" aria-hidden="true">
              <Icon name="chevron-down" :size="13" :class="{ rotated: s.collapsed }" />
            </span>
            <span class="subj-name">{{ s.name }}</span>
            <button class="subj-count tabular-nums" type="button" title="查看科目总览" @click.stop="openDash(s.id)">{{ s.chapterIds.length }}</button>
            <button class="row-menu-btn" :class="{ open: isMenuOpen('subject', s.id) }" type="button"
              aria-label="科目操作" aria-haspopup="menu" :aria-expanded="isMenuOpen('subject', s.id)"
              @click.stop="toggleRowMenu('subject', s.id, $event)" @dblclick.stop>
              <Icon name="more" :size="16" />
            </button>
          </div>

          <div v-if="!s.collapsed" class="chapter-list">
            <div v-for="cid in s.chapterIds" :key="cid">
              <div v-if="data.state.chapters[cid]" class="chapter-item" :class="{ active: cid === data.state.currentChapterId }" @click="selectChapter(cid)" @dblclick="renameChapter(cid)">
                <div class="chapter-info">
                  <span class="chapter-name">{{ data.state.chapters[cid].name }}</span>
                  <span class="chapter-count tabular-nums">{{ chapterAnswered(cid) }}/{{ chapterTotal(cid) }} 题</span>
                  <span class="chapter-bar"><span class="chapter-bar-fill" :style="{ width: chapterPct(cid) + '%' }"></span></span>
                </div>
                <button class="row-menu-btn" :class="{ open: isMenuOpen('chapter', cid) }" type="button"
                  aria-label="章节操作" aria-haspopup="menu" :aria-expanded="isMenuOpen('chapter', cid)"
                  @click.stop="toggleRowMenu('chapter', cid, $event)" @dblclick.stop>
                  <Icon name="more" :size="16" />
                </button>
              </div>
            </div>
            <button class="btn-add-chapter" type="button" @click="addChapter(s.id)"><Icon name="plus" :size="11" /> 新建章节</button>
          </div>
        </div>
      </div>
    </div>

    <div id="sidebar-footer">
      <div class="ai-row" :class="{ 'ai-row-open': data.state.aiEnabled || aiFailed > 0 }" :title="aiRowTitle" @click="onAiRowClick">
        <span class="ai-label"><Icon name="sparkle" :size="14" /> AI 出题</span>
        <span v-if="aiRunning > 0" class="ai-row-badge run" :aria-label="aiRunning + ' 个出题任务进行中'">{{ aiRunning }}</span>
        <span v-if="aiFailed > 0" class="ai-row-badge fail" :aria-label="aiFailed + ' 个出题任务失败'">{{ aiFailed }}</span>
        <span class="ai-row-switch" @click.stop><Toggle :model-value="data.state.aiEnabled" @change="toggleAi" /></span>
      </div>
      <button class="side-link feedback-row" type="button"
        :aria-label="issues.isAdmin ? '客服反馈：处理用户反馈' : '客服反馈'"
        :title="issues.isAdmin ? '查看并处理用户反馈' : '提交与查看我的反馈'"
        aria-haspopup="dialog" :aria-expanded="issues.panelOpen" @click.stop="openFeedback">
        <span class="ai-label"><Icon name="chat" :size="14" /> 客服反馈</span>
        <span v-if="issues.feedbackBadge > 0" class="side-unread-badge" :aria-label="issues.isAdmin ? issues.feedbackBadge + ' 条待处理反馈' : issues.feedbackBadge + ' 条未读反馈'">{{ issues.feedbackBadge > 99 ? '99+' : issues.feedbackBadge }}</span>
      </button>
      <div class="user-row" @click="ui.openUserCenter">
        <span class="user-avatar">
          <img v-if="avatarUrl" :src="avatarUrl" :alt="user.shortName" @error="avatarUrl = ''" />
          <span v-else>{{ user.shortName }}</span>
        </span>
        <span class="user-name">{{ user.user.displayName || user.user.username }}</span>
      </div>
    </div>
  </aside>
  <div class="sidebar-overlay" :class="{ active: ui.sidebarOpen }" @click="ui.toggleSidebar"></div>

  <Teleport to="body">
    <Transition name="row-menu">
      <div v-if="rowMenu" ref="menuRef" class="row-menu" :style="{ top: rowMenu.y + 'px', left: rowMenu.x + 'px' }" role="menu" @click.stop>
        <div class="row-menu-title">{{ rowMenu.name }}</div>
        <template v-if="rowMenu.type === 'subject'">
          <button class="row-menu-item" type="button" role="menuitem" @click="runMenuAction('dash')"><Icon name="chart" :size="14" /> 科目总览</button>
          <button class="row-menu-item" type="button" role="menuitem" :disabled="!rowMenu.canTop" @click="runMenuAction('top')"><Icon name="arrow-up" :size="14" /> 置顶</button>
          <button class="row-menu-item" type="button" role="menuitem" @click="runMenuAction('rename')"><Icon name="edit" :size="14" /> 重命名</button>
          <div class="row-menu-sep"></div>
          <button class="row-menu-item danger" type="button" role="menuitem" @click="runMenuAction('delete')"><Icon name="trash" :size="14" /> 删除科目</button>
        </template>
        <template v-else>
          <button class="row-menu-item" type="button" role="menuitem" :disabled="!rowMenu.canTop" @click="runMenuAction('top')"><Icon name="arrow-up" :size="14" /> 置顶</button>
          <button class="row-menu-item" type="button" role="menuitem" @click="runMenuAction('rename')"><Icon name="edit" :size="14" /> 重命名</button>
          <div class="row-menu-sep"></div>
          <button class="row-menu-item danger" type="button" role="menuitem" @click="runMenuAction('delete')"><Icon name="trash" :size="14" /> 删除章节</button>
        </template>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed, ref, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useUiStore } from '../../stores/ui'
import { useDataStore } from '../../stores/data'
import { useSubjectStore } from '../../stores/subjects'
import { useUserStore } from '../../stores/user'
import { useQuizStore } from '../../stores/quiz'
import { useAiStore } from '../../stores/ai'
import { useIssuesStore } from '../../stores/issues'
import Icon from '../ui/Icon.vue'
import EmptyState from '../ui/EmptyState.vue'
import Toggle from '../ui/Toggle.vue'
import { resolveMediaUrl } from '../../services/utils'
import { chapterQuestionTotal } from '../../services/chapterStats'

const ui = useUiStore()
const data = useDataStore()
const subjects = useSubjectStore()
const user = useUserStore()
const quiz = useQuizStore()
const ai = useAiStore()
const issues = useIssuesStore()

const avatarUrl = ref(resolveMediaUrl((user.user && (user.user.avatarUrl || user.user.avatar)) || ''))
watch(() => (user.user && (user.user.avatarUrl || user.user.avatar)) || '', (v) => { avatarUrl.value = resolveMediaUrl(v) })

const aiRunning = computed(() => {
  const tasks = ai.serverTasks || []
  return tasks.filter((t) => t.status === 'queued' || t.status === 'running').length
})
const aiFailed = computed(() => (ai.unreadFailureIds || []).length)
const aiRowTitle = computed(() => {
  if (!data.state.aiEnabled && aiFailed.value === 0) return ''
  if (aiFailed.value > 0) return aiFailed.value + ' 个出题任务失败，点击查看原因'
  return '点击查看 AI 任务'
})

function chapterTotal(cid) {
  // 题量口径与题库一致：轮次题数之和，旧章节回退题库数组
  return chapterQuestionTotal(data.state.chapters[cid])
}
function chapterAnswered(cid) {
  const ch = data.state.chapters[cid]
  if (!ch) return 0
  let answered = 0
  // 未作答位经 JSON 往返会成为 null，必须与 -1/undefined 同等视为未作答，
  // 否则“本轮未答完”也会显示成全部答完（如 15 题出两轮显示 30/30）
  ;(ch.quizSets || []).forEach((set) => {
    if (set.userAnswers) answered += set.userAnswers.filter((a) => a !== undefined && a !== null && a !== -1).length
  })
  return answered
}
function chapterPct(cid) {
  const total = chapterTotal(cid)
  if (!total) return 0
  return Math.min(100, Math.round(chapterAnswered(cid) / total * 100))
}

async function addSubject() {
  const name = await ui.openPrompt('新建科目', '科目 ' + (Object.keys(data.state.subjects).length + 1))
  if (name) subjects.create(name)
}
async function renameSubject(s) {
  const name = await ui.openPrompt('重命名科目', s.name)
  if (name) subjects.rename(s.id, name)
}
async function deleteSubject(s) {
  const ok = await ui.openConfirm('删除科目', '删除科目「' + s.name + '」？其下所有章节、题目与学习记录将一并移除，且无法恢复。', '删除', { danger: true })
  if (ok) subjects.remove(s.id)
}
async function addChapter(subjId) {
  const s = data.state.subjects[subjId]
  if (!s) return
  const name = await ui.openPrompt('新建章节', '章节 ' + (s.chapterIds.length + 1))
  if (name) subjects.createChapter(subjId, name)
}
async function renameChapter(cid) {
  const ch = data.state.chapters[cid]
  if (!ch) return
  const name = await ui.openPrompt('重命名章节', ch.name)
  if (name) subjects.renameChapter(cid, name)
}
async function deleteChapter(cid) {
  const ch = data.state.chapters[cid]
  if (!ch) return
  const ok = await ui.openConfirm('删除章节', '删除章节「' + ch.name + '」？该章节下的题目与学习记录将一并移除，且无法恢复。', '删除', { danger: true })
  if (ok) subjects.deleteChapter(cid)
}

function openDash(id) {
  closeRowMenu()
  subjects.select(id)
  ui.showScreen('subject-dash')
}
function toggleExpand(id) {
  subjects.toggleCollapse(id)
}
function selectChapter(cid) {
  closeRowMenu()
  subjects.switchChapter(cid)
  ui.showScreen('start')
  quiz.restoreQuizFromServer(false)
}

function onAiRowClick() {
  if (!data.state.aiEnabled && aiFailed.value === 0) return
  openAiQueue()
}
function openAiQueue() {
  closeRowMenu()
  ai.openQueueDialog()
}
function toggleAi(v) {
  closeRowMenu()
  data.state.aiEnabled = v
  data.saveState()
  if (!v) {
    ui.toast('AI 出题已关闭', 'info')
    return
  }
  const provider = (data.state.aiConfig && data.state.aiConfig.provider) || 'ecnu'
  if (!ai.hasKeyForProvider(provider)) {
    if (provider === 'ecnu') {
      ui.toast('AI 出题已开启，还差一步：配置学校 API Key', 'info')
      ui.openAiSetup({ reason: 'toggle' })
    } else {
      ui.toast('AI 出题已开启；请先在设置中填写 API Key', 'info', 5000)
      ui.openSettings('aiconfig')
    }
    return
  }
  ui.toast('AI 出题已开启', 'info')
}
function openFeedback() {
  closeRowMenu()
  ui.closeSidebar()
  if (issues.panelOpen) issues.closePanel()
  else issues.openPanel()
}

// 行尾操作菜单：用固定定位弹出，避免在侧栏内被裁切，也不会再覆盖行文字。
const rowMenu = ref(null)
const menuRef = ref(null)

function isMenuOpen(type, id) {
  return !!rowMenu.value && rowMenu.value.type === type && rowMenu.value.id === id
}
function closeRowMenu() {
  rowMenu.value = null
}
async function toggleRowMenu(type, id, event) {
  if (isMenuOpen(type, id)) {
    closeRowMenu()
    return
  }
  const rect = event.currentTarget.getBoundingClientRect()
  if (type === 'subject') {
    const idx = subjects.list.findIndex((s) => s.id === id)
    if (idx < 0) return
    rowMenu.value = {
      type, id, name: subjects.list[idx].name, canTop: idx > 0,
      x: Math.max(8, rect.right - 200), y: Math.round(rect.bottom + 6)
    }
  } else {
    let subjectId = null
    let chapter = null
    let cidx = -1
    for (const s of subjects.list) {
      const i = s.chapterIds.indexOf(id)
      if (i !== -1) {
        subjectId = s.id
        chapter = data.state.chapters[id]
        cidx = i
        break
      }
    }
    if (!chapter) return
    rowMenu.value = {
      type, id, subjectId, name: chapter.name, canTop: cidx > 0,
      x: Math.max(8, rect.right - 200), y: Math.round(rect.bottom + 6)
    }
  }
  await nextTick()
  const el = menuRef.value
  if (el && rowMenu.value) {
    const width = el.offsetWidth
    const height = el.offsetHeight
    let x = rect.right - width
    let y = rect.bottom + 6
    if (y + height > window.innerHeight - 8) y = rect.top - height - 6
    rowMenu.value.x = Math.round(Math.min(Math.max(8, x), window.innerWidth - width - 8))
    rowMenu.value.y = Math.round(Math.max(8, y))
  }
}
function runMenuAction(action) {
  const menu = rowMenu.value
  if (!menu) return
  closeRowMenu()
  if (menu.type === 'subject') {
    const s = data.state.subjects[menu.id]
    if (!s) return
    if (action === 'dash') openDash(menu.id)
    else if (action === 'top') subjects.moveToTop(menu.id)
    else if (action === 'rename') renameSubject(s)
    else if (action === 'delete') deleteSubject(s)
  } else {
    if (action === 'top') subjects.moveChapterToTop(menu.subjectId, menu.id)
    else if (action === 'rename') renameChapter(menu.id)
    else if (action === 'delete') deleteChapter(menu.id)
  }
}

function onDocumentClick(e) {
  if (!rowMenu.value) return
  if (menuRef.value && menuRef.value.contains(e.target)) return
  closeRowMenu()
}
function onKeydown(e) {
  if (e.key === 'Escape') closeRowMenu()
}
function onResize() {
  closeRowMenu()
}
watch(() => ui.sidebarOpen, (open) => {
  if (!open) closeRowMenu()
})
onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  document.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onResize)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick)
  document.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onResize)
})
</script>

<style scoped>
#sidebar {
  width: var(--sidebar-width);
  background: var(--sidebar-bg);
  border-right: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  overflow: hidden;
  font-size: var(--sidebar-font-size, 13px);
}
#sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 14px 12px 16px;
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}
#sidebar-header h2 { font-size: var(--fs-md); font-weight: 650; letter-spacing: -0.01em; }
.side-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  background: var(--color-primary-light);
  color: var(--color-primary);
  font-size: var(--fs-xs);
  font-weight: 600;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.side-add-btn:hover { background: var(--color-primary); color: #fff; }
#sidebar-body {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 8px 16px;
}
.subject-list { display: flex; flex-direction: column; gap: 2px; }
.subject-group { border-radius: var(--radius-lg); }
.subject-group + .subject-group {
  margin-top: 5px;
  padding-top: 8px;
  border-top: 1px solid var(--border-light);
}
.subject-header {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 42px;
  padding: 8px 6px 8px 8px;
  border-radius: var(--radius-md);
  cursor: pointer;
  color: var(--text-secondary);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.subject-header:hover { background: var(--surface-hover); color: var(--text-primary); }
.subject-header.active { background: var(--surface-hover); color: var(--text-primary); }
.subject-header.active .subj-arrow { color: var(--color-primary); }
.subject-header.active .subj-name { font-weight: 600; }
.subj-arrow { display: flex; color: var(--text-muted); transition: transform var(--transition-fast); }
.subj-arrow .icon.rotated { transform: rotate(-90deg); }
.subj-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.subj-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--radius-full);
  background: var(--surface-card);
  color: var(--text-muted);
  font-size: var(--fs-xs);
  line-height: 20px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.subj-count:hover { color: var(--color-primary); background: var(--color-primary-light); }
.row-menu-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: 8px;
  color: var(--text-muted);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.row-menu-btn:hover, .row-menu-btn.open { background: var(--surface-card); color: var(--text-primary); }
.chapter-list {
  margin: 4px 2px 3px 15px;
  padding: 4px 0 2px 9px;
  border-left: 1px solid var(--border-default);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.chapter-item {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 44px;
  padding: 8px 6px 8px 10px;
  border-radius: var(--radius-md);
  cursor: pointer;
  color: var(--text-secondary);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.chapter-item:hover { background: var(--surface-hover); color: var(--text-primary); }
.chapter-item.active {
  background: var(--sidebar-active);
  color: var(--text-primary);
  box-shadow: inset 2px 0 0 var(--color-primary);
}
.chapter-item.active .chapter-name { color: var(--color-primary); font-weight: 600; }
.chapter-info { display: flex; flex-direction: column; min-width: 0; flex: 1; gap: 3px; }
.chapter-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chapter-count { font-size: 11px; color: var(--text-muted); }
.chapter-bar { height: 3px; background: var(--surface-card); border-radius: var(--radius-full); overflow: hidden; }
.chapter-bar-fill { display: block; height: 100%; background: var(--color-primary); opacity: 0.8; border-radius: var(--radius-full); transition: width 0.4s ease; }
.btn-add-chapter {
  width: 100%;
  min-height: 34px;
  margin-top: 2px;
  padding: 8px 10px;
  border: 1px dashed var(--border-default);
  border-radius: var(--radius-md);
  color: var(--text-muted);
  font-size: var(--fs-xs);
  text-align: left;
  display: flex;
  align-items: center;
  gap: 5px;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast);
}
.btn-add-chapter:hover { background: var(--color-primary-light); border-color: var(--color-primary); color: var(--color-primary); }

#sidebar-footer {
  border-top: 1px solid var(--border-light);
  padding: 10px 8px calc(12px + env(safe-area-inset-bottom));
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex-shrink: 0;
}
.ai-row, .side-link {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 9px 10px;
  border-radius: var(--radius-md);
  text-align: left;
  cursor: default;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.ai-row.ai-row-open { cursor: pointer; }
.ai-row.ai-row-open:hover, .side-link:hover { background: var(--surface-hover); }
.ai-label { display: flex; align-items: center; gap: 8px; font-size: var(--fs-sm); color: var(--text-secondary); flex: 1; min-width: 0; }
.side-link { color: var(--text-secondary); cursor: pointer; }
.side-link .ai-label { flex: 1; }
.ai-row-badge, .side-unread-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-full);
  background: var(--color-primary);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  text-align: center;
}
.side-unread-badge { background: var(--color-danger); box-shadow: 0 0 0 2px var(--surface-card); }
.ai-row-badge.fail { background: var(--color-danger); box-shadow: 0 0 0 2px var(--surface-card); }
.ai-row-switch { display: flex; align-items: center; }
.user-row {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  margin-top: 6px;
  padding: 10px 10px 6px;
  border-top: 1px solid var(--border-light);
  border-radius: 0;
  cursor: pointer;
  text-align: left;
}
.user-row:hover { background: var(--surface-hover); border-radius: var(--radius-md); }
.user-row.login-cta { color: var(--color-primary); }
.user-row.login-cta:hover { background: var(--color-primary-light); }
.user-avatar {
  width: 30px; height: 30px;
  border-radius: 50%;
  background: var(--gradient-primary);
  color: #fff;
  display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-sm); font-weight: 600;
  flex-shrink: 0;
  overflow: hidden;
}
.user-avatar img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
.user-avatar.ghost { background: var(--surface-hover); color: var(--text-muted); }
.user-name { font-size: var(--fs-sm); color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
@keyframes pulse { 50% { opacity: 0.4; } }

/* 行尾操作菜单 */
.row-menu {
  position: fixed;
  width: 200px;
  padding: 6px;
  background: var(--surface-raised);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md);
  z-index: 9600;
  transform-origin: top right;
}
.row-menu-title {
  padding: 5px 9px 4px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 8px 9px;
  border-radius: 8px;
  font-size: var(--fs-sm);
  color: var(--text-secondary);
  text-align: left;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.row-menu-item:hover:not(:disabled) { background: var(--surface-hover); color: var(--text-primary); }
.row-menu-item:disabled { opacity: 0.35; cursor: default; }
.row-menu-item.danger { color: var(--color-danger); }
.row-menu-item.danger:hover:not(:disabled) { background: var(--color-danger-light); color: var(--color-danger); }
.row-menu-sep { height: 1px; margin: 5px 4px; background: var(--border-light); }
.row-menu-enter-active, .row-menu-leave-active { transition: opacity 0.12s ease, transform 0.12s ease; }
.row-menu-enter-from, .row-menu-leave-to { opacity: 0; transform: translateY(-4px) scale(0.98); }

.sidebar-overlay { display: none; }
@media (max-width: 900px) {
  #sidebar {
    position: fixed;
    left: 0;
    top: var(--topbar-height);
    width: min(86vw, 320px);
    height: calc(100dvh - var(--topbar-height));
    z-index: var(--z-sidebar);
    transform: translateX(-100%);
    transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
    box-shadow: var(--shadow-lg);
  }
  #sidebar.mobile-open { transform: translateX(0); }
  .sidebar-overlay {
    display: block;
    position: fixed;
    inset: var(--topbar-height) 0 0 0;
    background: rgba(0, 0, 0, 0.3);
    z-index: var(--z-sidebar-overlay);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.3s ease;
  }
  .sidebar-overlay.active { opacity: 1; pointer-events: auto; }
  .row-menu-item { min-height: 40px; }
}
@media (max-width: 480px) {
  #sidebar-header { padding: 14px 12px 10px 14px; }
  #sidebar-body { padding: 8px 6px 14px; }
  .side-add-btn { height: 30px; }
  .subject-header { min-height: 44px; }
  .chapter-item { min-height: 46px; }
  .row-menu-btn { width: 32px; height: 32px; }
  .row-menu-item { min-height: 42px; padding: 10px 9px; }
  .btn-add-chapter { min-height: 40px; }
}
</style>
