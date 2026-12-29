// ============================================================
// chat store — 聊天/好友系统（自 legacy chat.js 迁移）
// 状态：roomsCache/friends/requests/activeTab/openRoomId/轮询/未读
// 轮询 /chat/updates（15s；桌面端以 background 模式常驻用于托盘提醒，网页端关闭弹窗即停）；分享车 quiz cart。
// ============================================================
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useUserStore } from './user'
import { useUiStore } from './ui'
import { fetchWithAuth } from '../services/api'
import * as chatApi from '../services/chatApi'
import { resolveMediaUrl, normalizeIndexSet, correctIndices } from '../services/utils'
import { getActiveMultiSettings } from '../services/questionSettings'

const POLL_INTERVAL = 15000

let pollTimer = null
let pollBackoff = 0

export const useChatStore = defineStore('chat', () => {
  const user = useUserStore()
  const ui = useUiStore()

  // —— 状态 ——
  const modalOpen = ref(false)
  const roomsCache = ref([])
  const friends = ref([])
  const requests = ref([])
  const activeTab = ref('rooms') // rooms | friends | requests
  const openRoomId = ref(null)
  const messages = ref([])
  const totalUnread = ref(0)
  const pendingRequests = ref(0)
  const polling = ref(false)
  const backgroundPolling = ref(false)
  const searchQuery = ref('')
  const isMobileShowingRoom = ref(false)
  const sending = ref(false)
  const quizCart = ref([]) // [{ question, path, flatIdx, qIndex }]
  const selectedMemberIds = ref([]) // 群聊/邀请选人
  const sharePickerOpen = ref(false)

  // —— 工具（同 legacy chatGetRoomName / chatFormatTime）——
  function getRoomName(room) {
    if (!room) return '聊天'
    if (room.type === 'group') return room.name || '群聊'
    const members = room.members || []
    const other = members.find((m) => m.id !== user.userId)
    return other ? (other.display_name || other.username) : '聊天'
  }

  // 消息时间：今天 HH:mm，昨天，否则 MM-DD
  function formatTime(isoStr) {
    if (!isoStr) return ''
    try {
      const d = new Date(isoStr)
      if (isNaN(d.getTime())) return ''
      const now = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      const startOfMsgDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
      const diffDays = Math.round((startOfToday - startOfMsgDay) / 86400000)
      if (diffDays === 0) return hm
      if (diffDays === 1) return '昨天'
      return pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    } catch (e) { return '' }
  }

  function lastMsgPreview(room) {
    const m = room.last_message || null
    if (!m) return ''
    if (m.msg_type === 'image') return '[图片]'
    if (m.msg_type === 'file') return '[文件]'
    if (m.msg_type === 'quiz_share' || m.msg_type === 'bank_share' || m.msg_type === 'quiz_pack') return '[分享题目]'
    return (m.content || '').substring(0, 30)
  }

  // —— 渲染数据准备（computed 供组件用）——
  const roomList = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    return roomsCache.value
      .filter((room) => !q || getRoomName(room).toLowerCase().indexOf(q) !== -1)
      .map((room) => {
        const name = getRoomName(room)
        let otherAvatar = null
        if (room.type === 'direct') {
          const other = (room.members || []).find((m) => m.id !== user.userId)
          if (other && other.avatar_url) otherAvatar = other.avatar_url
        }
        return {
          ...room,
          name,
          initial: name.charAt(0).toUpperCase(),
          otherAvatar,
          otherAvatarSrc: resolveMediaUrl(otherAvatar),
          preview: lastMsgPreview(room),
          time: formatTime(room.last_message ? room.last_message.created_at : ''),
          unread: parseInt(room.unread_count) || 0,
          active: openRoomId.value === room.id
        }
      })
  })

  const friendList = computed(() => {
    const q = searchQuery.value.trim().toLowerCase()
    return friends.value
      .filter((f) => !q || (f.display_name || f.username || '').toLowerCase().indexOf(q) !== -1)
      .map((f) => {
        const name = f.display_name || f.username
        const diff = f.last_seen_at ? (Date.now() - new Date(f.last_seen_at).getTime()) : Infinity
        return {
          ...f,
          name,
          initial: (name || '?').charAt(0).toUpperCase(),
          avatarSrc: resolveMediaUrl(f.avatar_url),
          online: diff < 5 * 60 * 1000
        }
      })
  })

  const requestList = computed(() => {
    return requests.value.map((r) => ({
      ...r,
      name: r.display_name || r.username,
      initial: (r.display_name || r.username || '?').charAt(0).toUpperCase(),
      avatarSrc: resolveMediaUrl(r.avatar_url)
    }))
  })

  const currentRoom = computed(() => {
    if (!openRoomId.value) return null
    return roomsCache.value.find((r) => r.id === openRoomId.value) || null
  })

  const headerStatus = computed(() => {
    const room = currentRoom.value
    if (!room) return ''
    if (room.type === 'group') return (room.members || []).length + ' 人'
    const other = (room.members || []).find((m) => m.id !== user.userId)
    if (other && other.last_seen_at) {
      const diff = Date.now() - new Date(other.last_seen_at).getTime()
      return diff < 5 * 60 * 1000 ? '在线' : '离线'
    }
    return ''
  })

  const canShareQuiz = computed(() => {
    const room = currentRoom.value
    return !!(room && (room.type === 'direct' || room.type === 'group'))
  })

  // —— 加载 ——
  async function loadRooms() {
    if (!user.isOnline) return
    try { roomsCache.value = await chatApi.getRooms() }
    catch (e) { console.warn('[chat] loadRooms failed:', e) }
  }

  async function loadFriends() {
    if (!user.isOnline) return
    try { friends.value = await chatApi.getFriends() }
    catch (e) { console.warn('[chat] loadFriends failed:', e) }
  }

  async function loadRequests() {
    if (!user.isOnline) return
    try {
      requests.value = await chatApi.getFriendRequests()
      pendingRequests.value = requests.value.length
    } catch (e) { console.warn('[chat] loadRequests failed:', e) }
  }

  // —— 轮询 ——
  function schedulePoll(interval) {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(poll, interval)
  }

  async function poll() {
    if (!user.isOnline || !user.token) return null
    try {
      const res = await fetchWithAuth('/chat/updates')
      if (res && res.status === 429) {
        pollBackoff = Math.min((pollBackoff || 5000) * 2, 60000)
        schedulePoll(POLL_INTERVAL + pollBackoff)
        console.warn('[chat] poll 429 rate limited, backoff ' + (POLL_INTERVAL + pollBackoff) + 'ms')
        return null
      }
      if (res && res.ok) {
        pollBackoff = Math.max(0, pollBackoff - 1000)
        const data = await res.json()
        handlePollResult(data)
        return data
      } else if (res && !res.ok) {
        console.warn('[chat] poll non-ok:', res.status, res.statusText || '')
      }
    } catch (e) {
      console.error('[chat] poll error:', e.message || e)
    }
    return null
  }

  function handlePollResult(data) {
    if (!data || !user.isOnline) return
    totalUnread.value = data.totalUnread || 0
    pendingRequests.value = data.pendingRequests || 0
    const updatedRoomIds = data.updatedRoomIds || []
    const updatedSet = {}
    updatedRoomIds.forEach((id) => { updatedSet[id] = true })
    if (openRoomId.value && updatedSet[openRoomId.value]) {
      loadMessages(openRoomId.value, true)
    }
    if (updatedRoomIds.length > 0 && modalOpen.value) {
      loadRooms()
    }
  }

  function startPolling(options = {}) {
    if (options && options.background) backgroundPolling.value = true
    stopPolling()
    pollBackoff = 0
    polling.value = true
    pollTimer = setInterval(poll, POLL_INTERVAL)
    poll()
  }

  function stopPolling(options = {}) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
    pollBackoff = 0
    polling.value = false
    if (options && options.resetBackground) backgroundPolling.value = false
  }

  // —— 弹窗 / 标签 ——
  function openChatModal() {
    if (!user.isOnline || !user.user) {
      ui.toast('请先登录', 'info')
      return
    }
    modalOpen.value = true
    openRoomId.value = null
    isMobileShowingRoom.value = false
    activeTab.value = 'rooms'
    searchQuery.value = ''
    loadRooms()
    loadFriends()
    loadRequests()
    startPolling()
  }

  function closeChatModal() {
    modalOpen.value = false
    openRoomId.value = null
    isMobileShowingRoom.value = false
    // 桌面端由主进程的托盘提醒接管后台轮询：关闭聊天弹窗不能停掉轮询，
    // 否则窗口隐藏到托盘后永远收不到新消息角标。网页端保持原行为。
    if (!backgroundPolling.value) stopPolling()
  }

  // 退出登录时清空聊天态并停止轮询（含桌面端后台轮询）。
  function reset() {
    stopPolling({ resetBackground: true })
    modalOpen.value = false
    roomsCache.value = []
    friends.value = []
    requests.value = []
    messages.value = []
    openRoomId.value = null
    activeTab.value = 'rooms'
    totalUnread.value = 0
    pendingRequests.value = 0
    searchQuery.value = ''
    isMobileShowingRoom.value = false
    sending.value = false
    quizCart.value = []
    selectedMemberIds.value = []
    sharePickerOpen.value = false
  }

  function switchTab(tab) {
    activeTab.value = tab
    openRoomId.value = null
    isMobileShowingRoom.value = false
    if (tab === 'rooms') loadRooms()
    else if (tab === 'friends') loadFriends()
    else if (tab === 'requests') loadRequests()
  }

  function backToList() {
    openRoomId.value = null
    isMobileShowingRoom.value = false
    loadRooms()
  }

  // —— 打开会话 / 消息 ——
  async function openRoom(roomId) {
    openRoomId.value = roomId
    isMobileShowingRoom.value = true
    messages.value = [] // 清空旧会话消息，避免串台
    await loadMessages(roomId, false)
    poll()
    try {
      await chatApi.markRead(roomId)
      const upd = await chatApi.getUpdates()
      totalUnread.value = upd.totalUnread || 0
      pendingRequests.value = upd.pendingRequests || 0
      loadRooms()
    } catch (e) { /* ignore */ }
  }

  // loadMessages(roomId, refresh)：refresh=false 全量重建；true 增量追加/就地替换（语义同 legacy isPollingRefresh）
  async function loadMessages(roomId, refresh = false) {
    if (!roomId) return
    try {
      const list = await chatApi.getMessages(roomId)
      if (!refresh) {
        messages.value = list
        return
      }
      const existingIds = new Set(messages.value.map((m) => m.id))
      for (const m of list) {
        if (!existingIds.has(m.id)) {
          messages.value.push(m)
          existingIds.add(m.id)
        } else {
          const idx = messages.value.findIndex((x) => x.id === m.id)
          if (idx === -1) continue
          const old = messages.value[idx]
          const wasAnswered = !!(old.quiz_data && old.quiz_data._result && old.quiz_data._result.answered)
          const nowAnswered = !!(m.quiz_data && m.quiz_data._result && m.quiz_data._result.answered)
          if (m.is_revoked || (nowAnswered && !wasAnswered)) {
            messages.value.splice(idx, 1, m)
          } else {
            messages.value[idx] = m
          }
        }
      }
    } catch (e) {
      console.error('[chat] loadMessages error:', e.message || e)
    }
  }

  // —— 发送（乐观 append + 服务端回执后全量刷新）——
  async function sendMessage({ roomId, content = '', images = [], fileInfo = null, msgType = 'text', quizData = null, replyTo = null }) {
    if (!roomId) return null
    const myId = user.userId
    const tempId = 'local_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
    const optimistic = {
      id: tempId,
      _local: true,
      user_id: myId,
      sender_name: (user.user && (user.user.displayName || user.user.username)) || '',
      content: content || '',
      msg_type: msgType,
      images: images || [],
      file_info: fileInfo,
      quiz_data: quizData,
      reply_to: replyTo || null,
      created_at: new Date().toISOString(),
      is_revoked: false
    }
    messages.value.push(optimistic)
    sending.value = true
    try {
      await chatApi.sendMessage(roomId, {
        content, msg_type: msgType, images, file_info: fileInfo, quiz_data: quizData, reply_to: replyTo
      })
      await loadMessages(roomId, false)
      loadRooms()
      markRead(roomId).catch(() => {})
      return true
    } catch (e) {
      const idx = messages.value.findIndex((m) => m.id === tempId)
      if (idx !== -1) messages.value.splice(idx, 1)
      ui.toast('发送失败: ' + (e.message || '请重试'), 'err')
      return false
    } finally {
      sending.value = false
    }
  }

  async function uploadFile(file, opts) {
    return chatApi.uploadFile(file, opts)
  }

  // —— 好友 ——
  async function sendFriendRequest(friendId, message = '') {
    try {
      const data = await chatApi.sendFriendRequest(friendId, message)
      if (data.accepted) {
        ui.toast('已添加为好友（对方已向你发送过申请）', 'ok')
        loadFriends(); loadRooms()
      } else {
        ui.toast('好友申请已发送', 'ok')
      }
      return data
    } catch (e) {
      ui.toast('发送失败: ' + (e.message || '请重试'), 'err')
      return null
    }
  }

  async function acceptRequest(requestId) {
    try {
      await chatApi.acceptFriendRequest(requestId)
      ui.toast('已添加为好友', 'ok')
      loadRequests(); loadFriends(); loadRooms()
    } catch (e) { ui.toast('操作失败: ' + (e.message || '请重试'), 'err') }
  }

  async function rejectRequest(requestId) {
    try {
      await chatApi.rejectFriendRequest(requestId)
      loadRequests()
    } catch (e) { ui.toast('操作失败: ' + (e.message || '请重试'), 'err') }
  }

  async function deleteFriend(friendId, friendName) {
    const ok = await ui.openConfirm('删除好友', '确定删除好友「' + (friendName || friendId) + '」？聊天记录将被移除，且无法恢复。', '删除', { danger: true })
    if (!ok) return
    try {
      await chatApi.deleteFriend(friendId)
      ui.toast('已删除好友', 'ok')
      loadFriends(); loadRooms()
    } catch (e) { ui.toast('删除失败: ' + (e.message || '请重试'), 'err') }
  }

  async function searchUsers(q) {
    const query = (q || '').trim()
    if (!query) return []
    try { return await chatApi.searchUsers(query) }
    catch (e) { console.warn('[chat] searchUsers failed:', e); return [] }
  }

  // —— 会话管理 ——
  async function createDirectRoom(friendId) {
    try {
      const data = await chatApi.createDirectRoom(friendId)
      activeTab.value = 'rooms'
      await loadRooms()
      await openRoom(data.roomId)
      return data
    } catch (e) { ui.toast('创建会话失败: ' + (e.message || '请重试'), 'err'); return null }
  }

  async function createGroupRoom(name, memberIds) {
    if (!memberIds || memberIds.length === 0) {
      ui.toast('请至少选择一位好友', 'err')
      return null
    }
    try {
      const data = await chatApi.createGroupRoom(name || '群聊', memberIds)
      ui.toast('群聊已创建', 'ok')
      activeTab.value = 'rooms'
      await loadRooms()
      await openRoom(data.roomId)
      return data
    } catch (e) { ui.toast('创建失败: ' + (e.message || '请重试'), 'err'); return null }
  }

  async function addMembers(roomId, userIds) {
    if (!userIds || userIds.length === 0) {
      ui.toast('请至少选择一位好友', 'err')
      return
    }
    try {
      await chatApi.addMembers(roomId, userIds)
      ui.toast('已邀请', 'ok')
      if (openRoomId.value) loadMessages(openRoomId.value, false)
    } catch (e) { ui.toast('邀请失败: ' + (e.message || '请重试'), 'err') }
  }

  async function leaveRoom(roomId) {
    const ok = await ui.openConfirm('退出群聊', '确定退出群聊？', '退出')
    if (!ok) return
    try {
      await chatApi.leaveRoom(roomId)
      backToList()
      loadRooms()
    } catch (e) { ui.toast('退出失败: ' + (e.message || '请重试'), 'err') }
  }

  // —— 撤回 / 作答 ——
  async function revokeMessage(msgId) {
    const ok = await ui.openConfirm('撤回消息', '确定撤回此消息？', '撤回')
    if (!ok) return
    try {
      await chatApi.revokeMessage(msgId)
      if (openRoomId.value) await loadMessages(openRoomId.value, true)
    } catch (e) { ui.toast('撤回失败: ' + (e.message || '请重试'), 'err') }
  }

  async function updateQuizMessage(msgId, quizData) {
    try {
      await chatApi.updateQuizMessage(msgId, quizData)
      if (openRoomId.value) await loadMessages(openRoomId.value, true)
      return true
    } catch (e) {
      ui.toast('提交失败: ' + (e.message || '请重试'), 'err')
      return false
    }
  }

  function findMessage(msgId) {
    return messages.value.find((m) => m.id === msgId) || null
  }

  async function answerSharedQuiz(msgId, optionIndex) {
    const msg = findMessage(msgId)
    if (!msg) return
    const quizData = msg.quiz_data || {}
    const question = (quizData.questions || [])[0]
    if (!question) return

    const labels = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
    const isMulti = question.type === 'multi'
    let correctIdx = -1
    let correctAnswerIdx = correctIdx
    let correctAnswerText = ''
    let chosenAnswer = ''
    let chosenAnswerIdx = optionIndex
    let chosenAnswerText = ''
    let correct = false
    let answerResult = 'wrong'

    if (isMulti) {
      const chosen = normalizeIndexSet(optionIndex)
      const correctSet = correctIndices(question)
      chosenAnswerIdx = chosen
      correctAnswerIdx = correctSet
      chosenAnswer = chosen.map((i) => labels[i] || String(i)).join('、')
      const correctLetters = correctSet.map((i) => labels[i] || String(i)).join('、')
      correctAnswerText = correctSet.map((i) => labels[i] + '. ' + String((question.options || [])[i] ?? '')).join('；')
      chosenAnswerText = chosen.map((i) => labels[i] + '. ' + String((question.options || [])[i] ?? '')).join('；')
      const exact = chosen.length > 0 && chosen.length === correctSet.length && chosen.every((i) => correctSet.includes(i))
      const noWrong = chosen.length > 0 && chosen.every((i) => correctSet.includes(i))
      const partial = !exact && noWrong && chosen.length < correctSet.length && getActiveMultiSettings().partialCredit
      correct = exact
      answerResult = exact ? 'correct' : (partial ? 'partial' : 'wrong')
      if (chosen.length === 0) chosenAnswer = '未选择'
      if (correctSet.length === 0) correctAnswerText = correctLetters
    } else {
      const rawAnswer = (question.answer !== undefined && question.answer !== null && question.answer !== '') ? question.answer : ''
      if (rawAnswer !== '') {
        correctIdx = labels.indexOf(String(rawAnswer).toUpperCase())
        if (correctIdx === -1) {
          const n = Number(rawAnswer)
          if (!isNaN(n) && n >= 0 && n < labels.length) correctIdx = n
        }
      }
      correctAnswerIdx = correctIdx
      if (question.type === 'single') {
        chosenAnswer = labels[optionIndex] || String(optionIndex)
        correct = (optionIndex === correctIdx)
      } else if (question.type === 'judge') {
        chosenAnswer = optionIndex === 0 ? '正确' : '错误'
        correct = (optionIndex === correctIdx)
      }
      answerResult = correct ? 'correct' : 'wrong'
      correctAnswerText = question.options && correctAnswerIdx >= 0
        ? question.options[correctAnswerIdx]
        : (question.type === 'judge' ? (correctAnswerIdx === 0 ? '正确' : '错误') : String(question.answer || ''))
      chosenAnswerText = question.options ? question.options[optionIndex] : chosenAnswer
    }

    const newQuizData = {
      ...quizData,
      _result: {
        answered: true,
        correct,
        answerResult,
        chosenAnswer,
        chosenAnswerIdx,
        chosenAnswerText,
        correctAnswerIdx,
        correctAnswerText,
        answeredBy: (user.user && (user.user.displayName || user.user.username)) || ''
      }
    }

    const ok = await updateQuizMessage(msgId, newQuizData)
    if (!ok) {
      // 兜底：端点不存在时发系统消息（语义同 legacy）
      const fbCorrect = Array.isArray(correctAnswerIdx)
        ? correctAnswerIdx.map((i) => labels[i] || i).join('、')
        : (correctAnswerIdx >= 0 ? labels[correctAnswerIdx] : '')
      const fbYour = Array.isArray(chosenAnswerIdx)
        ? chosenAnswerIdx.map((i) => labels[i] || i).join('、')
        : (chosenAnswerIdx >= 0 ? labels[chosenAnswerIdx] : '')
      const head = answerResult === 'partial' ? '部分正确' : (correct ? '回答正确！' : '回答错误')
      const resultText = head +
        '\n作答人：' + ((user.user && (user.user.displayName || user.user.username)) || '') +
        '\n你的答案：' + (Array.isArray(chosenAnswerIdx) ? (chosenAnswerText || fbYour) : (fbYour + '. ' + (chosenAnswerText || ''))) +
        '\n标准答案：' + (Array.isArray(correctAnswerIdx) ? (correctAnswerText || fbCorrect) : (fbCorrect + '. ' + (correctAnswerText || '')))
      try { await chatApi.sendMessage(openRoomId.value, { content: resultText, msg_type: 'text' }) } catch (e2) { /* ignore */ }
    }
  }

  async function answerSharedQuizText(msgId, text) {
    const userAnswer = (text || '').trim()
    if (!userAnswer) return
    const msg = findMessage(msgId)
    if (!msg) return
    const quizData = msg.quiz_data || {}
    const question = (quizData.questions || [])[0]
    if (!question) return

    const newQuizData = {
      ...quizData,
      _result: {
        answered: true,
        correct: true,
        chosenAnswer: userAnswer,
        chosenAnswerIdx: -1,
        chosenAnswerText: userAnswer,
        correctAnswerIdx: -1,
        correctAnswerText: question.answer || '',
        answeredBy: (user.user && (user.user.displayName || user.user.username)) || ''
      }
    }
    await updateQuizMessage(msgId, newQuizData)
  }

  // —— 分享车（quiz cart）——
  function addToQuizCart(item) {
    if (!item) return
    const exists = quizCart.value.some((c) => c.flatIdx === item.flatIdx)
    if (exists) {
      ui.toast('该题已在分享车中', 'info')
      return
    }
    quizCart.value.push({ question: item.question, path: item.path, flatIdx: item.flatIdx, qIndex: item.qIndex })
    ui.toast('已加入分享车 (' + quizCart.value.length + '题)', 'ok')
  }

  function removeFromQuizCart(index) {
    quizCart.value.splice(index, 1)
  }

  function clearQuizCart() {
    quizCart.value = []
  }

  // 从分享车发起：单题走单题分享，多题打包成一个题包；由目标选择框统一发送。
  function shareQuizCart() {
    if (quizCart.value.length === 0) return
    if (!user.isOnline) {
      ui.toast('请先登录', 'err')
      return
    }
    if (quizCart.value.length > 500) {
      ui.toast('一次最多分享 500 道题', 'err')
      return
    }
    const items = quizCart.value.slice()
    const pack = items.length > 1
    ui.openQuizShare({
      questions: items.map((item) => item.question),
      pack,
      fromCart: true,
      setName: pack ? '' : (items[0].question.question || '').substring(0, 30),
      chapterName: '',
      fromUserName: (user.user && (user.user.displayName || user.user.username)) || '',
      fromUserId: user.userId
    })
  }

  // 题包作答保存后，把最新进度同步回当前会话里的这条消息。
  function applyQuizAttempt(messageId, attempt) {
    const idx = messages.value.findIndex((m) => String(m.id) === String(messageId))
    if (idx === -1) return
    messages.value[idx] = { ...messages.value[idx], quiz_attempt: attempt }
  }

  async function markRead(roomId) {
    try { await chatApi.markRead(roomId) } catch (e) { /* ignore */ }
  }

  // —— 分享题选择器 ——
  function openSharePicker() {
    if (!canShareQuiz.value) return
    sharePickerOpen.value = true
  }

  function closeSharePicker() {
    sharePickerOpen.value = false
  }

  function toggleSelectedMember(id) {
    const idx = selectedMemberIds.value.indexOf(id)
    if (idx === -1) selectedMemberIds.value.push(id)
    else selectedMemberIds.value.splice(idx, 1)
  }

  function clearSelectedMembers() {
    selectedMemberIds.value = []
  }

  return {
    // state
    modalOpen, roomsCache, friends, requests, activeTab, openRoomId, messages,
    totalUnread, pendingRequests, polling, backgroundPolling, searchQuery, isMobileShowingRoom,
    sending, quizCart, selectedMemberIds, sharePickerOpen,
    // computed
    roomList, friendList, requestList, currentRoom, headerStatus, canShareQuiz,
    // utils
    getRoomName, formatTime, lastMsgPreview,
    // actions
    openChatModal, closeChatModal, reset, switchTab, backToList,
    loadRooms, loadFriends, loadRequests,
    openRoom, loadMessages, sendMessage, uploadFile,
    sendFriendRequest, acceptRequest, rejectRequest, deleteFriend, searchUsers,
    createDirectRoom, createGroupRoom, addMembers, leaveRoom,
    revokeMessage, updateQuizMessage, answerSharedQuiz, answerSharedQuizText,
    addToQuizCart, removeFromQuizCart, clearQuizCart, shareQuizCart, applyQuizAttempt,
    poll, startPolling, stopPolling, markRead,
    openSharePicker, closeSharePicker, toggleSelectedMember, clearSelectedMembers
  }
})