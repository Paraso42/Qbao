<!--
  FilesTab.vue — 文件管理/文件池（自 legacy users.js renderFilesPage/uploadToFilePool/assignFileToChapter 等）
  上传/删除/分配到章节/取消分配/续期 + 7 天到期倒计时显示。
-->
<template>
  <div class="files-tab">
    <div class="storage-bar">
      <span class="storage-label"><Icon name="coins" :size="14" />存储积分：<b>{{ users.storagePoints }}</b></span>
      <span class="storage-tip">续期消耗 10 积分/7天</span>
      <button v-if="points.expiryWarnVisible" class="btn btn-text btn-small expiry-warn-btn" @click="goPoints"><Icon name="warning" :size="13" /> 距清零 {{ points.daysToExpiry }} 天</button>
    </div>

    <!-- 文件池 -->
    <div class="section">
      <h4><Icon name="folder" :size="16" />文件池</h4>
      <p class="desc">上传资料到文件池，可分配给不同章节使用。默认保存 7 天，账号内未到期文件共享 500MB 额度。</p>
      <div v-if="users.fileUsage" class="quota-box">
        <div class="quota-line">
          <span>文件池空间 <b>{{ sizeOf(users.fileUsage.usedBytes) }}</b> / {{ sizeOf(users.fileUsage.limitBytes) }}</span>
          <span>{{ users.fileUsage.fileCount }} 个文件 · 剩余 {{ sizeOf(users.fileUsage.remainingBytes) }}</span>
        </div>
        <div class="quota-track" role="progressbar" :aria-valuenow="quotaPct()" aria-valuemin="0" aria-valuemax="100">
          <span class="quota-fill" :class="{ full: quotaPct() >= 100 }" :style="{ width: quotaPct() + '%' }"></span>
        </div>
      </div>
      <div class="pool-tools">
        <div class="pool-search">
          <Icon name="search" :size="14" />
          <input v-model="query" class="input" type="search" placeholder="搜索文件名..." aria-label="搜索文件">
        </div>
        <select v-model="filterMode" class="select pool-filter" aria-label="筛选文件">
          <option value="all">全部文件</option>
          <option value="unassigned">未分发</option>
          <option value="assigned">已分发</option>
        </select>
        <span v-if="query || filterMode !== 'all'" class="pool-count">找到 {{ filteredPoolFiles.length }} 个</span>
      </div>
      <div v-if="filteredPoolFiles.length > 0" class="pool-batch">
        <label class="pool-check-all">
          <input
            type="checkbox"
            :checked="allShownSelected"
            :indeterminate="someShownSelected"
            :disabled="renewing"
            @change="toggleAllShown"
          >
          全选可续期
        </label>
        <span class="pool-selected-count">已选 {{ selectedFiles.length }} 个</span>
        <button
          class="btn btn-primary btn-small"
          :disabled="selectedFiles.length === 0 || renewing"
          @click="onExtendSelected"
        >{{ renewing ? '续期中…' : '续期所选（' + selectedFiles.length + '）' }}</button>
        <span v-if="selectedFiles.length" class="pool-cost">共 {{ selectedFiles.length * EXTEND_COST }} 积分</span>
      </div>

      <div
        class="drop-zone"
        :class="{ 'drop-zone-active': dragOver }"
        @dragover.prevent="dragOver = true"
        @dragenter.prevent="dragOver = true"
        @dragleave.prevent="dragOver = false"
        @drop.prevent="onDrop"
      >
        <div class="drop-zone-icon"><Icon name="upload" :size="26" /></div>
        <div class="drop-zone-text">拖拽文件到此处上传</div>
        <div class="drop-zone-hint">支持 PDF / DOCX / PPTX / TXT / MD；旧版 .doc 请先另存为 .docx</div>
      </div>
      <div class="upload-actions">
        <button class="btn btn-primary btn-small" @click="pickFiles"><Icon name="upload" :size="13" /> 上传文件</button>
        <label class="upload-target">
          <span>上传后分发到</span>
          <select v-model="uploadTargetChapterId" class="select" aria-label="上传后分发到章节">
            <option value="">暂不分发</option>
            <option v-for="item in allChapters" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </label>
        <input ref="fileInputRef" type="file" multiple hidden accept=".pdf,.doc,.docx,.pptx,.txt,.md" @change="onUpload">
      </div>

      <div v-if="users.filesLoading" class="loading">加载中...</div>
      <template v-else>
        <div v-if="users.poolFiles.length > 0" class="files-list">
          <div v-for="f in filteredPoolFiles" :key="f.id" class="file-item" :class="{ expired: isExpired(f) }">
            <input
              class="file-check"
              type="checkbox"
              :checked="selectedIds.includes(String(f.id))"
              :disabled="isExpired(f) || renewing"
              :aria-label="'选择 ' + f.originalName"
              @change="toggleFile(f)"
            >
            <span class="file-icon"><Icon :name="iconOf(f)" :size="17" /></span>
            <div class="file-info">
              <div class="file-name" :title="f.originalName">{{ f.originalName }}</div>
              <div class="file-meta">
                {{ sizeOf(f.fileSize) }} ·
                <span class="file-expiry" :class="{ 'expired-text': isExpired(f) }">{{ expiryText(f) }}</span>
                <span v-if="isLegacyDoc(f)"> · 旧版 Word，暂不能用于 AI 出题</span>
              </div>
              <div class="file-chapters">
                <span v-if="chapterCount(f) === 0" class="chapter-chip chapter-chip-none">未分发</span>
                <template v-else>
                  <span v-for="cid in chapterIdsForDisplay(f)" :key="cid" class="chapter-chip">{{ chapterName(cid) }}</span>
                  <span v-if="chapterCount(f) > 3" class="chapter-chip chapter-chip-more">+{{ chapterCount(f) - 3 }}</span>
                </template>
              </div>
            </div>
            <div class="file-actions">
              <button class="btn btn-secondary btn-small" @click="openAssign(f)">管理分发</button>
              <button
                class="btn btn-warning btn-small"
                :disabled="canExtend(f) === false || renewing"
                :title="extendTitle(f)"
                @click="onExtend(f)"
              >续期</button>
              <button class="btn btn-danger btn-small" @click="onDelete(f)">删除</button>
            </div>
          </div>
          <p v-if="filteredPoolFiles.length === 0" class="empty">没有符合筛选条件的文件</p>
        </div>
        <p v-else class="empty">文件池为空，上传文件开始使用</p>
      </template>
    </div>

    <!-- 当前章节资料 -->
    <div class="section">
      <h4><Icon name="books" :size="16" />当前章节资料</h4>
      <p v-if="users.currentChapter" class="desc">章节：{{ users.currentChapter.name }}</p>
      <div v-if="users.filesLoading" class="loading">加载中...</div>
      <template v-else>
        <div v-if="users.chapterFiles.length > 0" class="files-list">
          <div v-for="f in users.chapterFiles" :key="f.id" class="file-item">
            <span class="file-icon"><Icon :name="iconOf(f)" :size="17" /></span>
            <div class="file-info">
              <div class="file-name" :title="f.originalName">{{ f.originalName }}</div>
              <div class="file-meta">{{ sizeOf(f.fileSize) }} · {{ dateOf(f.createdAt) }}</div>
            </div>
            <div class="file-actions">
              <button class="btn btn-danger btn-small" @click="onUnassign(f)">取消分发</button>
            </div>
          </div>
        </div>
        <p v-else class="empty">暂无章节资料，从文件池分发或上传</p>
      </template>
    </div>

    <Modal :open="assignOpen" @close="closeAssign">
      <div class="assign-dialog">
        <h3>管理分发</h3>
        <p class="assign-file-name" :title="activeAssignFile && activeAssignFile.originalName">{{ activeAssignFile && activeAssignFile.originalName }}</p>
        <p class="desc">勾选要关联的章节。取消勾选只会解除章节关联，<b>不会删除文件</b>；文件仍留在文件池，可随时重新分发。</p>
        <div class="assign-tools">
          <div class="pool-search">
            <Icon name="search" :size="14" />
            <input v-model="chapterQuery" class="input" type="search" placeholder="搜索章节..." aria-label="搜索章节">
          </div>
          <span class="assign-selected">已选 {{ assignChapterIds.length }} 个章节</span>
        </div>
        <div class="assign-list">
          <label v-for="item in filteredAssignChapters" :key="item.id" class="assign-item">
            <input type="checkbox" :value="item.id" v-model="assignChapterIds">
            <span class="assign-item-name">{{ item.name }}</span>
            <span class="assign-item-subject">{{ item.subject }}</span>
          </label>
          <p v-if="filteredAssignChapters.length === 0" class="empty">没有匹配的章节</p>
        </div>
        <div class="dialog-actions">
          <button class="btn btn-secondary btn-small" :disabled="assigning" @click="closeAssign">取消</button>
          <button class="btn btn-primary btn-small" :disabled="assigning" @click="saveAssign">{{ assigning ? '保存中…' : '保存分发' }}</button>
        </div>
      </div>
    </Modal>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useUsersStore } from '../../../stores/users'
import { useDataStore } from '../../../stores/data'
import { useUiStore } from '../../../stores/ui'
import Icon from '../../ui/Icon.vue'
import Modal from '../../ui/Modal.vue'
import { usePointsStore } from '../../../stores/points'
import { formatFileSize } from '../../../services/utils'
import { formatDuration, fileIconFor } from '../../../services/filesApi'

const users = useUsersStore()
const data = useDataStore()
const ui = useUiStore()
const points = usePointsStore()

const fileInputRef = ref(null)
const dragOver = ref(false)
const now = ref(Date.now())
const query = ref('')
const filterMode = ref('all')
const uploadTargetChapterId = ref((users.currentChapter && users.currentChapter.id) || '')
const assignOpen = ref(false)
const activeAssignFile = ref(null)
const assignChapterIds = ref([])
const chapterQuery = ref('')
const assigning = ref(false)
let timer = null

const allChapters = computed(() => {
  const out = []
  const seen = new Set()
  const subjects = data.state.subjects || {}
  const chapters = data.state.chapters || {}
  Object.keys(subjects).forEach((sid) => {
    const subject = subjects[sid]
    ;(subject.chapterIds || []).forEach((cid) => {
      const ch = chapters[cid]
      if (!ch || seen.has(cid)) return
      seen.add(cid)
      out.push({ id: cid, name: ch.name || '未命名章节', subject: subject.name || '', label: (subject.name ? subject.name + ' / ' : '') + (ch.name || '未命名章节') })
    })
  })
  Object.keys(chapters).forEach((cid) => {
    if (seen.has(cid)) return
    const ch = chapters[cid]
    out.push({ id: cid, name: ch.name || '未命名章节', subject: '', label: ch.name || '未命名章节' })
  })
  return out
})

const filteredAssignChapters = computed(() => {
  const q = chapterQuery.value.trim().toLowerCase()
  return allChapters.value.filter((item) => !q ||
    item.name.toLowerCase().includes(q) ||
    String(item.subject || '').toLowerCase().includes(q))
})

const filteredPoolFiles = computed(() => {
  const q = query.value.trim().toLowerCase()
  return (users.poolFiles || []).filter((f) => {
    if (isExpired(f)) return false
    if (q && !String(f.originalName || '').toLowerCase().includes(q)) return false
    const count = chapterCount(f)
    if (filterMode.value === 'unassigned' && count > 0) return false
    if (filterMode.value === 'assigned' && count === 0) return false
    return true
  })
})

const selectedIds = ref([])
const selectedFiles = computed(() => {
  const wanted = new Set(selectedIds.value.map(String))
  return (users.poolFiles || []).filter((f) => wanted.has(String(f.id)) && !isExpired(f))
})
const allShownSelected = computed(() => filteredPoolFiles.value.length > 0 &&
  filteredPoolFiles.value.every((f) => selectedIds.value.includes(String(f.id))))
const someShownSelected = computed(() => !allShownSelected.value &&
  filteredPoolFiles.value.some((f) => selectedIds.value.includes(String(f.id))))

function toggleFile(f) {
  const id = String(f.id)
  const idx = selectedIds.value.indexOf(id)
  if (idx >= 0) selectedIds.value.splice(idx, 1)
  else selectedIds.value.push(id)
}
function toggleAllShown() {
  const ids = filteredPoolFiles.value.map((f) => String(f.id))
  if (allShownSelected.value) {
    selectedIds.value = selectedIds.value.filter((id) => !ids.includes(id))
  } else {
    selectedIds.value = Array.from(new Set(selectedIds.value.concat(ids)))
  }
}

watch(() => users.currentChapter && users.currentChapter.id, (id) => {
  if (id) uploadTargetChapterId.value = id
}, { immediate: true })

function pickFiles() { if (fileInputRef.value) fileInputRef.value.click() }

function targetChapterId() {
  return uploadTargetChapterId.value || null
}

function onUpload(e) {
  // FileList 是实时视图，清空 input 会把它一起清空；必须先快照再 reset（R2-4）。
  const files = e.target.files ? Array.from(e.target.files) : []
  e.target.value = ''
  if (files.length === 0) return
  users.uploadFiles(files, { chapterId: targetChapterId() })
}

function onDrop(e) {
  dragOver.value = false
  const files = e.dataTransfer.files
  if (!files || files.length === 0) return
  users.uploadFiles(Array.from(files), { chapterId: targetChapterId() })
}

function iconOf(f) { return fileIconFor(f.mimeType) }
function sizeOf(bytes) { return formatFileSize(bytes) }
function dateOf(ts) { try { return new Date(ts).toLocaleDateString('zh-CN') } catch (e) { return '' } }
function chapterCount(f) { return Array.isArray(f.chapterIds) ? f.chapterIds.length : 0 }
function chapterIdsForDisplay(f) { return (f.chapterIds || []).slice(0, 3) }
function chapterName(cid) {
  const ch = data.state.chapters && data.state.chapters[cid]
  return ch ? (ch.name || '未命名章节') : '已删除章节'
}
function isLegacyDoc(f) {
  return /\.doc$/i.test(f.originalName || '')
}

function openAssign(f) {
  activeAssignFile.value = f
  assignChapterIds.value = (f.chapterIds || []).slice()
  chapterQuery.value = ''
  assignOpen.value = true
}
function closeAssign() {
  if (assigning.value) return
  assignOpen.value = false
  activeAssignFile.value = null
}
async function saveAssign() {
  const f = activeAssignFile.value
  if (!f || assigning.value) return
  const before = new Set((f.chapterIds || []).map(String))
  const after = new Set(assignChapterIds.value.map(String))
  const toAdd = Array.from(after).filter((id) => !before.has(id))
  const toRemove = Array.from(before).filter((id) => !after.has(id))
  if (toAdd.length === 0 && toRemove.length === 0) { closeAssign(); return }
  assigning.value = true
  let changed = 0
  try {
    for (const cid of toRemove) {
      if (await users.unassignFileFromChapter(f.id, cid)) changed++
    }
    for (const cid of toAdd) {
      if (await users.assignFileToChapter(f.id, cid)) changed++
    }
  } finally {
    assigning.value = false
  }
  if (changed > 0) ui.toast('分发设置已保存', 'ok')
  closeAssign()
}
function quotaPct() {
  const u = users.fileUsage
  if (!u || !u.limitBytes) return 0
  return Math.min(100, Math.round((u.usedBytes / u.limitBytes) * 100))
}

function remainingOf(f) {
  if (!f.poolExpiresAt) return null
  return new Date(f.poolExpiresAt).getTime() - now.value
}
function isExpired(f) {
  const r = remainingOf(f)
  return r !== null && r <= 0
}
function expiryText(f) {
  const r = remainingOf(f)
  if (r === null) return ''
  return isExpired(f) ? '已过期' : formatDuration(r) + ' 后过期'
}

// 续期：余额低于 10 分禁用；点击先确认再扣分续期
const EXTEND_COST = 10
const renewing = ref(false)
function canExtend(f) {
  return points.balance >= EXTEND_COST
}
function extendTitle(f) {
  if (points.balance < EXTEND_COST) return '积分不足（需 10 积分），可在积分页查看获得方式'
  return '续期 7 天（消耗 10 积分）' + (f.pointsExtended ? '（已续期过，可再次续期）' : '')
}
async function onExtend(f) {
  if (points.balance < EXTEND_COST) {
    ui.toast('积分不足，续期需 10 积分，可在「积分」页查看获取方式', 'err')
    goPoints()
    return
  }
  await renewFiles([f])
}

async function onExtendSelected() {
  if (renewing.value) return
  const files = selectedFiles.value.slice()
  if (files.length === 0) return
  await renewFiles(files)
}

function newExtendRequestId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return 'fe_' + crypto.randomUUID()
  return 'fe_' + Date.now() + '_' + Math.random().toString(36).slice(2, 12)
}

async function renewFiles(files) {
  if (!files.length || renewing.value) return
  const cost = files.length * EXTEND_COST
  if (points.balance < cost) {
    ui.toast('积分不足，本次续期需 ' + cost + ' 积分，可在「积分」页查看获取方式', 'err')
    return
  }
  const names = files.length === 1
    ? '「' + files[0].originalName + '」'
    : '选中的 ' + files.length + ' 个文件'
  const ok = await ui.openConfirm(
    files.length === 1 ? '续期文件' : '批量续期',
    '将为' + names + '各延长 7 天保存，共消耗 ' + cost + ' 积分，当前余额 ' + points.balance + '。确认续期？',
    '确认续期'
  )
  if (!ok) return
  renewing.value = true
  try {
    const res = await points.extendFiles(files.map((f) => f.id), newExtendRequestId())
    if (res) {
      users.applyExtendedFiles(res.files)
      selectedIds.value = []
      now.value = Date.now()
      ui.toast(files.length === 1 ? '续期成功，已扣除 10 积分' : '已续期 ' + files.length + ' 个文件，扣除 ' + cost + ' 积分', 'ok')
    }
  } finally {
    renewing.value = false
  }
}
function goPoints() {
  users.setTab('points')
}

async function onDelete(f) {
  const count = chapterCount(f)
  const impact = count > 0 ? '它仍关联在 ' + count + ' 个章节中，删除后会同时解除这些关联。' : ''
  const ok = await ui.openConfirm('删除文件', '确定要删除「' + f.originalName + '」吗？' + impact + '此操作不可恢复。', '删除', { danger: true })
  if (!ok) return
  users.deleteFile(f.id)
}

async function onUnassign(f) {
  const ch = users.currentChapter
  if (!ch) { ui.toast('请先选择章节', 'info'); return }
  const otherCount = Math.max(0, chapterCount(f) - 1)
  const ok = await ui.openConfirm(
    '取消分发',
    '确定从「' + ch.name + '」取消分发「' + f.originalName + '」吗？' +
      (otherCount > 0
        ? '它还会保留在另外 ' + otherCount + ' 个章节中。'
        : '它没有其他章节关联。') +
      '这只解除章节关联，文件仍保留在文件池，不会被删除，之后可再次分发。',
    '取消分发'
  )
  if (!ok) return
  users.unassignFileFromChapter(f.id, ch.id)
}

onMounted(() => {
  users.loadFiles()
  timer = setInterval(() => { now.value = Date.now() }, 60000)
})
onUnmounted(() => { if (timer) clearInterval(timer) })
</script>

<style scoped>
.files-tab { display: flex; flex-direction: column; gap: var(--space-md); }
.storage-bar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); }
.storage-label { font-size: var(--fs-sm); color: var(--text-secondary); }
.storage-label b { color: var(--color-primary); }
.storage-tip { font-size: var(--fs-xs); color: var(--text-muted); }
.section {
  background: var(--surface-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: var(--space-lg);
}
.section h4 {
  margin: 0 0 var(--space-sm);
  font-size: var(--fs-base);
  font-weight: 600;
  color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: var(--space-sm);
}
.desc { font-size: var(--fs-xs); color: var(--text-secondary); margin: 0 0 var(--space-sm); }
.quota-box { margin-bottom: var(--space-sm); }
.quota-line { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; font-size: var(--fs-xs); color: var(--text-muted); }
.quota-line b { color: var(--text-primary); }
.quota-track { height: 6px; margin-top: 6px; border-radius: var(--radius-full); background: var(--surface-hover); overflow: hidden; }
.quota-fill { display: block; height: 100%; border-radius: inherit; background: var(--color-primary); transition: width var(--transition-normal); }
.quota-fill.full { background: var(--color-danger); }
.drop-zone {
  border: 1px dashed var(--border-default);
  border-radius: var(--radius-md);
  padding: var(--space-xl);
  text-align: center;
  transition: border-color var(--transition-fast), background var(--transition-fast);
}
.drop-zone:hover, .drop-zone-active { border-color: var(--color-primary); background: var(--color-primary-light); }
.drop-zone-icon { font-size: 28px; margin-bottom: var(--space-xs); }
.drop-zone-text { font-size: var(--fs-sm); color: var(--text-primary); }
.drop-zone-hint { font-size: var(--fs-xs); color: var(--text-muted); margin-top: 2px; }
.pool-tools { display: flex; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); flex-wrap: wrap; }
.pool-search { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 180px; color: var(--text-muted); }
.pool-search .input { width: 100%; height: 34px; }
.pool-filter { width: 110px; height: 34px; flex-shrink: 0; }
.pool-count { font-size: var(--fs-xs); color: var(--text-muted); flex-shrink: 0; }
.pool-batch { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; margin-bottom: var(--space-sm); padding: var(--space-xs) var(--space-sm); background: var(--surface-hover); border-radius: var(--radius-sm); }
.pool-check-all { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--text-secondary); cursor: pointer; }
.pool-selected-count, .pool-cost { font-size: var(--fs-xs); color: var(--text-muted); }
.pool-cost { color: var(--color-primary); }
.upload-actions { margin: var(--space-sm) 0 var(--space-md); display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
.upload-target { display: inline-flex; align-items: center; gap: 6px; color: var(--text-secondary); font-size: var(--fs-xs); }
.upload-target .select { height: 32px; max-width: 200px; font-size: var(--fs-xs); }
.loading { text-align: center; color: var(--text-muted); padding: var(--space-lg); font-size: var(--fs-sm); }
.empty { font-size: var(--fs-sm); color: var(--text-muted); text-align: center; padding: var(--space-lg); }

.files-list { display: flex; flex-direction: column; gap: var(--space-sm); max-height: 340px; overflow-y: auto; padding-right: 4px; }
.file-item {
  display: flex;
  align-items: center;
  gap: var(--space-md);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  transition: border-color var(--transition-fast);
}
.file-item:hover { border-color: var(--color-primary); }
.file-item.expired { opacity: 0.55; }
.file-icon { font-size: var(--fs-lg); flex-shrink: 0; }
.file-check { width: 16px; height: 16px; flex-shrink: 0; accent-color: var(--color-primary); }
.file-info { flex: 1; min-width: 0; }
.file-name { font-size: var(--fs-base); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-meta { font-size: var(--fs-xs); color: var(--text-muted); }
.file-expiry.expired-text { color: var(--color-danger); }
.file-chapters { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.chapter-chip { font-size: 10px; line-height: 18px; padding: 0 7px; border-radius: var(--radius-full); background: var(--color-primary-light); color: var(--color-primary); white-space: nowrap; }
.chapter-chip-none { background: var(--surface-hover); color: var(--text-muted); }
.chapter-chip-more { background: var(--surface-hover); color: var(--text-muted); }
.file-actions { display: flex; gap: var(--space-xs); flex-shrink: 0; }
.dim { opacity: 0.5; }
.expiry-warn-btn { color: var(--color-danger); display: inline-flex; align-items: center; gap: 4px; }
.assign-dialog h3 { margin: 0 0 4px; padding-right: 28px; }
.assign-file-name { margin: 0 0 var(--space-sm); font-size: var(--fs-sm); color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.assign-tools { display: flex; align-items: center; gap: var(--space-sm); margin: var(--space-md) 0 var(--space-sm); }
.assign-selected { font-size: var(--fs-xs); color: var(--text-muted); white-space: nowrap; }
.assign-list { max-height: 300px; overflow-y: auto; border: 1px solid var(--border-light); border-radius: var(--radius-md); padding: 4px; }
.assign-item { display: flex; align-items: center; gap: var(--space-sm); padding: 8px 10px; border-radius: var(--radius-sm); cursor: pointer; }
.assign-item:hover { background: var(--surface-hover); }
.assign-item-name { flex: 1; min-width: 0; font-size: var(--fs-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.assign-item-subject { font-size: 11px; color: var(--text-muted); flex-shrink: 0; }
@media (max-width: 640px) {
  .storage-bar { flex-wrap: wrap; }
  .pool-tools { align-items: stretch; }
  .pool-search { flex-basis: 100%; }
  .file-item { flex-wrap: wrap; gap: var(--space-sm); }
  .file-info { flex-basis: calc(100% - 32px); }
  .file-actions { width: 100%; flex-wrap: wrap; }
  .file-actions .btn { flex: 1; }
  .upload-target { flex: 1 1 100%; }
  .upload-target .select { flex: 1; max-width: none; }
}
</style>
