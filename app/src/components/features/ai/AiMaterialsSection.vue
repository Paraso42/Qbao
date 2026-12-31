<!-- AI 复习资料管理（上传/拖拽/列表/文件池，自 legacy ai-workflow materials 部分迁移） -->
<template>
  <div class="am-section">
    <h4>第四步：复习资料管理</h4>
    <p class="am-hint">文档上传后保存在文件池，默认有效 7 天，到期后立即从出题资料中移除；续期请在用户中心的「文件管理」操作。图片（png/jpg/webp）只保存在本机，不受文件池到期影响。</p>

    <div v-if="visibleMaterials.length > 0" class="am-list">
      <div v-for="m in visibleMaterials" :key="m.id" class="am-file" :class="{ 'am-file-stale': m._needsResave }">
        <span class="am-icon"><Icon :name="extIcon(m.name)" :size="15" /></span>
        <span class="am-name" :title="m.name">{{ m.name }}</span>
        <span v-if="m._needsResave" class="am-warning">旧版资料，需重新保存后才能出题</span>
        <span v-else-if="m.expiresAt" class="am-expiry">{{ expiryText(m) }}</span>
        <span class="am-size">{{ formatSize(m.size) }}</span>
        <button v-if="m._needsResave" class="btn btn-secondary btn-small" @click="ai.retryMaterial(chapterId, m)">重新保存</button>
        <button class="am-del" title="删除" @click="removeOne(m)">×</button>
      </div>
    </div>
    <div v-else class="am-empty">暂无资料</div>

    <div class="am-drop" :class="{ dragover: dragging }" @click="pickFiles" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
      <Icon name="upload" :size="22" />
      <span>{{ dragging ? '松开以添加文件' : '点击或拖拽文件到此处上传' }}</span>
    </div>
    <input ref="fileInput" type="file" multiple :accept="acceptTypes" style="display:none" @change="onPick">

    <div class="am-actions">
      <button class="btn btn-secondary btn-small" @click="openPool">从文件池选择</button>
    </div>

    <!-- 文件池选择器 -->
    <Modal :open="poolOpen" @close="closePool">
      <h3 class="pool-title">从文件池选择资料</h3>
      <p class="pool-hint">可一次勾选多份资料关联到本章节；已关联的文件不会重复添加。</p>
      <div class="pool-tools">
        <div class="pool-search">
          <Icon name="search" :size="14" />
          <input v-model="poolQuery" class="input" type="search" placeholder="搜索文件名..." aria-label="搜索文件池">
        </div>
        <label class="pool-only">
          <input v-model="onlyUnassigned" type="checkbox"> 只看未关联
        </label>
      </div>
      <div class="pool-list">
        <EmptyState v-if="!poolLoading && poolFiles.length === 0" icon="folder" title="文件池为空" hint="先在用户中心的「文件管理」上传文件" />
        <label
          v-for="f in filteredPoolFiles"
          :key="f.id"
          class="pool-item"
          :class="{ 'pool-item-disabled': isAssigned(f) }"
        >
          <input
            type="checkbox"
            :checked="selectedPoolIds.includes(String(f.id))"
            :disabled="isAssigned(f)"
            @change="togglePoolFile(f)"
          >
          <span class="pool-icon"><Icon name="paperclip" :size="15" /></span>
          <div class="pool-main">
            <div class="pool-name">{{ f.originalName }}</div>
            <div class="pool-meta">{{ formatSize(f.fileSize) }}<span v-if="f.chapterIds && f.chapterIds.length"> · 已关联 {{ f.chapterIds.length }} 个章节</span></div>
          </div>
          <span v-if="isAssigned(f)" class="pool-assigned">已关联</span>
          <span v-else class="pool-cta">选择</span>
        </label>
        <p v-if="!poolLoading && poolFiles.length > 0 && filteredPoolFiles.length === 0" class="pool-empty">没有符合筛选条件的文件</p>
      </div>
      <div class="dialog-actions">
        <button class="btn btn-secondary btn-small" @click="closePool">取消</button>
        <button class="btn btn-primary btn-small" :disabled="assigningPool || selectedPoolIds.length === 0" @click="assignSelected">
          {{ assigningPool ? '关联中…' : '关联所选（' + selectedPoolIds.length + '）' }}
        </button>
      </div>
    </Modal>
  </div>
</template>

<script setup>
import { computed, ref, onMounted, onUnmounted } from 'vue'
import { useDataStore } from '../../../stores/data'
import { useAiStore } from '../../../stores/ai'
import { useUiStore } from '../../../stores/ui'
import { fetchWithAuth } from '../../../services/api'
import { AI_IMAGE_ACCEPT, isAiImageName } from '../../../services/aiImages'
import Modal from '../../ui/Modal.vue'
import Icon from '../../ui/Icon.vue'
import EmptyState from '../../ui/EmptyState.vue'

const props = defineProps({ chapterId: { type: String, required: true } })
const data = useDataStore()
const ai = useAiStore()
const ui = useUiStore()

const fileInput = ref(null)
const dragging = ref(false)
const poolOpen = ref(false)
const poolLoading = ref(false)
const poolFiles = ref([])
const poolQuery = ref('')
const onlyUnassigned = ref(true)
const selectedPoolIds = ref([])
const assigningPool = ref(false)
const now = ref(Date.now())
let clock = null
const acceptTypes = '.pdf,.doc,.docx,.pptx,.txt,.md,' + AI_IMAGE_ACCEPT

const materials = computed(() => ai.getChapterMaterials(props.chapterId))
const visibleMaterials = computed(() => materials.value.filter((m) => !m.expiresAt || parseTime(m.expiresAt) > now.value))
const filteredPoolFiles = computed(() => {
  const q = poolQuery.value.trim().toLowerCase()
  const assigned = (f) => Array.isArray(f.chapterIds) && f.chapterIds.map(String).includes(String(props.chapterId))
  return poolFiles.value.filter((f) => {
    if (q && !String(f.originalName || '').toLowerCase().includes(q)) return false
    if (onlyUnassigned.value && assigned(f)) return false
    return true
  })
})
function isAssigned(f) {
  return Array.isArray(f.chapterIds) && f.chapterIds.map(String).includes(String(props.chapterId))
}

function extIcon(name) {
  const ext = (name || '').split('.').pop().toLowerCase()
  if (ext === 'pdf') return 'file'
  if (ext === 'doc' || ext === 'docx') return 'edit'
  if (ext === 'ppt' || ext === 'pptx') return 'chart'
  if (ext === 'txt' || ext === 'md') return 'file'
  if (isAiImageName(name)) return 'file'
  return 'paperclip'
}
function formatSize(bytes) { return ai.formatFileSize(bytes) }
function parseTime(value) { const n = new Date(value).getTime(); return Number.isFinite(n) ? n : 0 }
function expiryText(m) {
  const left = parseTime(m.expiresAt) - now.value
  if (left <= 0) return '已到期'
  const days = Math.floor(left / 86400000)
  if (days > 0) return days + ' 天后到期'
  return Math.max(1, Math.floor(left / 3600000)) + ' 小时后到期'
}
async function removeOne(m) {
  const idx = materials.value.indexOf(m)
  if (idx >= 0) await ai.removeMaterial(props.chapterId, idx)
}

function pickFiles() { fileInput.value && fileInput.value.click() }
function onPick(e) {
  // FileList 是 input 的实时视图；先复制为数组再清空，否则异步读取时列表已空（R2-2）。
  const files = e.target.files ? Array.from(e.target.files) : []
  e.target.value = ''
  if (files.length) ai.addMaterialFiles(props.chapterId, files)
}
function onDrop(e) {
  dragging.value = false
  const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : []
  if (files.length) ai.addMaterialFiles(props.chapterId, files)
}

async function loadPoolFiles() {
  poolLoading.value = true
  try {
    const res = await fetchWithAuth('/files?pool=true')
    if (!res || !res.ok) { ui.toast('获取文件池失败', 'err'); return [] }
    const d = await res.json()
    const files = d.files || []
    // 文件池中已过期/删除的文件，同步从本章节复习资料中移除
    ai.reconcilePoolMaterials(props.chapterId, files)
    return files
  } catch (e) {
    ui.toast('获取文件池失败', 'err')
    return []
  } finally {
    poolLoading.value = false
  }
}

async function openPool() {
  poolQuery.value = ''
  selectedPoolIds.value = []
  onlyUnassigned.value = true
  poolOpen.value = true
  poolFiles.value = await loadPoolFiles()
}

function closePool() {
  if (assigningPool.value) return
  poolOpen.value = false
}

function togglePoolFile(f) {
  if (isAssigned(f)) return
  const id = String(f.id)
  const idx = selectedPoolIds.value.indexOf(id)
  if (idx >= 0) selectedPoolIds.value.splice(idx, 1)
  else selectedPoolIds.value.push(id)
}

onMounted(async () => {
  // 文件池是文档资料的唯一事实来源；每次进入都以服务端返回的有效关联为准。
  await loadPoolFiles()
  clock = setInterval(() => {
    now.value = Date.now()
    if (materials.value.some((m) => m._poolFile && m.expiresAt && parseTime(m.expiresAt) <= now.value)) loadPoolFiles()
  }, 30000)
  window.addEventListener('focus', loadPoolFiles)
})
onUnmounted(() => {
  if (clock) clearInterval(clock)
  window.removeEventListener('focus', loadPoolFiles)
})

async function assignSelected() {
  if (assigningPool.value || selectedPoolIds.value.length === 0) return
  assigningPool.value = true
  let ok = 0
  let fail = 0
  try {
    for (const id of selectedPoolIds.value) {
      const f = poolFiles.value.find((x) => String(x.id) === String(id))
      if (!f) continue
      try {
        await ai.assignPoolFileToChapter(props.chapterId, f.id)
        ok++
        f.chapterIds = Array.from(new Set([...(f.chapterIds || []).map(String), String(props.chapterId)]))
      } catch (e) {
        fail++
        ui.toast((f.originalName || '文件') + '：' + (e.message || '关联失败'), 'err')
      }
    }
    selectedPoolIds.value = []
    if (ok > 0) ui.toast('已关联 ' + ok + ' 份资料' + (fail ? '，' + fail + ' 份失败' : ''), fail ? 'info' : 'ok')
    if (fail === 0) poolOpen.value = false
  } finally {
    assigningPool.value = false
  }
}
</script>

<style scoped>
.am-hint { color: var(--text-muted); font-size: var(--fs-xs); margin-bottom: var(--space-sm); }
.am-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: var(--space-sm); max-height: 200px; overflow-y: auto; padding-right: 2px; }
.am-file {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: 8px 12px;
  background: var(--surface-card);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  font-size: var(--fs-sm);
}
.am-file:hover { border-color: var(--color-primary); }
.am-icon { flex-shrink: 0; }
.am-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
.am-size { color: var(--text-muted); font-size: var(--fs-xs); flex-shrink: 0; }
.am-expiry { color: var(--text-muted); font-size: var(--fs-xs); flex-shrink: 0; }
.am-warning { color: var(--color-danger); font-size: var(--fs-xs); flex-shrink: 0; }
.am-file-stale { border-color: var(--color-warning, var(--color-danger)); }
.am-del { color: var(--text-muted); width: 26px; height: 26px; border-radius: var(--radius-sm); font-size: var(--fs-md); flex-shrink: 0; }
.am-del:hover { color: var(--color-danger); background: var(--color-danger-light); }
.am-empty { color: var(--text-muted); font-size: var(--fs-sm); padding: 6px 0; }
.am-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: var(--space-xl);
  border: 2px dashed var(--border-default);
  border-radius: var(--radius-md);
  color: var(--text-muted);
  font-size: var(--fs-sm);
  cursor: pointer;
  transition: border-color var(--transition-fast), background var(--transition-fast), color var(--transition-fast);
}
.am-drop:hover, .am-drop.dragover { border-color: var(--color-primary); color: var(--color-primary); background: var(--color-primary-light); }
.am-actions { margin-top: var(--space-sm); }
.pool-title { margin-bottom: var(--space-sm); }
.pool-hint { color: var(--text-secondary); font-size: var(--fs-sm); margin-bottom: var(--space-sm); }
.pool-tools { display: flex; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); flex-wrap: wrap; }
.pool-search { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 160px; color: var(--text-muted); }
.pool-search .input { width: 100%; height: 34px; }
.pool-only { display: inline-flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--text-muted); white-space: nowrap; }
.pool-list { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.pool-item {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: border-color var(--transition-fast), background var(--transition-fast);
}
.pool-item:hover { border-color: var(--color-primary); background: var(--color-primary-light); }
.pool-item-disabled { cursor: default; opacity: 0.7; }
.pool-item-disabled:hover { border-color: var(--border-light); background: transparent; }
.pool-main { flex: 1; min-width: 0; }
.pool-name { font-size: var(--fs-sm); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pool-meta { font-size: var(--fs-xs); color: var(--text-muted); }
.pool-cta { color: var(--color-primary); font-size: var(--fs-xs); }
.pool-assigned { color: var(--text-muted); font-size: var(--fs-xs); }
.pool-empty { text-align: center; font-size: var(--fs-sm); color: var(--text-muted); padding: var(--space-lg) 0; }
</style>
