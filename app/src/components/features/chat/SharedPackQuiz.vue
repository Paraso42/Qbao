<!-- 好友分享题包：聊天里的独立作答界面。不写章节题库，只有「导入」才进章节。 -->
<template>
  <Modal :open="s.open" fullscreen :closable="false" @close="onClose">
    <div v-if="s.questions.length" class="pack-shell">
      <div class="pack-header">
        <div class="pack-head-main">
          <div class="pack-kicker"><Icon name="chat" :size="12" /> 好友分享</div>
          <h3 class="pack-title">{{ s.title }}</h3>
          <div class="pack-meta">
            <span>{{ s.fromUserName }} 分享</span>
            <span>·</span>
            <span>{{ total }} 题</span>
            <template v-if="s.mode === 'quiz'">
              <span>·</span>
              <span>第 {{ idx + 1 }} 题</span>
            </template>
            <template v-if="s.mode === 'quiz'">
              <span v-if="s.saving" class="pack-save saving">· 保存中…</span>
              <span v-else-if="s.saveFailed" class="pack-save failed">· 保存失败</span>
              <span v-else-if="s.savedAt" class="pack-save saved">· 进度已保存</span>
            </template>
          </div>
        </div>
        <button class="btn btn-ghost btn-small" @click="onClose">{{ s.mode === 'quiz' ? '保存并退出' : '关闭' }}</button>
      </div>

      <template v-if="s.mode === 'quiz'">
        <div class="pack-progress">
          <div class="pack-bar"><i :style="{ width: progressPercent + '%' }"></i></div>
          <span>已答 {{ answeredCount }}/{{ total }}</span>
        </div>

        <div class="pack-body">
          <div class="pack-q-head">
            <span class="pack-type">{{ typeMap[q.type] || q.type }}</span>
            <span>第 {{ idx + 1 }} / {{ total }} 题</span>
          </div>
          <div class="pack-question" v-html="questionHtml"></div>

          <div v-if="isObj" class="pack-options" :class="{ multi: isMulti }">
            <button
              v-for="(opt, i) in (q.options || [])"
              :key="i"
              type="button"
              class="pack-option"
              :class="optionClass(i)"
              :disabled="hasAnswer || s.saving"
              @click="onOptionClick(i)"
            >
              <span class="opt-letter">{{ letter(i) }}</span>
              <span class="opt-text" v-html="optionHtml(i)"></span>
            </button>
          </div>
          <div v-if="isMulti && !hasAnswer" class="pack-multi-hint">可多选，选好后点「确定」</div>
          <div v-if="!isObj" class="pack-subjective">
            <textarea
              v-if="!hasAnswer"
              v-model="subjective"
              class="subj-input"
              :placeholder="q.type === 'short' ? '写简要答案...' : '输入你的理解...'"
              @keydown="onSubjKeydown"
            ></textarea>
            <div v-else class="subj-done">
              <div class="subj-label">你的答案</div>
              <p class="subj-text">{{ currentAnswer }}</p>
            </div>
          </div>

          <div v-if="hasAnswer" class="pack-result" :class="resultState">
            <template v-if="isObj">
              <div class="pack-result-head">
                <Icon :name="resultState === 'correct' ? 'check' : 'info'" :size="14" />
                {{ resultLabel }}
              </div>
              <div class="pack-result-answer">
                <b>你的答案：</b>{{ answerTextFor(q, currentAnswer) }}
              </div>
              <div class="pack-result-answer">
                <b>标准答案：</b>{{ answerTextFor(q, q.answer) }}
              </div>
            </template>
            <div v-else class="pack-result-head"><Icon name="check" :size="14" /> 已作答（主观题）</div>
          </div>

          <div v-if="hasAnswer && q.explanation" class="pack-explanation">
            <h4>参考答案 / 解析</h4>
            <p v-html="renderMarkdown(q.explanation)"></p>
          </div>

          <div v-if="total > 1" class="pack-dots" role="navigation" aria-label="题号">
            <button
              v-for="(qq, i) in s.questions"
              :key="i"
              type="button"
              class="dot"
              :class="dotClass(i)"
              :aria-label="'跳转到第 ' + (i + 1) + ' 题'"
              @click="sharedQuiz.goTo(i)"
            >{{ i + 1 }}</button>
          </div>
        </div>

        <div class="pack-actions">
          <button class="btn btn-ghost" :disabled="idx === 0" @click="prev">上一题</button>
          <button v-if="isMulti && !hasAnswer" class="btn btn-primary" @click="submitMulti">确定</button>
          <button v-if="!isObj && !hasAnswer" class="btn btn-primary" @click="submitSubjective">提交答案</button>
          <button v-if="idx < total - 1" class="btn btn-primary" @click="next">下一题</button>
          <button v-else class="btn btn-primary" :disabled="!allAnswered || s.saving" @click="finish">完成本轮</button>
        </div>
      </template>

      <template v-else>
        <div class="rp-shell">
          <div class="rp-summary">
            <div class="rp-sum-label">本轮完成</div>
            <div class="rp-sum-score">{{ stats.objCorrect + stats.subjCount }}<small>/{{ total }}</small></div>
            <div class="rp-sum-meta">答对题数 · 正确率 {{ rate }}%</div>
          </div>
          <div class="rp-toolbar">
            <h4>逐题回顾</h4>
            <button class="btn btn-secondary btn-small" @click="openImport"><Icon name="download" :size="13" /> 导入到我的章节</button>
          </div>
          <div v-for="item in reviewList" :key="item.index" class="review-item" :class="reviewClass(item)">
            <div class="rv-q">
              <span class="rv-icon" :class="reviewIconClass(item)" aria-hidden="true"></span>
              <span class="rv-type">{{ typeMap[item.q.type] || item.q.type }}</span>
              <span class="rv-text">第{{ item.index + 1 }}题：<span v-html="renderMarkdown(item.q.question || '')"></span></span>
            </div>
            <div v-if="item.answered" class="rv-detail">
              <template v-if="item.q.type === 'multi'">
                <span class="rv-ans" :class="resultClass(item.result)">你的答案：{{ indexLetters(item.ans) }}</span>
                <span class="rv-ans ok">标准答案：{{ indexLetters(item.q.answer) }}</span>
              </template>
              <template v-else-if="isObjQ(item.q)">
                <span class="rv-ans" :class="resultClass(item.result)">你的答案：{{ answerTextFor(item.q, item.ans) }}</span>
                <span class="rv-ans ok">标准答案：{{ answerTextFor(item.q, item.q.answer) }}</span>
              </template>
              <template v-else>
                <span class="rv-subj">你的答案：{{ item.ans }}</span>
              </template>
            </div>
            <div v-if="item.q.explanation" class="rv-exp"><span v-html="renderMarkdown(item.q.explanation)"></span></div>
          </div>
          <div class="rp-actions">
            <button class="btn btn-primary btn-small" @click="openImport"><Icon name="download" :size="13" /> 导入到我的章节</button>
            <button class="btn btn-secondary btn-small" @click="onClose">关闭</button>
          </div>
        </div>
      </template>
    </div>
  </Modal>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Modal from '../../ui/Modal.vue'
import Icon from '../../ui/Icon.vue'
import { useSharedQuizStore } from '../../../stores/sharedQuiz'
import { useDataStore } from '../../../stores/data'
import { useUiStore } from '../../../stores/ui'
import {
  renderMarkdown, isObjType, getAnswerResult, correctIndices, normalizeIndexSet,
  indexLetters
} from '../../../services/utils'
import { calcStats } from '../../../services/questions'
import { readKeyboardShortcuts, hasShortcutModifier, shouldIgnoreQuizShortcut } from '../../../services/quizShortcuts'

const sharedQuiz = useSharedQuizStore()
const data = useDataStore()
const ui = useUiStore()

const s = computed(() => sharedQuiz.session)
const q = computed(() => s.value.questions[s.value.currentIdx] || null)
const idx = computed(() => s.value.currentIdx)
const total = computed(() => s.value.questions.length)
const currentAnswer = computed(() => s.value.userAnswers[idx.value])
const hasAnswer = computed(() => currentAnswer.value !== undefined && currentAnswer.value !== null && currentAnswer.value !== -1)
const isObj = computed(() => !!(q.value && isObjType(q.value.type)))
const isMulti = computed(() => !!(q.value && q.value.type === 'multi'))
const questionHtml = computed(() => (q.value ? renderMarkdown(q.value.question || '') : ''))
const typeMap = { single: '单选题', judge: '判断题', multi: '不定项选择题', term: '名词解释', short: '简答题' }
const result = computed(() => (q.value && hasAnswer.value ? getAnswerResult(q.value, currentAnswer.value) : null))
const resultState = computed(() => (result.value === 'correct' ? 'correct' : (result.value === 'partial' ? 'partial' : 'wrong')))
const resultLabel = computed(() => {
  if (result.value === 'correct') return '回答正确'
  if (result.value === 'partial') return '部分正确（少选）'
  return '回答错误'
})
const answeredCount = computed(() => s.value.userAnswers.filter((a) => a !== undefined && a !== null && a !== -1).length)
const progressPercent = computed(() => (total.value ? Math.round((answeredCount.value / total.value) * 100) : 0))
const allAnswered = computed(() => total.value > 0 && answeredCount.value >= total.value)
const stats = computed(() => calcStats({ questions: s.value.questions, userAnswers: s.value.userAnswers }))
const rate = computed(() => (stats.value.objTotal > 0 ? Math.round((stats.value.objCorrect / stats.value.objTotal) * 100) : 0))
const reviewList = computed(() => s.value.questions.map((qq, i) => {
  const ans = s.value.userAnswers[i]
  const answered = ans !== undefined && ans !== null && ans !== -1
  return { q: qq, index: i, ans, answered, result: answered ? getAnswerResult(qq, ans) : null }
}))

const subjective = ref('')
const multiDraft = ref([])

function letter(i) { return String.fromCharCode(65 + i) }
function optionHtml(i) { return q.value && q.value.options ? renderMarkdown(q.value.options[i] || '') : '' }
function answerTextFor(question, ans) {
  if (ans === undefined || ans === null || ans === -1) return '未作答'
  if (!question) return String(ans)
  if (question.type === 'single' || question.type === 'judge') {
    const i = Number(ans)
    const text = question.options ? question.options[i] : ''
    return (Number.isInteger(i) && i >= 0 ? letter(i) + '. ' : '') + String(text || (question.type === 'judge' ? (i === 0 ? '正确' : '错误') : ans))
  }
  if (question.type === 'multi') return indexLetters(ans) || '未选择'
  return String(ans)
}
function resultClass(value) {
  if (value === 'correct') return 'ok'
  if (value === 'partial') return 'partial'
  return 'bad'
}
function isObjQ(qq) { return isObjType(qq.type) }

function optionClass(i) {
  const cls = []
  if (!q.value) return cls
  if (hasAnswer.value) {
    if (q.value.type === 'multi') {
      const chosen = normalizeIndexSet(currentAnswer.value)
      const correct = correctIndices(q.value)
      if (chosen.includes(i) && correct.includes(i)) cls.push('correct')
      else if (chosen.includes(i)) cls.push('wrong')
      else if (correct.includes(i)) cls.push('missed')
    } else {
      if (i === currentAnswer.value) cls.push(currentAnswer.value === q.value.answer ? 'correct' : 'wrong')
      else if (i === q.value.answer) cls.push('correct')
    }
    cls.push('disabled')
  } else if (q.value.type === 'multi') {
    if (multiDraft.value.includes(i)) cls.push('selected')
  } else if (currentAnswer.value === i) {
    cls.push('selected')
  }
  return cls
}

function toggleMulti(i) {
  if (hasAnswer.value || !isMulti.value) return
  const cur = multiDraft.value.slice()
  const at = cur.indexOf(i)
  if (at >= 0) cur.splice(at, 1)
  else cur.push(i)
  cur.sort((a, b) => a - b)
  multiDraft.value = cur
}

function onOptionClick(i) {
  if (hasAnswer.value) return
  if (isMulti.value) toggleMulti(i)
  else sharedQuiz.setAnswer(idx.value, i)
}

function submitMulti() {
  if (multiDraft.value.length === 0) { ui.toast('请至少选择一个选项', 'err'); return }
  sharedQuiz.setAnswer(idx.value, multiDraft.value.slice())
  multiDraft.value = []
}

function submitSubjective() {
  const text = subjective.value.trim()
  if (!text) { ui.toast('请输入答案', 'err'); return }
  sharedQuiz.setAnswer(idx.value, text)
  subjective.value = ''
}

function onSubjKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 &&
      readKeyboardShortcuts(data.state.settings) && !hasShortcutModifier(e)) {
    e.preventDefault()
    submitSubjective()
  }
}

function prev() {
  if (idx.value > 0) sharedQuiz.goTo(idx.value - 1)
}
function next() {
  if (idx.value < total.value - 1) sharedQuiz.goTo(idx.value + 1)
}
async function finish() {
  if (!allAnswered.value) return
  await sharedQuiz.finishPack()
}
async function onClose() {
  await sharedQuiz.closePack()
}
function openImport() {
  sharedQuiz.openImport({
    id: s.value.messageId,
    msg_type: 'quiz_pack',
    sender_name: s.value.fromUserName,
    user_id: s.value.fromUserId,
    quiz_data: { questions: s.value.questions, title: s.value.title },
    quiz_attempt: {
      user_answers: s.value.userAnswers.map((a) => (a === undefined ? null : a)),
      current_idx: s.value.currentIdx,
      status: s.value.status || 'in_progress'
    }
  })
}

function dotClass(i) {
  const cls = []
  if (i === idx.value) cls.push('current')
  const a = s.value.userAnswers[i]
  if (a !== undefined && a !== null && a !== -1) {
    const r = getAnswerResult(s.value.questions[i], a)
    if (r === 'correct') cls.push('answered')
    else if (r === 'partial') cls.push('partial')
    else cls.push('wrong')
  }
  return cls
}

function reviewClass(item) {
  if (!item.answered) return ''
  if (item.result === 'wrong') return 'is-wrong'
  if (item.result === 'correct') return 'is-correct'
  if (item.result === 'partial') return 'is-partial'
  return ''
}
function reviewIconClass(item) {
  if (!item.answered) return 'pending'
  if (item.result === 'correct') return 'ok'
  if (item.result === 'partial') return 'partial'
  return 'wrong'
}

function onKeydown(e) {
  if (!s.value.open || s.value.mode !== 'quiz' || !q.value) return
  if (shouldIgnoreQuizShortcut(e, data.state.settings, e.target)) return
  if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); return }
  if (e.key === 'ArrowRight') { e.preventDefault(); next(); return }
  if (hasAnswer.value) {
    if (e.key === 'Enter') {
      e.preventDefault()
      if (idx.value < total.value - 1) next()
      else if (allAnswered.value) finish()
    }
    return
  }
  if (e.key === 'Enter' && isMulti.value) { e.preventDefault(); submitMulti(); return }
  if (isObj.value && /^[1-8a-hA-H]$/.test(e.key)) {
    e.preventDefault()
    const n = (e.key >= '1' && e.key <= '8') ? Number(e.key) - 1 : (e.key.toUpperCase().charCodeAt(0) - 65)
    const count = (q.value.options || []).length
    if (n >= 0 && n < count) {
      if (isMulti.value) toggleMulti(n)
      else sharedQuiz.setAnswer(idx.value, n)
    }
  }
}

watch(() => [s.value.open, idx.value], ([open], old) => {
  if (!open) return
  multiDraft.value = []
  subjective.value = ''
  if (isObj.value) nextTick(() => { /* 保持与章节答题一致的题面切换节奏 */ })
}, { immediate: true })

watch(() => s.value.open, (open) => {
  if (open) window.addEventListener('keydown', onKeydown)
  else window.removeEventListener('keydown', onKeydown)
})
onMounted(() => { if (s.value.open) window.addEventListener('keydown', onKeydown) })
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<style scoped>
.pack-shell { display: flex; flex-direction: column; min-height: 60vh; }
.pack-header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-md); border-bottom: 1px solid var(--border-light); padding-bottom: var(--space-md); margin-bottom: var(--space-md); }
.pack-head-main { min-width: 0; }
.pack-kicker { display: flex; align-items: center; gap: 5px; font-size: var(--fs-xs); color: var(--color-primary); margin-bottom: 5px; }
.pack-title { margin: 0; font-size: var(--fs-lg); line-height: 1.45; word-break: break-word; }
.pack-meta { margin-top: 6px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: var(--fs-xs); color: var(--text-muted); }
.pack-save.saved { color: var(--color-success); }
.pack-save.failed { color: var(--color-danger); }
.pack-progress { display: flex; align-items: center; gap: 10px; margin-bottom: var(--space-lg); font-size: var(--fs-xs); color: var(--text-muted); }
.pack-bar { flex: 1; height: 6px; border-radius: 99px; background: var(--surface-hover); overflow: hidden; }
.pack-bar i { display: block; height: 100%; border-radius: 99px; background: var(--color-primary); transition: width .2s ease; }
.pack-body { flex: 1; }
.pack-q-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; font-size: var(--fs-xs); color: var(--text-muted); }
.pack-type { padding: 2px 8px; border-radius: 99px; background: var(--color-primary-light); color: var(--color-primary); }
.pack-question { font-size: 17px; line-height: 1.75; margin-bottom: var(--space-lg); word-break: break-word; }
.pack-options { display: flex; flex-direction: column; gap: var(--space-sm); margin-bottom: var(--space-md); }
.pack-option {
  display: flex; align-items: flex-start; gap: var(--space-sm);
  width: 100%; text-align: left; padding: 12px 14px;
  border: 1px solid var(--border-light); border-radius: var(--radius-md);
  background: var(--surface-card); color: var(--text-primary);
  font-family: inherit; font-size: 15px; line-height: 1.6; cursor: pointer;
  transition: border-color .15s ease, background .15s ease, box-shadow .15s ease;
}
.pack-option:hover:not(.disabled) { border-color: var(--color-primary); box-shadow: var(--shadow-sm); }
.pack-option.selected { border-color: var(--color-primary); background: var(--color-primary-light); }
.pack-option.correct { border-color: var(--color-success); background: var(--color-success-light); box-shadow: inset 0 0 0 1px var(--color-success); }
.pack-option.wrong { border-color: var(--color-danger); background: var(--color-danger-light); box-shadow: inset 0 0 0 1px var(--color-danger); }
.pack-option.missed { border-color: var(--color-success); border-style: dashed; background: var(--color-success-light); }
.pack-option.disabled { cursor: default; }
.pack-option.selected .opt-letter, .pack-option.correct .opt-letter { background: var(--color-primary); color: #fff; }
.pack-option.wrong .opt-letter { background: var(--color-danger); color: #fff; }
.opt-letter { width: 24px; height: 24px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; border-radius: 50%; background: var(--surface-hover); font-size: var(--fs-sm); font-weight: 600; }
.opt-text { flex: 1; }
.pack-multi-hint { margin: -4px 0 var(--space-md); color: var(--text-secondary); font-size: var(--fs-xs); }
.pack-subjective { margin-bottom: var(--space-md); }
.subj-input { width: 100%; min-height: 100px; box-sizing: border-box; resize: vertical; }
.subj-done { padding: var(--space-md); border-radius: var(--radius-md); background: var(--surface-hover); }
.subj-label { margin-bottom: 4px; font-size: var(--fs-xs); color: var(--text-muted); }
.subj-text { margin: 0; white-space: pre-wrap; line-height: 1.6; }
.pack-result { margin: var(--space-md) 0; padding: 10px 14px; border-radius: var(--radius-md); font-size: var(--fs-sm); }
.pack-result.correct { background: var(--color-success-light); border: 1px solid var(--color-success); }
.pack-result.partial { background: var(--color-warning-light); border: 1px solid var(--color-warning); }
.pack-result.wrong { background: var(--color-danger-light); border: 1px solid var(--color-danger); }
.pack-result-head { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 6px; }
.pack-result-answer { line-height: 1.65; color: var(--text-secondary); }
.pack-explanation { margin: var(--space-md) 0; padding: var(--space-md); border-radius: var(--radius-md); background: var(--color-primary-light); }
.pack-explanation h4 { margin: 0 0 5px; font-size: var(--fs-xs); color: var(--text-muted); }
.pack-explanation p { margin: 0; line-height: 1.65; }
.pack-dots { display: flex; flex-wrap: wrap; gap: 7px; margin: var(--space-lg) 0 var(--space-md); }
.dot { width: 30px; height: 30px; border-radius: 50%; border: 1px solid var(--border-light); background: var(--surface-card); color: var(--text-secondary); cursor: pointer; font-family: inherit; font-size: var(--fs-xs); }
.dot.answered { border-color: var(--color-success); color: var(--color-success); }
.dot.wrong { border-color: var(--color-danger); color: var(--color-danger); }
.dot.partial { border-color: var(--color-warning); color: var(--color-warning); }
.dot.current { border-color: var(--color-primary); background: var(--color-primary); color: #fff; }
.pack-actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); margin-top: var(--space-lg); padding-top: var(--space-md); border-top: 1px solid var(--border-light); }
.pack-actions .btn { flex: 1; min-width: 100px; justify-content: center; }
.pack-actions .btn:disabled { opacity: .45; cursor: not-allowed; }
.rp-shell { padding-bottom: var(--space-md); }
.rp-summary { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: var(--space-lg); background: var(--surface-hover); border-radius: var(--radius-md); }
.rp-sum-label { color: var(--text-muted); font-size: var(--fs-xs); }
.rp-sum-score { color: var(--color-primary); font-size: 36px; font-weight: 700; line-height: 1.2; }
.rp-sum-score small { font-size: var(--fs-md); color: var(--text-muted); font-weight: 500; }
.rp-sum-meta { color: var(--text-secondary); font-size: var(--fs-xs); }
.rp-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); margin: var(--space-lg) 0 var(--space-sm); }
.rp-toolbar h4 { margin: 0; }
.review-item { padding: 12px 0; border-bottom: 1px solid var(--border-light); }
.rv-q { display: flex; align-items: flex-start; gap: 7px; line-height: 1.65; }
.rv-type { flex-shrink: 0; font-size: var(--fs-xs); color: var(--text-muted); }
.rv-text { flex: 1; min-width: 0; word-break: break-word; }
.rv-icon { width: 8px; height: 8px; margin-top: 8px; border-radius: 50%; flex-shrink: 0; background: var(--text-muted); }
.rv-icon.ok { background: var(--color-success); }
.rv-icon.wrong { background: var(--color-danger); }
.rv-icon.partial { background: var(--color-warning); }
.rv-icon.pending { background: var(--text-muted); }
.rv-detail { display: flex; flex-direction: column; gap: 4px; margin: 7px 0 0 15px; font-size: var(--fs-sm); }
.rv-ans { opacity: .85; }
.rv-ans.ok { color: var(--color-success); opacity: 1; }
.rv-ans.bad { color: var(--color-danger); }
.rv-ans.partial { color: var(--color-warning); }
.rv-subj { white-space: pre-wrap; }
.rv-exp { margin: 7px 0 0 15px; color: var(--text-secondary); font-size: var(--fs-xs); line-height: 1.6; }
.rp-actions { display: flex; gap: var(--space-sm); justify-content: flex-end; margin-top: var(--space-lg); }
@media (max-width: 640px) {
  .pack-header { align-items: flex-start; }
  .pack-actions { margin-left: calc(-1 * var(--space-md)); margin-right: calc(-1 * var(--space-md)); padding: var(--space-md) var(--space-md) calc(var(--space-md) + env(safe-area-inset-bottom)); margin-top: auto; }
  .pack-shell { min-height: calc(100dvh - 48px); }
  .pack-actions .btn { min-width: 0; }
  .rp-toolbar { align-items: flex-start; flex-direction: column; }
}
</style>
