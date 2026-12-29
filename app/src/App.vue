<template>
  <div id="app">
    <!-- v3.36.1 登录门禁：未登录不渲染任何业务功能（不读不写匿名数据） -->
    <template v-if="!user.isOnline">
      <LoginGate />
      <SettingsModal />
      <ToastHost />
      <ConfirmDialog />
      <PromptDialog />
    </template>

    <template v-else>
      <AppTopbar />
      <div id="app-body">
        <AppSidebar />
        <main id="main">
          <StartView v-if="ui.activeScreen === 'start'" />
          <HistoryView v-else-if="ui.activeScreen === 'history'" />
          <SubjectDashView v-else-if="ui.activeScreen === 'subject-dash'" />
        </main>
      </div>

      <!-- 全局弹层 -->
      <SettingsModal />
      <AiSetupDialog />
      <AiTaskQueueDialog />
      <QuizView />
      <ImportDialog />
      <ChatModal />
      <ShareQuizDialog />
      <SharedPackQuiz />
      <SharedPackImportDialog />
      <UserCenterModal />
      <FeedbackBubble />
      <ToastHost />
      <ConfirmDialog />
      <PromptDialog />
    </template>
  </div>
</template>

<script setup>
import { watch } from 'vue'
import { useUiStore } from './stores/ui'
import { useAiStore } from './stores/ai'
import { useUserStore } from './stores/user'
import AppTopbar from './components/layout/AppTopbar.vue'
import AppSidebar from './components/layout/AppSidebar.vue'
import StartView from './views/StartView.vue'
import HistoryView from './views/HistoryView.vue'
import SubjectDashView from './views/SubjectDashView.vue'
import QuizView from './views/QuizView.vue'
import LoginGate from './components/features/auth/LoginGate.vue'
import SettingsModal from './components/features/settings/SettingsModal.vue'
import AiSetupDialog from './components/features/ai/AiSetupDialog.vue'
import AiTaskQueueDialog from './components/features/ai/AiTaskQueueDialog.vue'
import ImportDialog from './components/features/quiz/ImportDialog.vue'
import ChatModal from './components/features/chat/ChatModal.vue'
import ShareQuizDialog from './components/features/chat/ShareQuizDialog.vue'
import SharedPackQuiz from './components/features/chat/SharedPackQuiz.vue'
import SharedPackImportDialog from './components/features/chat/SharedPackImportDialog.vue'
import UserCenterModal from './components/features/usercenter/UserCenterModal.vue'
import FeedbackBubble from './components/features/issues/FeedbackBubble.vue'
import ToastHost from './components/ui/ToastHost.vue'
import ConfirmDialog from './components/ui/ConfirmDialog.vue'
import PromptDialog from './components/ui/PromptDialog.vue'

const ui = useUiStore()
const ai = useAiStore()
const user = useUserStore()

// AI 服务目录现在是需登录接口：登录后才拉取，未登录页不制造 401。
watch(() => user.isOnline, (online) => {
  if (online) ai.ensureProviders()
}, { immediate: true })
</script>

<style scoped>
#app { display: flex; flex-direction: column; height: 100vh; height: 100dvh; overflow: hidden; }
#app-body { display: flex; flex: 1; overflow: hidden; }
#main {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: clamp(22px, 3vw, 40px) clamp(22px, 3vw, 40px) 52px;
  max-width: var(--main-max-width);
  margin: 0 auto;
  width: 100%;
  font-size: var(--main-font-size, 16px);
  background: var(--main-bg);
  scrollbar-gutter: stable;
}
@media (max-width: 900px) {
  #main { padding: var(--space-xl) var(--space-lg) calc(var(--space-2xl) + env(safe-area-inset-bottom)); }
}
@media (max-width: 768px) {
  #main { padding: var(--space-lg) var(--space-md) calc(var(--space-2xl) + env(safe-area-inset-bottom)); }
}
@media (max-width: 480px) {
  #main { padding: var(--space-md) var(--space-md) calc(var(--space-xl) + env(safe-area-inset-bottom)); }
}
</style>
