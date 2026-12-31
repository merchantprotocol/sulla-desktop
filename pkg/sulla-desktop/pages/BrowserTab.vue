<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="h-full overflow-visible font-sans page-root flex flex-col"
    :class="{ dark: isDark }"
  >
    <AgentHeader
      v-if="!isTabHost"
      :is-dark="isDark"
      :toggle-theme="toggleTheme"
    />

    <div
      v-if="accountSaveFeedback"
      role="status"
      aria-live="polite"
      class="fixed bottom-4 right-4 z-[100] rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2 text-sm text-[var(--text-primary)] shadow-lg"
    >
      {{ accountSaveFeedback }}
    </div>

    <div v-if="browserActionError" role="alert" class="mx-4 rounded border border-[var(--border-error)] bg-[var(--bg-error)] p-2 text-sm text-[var(--status-error)]">
      {{ browserActionError }}
      <button type="button" class="ml-3 underline" @click="browserActionError = ''">Dismiss</button>
    </div>
    <!-- Browser toolbar — always visible in welcome and browser modes -->
    <template v-if="tabMode === 'welcome' || tabMode === 'browser'">
      <div class="flex items-center gap-2 px-4 py-2 browser-toolbar">
        <button
          class="browser-nav-btn"
          type="button"
          aria-label="Go back"
          :disabled="!canGoBack"
          @click="promote(); goBack()"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            class="h-4 w-4"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <button
          class="browser-nav-btn"
          type="button"
          aria-label="Go forward"
          :disabled="!canGoForward"
          @click="promote(); goForward()"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            class="h-4 w-4"
          >
            <path d="M9 18l6-6-6-6" />
          </svg>
        </button>
        <button
          class="browser-nav-btn"
          type="button"
          :aria-label="loading ? 'Stop loading' : 'Reload'"
          @click="promote(); loading ? stop() : reload()"
        >
          <svg
            v-if="loading"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            class="h-4 w-4 loading-x"
          >
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
          <svg
            v-else
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            class="h-4 w-4"
          >
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        </button>

        <form
          class="flex-1 relative"
          @submit.prevent="promote(); navigate()"
        >
          <input
            ref="addressInput"
            v-model="addressBarUrl"
            type="text"
            class="address-bar"
            placeholder="Search or enter URL"
            @focus="onAddressFocus"
            @blur="onAddressBlur"
            @keydown.esc="onAddressEscape"
            @keydown.meta.l.prevent="focusAddressBar"
          >
          <!-- Loading progress bar inside address bar -->
          <div
            v-if="loading"
            class="address-bar-progress"
          />
          <button
            v-if="tabMode === 'browser' && canBookmarkPage"
            class="address-bar-star"
            :class="{ starred: !!currentBookmark }"
            type="button"
            :aria-label="currentBookmark ? 'Show bookmark' : 'Bookmark this page'"
            :title="currentBookmark ? 'Show bookmark' : 'Bookmark this page'"
            @click="onStarClick"
          >
            <svg
              viewBox="0 0 24 24"
              :fill="currentBookmark ? 'currentColor' : 'none'"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="h-4 w-4"
            >
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
            </svg>
          </button>
        </form>
        <div
          v-if="tabMode === 'browser'"
          class="browser-vault-control"
        >
          <button
            class="browser-nav-btn browser-vault-btn"
            :class="{ active: vaultPopupOpen }"
            type="button"
            aria-label="Open Sulla Passwords"
            title="Sulla Passwords"
            :aria-expanded="vaultPopupOpen"
            @click.stop="toggleVaultPopup"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              class="h-4 w-4"
            >
              <path d="M12 3 5 6v5.5c0 4.6 3 8.3 7 9.5 4-1.2 7-4.9 7-9.5V6z" />
            </svg>
          </button>
          <div
            v-if="vaultPopupOpen"
            class="browser-vault-popup"
            role="dialog"
            aria-label="Sulla Passwords"
          >
            <VaultPage
              surface="popup"
              :site-url="pageUrl"
              :tab-id="props.tabId"
              :active="props.isVisible"
              @status="status => vaultPopupGate.report(status)"
            />
          </div>
        </div>
      </div>
    </template>

    <!-- Welcome / New Tab page -->
    <template v-if="tabMode === 'welcome'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <NewTabWelcome
          @start-chat="onStartChat"
          @set-mode="onSetMode"
        />
      </div>
    </template>

    <!-- Browser mode: WebContentsView positioning container -->
    <template v-else-if="tabMode === 'browser'">
      <div
        ref="viewContainerRef"
        class="view-container"
      />
    </template>

    <!-- Embedded page modes -->
    <template v-else-if="tabMode === 'calendar'">
      <div class="flex-1 min-h-0 overflow-auto">
        <AgentCalendar embedded />
      </div>
    </template>

    <template v-else-if="tabMode === 'integrations'">
      <div class="flex-1 min-h-0 overflow-auto">
        <AgentIntegrationDetail
          v-if="integrationDetailId"
          :key="integrationDetailId"
          embedded
          :integration-id="integrationDetailId"
          @back="integrationDetailId = ''"
          @back-to-vault="onSetMode('vault')"
          @saved="integrationDetailId = ''"
        />
        <AgentIntegrations
          v-else
          embedded
          @back-to-vault="onSetMode('vault')"
          @create-account="onIntegrationsCreateAccount"
        />
      </div>
    </template>

    <template v-else-if="tabMode === 'vault'">
      <div class="flex-1 min-h-0 overflow-auto">
        <VaultPage
          :key="`${ editorIntegrationId }/${ editorAccountId ?? '' }`"
          :integration-id="editorIntegrationId || undefined"
          :account-id="editorAccountId"
          :connect="editorConnect"
          :tab-id="props.tabId"
          :active="props.isVisible"
        />
      </div>
    </template>

    <!-- Document mode: raw HTML rendered in Shadow DOM -->
    <template v-else-if="tabMode === 'document'">
      <div class="flex-1 min-h-0 overflow-auto bg-surface-token">
        <HtmlMessageRenderer
          v-if="tabContent"
          :content="tabContent"
          :is-dark="isDark"
          :full-page="true"
          class="h-full w-full"
        />
        <div
          v-else
          class="flex h-full items-center justify-center text-sm text-muted-token"
        >
          Document content unavailable
        </div>
      </div>
    </template>

    <!-- Chat mode: independent chat session per tab -->
    <template v-else-if="tabMode === 'chat'">
      <div ref="chatPageContainer" class="flex-1 min-h-0 overflow-hidden relative">
        <BrowserTabChat
          v-if="!props.isPageReleased"
          :tab-id="props.tabId"
          :is-active="chatIsActive"
          :initial-agent-id="agentChat?.agentId"
          :handoff-agent-id="initialAgentId || undefined"
          :initial-prompt="initialPrompt || undefined"
          :initial-prompt-mode="initialPromptMode"
          :agent-tab-contract-id="agentChat?.contractId"
          :agent-tab-thread-id="agentChat?.threadId"
          @navigate-url="onNavigateUrl"
          @handoff-agent-consumed="updateTab(props.tabId, { initialAgentId: undefined })"
          @initial-prompt-consumed="updateTab(props.tabId, { initialPrompt: undefined, initialPromptMode: undefined })"
        />
        <div v-else class="h-full w-full" aria-hidden="true" />
      </div>
    </template>

    <!-- History mode: browsable conversation history -->
    <template v-else-if="tabMode === 'history'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <HistoryTab @navigate-entry="onHistoryNavigate" />
      </div>
    </template>

    <!-- Conversations is the org messaging area; legacy secretary mode routes here too. -->
    <template v-else-if="tabMode === 'conversations' || tabMode === 'secretary'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <Conversations
          :tab-id="props.tabId"
          :is-visible="props.isVisible"
          @set-mode="onSetMode"
        />
      </div>
    </template>

    <template v-else-if="tabMode === 'decide'"><DecidePage class="flex-1 min-h-0" /></template>

    <template v-else-if="tabMode === 'preferences'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <PreferencesPage
          :section="getTab(props.tabId)?.section"
          @section-consumed="updateTab(props.tabId, { section: undefined })"
        />
      </div>
    </template>

    <template v-else-if="tabMode === 'docker'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <DockerPage
          :requested-section="getTab(props.tabId)?.section"
          @section-consumed="updateTab(props.tabId, { section: undefined })"
        />
      </div>
    </template>



    <template v-else-if="tabMode === 'files'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <FilesPage
          :tab-id="props.tabId"
          :navigation="getTab(props.tabId)?.filesNavigation"
          @navigation-consumed="updateTab(props.tabId, { filesNavigation: undefined })"
          @navigation-result="onFilesNavigationResult"
        />
      </div>
    </template>

    <template v-else-if="tabMode === 'paper'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <DocumentPage
          v-if="getTab(props.tabId)?.documentFile && !SpreadsheetFileType.formatForPath(getTab(props.tabId)!.documentFile!.path)"
          :tab-id="props.tabId"
          :document-file="getTab(props.tabId)!.documentFile!"
        />
        <FilesEditorPage
          v-else-if="getTab(props.tabId)?.documentFile"
          :tab-id="props.tabId"
          :document-file="getTab(props.tabId)!.documentFile!"
        />
        <div v-else class="flex h-full items-center justify-center text-sm text-muted-token">This file is no longer available</div>
      </div>
    </template>

    <!-- Routines: playbill landing page, switches to canvas when a routine is opened -->
    <template v-else-if="tabMode === 'routines' || tabMode === 'marketplace'">
      <div class="flex-1 min-h-0 overflow-hidden relative">
        <RoutinesHome
          v-if="!activeRoutineId"
          :section="studioSection"
          @update:section="onStudioSection"
          @open-workflow="onOpenRoutine"
          @new-blank="onNewBlankRoutine"
        />
        <template v-else>
          <AgentRoutines
            :key="activeRoutineId"
            :workflow-id="activeRoutineId"
            :initial-mode="activeRoutineMode"
            :initial-run-id="activeRoutineRunId"
            @back-to-home="onBackToRoutinesHome"
          />
          <button
            type="button"
            class="routines-back-btn"
            @click="onBackToRoutinesHome"
          >
            ← All workflows
          </button>
        </template>
      </div>
    </template>

    <!-- Labs: experimental features panel -->
    <template v-else-if="tabMode === 'capture-studio'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <CaptureStudioTab :tab-id="props.tabId" />
      </div>
    </template>

    <template v-else-if="tabMode === 'labs'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <LabsPage />
      </div>
    </template>

    <!-- File editor: Monaco-based code editor for files from the file tree -->
    <template v-else-if="tabMode === 'file-editor'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <FileEditorTab
          :file-path="getTab(props.tabId)?.url || ''"
          :tab-id="props.tabId"
          :transfer-state="getTab(props.tabId)?.transferState"
          :is-dark="isDark"
        />
      </div>
    </template>

    <template v-else-if="tabMode === 'support-session'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <SupportSessionTab
          :tab-id="props.tabId"
          :session-id="getTab(props.tabId)?.supportSession?.sessionId || ''"
          :is-visible="props.isVisible"
        />
      </div>
    </template>

    <!-- Terminal: xterm.js PTY into the Sulla VM (sulla-runtime exec 0) -->
    <template v-else-if="tabMode === 'terminal'">
      <div class="flex-1 min-h-0 overflow-hidden">
        <TerminalTab :tab-id="props.tabId" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick, provide } from 'vue';

// Eager: the default tab for a new window is chat, so ChatPage, the welcome page
// and the header are needed for first paint. Everything else is lazy below.
// Swapped to the new componentized chat at ./chat/ChatPage.vue.
// Old implementation at ./BrowserTabChat.vue is kept for rollback.
import BrowserTabChat from './chat/ChatPage.vue';
import NewTabWelcome from './NewTabWelcome.vue';
import AgentHeader from './agent/AgentHeader.vue';
import { useStartupProgress } from './agent/useStartupProgress';
import { lazyScreen } from './agent/lazyScreen';

import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import HtmlMessageRenderer from '@pkg/components/HtmlMessageRenderer.vue';
import { isStudioSection, type StudioSection } from '@pkg/components/routines/studioSections';
import { useBookmarks } from '@pkg/composables/useBookmarks';
import { isBrowserTabTransferPending, useBrowserTabs, type BrowserTabMode, type FilesNavigationResult } from '@pkg/composables/useBrowserTabs';
import { useFocusGuard } from '@pkg/composables/useFocusGuard';
import { useTheme } from '@pkg/composables/useTheme';
import { useVaultUnlock } from '@pkg/composables/useVaultUnlock';
import { VaultPopupPageGate } from '@pkg/pages/VaultPopupPageGate';
import { HiddenChatTabPageState } from './chat/HiddenChatTabPageState';
import { isChatTabActivitySnapshot, type ChatTabActivitySnapshot } from '@pkg/shared/ChatTabActivity';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { BrowserTabViewCreation } from './BrowserTabViewCreation';
import { SpreadsheetFileType } from './files/SpreadsheetFileType';

// Tab bodies load on first use instead of with the agent window: each screen
// is only rendered inside its own v-if branch below, so its code (and heavy
// deps such as Monaco, xterm and Vue Flow) stays out of the first-paint bundle.
// lazyScreen() adds a delayed loading pane and a Retry error pane.
const AgentCalendar = lazyScreen(() => import('./AgentCalendar.vue'), 'AgentCalendar');
const AgentIntegrationDetail = lazyScreen(() => import('./AgentIntegrationDetail.vue'), 'AgentIntegrationDetail');
const AgentIntegrations = lazyScreen(() => import('./AgentIntegrations.vue'), 'AgentIntegrations');
const FilesPage = lazyScreen(() => import('./FilesPage.vue'), 'FilesPage');
const DocumentPage = lazyScreen(() => import('./DocumentPage.vue'), 'DocumentPage');
const FilesEditorPage = lazyScreen(() => import('./files/FilesEditorPage.vue'), 'FilesEditorPage');
const HistoryTab = lazyScreen(() => import('./HistoryTab.vue'), 'HistoryTab');
const LabsPage = lazyScreen(() => import('./LabsPage.vue'), 'LabsPage');
const CaptureStudioTab = lazyScreen(() => import('./capture-studio/CaptureStudioTab.vue'), 'CaptureStudioTab');
const DecidePage = lazyScreen(() => import('./DecidePage.vue'), 'DecidePage');
const RoutinesHome = lazyScreen(() => import('./RoutinesHome.vue'), 'RoutinesHome');
const Conversations = lazyScreen(() => import('./conversations/Conversations.vue'), 'Conversations');
const VaultPage = lazyScreen(() => import('./VaultPage.vue'), 'VaultPage');
const AgentRoutines = lazyScreen(() => import('./AgentRoutines.vue'), 'AgentRoutines');
const FileEditorTab = lazyScreen(() => import('./FileEditorTab.vue'), 'FileEditorTab');
const SupportSessionTab = lazyScreen(() => import('./SupportSessionTab.vue'), 'SupportSessionTab');
const TerminalTab = lazyScreen(() => import('./TerminalTab.vue'), 'TerminalTab');
const PreferencesPage = lazyScreen(() => import('./Preferences.vue'), 'PreferencesPage');
const DockerPage = lazyScreen(() => import('./Docker.vue'), 'DockerPage');

const MODE_TITLES: Record<BrowserTabMode, string> = {
  welcome:       'New Tab',
  browser:       'New Tab',
  chat:          'Chat',
  calendar:      'Calendar',
  integrations:  'Integrations',
  document:      'Document',
  secretary:     'Conversations',
  conversations: 'Conversations',
  vault:         'Password Manager',
  account:       'My Account',
  history:       'History',
  routines:      'Workflows',
  marketplace:   'Abilities',
  labs:          'Labs',
  'file-editor': 'Editor',
  terminal:      'Terminal',
  files:         'File Manager',
  decide:        'Decide',
  preferences:   'Preferences',
  docker:        'Docker',
  'support-session': 'Support session',
  'capture-studio': 'Capture Studio',
};

const isTabHost = new URLSearchParams(window.location.search).get('tabHost') === '1';

const props = defineProps<{
  tabId:          string;
  isVisible:      boolean;
  isPageReleased?: boolean;
}>();

const { isDark, toggleTheme } = useTheme();

const { updateTab, getTab, createTab, promoteTab } = useBrowserTabs();
const { findByUrl, addBookmark } = useBookmarks();
const { showOverlay } = useStartupProgress();

function onFilesNavigationResult(result:FilesNavigationResult):void {
  const reply = result.opened
    ? { opened: true, tabId: props.tabId, path: result.path, how: result.kind === 'folder' ? 'file-manager-folder' : 'file-manager-viewer' }
    : { error: result.error || 'The File Manager could not select the requested item.' };
  ipcRenderer.send(`agent-command-result:${ result.requestId }` as any, reply);
}

const tabMode = computed<BrowserTabMode>(() => getTab(props.tabId)?.mode || 'welcome');
const tabContent = computed(() => getTab(props.tabId)?.content || '');
const agentChat = computed(() => getTab(props.tabId)?.agentChat);
const initialAgentId = computed(() => getTab(props.tabId)?.initialAgentId || '');
const initialPrompt = computed(() => getTab(props.tabId)?.initialPrompt || '');
const initialPromptMode = computed(() => getTab(props.tabId)?.initialPromptMode);
const chatPageContainer = ref<HTMLElement | null>(null);
const internalTabVisible = ref(true);
const documentVisible = ref(typeof document === 'undefined' || !document.hidden);
const chatIsActive = computed(() => props.isVisible && (!isTabHost || (internalTabVisible.value && documentVisible.value)));
const windowKey = new URLSearchParams(window.location.search).get('windowKey') || 'main';
const chatPageState = new HiddenChatTabPageState(window.localStorage, window);
let stopChatPageActivity: (() => void) | undefined;

watch(() => [chatPageContainer.value, tabMode.value, props.isPageReleased] as const, ([container, mode, released]) => {
  stopChatPageActivity?.();
  stopChatPageActivity = undefined;
  if (mode !== 'chat' || released || !container) return;
  const chatRoot = container.querySelector<HTMLElement>('.chat-root') ?? container;
  stopChatPageActivity = chatPageState.observe(windowKey, props.tabId, chatRoot, activity => {
    if (isTabHost) ipcRenderer.send('internal-tab-view:chat-page-activity' as any, props.tabId, activity);
  });
}, { immediate: true, flush: 'post' });

function updateDocumentVisibility(): void {
  documentVisible.value = !document.hidden;
}

function onInternalTabVisibility(_event: unknown, visible: unknown): void {
  if (typeof visible === 'boolean') internalTabVisible.value = visible;
}

function onChatRunning(event: Event): void {
  if (!isTabHost) return;
  const detail = (event as CustomEvent<{ tabId?: string; running?: boolean }>).detail;
  if (detail?.tabId !== props.tabId || typeof detail.running !== 'boolean') return;
  ipcRenderer.send('internal-tab-view:chat-running' as any, props.tabId, detail.running);
}

function onChatActivity(event: Event): void {
  if (!isTabHost) return;
  const detail = (event as CustomEvent<ChatTabActivitySnapshot & { tabId?: string }>).detail;
  if (detail?.tabId !== props.tabId || !isChatTabActivitySnapshot(detail)) return;
  const running = detail.state === 'working' || detail.state === 'stalled';
  ipcRenderer.send('internal-tab-view:chat-running' as any, props.tabId, running, detail);
}

function navigateToAgentParent(): void {
  const parentThreadId = agentChat.value?.parentThreadId;
  if (!parentThreadId) return;
  window.dispatchEvent(new CustomEvent('sulla:navigate-agent-parent', { detail: { parentThreadId } }));
}

// The chat header shows where an agent's chat came from, in its own left column,
// so it moves with the header instead of floating over it.
provide('chat:agent-origin', computed(() => (agentChat.value
  ? { name: agentChat.value.parentAgentName, back: navigateToAgentParent }
  : null)));

function onSetMode(mode: BrowserTabMode | string, subTab?: 'mywork' | 'marketplace' | string) {
  // Narrow the mode string to a known BrowserTabMode. Unknown values
  // are ignored — they can only arrive from ModeRail's emit, which is
  // typed as `string` for flexibility.
  if (!(mode in MODE_TITLES)) return;
  const typedMode = mode as BrowserTabMode;

  updateTab(props.tabId, { mode: typedMode, title: MODE_TITLES[typedMode] });

  // A subTab arg deep-links to a Studio sidebar page. 'mywork' and
  // 'marketplace' are the older names for Workflows and Browse.
  if (typedMode === 'routines' || typedMode === 'marketplace') {
    const section = subTab === 'mywork' ? 'workflows' : subTab === 'marketplace' ? 'browse' : subTab;
    updateTab(props.tabId, { studioSection: isStudioSection(section) ? section : (typedMode === 'routines' ? 'workflows' : 'browse') });
  }

  if (typedMode === 'browser') {
    const url = 'https://www.google.com';
    addressBarUrl.value = url;
    loading.value = true;
    ensureView(url);
  }
}

// ── Routines sub-navigation state ──
// When a routine or template is selected, switch from the playbill
// landing view (RoutinesHome) to the canvas editor (AgentRoutines).
// `null` means show the landing view.
const activeRoutineId = ref<string | null>(null);
const activeRoutineMode = ref<'edit' | 'run'>('edit');
// Set when the workflows list opens a specific past run.
const activeRoutineRunId = ref<string | null>(null);
// The Studio sidebar page lives on the tab so the mode rail can open a
// specific page and light the matching icon.
const studioSection = computed<StudioSection>(() => getTab(props.tabId)?.studioSection ?? (tabMode.value === 'marketplace' ? 'browse' : 'workflows'));

function onStudioSection(section: StudioSection) {
  const mode: BrowserTabMode = section === 'workflows' ? 'routines' : 'marketplace';
  updateTab(props.tabId, { studioSection: section, mode, title: MODE_TITLES[mode] });
}

function onOpenRoutine(id: string, mode: 'edit' | 'run' = 'edit', runId?: string) {
  activeRoutineId.value = id;
  activeRoutineMode.value = mode;
  activeRoutineRunId.value = runId ?? null;
}

function onBackToRoutinesHome() {
  activeRoutineId.value = null;
  activeRoutineRunId.value = null;
  updateTab(props.tabId, { studioSection: 'workflows', mode: 'routines', title: MODE_TITLES.routines });
}

async function onNewBlankRoutine() {
  try {
    const result = await ipcRenderer.invoke('routines-create-blank');
    activeRoutineId.value = result.id;
  } catch (err) {
    console.error('[BrowserTab] Failed to create blank routine:', err);
    browserActionError.value = `Couldn't create workflow: ${ err instanceof Error ? err.message : String(err) }`;
  }
}

// ── Vault sub-navigation state ──
const vaultScreen = ref<'list' | 'picker' | 'detail' | 'editor' | 'generator'>('list');
const editorIntegrationId = ref('');
const editorAccountId = ref<string | undefined>(undefined);
/** Integration form layout for the vault's guided Connect screen (new accounts only). */
const editorConnect = ref<Record<string, unknown> | undefined>(undefined);
/** Integration whose create screen is open inside the Integrations tab. */
const integrationDetailId = ref('');
const generatorTargetField = ref<string | null>(null);
const generatedPasswordForEditor = ref('');
const accountSaveFeedback = ref('');
let accountSaveFeedbackTimer: number | undefined;

function setVaultTitle(title: string) {
  updateTab(props.tabId, { title });
}

function returnToVaultList() {
  vaultScreen.value = 'list';
  setVaultTitle('Password Manager');
}

function showIntegrationPicker() {
  vaultScreen.value = 'picker';
  setVaultTitle('New Connection');
}

function showAccountEditor(data: { integrationId: string; accountId: string }) {
  editorIntegrationId.value = data.integrationId;
  editorAccountId.value = data.accountId;
  vaultScreen.value = 'editor';
  setVaultTitle('Edit Account');
}

function showNewAccountEditor(data: { integrationId: string }) {
  editorIntegrationId.value = data.integrationId;
  editorAccountId.value = undefined;
  vaultScreen.value = 'detail';
  setVaultTitle('Connect');
}

function goBackFromEditor() {
  if (editorAccountId.value) {
    returnToVaultList();
  } else {
    showIntegrationPicker();
  }
}

function onAccountSaved() {
  returnToVaultList();
}

function onAccountDeleted() {
  returnToVaultList();
}

function openGeneratorFromEditor(fieldKey: string) {
  generatorTargetField.value = fieldKey;
  generatedPasswordForEditor.value = '';
  vaultScreen.value = 'generator';
  setVaultTitle('Generate Password');
}

function openGeneratorStandalone() {
  generatorTargetField.value = null;
  generatedPasswordForEditor.value = '';
  vaultScreen.value = 'generator';
  setVaultTitle('Generate Password');
}

function goBackFromGenerator() {
  if (generatorTargetField.value) {
    // Return to editor
    vaultScreen.value = 'editor';
    setVaultTitle(editorAccountId.value ? 'Edit Account' : 'New Account');
  } else {
    returnToVaultList();
  }
}

function onUseGeneratedPassword(password: string) {
  if (generatorTargetField.value) {
    generatedPasswordForEditor.value = password;
    vaultScreen.value = 'editor';
    setVaultTitle(editorAccountId.value ? 'Edit Account' : 'New Account');
  } else {
    returnToVaultList();
  }
}

/** A card in the Integrations tab opens that integration's create screen (notes, setup guide, sign-in). */
function onIntegrationsCreateAccount(data: { integrationId: string }) {
  integrationDetailId.value = data.integrationId;
}

function onOpenSecureVault(event: Event) {
  if (!props.isVisible) return;
  const detail = (event as CustomEvent<{ integrationId?: string; accountId?: string; connect?: Record<string, unknown> }>).detail;
  if (!detail?.integrationId) return;
  editorIntegrationId.value = detail.integrationId;
  editorAccountId.value = detail.accountId;
  editorConnect.value = detail.accountId ? undefined : detail.connect;
  onSetMode('vault');
  setVaultTitle(detail.accountId ? 'Edit Credential' : 'New Credential');
}

/** After the guided Connect screen saves, confirm the account is connected, then show its edit screen. */
async function onVaultIntegrationSaved(event: Event) {
  if (!props.isVisible) return;
  const { integrationId, accountId } = (event as CustomEvent<{ integrationId: string; accountId: string }>).detail;
  if (!integrationId || !accountId) return;
  const integrationService = getIntegrationService();
  let connected = false;
  for (let attempt = 0; attempt < 10 && !connected; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 500));
    try {
      connected = (await integrationService.getAccounts(integrationId)).some(a => a.account_id === accountId && a.connected);
    } catch { /* vault briefly busy; retry */ }
  }
  if (!connected) {
    // Show the create screen again; its status line tells the user the account didn't connect.
    integrationDetailId.value = integrationId;
    onSetMode('integrations');

    return;
  }
  editorIntegrationId.value = integrationId;
  editorAccountId.value = accountId;
  editorConnect.value = undefined;
  onSetMode('vault');
  setVaultTitle('Edit Credential');
}

function onHistoryNavigate(entry: { id: string; type: string; url?: string }) {
  if (entry.type === 'browser' && entry.url && entry.url !== 'about:blank') {
    addressBarUrl.value = normalizeUrl(entry.url);
    navigate();
  }
}

function onNavigateUrl(input: string) {
  addressBarUrl.value = normalizeUrl(input);
  navigate();
}

function onStartChat(_chatQuery: string) {
  // Switch this tab to chat mode
  updateTab(props.tabId, { mode: 'chat', title: 'New Chat' });
}

// ── Context menu AI actions (forwarded from main process) ──

/** Build the tab context object for the side panel. */
function getTabContext() {
  const tab = getTab(props.tabId);

  return {
    url:   addressBarUrl.value || '',
    title: tab?.title || '',
  };
}

/** Open the side panel for this tab and send a rich prompt payload to it. */
async function openSidePanelChat(payload: { prompt: string; selectionText?: string; attachments?: { mediaType: string; base64: string }[] }) {
  await ipcRenderer.invoke('chrome-api:sidePanel:open' as any, { tabId: props.tabId });
  await ipcRenderer.invoke('chrome-api:sidePanel:sendPrompt' as any, {
    prompt:        payload.prompt,
    tab:           getTabContext(),
    selectionText: payload.selectionText,
    attachments:   payload.attachments,
  });
}

function onContextMenuAIAction(_event: unknown, payload: { tabId: string; action: string; text?: string; lang?: string; url?: string }) {
  if (payload.tabId !== props.tabId) return;

  const { action, text, lang, url } = payload;

  if (action === 'open-link-tab' && url) {
    createTab(url);

    return;
  }

  // Explain page — fetch page text then open side panel
  if (action === 'ai-explain-page') {
    ipcRenderer.invoke('browser-tab-view:exec-js', props.tabId, 'document.body.innerText').then((pageText) => {
      const pageContent = pageText ? (pageText as string).slice(0, 8000) : '';
      const prompt = pageContent
        ? `Explain this web page (${ addressBarUrl.value }):\n\n${ pageContent }`
        : `Explain the web page I'm currently viewing at ${ addressBarUrl.value }`;

      openSidePanelChat({ prompt, selectionText: pageContent });
    }).catch(() => {
      openSidePanelChat({ prompt: `Explain the web page I'm currently viewing at ${ addressBarUrl.value }` });
    });

    return;
  }

  // Screenshot — capture the page image and attach it
  if (action === 'ai-screenshot') {
    ipcRenderer.invoke('browser-tab:capture-screenshot', { format: 'jpeg', quality: 80 }, props.tabId).then((result: { base64: string; mediaType: string } | null) => {
      if (result) {
        openSidePanelChat({
          prompt:      `Analyze this screenshot of the page I'm viewing at ${ addressBarUrl.value }`,
          attachments: [{ mediaType: result.mediaType, base64: result.base64 }],
        });
      } else {
        openSidePanelChat({ prompt: 'I tried to take a screenshot but it failed. Can you help me analyze the page another way?' });
      }
    }).catch(() => {
      openSidePanelChat({ prompt: 'Screenshot capture failed.' });
    });

    return;
  }

  // Text-based actions
  const AI_PROMPTS: Record<string, () => string> = {
    'ai-ask':       () => `Explain this:\n\n${ text }`,
    'ai-summarize': () => `Summarize the following:\n\n${ text }`,
    'ai-translate': () => `Translate the following to ${ lang }:\n\n${ text }`,
  };

  const promptBuilder = AI_PROMPTS[action];

  if (!promptBuilder) return;

  openSidePanelChat({ prompt: promptBuilder(), selectionText: text });
}

// ── Side panel state: adjust browser view bounds when panel opens/closes ──

const sidePanelOpen = ref(false);

function onSidePanelStateChanged(_event: unknown, state: { open: boolean; width: number; tabId?: string }) {
  // Only respond to side panel state for this tab (or global broadcasts with no tabId)
  if (state.tabId && state.tabId !== props.tabId) return;
  sidePanelOpen.value = state.open;
  nextTick(() => sendBounds());
}

// Bridge setup removed: agent tools now talk to the tab's WebContents
// directly via main-process TabRegistry + GuestBridge. This component is
// now pure chrome (address bar + WebContentsView host).

const viewContainerRef = ref<HTMLDivElement | null>(null);
const addressInput = ref<HTMLInputElement | null>(null);
useFocusGuard(addressInput);
const addressBarUrl = ref('');
// While the human is in the address bar, page events (load start/stop,
// title changes, in-page navigation) must not overwrite what they're
// typing — the latest page URL is parked here and restored on blur/Esc.
const addressBarFocused = ref(false);
let pageUrlWhileEditing = '';

function onAddressFocus(e: FocusEvent) {
  addressBarFocused.value = true;
  pageUrlWhileEditing = addressBarUrl.value;
  (e.target as HTMLInputElement).select();
}

function onAddressBlur() {
  addressBarFocused.value = false;
  if (pageUrlWhileEditing) addressBarUrl.value = pageUrlWhileEditing;
}

function onAddressEscape() {
  addressBarUrl.value = pageUrlWhileEditing;
  addressInput.value?.select();
}

/** Show `url` in the address bar unless the human is editing it. */
function setPageUrl(url: string) {
  pageUrlWhileEditing = url;
  if (!addressBarFocused.value) addressBarUrl.value = url;
}
const loading = ref(false);
const browserActionError = ref('');
const canGoBack = ref(false);
const canGoForward = ref(false);
const viewCreated = ref(false);
const vaultPopupOpen = ref(false);
// While the popup shows its own waiting/error state, the native page view would cover it: step the page aside.
const vaultPopupGate = new VaultPopupPageGate((hidePage) => {
  if (!shouldShowView.value) return;
  if (hidePage) {
    void ipcRenderer.invoke('browser-tab-view:focus', null, props.tabId, Date.now()).catch(() => undefined);
    return;
  }
  void ipcRenderer.invoke('browser-tab-view:focus', props.tabId, undefined, Date.now()).catch(() => undefined);
  lastSentBounds = '';
  nextTick(() => sendBounds());
});
watch(vaultPopupOpen, open => vaultPopupGate.setOpen(open), { flush: 'sync' });

function toggleVaultPopup(): void {
  promote();
  vaultPopupOpen.value = !vaultPopupOpen.value;
}

// Vault save/autofill is now handled entirely in-page via GuestBridgePreload
// (injected dropdown + save toast). No renderer-side banners needed.

/** Returns true if the input looks like a URL the user wants to navigate to */
function looksLikeUrl(input: string): boolean {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^localhost(:\d+)?/i.test(trimmed)) return true;
  if (/^127\.0\.0\.1(:\d+)?/i.test(trimmed)) return true;
  if (/^[a-zA-Z0-9-]+\.[a-zA-Z]{2,}(\/|$)/.test(trimmed)) return true;
  return false;
}

function normalizeUrl(input: string): string {
  const trimmed = input.trim();

  if (!trimmed) {
    return 'about:blank';
  }
  if (/^https?:\/\//i.test(trimmed) || /^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^localhost(:\d+)?/i.test(trimmed) || /^127\.0\.0\.1(:\d+)?/i.test(trimmed)) {
    return `http://${ trimmed }`;
  }
  if (/^[a-zA-Z0-9-]+\.[a-zA-Z]{2,}/.test(trimmed)) {
    return `https://${ trimmed }`;
  }

  return `https://www.google.com/search?q=${ encodeURIComponent(trimmed) }`;
}

// Bounds updates are coalesced to one per animation frame and sent only when
// they change: ResizeObserver fires continuously while the window is being
// resized, and each call is an IPC round-trip that resizes a native view.
let boundsFrame: number | null = null;
let lastSentBounds = '';
let resizeObserver: ResizeObserver | null = null;

function getViewBounds() {
  const rect = viewContainerRef.value?.getBoundingClientRect();
  const FOOTER_HEIGHT = 22;

  return rect
    ? {
      x:      Math.round(rect.x),
      y:      Math.round(rect.y),
      width:  Math.round(rect.width),
      height: Math.round(window.innerHeight - rect.y - FOOTER_HEIGHT),
    }
    : { x: 0, y: 0, width: 800, height: 600 };
}

function sendBounds() {
  if (isBrowserTabTransferPending(props.tabId) || boundsFrame !== null) return;
  boundsFrame = requestAnimationFrame(() => {
    boundsFrame = null;
    sendBoundsNow();
  });
}

function sendBoundsNow() {
  if (isBrowserTabTransferPending(props.tabId)) return;
  const el = viewContainerRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  // setBounds() uses logical/CSS pixels, not physical pixels.
  // Subtract footer height (22px) so the view doesn't cover it.
  const FOOTER_HEIGHT = 22;
  const fullWidth = Math.round(rect.width);
  const fullHeight = Math.round(window.innerHeight - rect.y - FOOTER_HEIGHT);
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);

  // A tab hidden via v-show reports a 0×0 rect. Sending that would make main
  // park the view 1px wide (agent screenshots of a background tab come back
  // as a sliver) and briefly show stale bounds on re-focus. Keep the last
  // real bounds instead.
  if (fullWidth < 1 || fullHeight < 1) return;
  const key = `${ x },${ y },${ fullWidth },${ fullHeight },${ sidePanelOpen.value }`;
  if (key === lastSentBounds) return;
  lastSentBounds = key;
  if (sidePanelOpen.value) {
    // Split the tab area: browser view gets 70%, side panel gets 30%
    const panelWidth = Math.floor(fullWidth * 0.3);
    const browserWidth = fullWidth - panelWidth;

    ipcRenderer.invoke('browser-tab-view:set-bounds', props.tabId, {
      x, y, width: Math.max(browserWidth, 200), height: fullHeight,
    });
    // Position the side panel in the remaining space, inside the tab area
    ipcRenderer.invoke('chrome-api:sidePanel:setBounds' as any, {
      x: x + browserWidth, y, width: panelWidth, height: fullHeight,
    });
  } else {
    ipcRenderer.invoke('browser-tab-view:set-bounds', props.tabId, {
      x, y, width: fullWidth, height: fullHeight,
    });
  }
}

const browserViewCreation = new BrowserTabViewCreation({
  tabId: props.tabId,
  generation: crypto.randomUUID(),
  invoke: (channel, ...args) => ipcRenderer.invoke(channel as any, ...args),
  nextTick: () => nextTick(),
  getBounds: getViewBounds,
  onContainerReady: () => {
    const el = viewContainerRef.value;
    if (!el || resizeObserver) return;
    resizeObserver = new ResizeObserver(() => sendBounds());
    resizeObserver.observe(el);
  },
  onCreated: () => {
    viewCreated.value = true;
  },
  onError: (stage, error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (stage === 'create') {
      loading.value = false;
      browserActionError.value = `Couldn't open browser view: ${ message }`;
    } else if (stage === 'bounds') {
      browserActionError.value = `Couldn't position browser view: ${ message }`;
    } else {
      loading.value = false;
      browserActionError.value = `Couldn't navigate: ${ message }`;
    }
  },
});

/**
 * Create the WebContentsView if it doesn't exist yet.
 * Must be called after the viewContainerRef div is in the DOM (browser mode).
 */
function ensureView(url: string) {
  return browserViewCreation.ensure(url);
}

function navigate() {
  browserActionError.value = '';
  const input = addressBarUrl.value.trim();
  if (!input) return;

  // Address bar always navigates — normalizeUrl falls back to Google search for non-URL input
  const url = normalizeUrl(input);

  if (tabMode.value !== 'browser') {
    // Update tab mode directly — skip onSetMode so it doesn't call ensureView('google')
    // and set viewCreated=true before we can call ensureView with the real URL below.
    updateTab(props.tabId, { mode: 'browser', title: MODE_TITLES['browser'] });
  }

  addressBarUrl.value = url;
  pageUrlWhileEditing = url;
  addressInput.value?.blur();
  loading.value = true;

  if (!viewCreated.value) {
    return ensureView(url);
  } else {
    return ipcRenderer.invoke('browser-tab-view:navigate', props.tabId, url).catch((err: unknown) => {
      loading.value = false;
      browserActionError.value = `Couldn't navigate: ${ err instanceof Error ? err.message : String(err) }`;
    });
  }
}

// ── Preview tab + bookmarks ──

/** Any deliberate interaction turns a bookmark preview tab into a normal tab. */
function promote() {
  promoteTab(props.tabId);
}

// The bookmarks pane re-points the preview tab at another bookmark.
function onExternalNavigate(e: Event) {
  const detail = (e as CustomEvent<{ tabId: string; url: string }>).detail;
  if (detail?.tabId !== props.tabId || !detail.url) return;
  addressBarUrl.value = detail.url;
  navigate();
}

// Main reports real mouse/keyboard input inside this tab's page.
function onUserInput(_event: unknown, payload: { tabId: string }) {
  if (payload?.tabId === props.tabId) promote();
}

const pageUrl = computed(() => getTab(props.tabId)?.url || addressBarUrl.value);
const canBookmarkPage = computed(() => /^(https?|file):/i.test(pageUrl.value || ''));
const currentBookmark = computed(() => findByUrl(pageUrl.value));

async function onStarClick() {
  browserActionError.value = '';
  promote();
  let id = currentBookmark.value?.id;
  if (!id) {
    try {
      const created = await addBookmark({ url: pageUrl.value, title: getTab(props.tabId)?.title, tabId: props.tabId });
      id = created.id;
    } catch (err) {
      console.error('[BrowserTab] Failed to bookmark page:', err);
      browserActionError.value = `Couldn't bookmark this page: ${ err instanceof Error ? err.message : String(err) }`;

      return;
    }
  }
  window.dispatchEvent(new CustomEvent('sulla:bookmarks-reveal', { detail: { id } }));
}

function goBack() {
  browserActionError.value = '';
  void ipcRenderer.invoke('browser-tab-view:go-back', props.tabId).catch((err: unknown) => {
    loading.value = false;
    browserActionError.value = `Browser action failed: ${ err instanceof Error ? err.message : String(err) }`;
  });
}

function goForward() {
  browserActionError.value = '';
  void ipcRenderer.invoke('browser-tab-view:go-forward', props.tabId).catch((err: unknown) => {
    loading.value = false;
    browserActionError.value = `Browser action failed: ${ err instanceof Error ? err.message : String(err) }`;
  });
}

function reload() {
  browserActionError.value = '';
  loading.value = true;
  void ipcRenderer.invoke('browser-tab-view:reload', props.tabId).catch((err: unknown) => {
    loading.value = false;
    browserActionError.value = `Browser action failed: ${ err instanceof Error ? err.message : String(err) }`;
  });
}

function stop() {
  browserActionError.value = '';
  void ipcRenderer.invoke('browser-tab-view:stop', props.tabId).catch((err: unknown) => {
    loading.value = false;
    browserActionError.value = `Browser action failed: ${ err instanceof Error ? err.message : String(err) }`;
  });
  loading.value = false;
}

function focusAddressBar() {
  addressInput.value?.focus();
  addressInput.value?.select();
}

// Handle keyboard shortcuts
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && vaultPopupOpen.value) {
    e.preventDefault();
    vaultPopupOpen.value = false;

    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'l') {
    e.preventDefault();
    focusAddressBar();
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'r') {
    e.preventDefault();
    reload();
  }
}

// IPC state-update listener
function onStateUpdate(_event: unknown, state: { tabId: string; url: string; title: string; canGoBack: boolean; canGoForward: boolean; isLoading: boolean }) {
  if (state.tabId !== props.tabId) return;
  if (state.url !== pageUrl.value) vaultPopupOpen.value = false;
  setPageUrl(state.url);
  canGoBack.value = state.canGoBack;
  canGoForward.value = state.canGoForward;
  loading.value = state.isLoading;
  // updateTab ignores unchanged fields, so repeated navigation events for
  // the same page cost nothing.
  updateTab(props.tabId, state.title ? { title: state.title, url: state.url } : { url: state.url });
}

function stopBoundsObservation(): void {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (boundsFrame !== null) {
    cancelAnimationFrame(boundsFrame);
    boundsFrame = null;
  }
}

function onTransferRelease(event: Event): void {
  if ((event as CustomEvent<{ tabId: string }>).detail?.tabId === props.tabId) stopBoundsObservation();
}

function onTransferActivated(event: Event): void {
  if ((event as CustomEvent<{ tabId: string }>).detail?.tabId !== props.tabId) return;
  lastSentBounds = '';
  nextTick(() => sendBounds());
}

// ── Visibility management ──
// SINGLE SOURCE OF TRUTH on the renderer side. This component is rendered
// with v-show (never removed from DOM), so visibility of the underlying
// native WebContentsView must be driven by reactive state, not lifecycle
// hooks. `shouldShowView` depends on ALL inputs that gate visibility, so
// a change to any of them fires the watcher. The watcher then sends ONE
// event to the main process — `browser-tab-view:focus` with the tabId
// when this view should be visible, or `null` when it shouldn't. The
// main-process BrowserTabViewManager is the authoritative reconciler.
const { loggedIn } = useVaultUnlock();
const shouldShowView = computed(() =>
  props.isVisible &&
  !showOverlay.value &&
  loggedIn.value &&
  viewCreated.value &&
  tabMode.value === 'browser',
);

watch(shouldShowView, (visible) => {
  if (visible) {
    window.addEventListener('keydown', onKeydown);
    void ipcRenderer.invoke('browser-tab-view:focus', props.tabId, undefined, Date.now()).catch(() => undefined);
    lastSentBounds = '';
    nextTick(() => sendBounds());
    // Show this tab's side panel (if it has one) when tab becomes visible
    ipcRenderer.invoke('chrome-api:sidePanel:switchTab' as any, props.tabId);
  } else {
    vaultPopupOpen.value = false;
    window.removeEventListener('keydown', onKeydown);
    // Tell main process this tab is no longer visible, but only let it clear
    // focus if this tab still owns focus. During tab switches, the newly
    // visible sibling can claim focus before this hidden-tab watcher runs.
    void ipcRenderer.invoke('browser-tab-view:focus', null, props.tabId, Date.now()).catch(() => undefined);
  }
}, { immediate: true });

// ── Lifecycle ──
// onMounted: fires once when the tab is created. Sets URL and creates the WebContentsView.
// onUnmounted: fires when the tab is closed (removed from the tab list).

// Global ModeRail (lives in AgentRouter) dispatches this event when the
// user clicks an icon. Only the visible tab should react — we compare
// props.isVisible so hidden tabs don't fight for mode state.
function onModeRailSelect(e: Event) {
  if (!props.isVisible) return;
  const detail = (e as CustomEvent<{ mode: string; subTab?: string }>).detail;
  if (!detail?.mode) return;
  onSetMode(detail.mode, detail.subTab);
}

function onAccountSaveFeedback(event: Event) {
  if (!props.isVisible) return;
  const message = (event as CustomEvent<{ message?: unknown }>).detail?.message;
  if (typeof message !== 'string' || !message.trim()) return;
  event.preventDefault();
  accountSaveFeedback.value = message;
  if (accountSaveFeedbackTimer !== undefined) window.clearTimeout(accountSaveFeedbackTimer);
  accountSaveFeedbackTimer = window.setTimeout(() => {
    accountSaveFeedback.value = '';
    accountSaveFeedbackTimer = undefined;
  }, 2800);
}

onMounted(() => {
  updateDocumentVisibility();
  document.addEventListener('visibilitychange', updateDocumentVisibility);
  if (isTabHost) {
    ipcRenderer.on('internal-tab-view:visibility' as any, onInternalTabVisibility as any);
    window.addEventListener('sulla:chat-running', onChatRunning);
    window.addEventListener('sulla:chat-activity', onChatActivity);
  }
  // Listen for state updates from the main process
  ipcRenderer.on('browser-tab-view:state-update' as any, onStateUpdate);
  ipcRenderer.on('browser-context-menu:ai-action' as any, onContextMenuAIAction);
  ipcRenderer.on('side-panel:state-changed' as any, onSidePanelStateChanged);
  window.addEventListener('sulla:mode-rail-select', onModeRailSelect);
  window.addEventListener('sulla:browser-tab-transfer-release', onTransferRelease as EventListener);
  window.addEventListener('sulla:browser-tab-transfer-activated', onTransferActivated as EventListener);
  window.addEventListener('sulla:tab-navigate', onExternalNavigate);
  window.addEventListener('sulla:open-secure-vault', onOpenSecureVault);
  window.addEventListener('sulla:vault-integration-saved', onVaultIntegrationSaved);
  window.addEventListener('sulla:account-save-feedback', onAccountSaveFeedback);
  ipcRenderer.on('browser-tab-view:user-input', onUserInput);

  // Read initial URL from the shared tab state
  const tab = getTab(props.tabId);
  const url = tab?.url || '';

  if (url && url !== 'about:blank') {
    addressBarUrl.value = url;
    // If URL was set, ensure mode is browser and create the view
    if (tab?.mode === 'welcome') {
      onSetMode('browser');
    }
    ensureView(url);
  }
  // If no URL, stay in welcome mode — view will be created when user navigates
});

onUnmounted(() => {
  stopChatPageActivity?.();
  stopChatPageActivity = undefined;
  document.removeEventListener('visibilitychange', updateDocumentVisibility);
  if (isTabHost) {
    ipcRenderer.removeListener('internal-tab-view:visibility' as any, onInternalTabVisibility as any);
    window.removeEventListener('sulla:chat-running', onChatRunning);
    window.removeEventListener('sulla:chat-activity', onChatActivity);
  }
  window.removeEventListener('keydown', onKeydown);
  window.removeEventListener('sulla:mode-rail-select', onModeRailSelect);
  window.removeEventListener('sulla:browser-tab-transfer-release', onTransferRelease as EventListener);
  window.removeEventListener('sulla:browser-tab-transfer-activated', onTransferActivated as EventListener);
  window.removeEventListener('sulla:tab-navigate', onExternalNavigate);
  window.removeEventListener('sulla:open-secure-vault', onOpenSecureVault);
  window.removeEventListener('sulla:vault-integration-saved', onVaultIntegrationSaved);
  window.removeEventListener('sulla:account-save-feedback', onAccountSaveFeedback);
  if (accountSaveFeedbackTimer !== undefined) window.clearTimeout(accountSaveFeedbackTimer);
  ipcRenderer.removeListener('browser-tab-view:user-input', onUserInput);

  ipcRenderer.removeListener('browser-tab-view:state-update' as any, onStateUpdate);
  ipcRenderer.removeListener('browser-context-menu:ai-action' as any, onContextMenuAIAction);
  ipcRenderer.removeListener('side-panel:state-changed' as any, onSidePanelStateChanged);

  stopBoundsObservation();
  browserViewCreation.dispose();
});
</script>

<style scoped>
.browser-toolbar {
  background-color: var(--bg-chrome-active);
  border-bottom: 1px solid var(--border-default);
  box-shadow: var(--elev-rest);
  position: relative;
  z-index: 1;
}

.address-bar {
  width: 100%;
  padding: 0.375rem 2.25rem 0.375rem 0.75rem;
  font-size: 0.8125rem;
  background-color: var(--bg-surface);
  color: var(--text-primary);
  border: 1px solid var(--border-default);
  border-radius: 1.5rem;
  outline: none;
  transition: border-color 150ms, box-shadow 150ms;
}

.address-bar:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 25%, transparent);
}

.address-bar::placeholder {
  color: var(--text-muted);
}

.address-bar-star {
  position: absolute;
  top: 50%;
  right: 0.5rem;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.2rem;
  border: none;
  border-radius: 0.375rem;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 150ms, background-color 150ms;
}
.address-bar-star:hover {
  color: var(--text-primary);
  background-color: var(--bg-surface-hover);
}
.address-bar-star.starred {
  color: var(--accent);
}

/* Loading progress bar — Chrome-style sliding bar under the address bar */
.address-bar-progress {
  position: absolute;
  bottom: 0;
  left: 0;
  height: 2px;
  width: 30%;
  background: var(--accent);
  border-radius: 0 1px 1px 0;
  animation: address-bar-slide 1.2s ease-in-out infinite;
}

@keyframes address-bar-slide {
  0%   { left: 0; width: 30%; }
  50%  { left: 50%; width: 40%; }
  100% { left: 100%; width: 10%; }
}

/* Loading X icon pulse */
.loading-x {
  animation: loading-pulse 0.8s ease-in-out infinite alternate;
}

@keyframes loading-pulse {
  from { opacity: 0.5; }
  to   { opacity: 1; }
}

.browser-nav-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.375rem;
  border-radius: 0.375rem;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  cursor: pointer;
  transition: color 150ms, background-color 150ms;
}

.browser-nav-btn:hover:not(:disabled) {
  color: var(--text-primary);
  background-color: var(--bg-surface-hover);
}

.browser-nav-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

.browser-vault-control {
  position: relative;
  flex: none;
}

.browser-vault-btn.active {
  color: var(--accent);
  background-color: color-mix(in srgb, var(--accent) 16%, transparent);
}

.browser-vault-popup {
  position: absolute;
  top: calc(100% + 0.625rem);
  right: 0;
  width: 380px;
  height: min(770px, calc(100vh - 7rem));
  z-index: 30;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border-default));
  border-radius: 1rem;
  background: var(--bg-page);
  box-shadow: var(--elev-float);
}

@media (max-width: 520px) {
  .browser-vault-popup {
    position: fixed;
    top: 6.25rem;
    right: 0.75rem;
    left: 0.75rem;
    width: auto;
    height: calc(100vh - 7.5rem);
  }
}

.view-container {
  /* This div is only a positioning reference for the native WebContentsView.
     It must not take up visible space — the WebContentsView renders on top
     of the window at OS level, not inside the DOM. We keep it in the layout
     flow at zero height so getBoundingClientRect() reports the correct
     x/y position (right below the toolbar). */
  flex: 0 0 0px;
  overflow: hidden;
}

/* Theme-aware scrollbar styling for overflow-auto containers */
.overflow-auto::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}

.overflow-auto::-webkit-scrollbar-track {
  background: var(--bg-surface);
  border-radius: 4px;
}

.overflow-auto::-webkit-scrollbar-thumb {
  background: var(--border-default);
  border-radius: 4px;
  transition: background-color 150ms;
}

.overflow-auto::-webkit-scrollbar-thumb:hover {
  background: var(--border-strong);
}

.overflow-auto::-webkit-scrollbar-corner {
  background: var(--bg-surface);
}

.routines-back-btn {
  position: absolute;
  top: 18px;
  left: 58px;
  /* Below the NodeDrawer (z-index 10) so the library can slide over
     the back button when opened. Above the canvas chrome (brackets at
     z-index 4) so it remains visible the rest of the time. */
  z-index: 5;
  padding: 6px 12px;
  font-family: ui-monospace, SFMono-Regular, var(--font-mono), Menlo, monospace;
  font-size: 10px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--text-primary);
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 4px;
  cursor: pointer;
  backdrop-filter: blur(6px);
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.routines-back-btn:hover {
  color: var(--text-primary);
  background: var(--bg-surface-hover);
  border-color: var(--border-strong);
}
 .bg-surface-token { background-color: var(--bg-surface); }
.text-muted-token { color: var(--text-muted); }
</style>
