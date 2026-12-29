<!-- 分享题目到好友/群聊（自 legacy chat.js _showQuizShareTargetSelector 等迁移） -->
<template>
  <Modal :open="ui.quizShare.open" @close="ui.closeQuizShare">
    <h3 class="sq-title">分享题目给</h3>
    <div v-if="isPack" class="sq-pack">
      <div class="sq-pack-meta">{{ packCount }} 道题将打包分享，好友可整包开始答题</div>
      <input
        v-model="shareTitle"
        class="sq-title-input"
        maxlength="80"
        :placeholder="defaultTitle"
        aria-label="题包标题"
        :disabled="sharing"
      >
      <div class="sq-pack-hint">标题可自拟；留空则使用「{{ defaultTitle }}」</div>
    </div>
    <div class="sq-list">
      <div v-if="friends.length > 0" class="sq-section">好友</div>
      <div v-for="f in friends" :key="f.id" class="sq-item" :class="{ disabled: sharing }" @click="shareToFriend(f)">
        <span class="sq-avatar direct">{{ (f.display_name || f.username).charAt(0).toUpperCase() }}</span>
        <span class="sq-name">{{ f.display_name || f.username }}</span>
      </div>

      <div v-if="groups.length > 0" class="sq-section">群聊</div>
      <div v-for="g in groups" :key="g.id" class="sq-item" :class="{ disabled: sharing }" @click="shareToRoom(g.id)">
        <span class="sq-avatar group">{{ (g.name || '群聊').charAt(0).toUpperCase() }}</span>
        <span class="sq-name">{{ g.name || '群聊' }}</span>
      </div>

      <div v-if="friends.length === 0 && groups.length === 0 && !loading" class="sq-empty">暂无好友或群聊</div>
      <div v-if="loading" class="sq-empty">加载中…</div>
    </div>
  </Modal>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useUiStore } from '../../../stores/ui'
import { useChatStore } from '../../../stores/chat'
import { useUserStore } from '../../../stores/user'
import { defaultQuizPackTitle } from '../../../services/quizPack'
import Modal from '../../ui/Modal.vue'

const ui = useUiStore()
const chat = useChatStore()
const user = useUserStore()

const loading = ref(false)
const sharing = ref(false)
const shareTitle = ref('')

const friends = computed(() => chat.friends || [])
const rooms = computed(() => chat.roomsCache || [])
const groups = computed(() => rooms.value.filter((r) => r.type === 'group'))
const packCount = computed(() => {
  const qs = (ui.quizShare.data && ui.quizShare.data.questions) || []
  return Array.isArray(qs) ? qs.length : 0
})
const isPack = computed(() => !!(ui.quizShare.data && (ui.quizShare.data.pack || packCount.value > 1)))
const defaultTitle = computed(() => defaultQuizPackTitle(packCount.value))

watch(() => ui.quizShare.open, async (open) => {
  sharing.value = false
  shareTitle.value = ''
  if (!open) return
  loading.value = true
  try {
    await chat.loadFriends()
    await chat.loadRooms()
  } catch (e) { /* ignore */ }
  loading.value = false
})

function friendRoomMap() {
  const map = {}
  rooms.value.forEach((room) => {
    if (room.type === 'direct' && room.members) {
      room.members.forEach((m) => {
        if (m.id !== user.userId) map[m.id] = room.id
      })
    }
  })
  return map
}

function buildSharePayload() {
  const data = ui.quizShare.data || {}
  const questions = Array.isArray(data.questions) ? data.questions : []
  const quizData = { ...data, questions }
  // pack / fromCart 只用于当前弹窗流程，不写进消息。
  delete quizData.pack
  delete quizData.fromCart
  if (isPack.value) {
    const title = shareTitle.value.trim() || defaultTitle.value
    return {
      msgType: 'quiz_pack',
      quizData: { ...quizData, pack: true, title, questions }
    }
  }
  return { msgType: 'quiz_share', quizData: { ...quizData, questions } }
}

async function sendToRoom(roomId) {
  if (sharing.value) return
  sharing.value = true
  try {
    const { msgType, quizData } = buildSharePayload()
    const ok = await chat.sendMessage({ roomId, content: '', msgType, quizData })
    if (!ok) return
    if (ui.quizShare.data && ui.quizShare.data.fromCart) chat.clearQuizCart()
    ui.toast(isPack.value ? '题包已分享' : '已分享', 'ok')
    ui.closeQuizShare()
  } catch (e) {
    ui.toast('分享失败: ' + (e.message || '请重试'), 'err')
  } finally {
    sharing.value = false
  }
}

async function shareToFriend(f) {
  if (sharing.value) return
  const roomId = friendRoomMap()[f.id]
  try {
    if (roomId) {
      await sendToRoom(roomId)
    } else {
      const created = await chat.createDirectRoom(f.id)
      const newRoomId = created && created.roomId ? created.roomId : await findRoomId(f.id)
      if (!newRoomId) throw new Error('创建会话失败')
      await sendToRoom(newRoomId)
      await chat.loadRooms()
    }
  } catch (e) {
    ui.toast('分享失败: ' + (e.message || '请重试'), 'err')
  }
}

async function shareToRoom(roomId) {
  await sendToRoom(roomId)
}

async function findRoomId(friendId) {
  await chat.loadRooms()
  const map = friendRoomMap()
  return map[friendId] || null
}
</script>

<style scoped>
.sq-title { margin-bottom: var(--space-md); }
.sq-pack {
  margin-bottom: var(--space-md);
  padding: var(--space-sm) var(--space-md);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface-hover);
}
.sq-pack-meta { font-size: var(--fs-sm); color: var(--text-secondary); line-height: 1.5; }
.sq-title-input {
  width: 100%;
  margin-top: 8px;
  padding: 9px 10px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  background: var(--surface-card);
  color: var(--text-primary);
  font-size: var(--fs-sm);
}
.sq-title-input:focus { outline: none; border-color: var(--color-primary); box-shadow: 0 0 0 3px var(--color-primary-light); }
.sq-pack-hint { margin-top: 6px; font-size: var(--fs-xs); color: var(--text-muted); line-height: 1.5; }
.sq-list { max-height: 50vh; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; }
.sq-section { font-size: var(--fs-xs); color: var(--text-muted); padding: 8px 4px 2px; }
.sq-item {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  padding: 8px 12px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background var(--transition-fast);
}
.sq-item:hover { background: var(--color-primary-light); }
.sq-item.disabled { opacity: .55; pointer-events: none; }
.sq-avatar {
  width: 32px; height: 32px;
  border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  font-size: var(--fs-sm); font-weight: 600;
  flex-shrink: 0;
}
.sq-avatar.direct { background: var(--color-primary-light); color: var(--color-primary); }
.sq-avatar.group { background: var(--color-warning-light); color: var(--color-warning); }
.sq-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sq-empty { color: var(--text-muted); text-align: center; padding: var(--space-lg); font-size: var(--fs-sm); }
</style>
