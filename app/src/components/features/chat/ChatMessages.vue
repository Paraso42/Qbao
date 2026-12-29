<!-- 对应 legacy chat.js：chatRenderMessage/chatLoadMessages/chatScrollToBottom（扁平消息：头像+名称+无气泡内容，DeepSeek 风格） -->
<template>
  <div class="chat-messages" ref="container" @scroll="onScroll">
    <!-- P2.4 虚拟滚动：顶部占位撑开早前消息 -->
    <div v-if="vState.topPad" class="chat-virt-pad" :style="{ height: vState.topPad + 'px' }"></div>
    <template v-for="m in vState.list" :key="m.id">
      <!-- 撤回/系统消息 -->
      <div v-if="m.is_revoked" class="chat-msg-system">
        {{ m.isMine ? '你撤回了一条消息' : ((m.sender_name || '') + ' 撤回了一条消息') }}
      </div>
      <!-- 普通消息（扁平无气泡） -->
      <div v-else class="chat-msg" :class="m.isMine ? 'chat-msg-mine' : 'chat-msg-other'">
        <div class="chat-msg-avatar" :class="m.isMine ? 'mine' : 'other'">
          <img v-if="m.avatarUrl && !failedImgs[m.avatarUrl]" :src="m.avatarUrl" @error="imgError(m.avatarUrl)" />
          <span v-else>{{ m.initial }}</span>
        </div>
        <div class="chat-msg-body">
          <div class="chat-msg-meta">
            <span v-if="!m.isMine && m.sender_name" class="chat-msg-sender">{{ m.sender_name }}</span>
            <span class="chat-msg-time">{{ m.time }}</span>
          </div>

          <!-- 回复引用 -->
          <div v-if="m.reply_to && m.reply_to.userName" class="chat-msg-reply">
            回复 {{ m.reply_to.userName }}：{{ (m.reply_to.content || '').substring(0, 30) }}
          </div>

          <!-- 图片消息 -->
          <div v-if="m.msg_type === 'image'" class="chat-msg-content">
            <div class="chat-msg-image-wrap">
              <img
                v-for="(url, i) in (m.imageSrcs || [])"
                :key="i"
                :src="mediaSrc(m.imageThumbs[i] || url)"
                class="chat-msg-image"
                loading="lazy"
                decoding="async"
                @error="onImageError(m, m.imageThumbs[i] || url)"
                @load="onImageLoaded(m.imageThumbs[i] || url)"
                @click="previewImage(mediaSrc(url))"
              />
            </div>
            <div v-if="m.content && m.content.trim()" class="chat-msg-text">{{ m.content }}</div>
          </div>
          <!-- 文件消息 -->
          <div v-else-if="m.msg_type === 'file'" class="chat-msg-content">
            <div class="chat-msg-file" @click="openFile(m.fileUrl)">
              <span class="chat-msg-file-icon"><Icon name="file" :size="22" /></span>
              <div class="chat-msg-file-info">
                <div class="chat-msg-file-name">{{ (m.file_info || {}).name || '文件' }}</div>
                <div v-if="(m.file_info || {}).size" class="chat-msg-file-size">{{ formatFileSize((m.file_info || {}).size) }}</div>
              </div>
            </div>
            <div v-if="m.content && m.content.trim()" class="chat-msg-text">{{ m.content }}</div>
          </div>
          <!-- 多题题包：标题 + 开始答题/导入（完成后变为查看） -->
          <div v-else-if="m.pack" class="chat-msg-content">
            <div class="chat-quiz-pack">
              <div class="chat-pack-top">
                <span class="chat-pack-icon"><Icon name="books" :size="18" /></span>
                <div class="chat-pack-heading">
                  <div class="chat-pack-title">{{ m.packTitle }}</div>
                  <div class="chat-pack-from">来自：{{ (m.quiz_data || {}).fromUserName || m.sender_name || '好友' }}</div>
                </div>
              </div>
              <div class="chat-pack-summary" :class="{ done: m.packDone }">{{ m.packSummary }}</div>
              <div class="chat-pack-actions">
                <button class="btn btn-primary btn-small chat-pack-btn" @click="sharedQuiz.openPack(m)">
                  {{ m.packDone ? '查看' : '开始答题' }}
                </button>
                <button class="btn btn-secondary btn-small chat-pack-btn" @click="sharedQuiz.openImport(m)">导入</button>
              </div>
            </div>
          </div>
          <!-- 单题分享（仅作答，不提供导入） -->
          <div v-else-if="m.msg_type === 'quiz_share' || m.msg_type === 'bank_share'" class="chat-msg-content">
            <div class="chat-msg-quiz-share">
              <div class="chat-quiz-share-header">
                <span class="chat-quiz-share-icon"><Icon name="edit" :size="17" /></span>
                <span class="chat-quiz-share-title">{{ m.typeName }}</span>
              </div>
              <div class="chat-quiz-share-from">来自：{{ (m.quiz_data || {}).fromUserName || '好友' }}</div>
              <div v-if="m.q && m.q.tag" class="chat-quiz-share-tag"><Icon name="tag" :size="11" /> {{ m.q.tag }}</div>
              <div v-if="m.q" class="chat-quiz-share-question" v-html="renderMarkdown(m.q.question || '')"></div>

              <!-- 已作答结果（单选/判断/不定项） -->
              <div v-if="m.result && m.result.answered && m.q && (m.q.type === 'single' || m.q.type === 'judge' || m.q.type === 'multi')" class="chat-quiz-result" :class="quizResultState(m)">
                <div class="chat-quiz-result-head"><Icon :name="quizResultIcon(m)" :size="13" /> {{ quizResultLabel(m) }}</div>
                <div class="chat-quiz-result-opts">
                  <div v-for="(opt, oi) in (m.q.options || [])" :key="oi" class="chat-quiz-result-opt" :class="resultOptionClass(m, oi)" v-html="resultLabels[oi] + '. ' + renderMarkdown(opt)"></div>
                </div>
                <div class="chat-quiz-result-answers">
                  <div class="answer-line">
                    <span :class="quizResultState(m) === 'correct' ? 'mark-ok' : (quizResultState(m) === 'partial' ? 'mark-partial' : 'mark-bad')">{{ quizResultState(m) === 'correct' ? '✓' : (quizResultState(m) === 'partial' ? '!' : '✗') }}</span>
                    <b>你的答案：</b><span v-html="yourAnswerHtml(m)"></span>
                  </div>
                  <div class="answer-line">
                    <span class="mark-ok">✓</span>
                    <b>标准答案：</b><span v-html="standardAnswerHtml(m)"></span>
                  </div>
                </div>
                <div class="chat-quiz-result-meta">作答人：{{ m.result.answeredBy || '好友' }} · 来自：{{ (m.quiz_data || {}).fromUserName || '好友' }}</div>
                <div v-if="m.q.explanation" class="chat-quiz-result-explain"><Icon name="book" :size="11" /> <span v-html="renderMarkdown(m.q.explanation)"></span></div>
              </div>
              <!-- 已作答结果（主观题） -->
              <div v-else-if="m.result && m.result.answered" class="chat-quiz-result correct">
                <div class="chat-quiz-result-head"><Icon name="check" :size="13" /> 已作答（主观题）</div>
                <div class="answer-line"><b>你的答案：</b><span v-html="renderMarkdown(m.result.chosenAnswerText || m.result.chosenAnswer || '')"></span></div>
                <div v-if="m.result.correctAnswerText" class="answer-line"><b>参考答案：</b><span v-html="renderMarkdown(m.result.correctAnswerText)"></span></div>
              </div>
              <!-- 接收方：作答界面 -->
              <div v-else-if="!m.isMine" class="chat-quiz-answer">
                <div v-if="m.q && m.q.type === 'single' && (m.q.options || []).length > 0" class="chat-quiz-answer-opts">
                  <button v-for="(opt, oi) in m.q.options" :key="oi" class="chat-quiz-option-btn" :disabled="submitting[m.id]" @click="answerOption(m, oi)" v-html="resultLabels[oi] + '. ' + renderMarkdown(opt)"></button>
                </div>
                <div v-else-if="m.q && m.q.type === 'judge'" class="chat-quiz-answer-judge">
                  <button class="chat-quiz-option-btn" :disabled="submitting[m.id]" @click="answerOption(m, 0)"><Icon name="check" :size="12" /> 正确</button>
                  <button class="chat-quiz-option-btn" :disabled="submitting[m.id]" @click="answerOption(m, 1)"><Icon name="x" :size="12" /> 错误</button>
                </div>
                <div v-else-if="m.q && m.q.type === 'multi' && (m.q.options || []).length > 0" class="chat-quiz-answer-multi">
                  <div class="chat-quiz-answer-opts">
                    <button
                      v-for="(opt, oi) in m.q.options"
                      :key="oi"
                      class="chat-quiz-option-btn"
                      :class="{ selected: isChatMultiSelected(m, oi) }"
                      :disabled="submitting[m.id]"
                      @click="toggleChatMulti(m, oi)"
                      v-html="resultLabels[oi] + '. ' + renderMarkdown(opt)"
                    ></button>
                  </div>
                  <button class="chat-quiz-submit-btn chat-quiz-multi-submit" :disabled="submitting[m.id] || !chatMultiCount(m)" @click="answerMulti(m)">确定</button>
                </div>
                <div v-else class="chat-quiz-answer-text">
                  <input v-model="textAnswers[m.id]" type="text" class="chat-quiz-text-input" placeholder="输入答案..." />
                  <button class="chat-quiz-submit-btn" :disabled="submitting[m.id]" @click="submitText(m)">提交</button>
                </div>
              </div>
              <!-- 发送方：等待作答 -->
              <div v-else class="chat-quiz-waiting"><Icon name="clock" :size="12" /> 等待好友作答...</div>
            </div>
          </div>
          <!-- 文本消息 -->
          <div v-else class="chat-msg-content">
            <div class="chat-msg-text">{{ m.content || '' }}</div>
          </div>

          <div v-if="m.revocable" class="chat-msg-revoke" @click="store.revokeMessage(m.id)">撤回</div>
        </div>
      </div>
    </template>

    <!-- 虚拟滚动：底部占位撑开后续消息 -->
    <div v-if="vState.botPad" class="chat-virt-pad" :style="{ height: vState.botPad + 'px' }"></div>

    <!-- 图片预览 -->
    <Teleport to="body">
      <div v-if="previewUrl" class="chat-img-lightbox" @click="previewUrl = null">
        <img :src="previewUrl" />
      </div>
    </Teleport>
  </div>
</template>

<script setup>
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useChatStore } from '../../../stores/chat'
import { useUserStore } from '../../../stores/user'
import Icon from '../../ui/Icon.vue'
import { renderMarkdown, formatFileSize, resolveMediaUrl, resolveMediaSrc } from '../../../services/utils'
import { msgEstimateHeight, computeChatWindow } from '../../../services/chatVirtual'
import { mediaKey, ensureLoaded, warmMedia, withMediaWidth, cachedOrOriginal } from '../../../services/mediaCache'
import { isQuizPackMessage, quizPackTitleOf } from '../../../services/quizPack'
import { calcStats } from '../../../services/questions'
import { useSharedQuizStore } from '../../../stores/sharedQuiz'

// v3.37.6：列表只拉小图（?w=480），点开大图才拉原图。
// 老消息没有派生小图时服务端会静默回退原图，所以这里无条件加参数是安全的。
const THUMB_WIDTH = 480
function withThumbWidth(url) {
  return withMediaWidth(url, THUMB_WIDTH)
}

const store = useChatStore()
const user = useUserStore()
const sharedQuiz = useSharedQuizStore()

const container = ref(null)
const previewUrl = ref(null)
const failedImgs = ref({})
const textAnswers = reactive({})
const submitting = reactive({})
const multiDrafts = reactive({})

const resultLabels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
const typeMap = { single: '单选题', judge: '判断题', multi: '不定项选择题', term: '名词解释', short: '简答题' }

function quizQuestion(msg) {
  const qd = msg.quiz_data || {}
  return (qd.questions || [])[0] || null
}
function quizResult(msg) {
  return (msg.quiz_data || {})._result || null
}
function avatarUrlOf(m) {
  const room = store.currentRoom
  if (!room || !room.members) return null
  const mem = room.members.find((x) => x.id === m.user_id)
  return mem && mem.avatar_url ? resolveMediaUrl(mem.avatar_url) : null
}
function canRevoke(m) {
  if (!m.created_at) return false
  return (Date.now() - new Date(m.created_at).getTime()) < 2 * 60 * 1000
}

// —— P2.4 虚拟滚动：消息窗口化渲染（1000+ 消息不整体重建 DOM） ——
// 行高按消息类型估算（图片/分享题/文件更高）；前缀高度二分定位可见窗口，
// 上下 spacer 撑开滚动区，仅渲染窗口 ±300px 内的消息。
const VIRT_ROW = 84
const VIRT_GAP = 12
const VIRT_BUF = 300
const scrollTop = ref(0)
const viewH = ref(600)

function msgEstimate(m) { return msgEstimateHeight(m, VIRT_ROW) }

// 同步更新滚动位置：后台/未聚焦窗口 rAF 可能长期不触发，导致窗口渲染滞后（P2.4 实测）
function onScroll() {
  const el = container.value
  if (!el) return
  scrollTop.value = el.scrollTop
}
function measureView() {
  const el = container.value
  if (el) viewH.value = el.clientHeight || 600
}

const vState = computed(() => {
  const all = prepared.value
  const n = all.length
  if (n <= 80) return { list: all, topPad: 0, botPad: 0 } // 小列表直接全量渲染
  const heights = []
  for (let i = 0; i < n; i++) heights.push(msgEstimate(all[i]))
  const w = computeChatWindow({
    total: n, heights, gap: VIRT_GAP,
    scrollTop: scrollTop.value, viewH: viewH.value, buf: VIRT_BUF,
  })
  return { list: all.slice(w.startIdx, w.endIdx), topPad: w.topPad, botPad: w.botPad }
})
const prepared = computed(() => {
  return store.messages.map((m) => {
    const isMine = m.user_id === user.userId
    const q = quizQuestion(m)
    const result = quizResult(m)
    const pack = isQuizPackMessage(m)
    const packCount = pack ? ((m.quiz_data || {}).questions || []).length : 0
    const packAttempt = pack ? (m.quiz_attempt || null) : null
    const packAnswerCount = packAttempt
      ? (packAttempt.user_answers || []).filter((a) => a !== undefined && a !== null && a !== -1).length
      : 0
    const packStats = pack && packAttempt ? calcStats({ questions: (m.quiz_data || {}).questions || [], userAnswers: packAttempt.user_answers || [] }) : null
    const packDone = !!(packAttempt && packAttempt.status === 'completed')
    return {
      ...m,
      isMine,
      q,
      result,
      pack,
      packTitle: pack ? quizPackTitleOf(m) : '',
      packCount,
      packDone,
      packAnswerCount,
      packSummary: packDone
        ? '已完成 · 答对 ' + (packStats ? packStats.objCorrect + packStats.subjCount : 0) + '/' + packCount + ' 题'
        : (packAttempt ? '已答 ' + packAnswerCount + '/' + packCount + ' 题' : packCount + ' 题'),
      typeName: q ? (typeMap[q.type] || q.type || '') : '',
      initial: isMine ? (user.shortName || '我') : (m.sender_name || '?').charAt(0).toUpperCase(),
      avatarUrl: avatarUrlOf(m),
      // 服务端已在下发时为受保护媒体签好 ticket，这里只需补全为绝对地址
      imageSrcs: (m.images || []).map((u) => resolveMediaSrc(u)),
      imageThumbs: (m.images || []).map((u) => withThumbWidth(resolveMediaSrc(u))),
      fileUrl: resolveMediaSrc((m.file_info || {}).url),
      time: store.formatTime(m.created_at),
      revocable: isMine && !m.is_revoked && canRevoke(m)
    }
  })
})

function imgError(url) {
  if (url) failedImgs.value = { ...failedImgs.value, [url]: true }
}

// —— v3.37.5：图片「刚开始好好的，过一会儿就裂」——
// 服务端媒体 ticket 只有 1 小时有效期，消息列表里的地址是**加载那一刻**签发的；
// 页面停留超过 1 小时后，任何还没被浏览器缓存的图再请求都会 401，且 <img> 不会自愈。
// 处理：失败时向服务端要一次新签发的地址（loadMessages），并给地址挂 nonce 强制重取
// （旧地址可能已被中间层按「图片」缓存了 401/404，不换 URL 会一直裂）。
const retriedImgs = ref({})
const mediaNonce = ref(0)

// —— v3.37.6：本地图片缓存 ——
// 服务端票据现在按 30 分钟时间桶签发（同一张图 URL 稳定），但换桶后 URL 仍会变，
// 而浏览器缓存键就是 URL。所以这里再补一层「按文件名缓存 Blob」：
// 只要这张图在本机出现过一次，之后无论票据怎么换、甚至离线，渲染都不再走网络。
const mediaMap = ref({}) // mediaKey -> blob: 地址
function mediaSrc(url) {
  if (!url) return url
  const base = cachedOrOriginal(url, mediaMap.value)
  if (base !== url) return base // blob: 地址不能再挂查询参数
  const n = retriedImgs.value[url]
  if (!n) return url
  return url + (url.indexOf('?') === -1 ? '?' : '&') + 'r=' + n
}

// 消息列表变化时，把「本机已有的图」一次性解析成 blob: 地址（纯本地读，不发请求）
async function primeMedia() {
  const urls = []
  for (const m of prepared.value) {
    for (const u of (m.imageThumbs || [])) urls.push(u)
    if (m.fileUrl) urls.push(m.fileUrl)
  }
  if (!urls.length) return
  const found = await ensureLoaded(urls)
  if (Object.keys(found).length) mediaMap.value = { ...mediaMap.value, ...found }
}

// 图片加载成功后再落盘一份（走浏览器 HTTP 缓存，几乎不额外耗流量），下次直接命中
function onImageLoaded(url) {
  const key = mediaKey(url)
  if (!key || mediaMap.value[key]) return
  warmMedia(url).then((objUrl) => {
    if (objUrl) mediaMap.value = { ...mediaMap.value, [key]: objUrl }
  }).catch(() => {})
}
async function onImageError(m, url) {
  if (!url) return
  const tried = retriedImgs.value[url] || 0
  if (tried >= 2) {
    // 两次重试仍失败：标记真·损坏，避免无限重试打爆服务端
    imgError(url)
    return
  }
  retriedImgs.value = { ...retriedImgs.value, [url]: tried + 1 }
  mediaNonce.value++
  if (store.openRoomId) await store.loadMessages(store.openRoomId, false)
}

function previewImage(url) {
  // url 是 imageSrcs 里已解析好的地址（可能带服务端 ticket），原样打开即可
  if (url) previewUrl.value = url
}

function openFile(url) {
  if (url) window.open(resolveMediaUrl(url), '_blank')
}

function quizResultState(m) {
  const r = quizResult(m)
  if (!r) return ''
  if (r.answerResult) return r.answerResult
  return r.correct ? 'correct' : 'wrong'
}
function quizResultLabel(m) {
  const s = quizResultState(m)
  return s === 'partial' ? '部分正确' : (s === 'correct' ? '回答正确！' : '回答错误')
}
function quizResultIcon(m) {
  const s = quizResultState(m)
  return s === 'correct' ? 'check' : (s === 'partial' ? 'info' : 'x')
}

function resultOptionClass(m, oi) {
  const r = quizResult(m)
  if (!r) return 'opt-muted'
  const chosen = Array.isArray(r.chosenAnswerIdx) ? r.chosenAnswerIdx : (r.chosenAnswerIdx >= 0 ? [r.chosenAnswerIdx] : [])
  const correct = Array.isArray(r.correctAnswerIdx) ? r.correctAnswerIdx : (r.correctAnswerIdx >= 0 ? [r.correctAnswerIdx] : [])
  if (chosen.includes(oi) && correct.includes(oi)) return 'opt-correct'
  if (chosen.includes(oi)) return 'opt-wrong'
  if (correct.includes(oi)) return 'opt-correct'
  return 'opt-muted'
}

function yourOptLabel(r) {
  return (r && r.chosenAnswerIdx !== undefined && r.chosenAnswerIdx !== null && r.chosenAnswerIdx >= 0) ? resultLabels[r.chosenAnswerIdx] : ''
}
function correctOptLabel(r) {
  return (r && r.correctAnswerIdx !== undefined && r.correctAnswerIdx !== null && r.correctAnswerIdx >= 0) ? resultLabels[r.correctAnswerIdx] : ''
}
function yourAnswerHtml(m) {
  const r = m.result
  if (Array.isArray(r.chosenAnswerIdx)) return renderMarkdown(r.chosenAnswerText || r.chosenAnswer || '未选择')
  const label = yourOptLabel(r)
  return (label ? label + '. ' : '') + renderMarkdown(r.chosenAnswerText || r.chosenAnswer || '')
}
function standardAnswerHtml(m) {
  const r = m.result
  if (Array.isArray(r.correctAnswerIdx)) return renderMarkdown(r.correctAnswerText || '')
  const label = correctOptLabel(r)
  return (label ? label + '. ' : '') + renderMarkdown(r.correctAnswerText || '')
}

function isChatMultiSelected(m, oi) {
  return (multiDrafts[m.id] || []).includes(oi)
}
function chatMultiCount(m) {
  return (multiDrafts[m.id] || []).length
}
function toggleChatMulti(m, oi) {
  if (submitting[m.id]) return
  const cur = Array.isArray(multiDrafts[m.id]) ? multiDrafts[m.id].slice() : []
  const pos = cur.indexOf(oi)
  if (pos >= 0) cur.splice(pos, 1)
  else cur.push(oi)
  multiDrafts[m.id] = cur.sort((a, b) => a - b)
}
async function answerMulti(m) {
  if (submitting[m.id]) return
  const selected = multiDrafts[m.id] || []
  if (selected.length === 0) return
  submitting[m.id] = true
  try { await store.answerSharedQuiz(m.id, selected) }
  finally { submitting[m.id] = false }
}

async function answerOption(m, oi) {
  if (submitting[m.id]) return
  submitting[m.id] = true
  try { await store.answerSharedQuiz(m.id, oi) }
  finally { submitting[m.id] = false }
}

async function submitText(m) {
  const v = (textAnswers[m.id] || '').trim()
  if (!v || submitting[m.id]) return
  submitting[m.id] = true
  try { await store.answerSharedQuizText(m.id, v) }
  finally { submitting[m.id] = false; textAnswers[m.id] = '' }
}

function scrollToBottom() {
  nextTick(() => {
    const el = container.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

function isNearBottom() {
  const el = container.value
  if (!el) return true
  return el.scrollHeight - el.scrollTop - el.clientHeight < 50
}

watch(() => store.messages, () => { primeMedia() }, { immediate: true })

watch(() => store.openRoomId, (id, old) => {
  if (id && id !== old) {
    scrollToBottom()
    setTimeout(scrollToBottom, 300)
  }
})

watch(() => store.messages.length, (n, o) => {
  if (n > o && isNearBottom()) scrollToBottom()
})

onMounted(() => { measureView(); scrollToBottom(); window.addEventListener('resize', measureView) })
onBeforeUnmount(() => { window.removeEventListener('resize', measureView) })
</script>

<style scoped>
.chat-virt-pad { flex-shrink: 0; }
.chat-messages {
  flex: 1;
  overflow-y: auto;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  -webkit-overflow-scrolling: touch;
}

/* 扁平消息：头像 + 名称 + 内容块 + 时间 */
.chat-msg {
  display: flex;
  gap: 10px;
  max-width: 82%;
  animation: chatMsgFadeIn 0.2s ease;
}
@keyframes chatMsgFadeIn {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
.chat-msg-mine { align-self: flex-end; flex-direction: row-reverse; }
.chat-msg-other { align-self: flex-start; }

.chat-msg-avatar {
  width: 36px;
  height: 36px;
  min-width: 36px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  font-weight: 700;
  color: #fff;
  overflow: hidden;
  flex-shrink: 0;
}
.chat-msg-avatar.mine { background: var(--gradient-primary); }
.chat-msg-avatar.other { background: linear-gradient(135deg, var(--exam-color-4), var(--exam-color-5)); }
.chat-msg-avatar img { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }

.chat-msg-body { display: flex; flex-direction: column; min-width: 0; }
.chat-msg-mine .chat-msg-body { align-items: flex-end; }
.chat-msg-other .chat-msg-body { align-items: flex-start; }

.chat-msg-meta { display: flex; align-items: baseline; gap: 6px; }
.chat-msg-sender { font-size: 10px; color: var(--text-muted); }
.chat-msg-time { font-size: 10px; color: var(--text-muted); }

.chat-msg-content { max-width: 100%; }
.chat-msg-text {
  font-size: var(--fs-base);
  line-height: var(--lh-normal);
  color: var(--text-primary);
  word-break: break-word;
  white-space: pre-wrap;
}

/* 回复引用 */
.chat-msg-reply {
  font-size: 10px;
  opacity: 0.7;
  margin-bottom: 4px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
  color: var(--text-secondary);
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 撤回按钮 */
.chat-msg-revoke {
  font-size: 10px;
  color: var(--text-muted);
  cursor: pointer;
  text-decoration: underline;
  margin-top: 2px;
}
.chat-msg-revoke:hover { color: var(--color-danger); }

/* 系统消息（撤回） */
.chat-msg-system {
  align-self: center;
  font-size: 11px;
  color: var(--text-muted);
  font-style: italic;
  opacity: 0.7;
}

/* 图片消息 */
.chat-msg-image-wrap { display: flex; flex-wrap: wrap; gap: 4px; max-width: 300px; }
.chat-msg-image {
  max-width: 240px;
  max-height: 240px;
  object-fit: cover;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: opacity var(--transition-fast);
}
.chat-msg-image:hover { opacity: 0.85; }

/* 文件消息 */
.chat-msg-file {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  background: var(--surface-card);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-light);
  cursor: pointer;
  transition: background var(--transition-fast);
  min-width: 200px;
}
.chat-msg-file:hover { background: var(--surface-hover); }
.chat-msg-file-icon { font-size: 24px; flex-shrink: 0; }
.chat-msg-file-info { flex: 1; min-width: 0; }
.chat-msg-file-name {
  font-size: var(--fs-xs);
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chat-msg-file-size { font-size: 10px; color: var(--text-muted); margin-top: 2px; }

/* 多题题包卡片：标题在上，开始答题/导入左右分列 */
.chat-quiz-pack {
  background: var(--surface-card);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
  min-width: 240px;
  max-width: 320px;
  box-shadow: var(--shadow-sm);
}
.chat-pack-top { display: flex; align-items: flex-start; gap: 8px; }
.chat-pack-icon {
  width: 32px; height: 32px; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
  border-radius: var(--radius-md);
  background: var(--color-primary-light);
  color: var(--color-primary);
}
.chat-pack-heading { min-width: 0; flex: 1; }
.chat-pack-title { font-size: var(--fs-sm); font-weight: 600; color: var(--text-primary); line-height: 1.45; word-break: break-word; }
.chat-pack-from { margin-top: 3px; font-size: 10px; color: var(--text-muted); }
.chat-pack-summary { margin-top: 9px; font-size: 11px; color: var(--text-secondary); }
.chat-pack-summary.done { color: var(--color-success); }
.chat-pack-actions { display: flex; gap: 8px; margin-top: 10px; }
.chat-pack-btn { flex: 1; justify-content: center; }

/* 题目分享卡片 */
.chat-msg-quiz-share {
  background: var(--surface-card);
  border: 1px solid var(--color-primary-light);
  border-radius: var(--radius-md);
  padding: 12px;
  min-width: 220px;
  max-width: 300px;
  cursor: pointer;
  transition: box-shadow var(--transition-fast);
}
.chat-msg-quiz-share:hover { box-shadow: var(--shadow-md); }
.chat-quiz-share-header { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.chat-quiz-share-icon { font-size: 20px; }
.chat-quiz-share-title { font-size: var(--fs-sm); font-weight: 600; color: var(--color-primary); }
.chat-quiz-share-from { font-size: 10px; color: var(--text-muted); margin-bottom: 8px; }
.chat-quiz-share-tag {
  font-size: 10px;
  padding: 1px 6px;
  background: var(--surface-hover);
  border-radius: 10px;
  color: var(--text-secondary);
  display: inline-block;
  margin-bottom: 6px;
}
.chat-quiz-share-question {
  font-size: var(--fs-sm);
  color: var(--text-primary);
  margin: 6px 0;
  line-height: var(--lh-normal);
  word-break: break-word;
}

/* 作答结果 */
.chat-quiz-result {
  margin-top: 8px;
  padding: 10px;
  border-radius: var(--radius-md);
}
.chat-quiz-result.correct { background: var(--color-success-light); border: 1px solid var(--color-success); }
.chat-quiz-result.partial { background: var(--color-warning-light); border: 1px solid var(--color-warning); }
.chat-quiz-result.wrong { background: var(--color-danger-light); border: 1px solid var(--color-danger); }
.chat-quiz-result-head { font-size: var(--fs-sm); font-weight: 600; margin-bottom: 8px; display: flex; align-items: center; gap: 5px; }
.chat-quiz-result-opts { display: flex; flex-direction: column; gap: 3px; margin-bottom: 8px; }
.chat-quiz-result-opt { font-size: 11px; padding: 3px 6px; border-radius: var(--radius-sm); }
.chat-quiz-result-opt.opt-correct { background: var(--color-success-light); color: var(--color-success); }
.chat-quiz-result-opt.opt-wrong { background: var(--color-danger-light); color: var(--color-danger); }
.chat-quiz-result-opt.opt-muted { color: var(--text-secondary); }
.chat-quiz-result-answers { font-size: 11px; margin-top: 4px; }
.answer-line { margin-bottom: 3px; }
.mark-ok { color: var(--color-success); }
.mark-partial { color: var(--color-warning); }
.mark-bad { color: var(--color-danger); }
.chat-quiz-result-meta { font-size: 10px; color: var(--text-muted); margin-top: 6px; }
.chat-quiz-result-explain {
  font-size: 10px;
  color: var(--text-muted);
  margin-top: 6px;
  padding: 6px;
  background: var(--surface-hover);
  border-radius: var(--radius-sm);
  display: flex;
  align-items: flex-start;
  gap: 5px;
}

/* 作答界面 */
.chat-quiz-answer { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.chat-quiz-answer-opts { display: flex; flex-direction: column; gap: 4px; }
.chat-quiz-answer-judge { display: flex; gap: 8px; }
.chat-quiz-answer-judge .chat-quiz-option-btn { flex: 1; }
.chat-quiz-answer-text { display: flex; gap: 6px; }
.chat-quiz-option-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  text-align: left;
  padding: 6px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--surface-bg);
  cursor: pointer;
  font-family: inherit;
  font-size: var(--fs-xs);
  color: var(--text-primary);
  transition: background var(--transition-fast), border-color var(--transition-fast);
}
.chat-quiz-option-btn:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--color-primary); }
.chat-quiz-option-btn.selected { border-color: var(--color-primary); background: var(--color-primary-light); color: var(--color-primary); }
.chat-quiz-option-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.chat-quiz-answer-multi { display: flex; flex-direction: column; gap: 6px; }
.chat-quiz-multi-submit { align-self: flex-start; min-width: 80px; }
.chat-quiz-text-input {
  flex: 1;
  padding: 6px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  font-size: var(--fs-xs);
  font-family: inherit;
  color: var(--text-primary);
  background: var(--surface-bg);
}
.chat-quiz-text-input:focus { border-color: var(--color-primary); box-shadow: var(--shadow-glow); outline: none; }
.chat-quiz-submit-btn {
  padding: 6px 12px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-primary);
  color: #fff;
  cursor: pointer;
  font-family: inherit;
  font-size: var(--fs-xs);
}
.chat-quiz-submit-btn:hover:not(:disabled) { background: var(--color-primary-hover); }
.chat-quiz-submit-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.chat-quiz-waiting {
  margin-top: 8px;
  font-size: 11px;
  color: var(--text-muted);
  padding: 6px 8px;
  background: var(--surface-hover);
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  gap: 5px;
}

/* 图片预览 */
.chat-img-lightbox {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  background: rgba(0, 0, 0, 0.85);
  z-index: 99999;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.chat-img-lightbox img {
  max-width: 90vw;
  max-height: 90vh;
  object-fit: contain;
  border-radius: var(--radius-md);
}
</style>