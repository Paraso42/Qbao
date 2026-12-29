<!-- 主页：紧凑 hero + 统计 + 章节工作台（AI 出题） -->
<template>
  <section class="start-page">
    <div class="start-hero">
      <div class="hero-main">
        <div class="hero-brand">
          <div class="hero-mark" aria-hidden="true">Q</div>
          <div class="hero-copy">
            <p class="hero-kicker">学习工作台</p>
            <h1 class="hero-title">Qbao</h1>
            <p class="hero-sub">按章节刷题 · AI 智能出题 · 大考卷</p>
          </div>
        </div>
        <div v-if="hasSubject && ch" class="hero-actions">
          <button class="btn btn-secondary btn-small" @click="ui.showScreen('history')"><Icon name="clock" :size="14" /> 答题历史</button>
          <button class="btn btn-ghost btn-small" @click="ui.openImport"><Icon name="upload" :size="14" /> 导入题目</button>
        </div>
        <div class="hero-actions" v-else-if="!hasSubject">
          <button class="btn btn-primary" @click="createFirstSubject"><Icon name="plus" :size="15" /> 新建科目</button>
          <button class="btn btn-secondary" @click="ui.openImport"><Icon name="upload" :size="15" /> 导入题目</button>
        </div>
      </div>

      <div v-if="hasSubject && ch" class="stat-cards">
        <div class="stat-card"><div class="stat-num tabular-nums">{{ rate === null ? '—' : rate }}<span v-if="rate !== null" class="stat-unit">%</span></div><div class="stat-label">章节正确率</div></div>
        <div class="stat-card"><div class="stat-num tabular-nums">{{ count }}</div><div class="stat-label">章节题量</div></div>
      </div>
    </div>

    <div v-if="!hasSubject" class="card guide-card">
      <EmptyState icon="book" title="欢迎使用 Qbao" hint="从左侧边栏选择或新建章节开始学习，上传复习资料后可使用 AI 智能出题">
        <template #action>
          <button class="btn btn-primary btn-small" @click="createFirstSubject"><Icon name="plus" :size="13" /> 新建科目</button>
        </template>
      </EmptyState>
    </div>

    <!-- 新手引导放在章节判断之外：全新用户还没有科目/章节时（AI 已默认开启），
         也能第一时间看到「AI 出题还差 API Key」，而不是先猜设置在哪里。 -->
    <div v-if="aiEnabled && (aiKeyMissing || aiKeyInvalid)" class="card chat-setup-card" :class="{ 'chat-setup-card-invalid': aiKeyInvalid }">
      <div class="chat-setup-main">
        <span class="chat-setup-icon" aria-hidden="true"><Icon :name="aiKeyInvalid ? 'warning' : 'sparkle'" :size="20" /></span>
        <div class="chat-setup-copy">
          <span class="chat-setup-eyebrow">AI 出题 · 还差一步</span>
          <h3>{{ aiKeyInvalid ? 'API Key 需要更新' : (isChatEcnProvider ? '配置你的 ChatECNU API Key' : '填写 AI API Key') }}</h3>
          <p v-if="aiKeyInvalid">{{ ai.keyCheck.message || '当前 API Key 无法使用，请重新检查或替换。' }}</p>
          <p v-else-if="isChatEcnProvider">Qbao 是个人项目，没有接入学校 OA，不能像 EduWork 一样一键配置。到学校开放平台复制一次自己的 API Key 即可开始；Qbao 不会索取或保存你的学校账号密码。</p>
          <p v-else>当前使用 {{ providerName }}。请先到设置中填写对应的 API Key，再回来开始出题。</p>
          <ol v-if="isChatEcnProvider" class="chat-setup-steps">
            <li>打开学校开放平台</li>
            <li>复制 API Key</li>
            <li>回到 Qbao 粘贴并测试</li>
          </ol>
        </div>
      </div>
      <div class="chat-setup-actions">
        <button class="btn btn-primary btn-small" @click="openKeyGuide">
          <Icon :name="isChatEcnProvider ? 'sparkle' : 'settings'" :size="14" />
          {{ isChatEcnProvider ? (aiKeyInvalid ? '重新配置 ChatECNU' : '配置 ChatECNU') : '前往设置' }}
        </button>
        <a v-if="isChatEcnProvider" class="chat-setup-link" :href="CHAT_ECNU.keyUrl" target="_blank" rel="noopener noreferrer">先获取 API Key</a>
      </div>
    </div>

    <template v-if="ch">
      <!-- AI 服务不可用：持久化警告条（一次性事件才用 toast） -->
      <div v-if="aiEnabled && ai.providersError" class="ai-warn">
        <Icon name="warning" :size="15" />
        <span>AI 服务暂不可用：{{ ai.providersError }}</span>
        <button class="ai-warn-link" @click="ui.openSettings('aiconfig')">前往配置</button>
      </div>

      <!-- 最近一次出题失败：任务已结束，顶栏红色入口可能被用户错过，章节页保留明确提示和重试入口。 -->
      <div v-if="chapterFailure" class="ai-task-failed" role="alert">
        <span class="ai-task-failed-icon" aria-hidden="true"><Icon name="warning" :size="18" /></span>
        <div class="ai-task-failed-copy">
          <strong class="ai-task-failed-title">最近一次出题失败</strong>
          <span class="ai-task-failed-reason">{{ chapterFailure.error || '服务端未提供具体原因，请打开任务列表查看。' }}</span>
        </div>
        <div class="ai-task-failed-actions">
          <button class="btn btn-secondary btn-small" type="button" @click="ai.openQueueDialog">查看任务</button>
          <button v-if="primaryAction.state === 'generate'" class="btn btn-primary btn-small" type="button" :disabled="!primaryAction.enabled || submitting" @click="generate">重新出题</button>
        </div>
      </div>

      <!-- 章节工作台：单一主按钮槽位（开始出题 ↔ 开始答题，按状态机同位置切换） -->
      <div class="card quick-card">
        <div class="quick-head">
          <div class="quick-heading">
            <span class="quick-icon" aria-hidden="true"><Icon name="book" :size="18" /></span>
            <div>
              <span class="quick-eyebrow">当前章节</span>
              <h3 class="quick-title">{{ ch.name }}</h3>
              <p class="quick-info">{{ quickInfo }}</p>
            </div>
          </div>
        </div>
        <div class="quick-action">
          <div class="wb-cta-row">
            <button class="btn btn-primary wb-cta" :disabled="!primaryAction.enabled || submitting" @click="onPrimaryAction">
              <Icon :name="submitting ? 'refresh' : primaryAction.icon" :size="15" :class="{ 'setup-spinning': submitting }" /> {{ submitting ? '提交中…' : primaryAction.label }}
            </button>
            <p v-if="primaryAction.reason" class="wb-cta-reason">{{ primaryAction.reason }}</p>
          </div>
          <button v-if="aiEnabled && aiQuotaHint" type="button" class="quota-link" @click="openPoints">
            <Icon name="coins" :size="13" />
            <span>{{ aiQuotaHint }}</span>
            <span class="quota-link-more">查看积分 <Icon name="chevron-right" :size="12" /></span>
          </button>
        </div>
      </div>

      <!-- 出题策略 -->
      <ChapterStrategyCard :chapter-id="ch.id" />

      <!-- 资料 + 生成 -->
      <div class="card">
        <template v-if="aiEnabled">
          <!-- 开始出题已并入上方工作台主按钮槽位，此处仅保留资料管理 -->
          <AiMaterialsSection :chapter-id="ch.id" />
        </template>
        <template v-else>
          <h4>把提示词复制给 AI</h4>
          <p class="trad-hint">全选后 Ctrl+C 复制，附带学习资料发给 AI，AI 会返回 JSON 格式的题目数据：</p>
          <div class="prompt-box">{{ promptText }}</div>
          <div class="trad-actions">
            <button class="btn btn-primary btn-small" @click="copyPrompt"><Icon name="file" :size="13" /> 全选复制</button>
            <button class="btn btn-secondary btn-small" @click="ui.openImport"><Icon name="upload" :size="13" /> 导入题目数据 (JSON)</button>
          </div>
        </template>
      </div>
    </template>

    <div v-else-if="hasSubject" class="card">
      <EmptyState icon="book" title="还没有章节" hint="在左侧边栏选择科目后新建章节，即可开始刷题或 AI 出题" />
    </div>
  </section>
</template>

<script setup>
import { computed, watch } from 'vue'
import { useDataStore } from '../stores/data'
import { useSubjectStore } from '../stores/subjects'
import { useUiStore } from '../stores/ui'
import { useQuizStore } from '../stores/quiz'
import { useAiStore } from '../stores/ai'
import { useUserStore } from '../stores/user'
import { usePointsStore } from '../stores/points'
import { generatePromptText } from '../services/strategy'
import { CHAT_ECNU } from '../services/chatecnu'
import { chapterQuestionTotal } from '../services/chapterStats'
import { buildChapterStats } from '../services/subjectStats'
import { derivePrimaryAction } from '../services/startActions'
import { formatAiQuotaHint } from '../services/aiQuotaHint'
import ChapterStrategyCard from '../components/features/strategy/ChapterStrategyCard.vue'
import AiMaterialsSection from '../components/features/ai/AiMaterialsSection.vue'
import Icon from '../components/ui/Icon.vue'
import EmptyState from '../components/ui/EmptyState.vue'

const data = useDataStore()
const subjects = useSubjectStore()
const ui = useUiStore()
const quiz = useQuizStore()
const ai = useAiStore()
const user = useUserStore()
const points = usePointsStore()

const hasSubject = computed(() => subjects.list.length > 0)
const ch = computed(() => data.getCh())
const aiEnabled = computed(() => data.state.aiEnabled === true)
const strategy = computed(() => (ch.value ? data.getChStrategy(ch.value.id) : null))
const currentProviderId = computed(() => (ai.aiConfig && ai.aiConfig.provider) || 'ecnu')
const isChatEcnProvider = computed(() => currentProviderId.value === 'ecnu')
const providerName = computed(() => {
  const p = ai.getProvider(currentProviderId.value)
  return (p && p.name) || currentProviderId.value
})
// 出题前预检的响应式状态。hasKeyForProvider 会读 keyRevision，保存 Key 后立即刷新。
const aiKeyMissing = computed(() => aiEnabled.value && !ai.hasKeyForProvider(currentProviderId.value))
const aiKeyInvalid = computed(() => aiEnabled.value && ai.keyCheck &&
  ai.keyCheck.provider === currentProviderId.value && ai.keyCheck.state === 'invalid')

// 题量口径：有轮次（quizSets）时按各轮题数之和（题库按轮次展示），旧章节回退题库数组
const count = computed(() => chapterQuestionTotal(ch.value))
// 与科目总览/答题历史同口径：只统计已作答的客观题，不再把主观题与数字答案比较误判为错题
const chStats = computed(() => buildChapterStats(ch.value))
const rate = computed(() => chStats.value.rate)

// 可操作轮次 = 最新一轮未完成（否则最后一轮）：与 K1 出题守卫（hasUnfinishedQuizSet）
// 指向同一轮，杜绝“最后一轮未完成被拦出题，却没有任何答题入口”的死锁
// （多端合并/重复导入曾造成 currentQuizSetIdx 停在已答完轮次而新轮未作答）。
const actionableSet = computed(() => data.getActionableQuizSet(ch.value))
const setAnswered = computed(() => {
  const qs = actionableSet.value
  if (!qs || !qs.userAnswers) return 0
  return qs.userAnswers.filter((a) => a !== undefined && a !== null && a !== -1).length
})
const setTotal = computed(() => {
  const qs = actionableSet.value
  if (!qs || !qs.questions || !Array.isArray(qs.questions)) return 0
  return qs.questions.length
})
const setFinished = computed(() => setTotal.value > 0 && (setAnswered.value >= setTotal.value || !!(actionableSet.value && actionableSet.value._finalized)))
const quickInfo = computed(() => {
  if (setTotal.value <= 0) return '暂无题目，请先导入或 AI 出题'
  let info = '共 ' + setTotal.value + ' 题，已答 ' + setAnswered.value + ' 题'
  if (setFinished.value) {
    const skipped = setTotal.value - setAnswered.value
    info += skipped > 0 ? '，已完成（跳过 ' + skipped + ' 题）' : '，已完成'
  }
  return info
})

// v3.36：单一主按钮槽位状态机（开始出题 ↔ 开始答题，同位置切换；无“查看报告”）
const genBlockReason = computed(() => {
  if (!ch.value) return '请先选择一个章节'
  if (!aiEnabled.value) return 'AI 出题未开启，可在顶栏「设置」中开启'
  if (materials.value.length === 0) return '请先上传复习资料（下方「复习资料管理」）'
  if (!user.isOnline) return '请先登录'
  if (hasUnfinishedSet.value) return '本章节还有未做完的题目，请先完成本轮答题'
  const tc = (strategy.value && strategy.value.typeCounts) ? strategy.value.typeCounts : null
  if (!tc || ((tc.single || 0) + (tc.judge || 0) + (tc.multi || 0) + (tc.term || 0) + (tc.short || 0)) <= 0) return '请先在下方「出题策略」中设置各题型数量'
  return ''
})
const primaryAction = computed(() => derivePrimaryAction({
  setTotal: setTotal.value,
  // 已点“完成本轮”的跳过题（-1）也视为该轮已结束，主按钮回到“开始出题”
  setAnswered: setFinished.value ? setTotal.value : setAnswered.value,
  hasTask: hasTask.value,
  canGenerate: aiEnabled.value && canGenerate.value,
  blockReason: genBlockReason.value,
}))

function onPrimaryAction() {
  if (!ch.value) return
  if (primaryAction.value.state === 'answer') {
    if (!actionableSet.value) return
    // 先把当前轮次指针指到可操作轮，答题入口与出题守卫同一口径
    data.activateQuizSet(ch.value, actionableSet.value)
    quiz.startSession()
    return
  }
  generate()
}

function openPoints() {
  ui.openUserCenter('points')
}

function openKeyGuide() {
  if (isChatEcnProvider.value) {
    ui.openAiSetup({
      reason: 'card',
      message: aiKeyInvalid.value && ai.keyCheck ? ai.keyCheck.message : '',
    })
  } else {
    ui.openSettings('aiconfig')
  }
}

// 查看报告入口移除后，答完轮次由本监视器后台补发最终结算（幂等）：
// 原“查看报告”承担“服务端 in_progress 残留会锁死开始出题”的兜底，现自动触发
watch(setFinished, (v) => {
  if (v && ch.value) { try { quiz.ensureActiveSetCompleted() } catch (e) { /* noop */ } }
}, { immediate: true })

function createFirstSubject() {
  subjects.create('我的科目')
}

// AI 生成
const materials = computed(() => (ch.value ? ai.getChapterMaterials(ch.value.id) : []))
// 进入章节/切换章节时刷新服务端任务，避免另一端刚提交的任务在本机仍显示可出题。
watch(() => (ch.value && ch.value.id) || '', () => {
  if (user.isOnline) ai.refreshServerTasks()
}, { immediate: true })
const submitting = computed(() => (ch.value ? ai.isSubmitting(ch.value.id) : false))
const hasTask = computed(() => (ch.value ? (ai.hasTaskForChapter(ch.value.id) || ai.isSubmitting(ch.value.id)) : false))
// 当前章节的最新一次任务若失败，在章节页保留错误原因；后续有新任务（进行中/成功/取消）
// 覆盖它，避免旧的失败条一直挂着。
const chapterFailure = computed(() => {
  const c = ch.value
  if (!c) return null
  const tasks = (ai.serverTasks || [])
    .filter((t) => t && t.chapterId === c.id)
    .slice()
    .sort((a, b) => {
      const ta = Date.parse(a.createdAt || '') || 0
      const tb = Date.parse(b.createdAt || '') || 0
      return tb - ta || (Number(b.id) || 0) - (Number(a.id) || 0)
    })
  const newest = tasks[0]
  return newest && newest.status === 'failed' ? newest : null
})
// 任意一轮仍有未做完的题目 → 不允许继续出题（K1 规则；服务端同样有 409 兜底；
// 与 ai.js 守卫、可操作轮次入口同口径——有未完成轮次时一定有对应答题入口）
const hasUnfinishedSet = computed(() => data.hasUnfinishedQuizSet(ch.value))
const canGenerate = computed(() => {
  if (!ch.value) return false
  if (materials.value.length === 0) return false
  if (!user.isOnline) return false
  if (hasTask.value) return false
  if (hasUnfinishedSet.value) return false
  const tc = (strategy.value && strategy.value.typeCounts) ? strategy.value.typeCounts : null
  if (!tc) return false
  return ((tc.single || 0) + (tc.judge || 0) + (tc.multi || 0) + (tc.term || 0) + (tc.short || 0)) > 0
})
// AI 出题配额提示（points 接口数据；仅提示，服务端为准）
let quotaLoaded = false
const aiQuotaHint = computed(() => {
  if (!quotaLoaded) {
    quotaLoaded = true
    points.loadQuota()
    points.refreshBalance() // 与「本次扣积分 / 积分不足」的判断保持一致
  }
  return formatAiQuotaHint(points.quota, points.balance)
})

// 任务状态变化（开始/完成/失败）后刷新出题配额，避免提示一直停留在页面打开时的旧值
watch(
  () => (ai.serverTasks || []).map((t) => `${t.id}:${t.status}:${t.finishedAt || ''}`).join('|'),
  () => { points.loadQuota(); points.refreshBalance() }
)

async function generate() {
  if (!ch.value || !strategy.value || submitting.value) return
  // 点击时的章节在 enqueueGenerate 入口处固定；不做联网 Key 预检，
  // 提交后由服务端生成任务给出失败原因，避免等待期间切章误判。
  await ai.enqueueGenerate(ch.value.id, { ...strategy.value.typeCounts })
}

const promptText = computed(() => (ch.value ? generatePromptText(data.state, ch.value.id) : ''))

async function copyPrompt() {
  try {
    await navigator.clipboard.writeText(promptText.value)
    ui.toast('提示词已复制', 'ok')
  } catch (e) {
    const el = document.querySelector('.prompt-box')
    if (el) {
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      ui.toast('已全选，请按 Ctrl+C 复制', 'info')
    }
  }
}
</script>

<style scoped>
.start-hero {
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 28px;
  margin-bottom: var(--space-lg);
  padding: 28px 30px;
  border: 1px solid rgba(65, 118, 230, 0.14);
  border-radius: 20px;
  background:
    radial-gradient(720px 320px at 94% 0%, rgba(112, 162, 250, 0.22), transparent 62%),
    linear-gradient(135deg, #FFFFFF 0%, #F5F9FF 58%, #EAF2FF 100%);
  box-shadow: 0 12px 34px rgba(65, 118, 230, 0.08);
  overflow: hidden;
}
.hero-main {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 18px;
  flex: 1;
  min-width: 0;
}
.hero-brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
.hero-mark {
  width: 48px; height: 48px;
  display: flex; align-items: center; justify-content: center;
  font-size: 24px; font-weight: 800; color: #fff;
  letter-spacing: -0.04em;
  border-radius: 14px;
  background: var(--gradient-primary);
  box-shadow: 0 10px 24px rgba(65, 118, 230, 0.24);
  flex-shrink: 0;
}
.hero-copy { min-width: 0; }
.hero-kicker { font-size: 11px; font-weight: 600; letter-spacing: 0.1em; color: var(--color-primary); margin-bottom: 2px; }
.hero-title { font-size: clamp(26px, 3vw, 34px); margin: 0; letter-spacing: -0.03em; line-height: 1.15; }
.hero-sub { color: var(--text-muted); font-size: var(--fs-sm); margin: 6px 0 0; }
.hero-actions { display: flex; justify-content: flex-start; gap: var(--space-sm); flex-wrap: wrap; }
.stat-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(130px, 1fr));
  gap: 12px;
  align-content: center;
  flex: 0 0 330px;
  margin: 0;
  text-align: left;
}
.stat-card {
  background: rgba(255, 255, 255, 0.74);
  border: 1px solid rgba(255, 255, 255, 0.95);
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 8px 22px rgba(40, 80, 160, 0.08);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  transition: border-color var(--transition-normal), box-shadow var(--transition-normal);
}
.stat-card:hover { border-color: rgba(65, 118, 230, 0.35); box-shadow: 0 10px 24px rgba(40, 80, 160, 0.12); }
.stat-num { font-size: 30px; font-weight: 750; letter-spacing: -0.5px; line-height: 1.15; }
.stat-unit { font-size: var(--fs-sm); font-weight: 600; color: var(--text-muted); margin-left: 1px; }
.stat-label { font-size: var(--fs-xs); color: var(--text-muted); margin-top: 5px; }
.guide-card { margin-top: 0; }
html.dark-mode .start-hero {
  background:
    radial-gradient(720px 320px at 94% 0%, rgba(103, 158, 254, 0.16), transparent 62%),
    linear-gradient(135deg, #1A1C22 0%, #1C2434 58%, #1B2940 100%);
  border-color: rgba(103, 158, 254, 0.16);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.28);
}
html.dark-mode .stat-card {
  background: rgba(27, 29, 35, 0.74);
  border-color: rgba(255, 255, 255, 0.07);
  box-shadow: none;
}
html.dark-mode .stat-card:hover { border-color: rgba(103, 158, 254, 0.35); }
.ai-warn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  margin-bottom: var(--space-md);
  background: var(--color-warning-light);
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: var(--radius-card);
  color: var(--color-warning);
  font-size: var(--fs-sm);
}
.ai-warn span { flex: 1; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-warn-link { color: var(--color-warning); font-weight: 500; flex-shrink: 0; }
.ai-warn-link:hover { text-decoration: underline; }
.ai-task-failed {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  margin-bottom: var(--space-md);
  background: var(--color-danger-light);
  border: 1px solid rgba(239, 68, 68, 0.3);
  border-radius: var(--radius-card);
}
.ai-task-failed-icon { display: flex; align-items: center; color: var(--color-danger); flex-shrink: 0; }
.ai-task-failed-copy { display: flex; flex-direction: column; gap: 3px; flex: 1; min-width: 0; }
.ai-task-failed-title { font-size: var(--fs-sm); color: var(--text-primary); }
.ai-task-failed-reason { font-size: var(--fs-sm); color: var(--color-danger); line-height: 1.45; overflow-wrap: anywhere; }
.ai-task-failed-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
@media (max-width: 768px) {
  .ai-task-failed { align-items: flex-start; flex-wrap: wrap; }
  .ai-task-failed-copy { flex-basis: calc(100% - 30px); }
  .ai-task-failed-actions { margin-left: 30px; }
}
.chat-setup-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  background: linear-gradient(135deg, #F8FBFF 0%, #EEF5FF 100%);
  border-color: rgba(65, 118, 230, 0.24);
}
html.dark-mode .chat-setup-card {
  background: linear-gradient(135deg, #1A202B 0%, #1B283D 100%);
  border-color: rgba(103, 158, 254, 0.28);
}
.chat-setup-card-invalid { border-color: rgba(245, 158, 11, 0.38); background: linear-gradient(135deg, #FFFDF7 0%, #FFF7E8 100%); }
html.dark-mode .chat-setup-card-invalid { background: linear-gradient(135deg, #252119 0%, #2D271B 100%); border-color: rgba(245, 158, 11, 0.35); }
.chat-setup-main { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.chat-setup-icon { width: 38px; height: 38px; flex: 0 0 38px; display: inline-flex; align-items: center; justify-content: center; border-radius: 11px; background: var(--color-primary-light); color: var(--color-primary); }
.chat-setup-card-invalid .chat-setup-icon { background: rgba(245, 158, 11, 0.14); color: var(--color-warning); }
.chat-setup-copy { min-width: 0; }
.chat-setup-eyebrow { display: block; margin-bottom: 2px; color: var(--color-primary); font-size: 11px; font-weight: 700; letter-spacing: .06em; }
.chat-setup-card-invalid .chat-setup-eyebrow { color: var(--color-warning); }
.chat-setup-copy h3 { margin: 0 0 4px; font-size: var(--fs-lg); }
.chat-setup-copy p { margin: 0; color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.65; overflow-wrap: anywhere; }
.chat-setup-steps { display: flex; flex-wrap: wrap; gap: 5px 14px; margin: 8px 0 0; padding: 0; list-style: none; color: var(--text-muted); font-size: var(--fs-xs); }
.chat-setup-steps li { display: inline-flex; align-items: center; gap: 5px; }
.chat-setup-steps li::before { content: ''; width: 4px; height: 4px; border-radius: 50%; background: var(--color-primary); opacity: .7; }
.chat-setup-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; flex-shrink: 0; }
.chat-setup-actions .btn { white-space: nowrap; text-decoration: none; }
.chat-setup-link { color: var(--color-primary); font-size: var(--fs-xs); }
.chat-setup-link:hover { text-decoration: underline; }
.setup-spinning { animation: setup-spin 1s linear infinite; }
@keyframes setup-spin { to { transform: rotate(360deg); } }
.quick-card {
  display: flex;
  align-items: center;
  gap: 28px;
  background: linear-gradient(135deg, #FFFFFF 0%, #FBFDFF 52%, #F3F8FF 100%);
  border-color: rgba(65, 118, 230, 0.12);
}
html.dark-mode .quick-card {
  background: linear-gradient(135deg, #1B1D23 0%, #1A2231 100%);
  border-color: rgba(103, 158, 254, 0.14);
}
.quick-head { flex: 1; display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); min-width: 0; }
.quick-action { flex-shrink: 0; display: flex; flex-direction: column; align-items: flex-end; }
.quick-action .wb-cta-row { margin-top: 0; justify-content: flex-end; }
.quick-action .wb-cta { min-width: 210px; }
.quick-action .quota-link { margin-top: 8px; }
.quick-heading { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.quick-icon {
  width: 40px;
  height: 40px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: 12px;
  background: var(--color-primary-light);
  color: var(--color-primary);
}
html.dark-mode .quick-icon { background: rgba(103, 158, 254, 0.15); }
.quick-eyebrow { display: block; font-size: 11px; font-weight: 600; letter-spacing: 0.08em; color: var(--text-muted); margin-bottom: 2px; }
.quick-title { margin: 0; font-size: var(--fs-xl); letter-spacing: -0.01em; }
.quick-info { color: var(--text-muted); font-size: var(--fs-sm); margin-top: 3px; }
.trad-hint { color: var(--text-muted); font-size: var(--fs-xs); margin-bottom: var(--space-sm); }
.prompt-box {
  background: var(--surface-panel);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: var(--space-md);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  line-height: var(--lh-relaxed);
  max-height: 220px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text-secondary);
  margin-bottom: var(--space-sm);
}
.trad-actions { display: flex; gap: var(--space-sm); flex-wrap: wrap; }
.quota-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid rgba(245, 158, 11, 0.28);
  border-radius: var(--radius-full);
  background: var(--color-warning-light);
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--fs-xs);
  line-height: 1.4;
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.quota-link:hover { border-color: var(--color-warning); }
.quota-link:focus-visible { outline: 2px solid var(--color-warning); outline-offset: 2px; }
.quota-link > .icon:first-child { color: var(--color-warning); }
.quota-link-more {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  margin-left: 2px;
  color: var(--color-primary);
  font-weight: 600;
  white-space: nowrap;
}
/* 主操作单槽位：桌面按钮与原因并排，手机全宽 */
.wb-cta-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 16px;
  margin-top: var(--space-xl);
}
.wb-cta {
  min-height: 46px;
  justify-content: center;
  width: auto;
  min-width: 220px;
  padding: 10px 24px;
  font-size: var(--fs-md);
  font-weight: 600;
}
.wb-cta:disabled { cursor: not-allowed; }
.wb-cta-reason {
  flex: 1 1 240px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
  line-height: 1.5;
}
@media (min-width: 769px) {
  /* 电脑端把首屏压紧一点：策略折叠后无需为一点余量滚动页面 */
  .start-page .start-hero { margin-bottom: 12px; padding: 24px 28px; }
  .start-page :deep(.card) { padding: 20px 22px; margin-bottom: 12px; }
  .start-page .quick-card { padding: 18px 24px; }
}
@media (max-width: 1100px) {
  .start-hero { flex-direction: column; gap: 20px; }
  .stat-cards { flex: none; width: 100%; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 768px) {
  .start-hero { padding: 22px; }
  .chat-setup-card { flex-direction: column; align-items: stretch; gap: 12px; }
  .chat-setup-actions { flex-direction: row; align-items: center; flex-wrap: wrap; }
  .quick-card { flex-direction: column; align-items: stretch; gap: 16px; }
  .quick-action { align-items: stretch; }
  .quick-action .wb-cta { width: 100%; }
  .quick-action .quota-link { align-self: flex-start; }
  .wb-cta-row { flex-direction: column; align-items: stretch; gap: 8px; }
  .wb-cta { width: 100%; }
  .wb-cta-reason { flex: auto; }
}
/* 窄屏（≤480）：hero 紧凑 + 统计双列小卡 */
@media (max-width: 480px) {
  .start-hero { padding: 18px; border-radius: 18px; gap: 16px; }
  .hero-main { gap: 14px; }
  .hero-brand { gap: 10px; }
  .hero-mark { width: 40px; height: 40px; font-size: 20px; border-radius: 12px; }
  .hero-kicker { font-size: 10px; }
  .hero-title { font-size: 24px; }
  .hero-sub { font-size: var(--fs-xs); }
  .hero-actions { width: 100%; }
  .hero-actions .btn { flex: 1 1 auto; }
  .stat-cards { gap: 8px; }
  .stat-card { padding: 12px 13px; border-radius: 14px; }
  .stat-num { font-size: 24px; }
  .stat-label { font-size: 11px; }
  .quick-heading { gap: 10px; }
  .quick-icon { width: 36px; height: 36px; border-radius: 10px; }
  .quick-title { font-size: var(--fs-lg); }
}
</style>