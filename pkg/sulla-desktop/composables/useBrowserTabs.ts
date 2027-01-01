// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { nextTick, reactive, readonly, ref, watch } from 'vue';

import { InternalTabIpcSerializer } from './InternalTabIpcSerializer';
import { TabCloseGuardRegistry } from './TabCloseGuardRegistry';
import { TabGroupModel } from './TabGroupModel';
import { TabStripLayoutRepository } from './TabStripLayoutRepository';
import { WorkspaceTabLauncher } from './WorkspaceTabLauncher';
import { shouldRunGc, shouldStartFresh, storageKey as makeStorageKey, WindowStorageMigrator, withHostedTab } from './windowStorage';

import type { StudioSection } from '@pkg/components/routines/studioSections';
import { WorkspaceTabRequestValidator, type WorkspaceChatPromptMode, type WorkspaceDocumentFile, type WorkspaceTabRequest } from '@pkg/shared/workspaceTabRequest';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const tabCloseGuards = new TabCloseGuardRegistry();
const internalTabIpcSerializer = new InternalTabIpcSerializer();

export function registerBrowserTabCloseGuard(tabId: string, guard: () => Promise<boolean>): () => void {
  return tabCloseGuards.register(tabId, guard);
}

export function shouldPersistTabList(search: string): boolean { return new URLSearchParams(search).get('tabHost') !== '1'; }

export type BrowserTabMode = 'welcome' | 'browser' | 'chat' | 'calendar' | 'integrations' | 'document' | 'secretary' | 'conversations' | 'vault' | 'account' | 'history' | 'routines' | 'marketplace' | 'labs' | 'file-editor' | 'terminal' | 'files' | 'paper' | 'decide' | 'preferences' | 'docker' | 'support-session' | 'capture-studio';

export interface FilesNavigationPayload {
  fileId?:  string;
  versionId?: string;
  path?:    string;
  section?: string;
  collectionId?: string;
  /** Correlates a files/open request with the viewer selection result. */
  openRequestId?: string;
  /** Keeps file paths distinct from folder-navigation paths. */
  openKind?: 'file' | 'folder';
}

export interface FilesNavigationResult {
  requestId: string;
  opened: boolean;
  path: string;
  kind: 'file' | 'folder';
  error?: string;
}

export interface BrowserTab {
  id:       string;
  url:      string;
  title:    string;
  favicon:  string;
  loading:  boolean;
  mode:     BrowserTabMode;
  assetId?: string;
  /** Raw HTML content for document-mode tabs (rendered in Shadow DOM) */
  content?: string;
  /** Consumed by a Files tab after it mounts, so navigation is never timer-dependent. */
  filesNavigation?: FilesNavigationPayload;
  /** Files identity for a Paper tab. Content is always reloaded from Files. */
  documentFile?: WorkspaceDocumentFile;
  /** Recipe rail identity used to refocus its single app tab. */
  recipeAppSlug?: string;
  /** Studio sidebar page a Workflows / Use Cases tab is showing. */
  studioSection?: StudioSection;
  /** Section a Preferences or Docker tab should show next. The tab clears it once it has navigated. */
  section?: string;
  /** Name the user gave the tab; shown instead of the page title, which keeps changing. */
  customTitle?: string;
  /** Transient renderer timestamp for the first hosted-view activation; never persisted. */
  openStartedAt?: number;
  /**
   * Last time something touched this tab (create, updateTab, URL/title/content
   * change from backend). Used for idle-close of agent tabs. Only populated
   * on tabs created after this field was added.
   */
  lastAccessedAt?: number;
  /** Durable launch metadata for a visible agent-owned chat thread. */
  /** Agent selected for a normal, empty chat opened from the agent editor. */
  initialAgentId?: string;
  /** Transient prompt text launched into a new chat tab; never persisted. */
  initialPrompt?: string;
  /** Delivery mode for `initialPrompt` (`new-chat` or `prefill`); never persisted. */
  initialPromptMode?: WorkspaceChatPromptMode;
  /** Super-admin remote support tab. The session id is opaque and all details are refreshed from Cloud. */
  supportSession?: { sessionId: string };
  /** Temporary dirty editor state carried only across an in-session transfer. */
  transferState?: { filePath: string; text: string; dirty: boolean };
  /** Agent that created this Files/Paper tab through files/open; only that agent may close it. */
  agentOpener?: { callerId: string };
  agentChat?: {
    threadId:        string;
    agentId:         string;
    agentName:       string;
    parentThreadId:  string;
    parentAgentId:   string;
    parentAgentName: string;
    contractId:      string;
    depth:           number;
    /** True when an agent opened the tab: it opens in the background and auto-closes (AgentChatTabCommandHandler). */
    openedByAgent?:  boolean;
  };
}

export interface ClosedTab {
  id:       string;
  url:      string;
  title:    string;
  favicon:  string;
  mode:     BrowserTabMode;
  initialAgentId?: string;
  closedAt: number;
}

const isTabHost = new URLSearchParams(window.location.search).get('tabHost') === '1';
const windowKey = new URLSearchParams(window.location.search).get('windowKey') || 'main';
class EmptyTabHostStorage {
  getItem(_key: string): string | null { return null; }
  setItem(_key: string, _value: string): void {}
}
let adoptPending = new URLSearchParams(window.location.search).get('adoptPending') === '1';
let adoptFallback: ReturnType<typeof setTimeout> | null = null;
let closingAfterTransfer = false;
const pendingTransferredTabIds = new Set<string>();

export function isBrowserTabTransferPending(tabId: string): boolean {
  return pendingTransferredTabIds.has(tabId);
}

export function shouldEnsureOneTab(): boolean {
  return !closingAfterTransfer;
}

export function shouldCloseAfterTransfer(tabCount: number): boolean {
  return closingAfterTransfer && tabCount === 0;
}
const storageKey = (name: string) => makeStorageKey(windowKey, name);
try {
  // Namespace GC runs once per app session, in the primary window only. Other
  // windows carry a frozen knownWindowKeys list and would delete newer windows' namespaces.
  if (windowKey === 'main' && new URLSearchParams(window.location.search).get('tabHost') !== '1') {
    const runGc = shouldRunGc(windowKey, sessionStorage);
    const known = JSON.parse(new URLSearchParams(window.location.search).get('knownWindowKeys') || '["main"]') as string[];
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) || '');
    new WindowStorageMigrator().migrate(localStorage, keys, runGc ? known : null, true);
  }
} catch { /* malformed startup metadata must not block tabs */ }
const STORAGE_KEY = storageKey('browser-tabs');
const HISTORY_KEY = storageKey('closed-tabs');
const ORDER_KEY = storageKey('tab-order');
const PINNED_KEY = storageKey('pinned-tabs');
const ACTIVE_TAB_KEY = storageKey('active-tab');
const MAX_HISTORY = 25;
// Cap the restored-tab count to stop a runaway agent from creating hundreds
// of tabs, persisting them, and blacking out the main chat window on next
// launch (each restored tab spawns a WebContentsView and loads its page —
// hundreds of concurrent page loads saturate the event loop). Dedupe on
// load too — if an upsert loop snuck past the backend dedupe, we still
// collapse same-URL+same-mode entries here.
const MAX_RESTORED_TABS = 20;

function loadPersistedTabs(): BrowserTab[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Drop stale file-editor tabs and ephemeral fallback document tabs (raw HTML
    // content is never persisted, so restored document tabs would be empty).
    const noFileEditor = parsed.filter((t: any) => t?.mode !== 'file-editor' && t?.mode !== 'document').map(migrateLegacyMode);
    // Dedupe by (url + mode) so a runaway "open same URL 500 times" loop
    // collapses to a single entry on restore.
    const seen = new Set<string>();
    const deduped: any[] = [];
    for (const t of noFileEditor) {
      const key = t?.mode === 'chat'
        ? `chat|${ t?.agentChat?.threadId || t?.id || '' }`
        : t?.mode === 'paper'
          ? `paper|${ t?.documentFile?.fileId || t?.id || '' }`
        : `${ t?.mode || '' }|${ t?.url || '' }`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(t);
    }
    // Keep only the most recent MAX_RESTORED_TABS entries (from the end).
    const capped = deduped.length > MAX_RESTORED_TABS
      ? deduped.slice(deduped.length - MAX_RESTORED_TABS)
      : deduped;
    if (capped.length < parsed.length) {
      console.warn(`[useBrowserTabs] Restored ${ capped.length } tab(s) after dedupe+cap (was ${ parsed.length } in storage)`);
    }
    // Rehydrate: reset loading state, strip any persisted HTML content
    // (document-mode tabs will show "unavailable" and can be reopened), and
    // reject javascript: URLs that could have been written to localStorage by
    // a malicious page before this guard was in place.
    return capped
      .filter((t: any) => !/^javascript:/i.test(t?.url || ''))
      .map((t: any) => {
        const { content: _c, initialPrompt: _initialPrompt, initialPromptMode: _initialPromptMode, documentFile, ...rest } = t;
        const cleanedDocumentFile = documentFile && typeof documentFile === 'object'
          ? (({ reloadNonce: _reloadNonce, ...doc }) => doc)(documentFile)
          : documentFile;
        const title = rest.mode === 'files' && (!rest.title || rest.title === 'New Tab' || rest.title === 'Files')
          ? 'File Manager'
          : rest.title;

        return { ...rest, ...(cleanedDocumentFile ? { documentFile: cleanedDocumentFile } : {}), title, loading: false };
      });
  } catch {
    return [];
  }
}

function persistTabs(tabList: BrowserTab[]): void {
  try {
    // Persist user-initiated tabs (no assetId) AND chat-mode tabs regardless
    // of origin — chat tabs carry conversation state keyed to tab.id and must
    // survive restart. Non-chat agent browser tabs remain ephemeral (they were
    // opened for a specific run and the agent can reopen them). file-editor
    // tabs reference absolute paths that may become stale across sessions.
    const persistable = tabList.filter(t =>
      t.mode !== 'file-editor' &&
      t.mode !== 'document' &&
      (!t.assetId || t.mode === 'chat'),
    );
    const capped = persistable.length > MAX_RESTORED_TABS
      ? persistable.slice(persistable.length - MAX_RESTORED_TABS)
      : persistable;
    // Strip assetId so restored chat tabs come back as user-origin tabs (no
    // agent-tab cap eviction, no conflict with the main-process TabRegistry).
    // Never persist the content field — it holds raw HTML from document-mode
    // tabs. Persisting it is a persistent-XSS vector (HtmlMessageRenderer
    // executes script tags via shadow.innerHTML on restore).
    // Strip transient reloadNonce/initialPrompt fields so reloads and prompts never replay on restart.
    const toStore = capped.map(({
      assetId: _a,
      content: _c,
      transferState: _state,
      openStartedAt: _openStartedAt,
      initialPrompt: _initialPrompt,
      initialPromptMode: _initialPromptMode,
      documentFile,
      ...rest
    }) => {
      if (!documentFile) return rest;
      const { reloadNonce: _reloadNonce, ...persistedDocumentFile } = documentFile;

      return { ...rest, documentFile: persistedDocumentFile };
    });
    const serialized = JSON.stringify(toStore);
    try {
      localStorage.setItem(STORAGE_KEY, serialized);
    } catch (quota: any) {
      // QuotaExceededError — drop all content blobs and retry once rather
      // than silently losing the entire tab list.
      if (quota?.name === 'QuotaExceededError' || quota?.code === 22) {
        const stripped = JSON.stringify(toStore.map(t => ({ ...t, content: undefined })));
        try { localStorage.setItem(STORAGE_KEY, stripped) } catch { /* give up */ }
      }
    }
  } catch { /* best-effort */ }
}

// Hard cap on concurrent agent-origin tabs (those with assetId). When an
// agent opens many distinct URLs in one session we keep the 10 most-recent
// and evict the oldest so RAM stays bounded regardless of how busy the agent
// gets. User-opened tabs (no assetId) are never evicted by this.
const MAX_AGENT_TABS = 10;

// Idle-close timeout for agent-origin tabs. Tabs that haven't been touched
// (created, updated, navigated) in this long get auto-closed. User tabs are
// never touched by this timer. Check runs every CHECK_INTERVAL_MS.
const AGENT_TAB_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const AGENT_TAB_CHECK_INTERVAL_MS = 60 * 1000;    // 1 minute

const persistedTabs = isTabHost || shouldStartFresh(window.location.search, sessionStorage) ? [] : loadPersistedTabs();
// A tab host takes its own tab from the owner window (see withHostedTab).
function hostedTabDescriptor(): { id: string | null; descriptor: unknown } {
  const query = new URLSearchParams(window.location.search);
  const id = query.get('tabHost') === '1' ? query.get('tabId') : null;
  if (!id) return { id: null, descriptor: null };
  try {
    return { id, descriptor: ipcRenderer.sendSync('internal-tab-view:descriptor' as any, id) };
  } catch { return { id, descriptor: null } }
}
const hostedTab = hostedTabDescriptor();
const restoredTabs = withHostedTab(persistedTabs, hostedTab.id, hostedTab.descriptor);
const tabs = reactive<BrowserTab[]>(restoredTabs);

// Enforce the agent-tab cap. Called synchronously from the write paths that
// can push the count over the limit (createTab + updateTab with a new
// assetId). Previously this ran as a `watch(tabs, deep: true)`, but because
// it mutates the same array it watches, any other deep write on tabs
// (e.g. lastAccessedAt updates from state-update IPC) re-triggered the
// watcher and a feedback loop could spin the renderer. Inline is
// deterministic and non-reactive — no self-triggering possible.
function enforceAgentTabCap(): void {
  const agentIndexes: number[] = [];
  for (let i = 0; i < tabs.length; i++) {
    if (tabs[i].assetId) agentIndexes.push(i);
  }
  const overflow = agentIndexes.length - MAX_AGENT_TABS;
  if (overflow <= 0) return;
  // Splice in reverse so earlier indexes stay valid as we remove.
  const toRemove = agentIndexes.slice(0, overflow).reverse();
  for (const idx of toRemove) tabs.splice(idx, 1);
  console.warn(`[useBrowserTabs] Evicted ${ overflow } agent tab(s) over cap (${ MAX_AGENT_TABS })`);
}

// Run once on startup in case persisted state had >MAX_AGENT_TABS agent tabs.
enforceAgentTabCap();

// Persist tab state (user-origin tabs only — see persistTabs). Debounced:
// the deep watcher fires on every title/URL/loading tick while pages load,
// and each persist is a synchronous JSON.stringify + localStorage write on
// the UI thread. Pending writes are flushed on unload so nothing is lost.
const PERSIST_DEBOUNCE_MS = 250;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function flushPersistTabs(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const query = new URLSearchParams(window.location.search);
  const tabHostId = query.get('tabHost') === '1' ? query.get('tabId') : null;
  if (shouldPersistTabList(window.location.search)) persistTabs([...tabs]);
  if (tabHostId) {
    const tab = tabs.find(candidate => candidate.id === tabHostId);
    if (tab) {
      try {
        ipcRenderer.send('internal-tab-view:update' as any, tab.id, internalTabIpcSerializer.serializeTabDescriptor(tab));
      } catch { /* non-Electron context */ }
    }
  }
}

watch(tabs, () => {
  if (persistTimer) return;
  persistTimer = setTimeout(flushPersistTabs, PERSIST_DEBOUNCE_MS);
}, { deep: true });

try {
  window.addEventListener('beforeunload', flushPersistTabs);
} catch { /* non-browser context */ }

// ── Main-process tab mirror ─────────────────────────────────────────
// Main owns the list of agent-opened tabs (TabRegistry). When it changes,
// ensure each one has a matching local tab so the UI can render chrome for
// it. User-opened tabs continue to live entirely in this composable.
//
// We do NOT push local changes back up — main is the authority for
// agent tabs. This one-way flow replaces the previous bidirectional
// activeAssets ↔ tabs sync that deadlocked the renderer.
interface MainTabRecord {
  assetId: string;
  title:   string;
  url:     string;
  origin:  'user' | 'agent';
}

function mirrorMainTabs(mainTabs: MainTabRecord[]): void {
  const mainByAsset = new Map(mainTabs.filter(t => t.origin === 'agent').map(t => [t.assetId, t]));

  // Remove local agent tabs that no longer exist in main.
  for (let i = tabs.length - 1; i >= 0; i--) {
    const tab = tabs[i];
    if (tab.assetId && !mainByAsset.has(tab.assetId)) {
      tabs.splice(i, 1);
    }
  }

  // Add / update local tabs for each main agent tab.
  for (const mt of mainByAsset.values()) {
    const existing = tabs.find(t => t.assetId === mt.assetId);
    if (existing) {
      // Assign only on change so an unchanged broadcast doesn't wake every
      // deep watcher on the tab list.
      if (existing.title !== mt.title) existing.title = mt.title;
      if (existing.url !== mt.url) existing.url = mt.url;
    } else {
      tabs.push({
        id:             mt.assetId,
        url:            mt.url,
        title:          mt.title,
        favicon:        '',
        loading:        false,
        mode:           'browser',
        assetId:        mt.assetId,
        lastAccessedAt: Date.now(),
      });
    }
  }
}

try {
  (ipcRenderer as any).invoke('tabs:list').then((initial: MainTabRecord[]) => {
    if (Array.isArray(initial)) mirrorMainTabs(initial);
  }).catch(() => {});

  (ipcRenderer as any).on('tabs:request-activation', (_e: unknown, record: MainTabRecord) => {
    if (!record || record.origin !== 'agent') return;
    // Upsert just this record without pruning unrelated tabs. The complete
    // registry broadcast remains the authority for removals.
    const others = tabs.filter(t => t.assetId && t.assetId !== record.assetId)
      .map(t => ({ assetId: t.assetId!, title: t.title, url: t.url, origin: 'agent' as const }));
    mirrorMainTabs([...others, record]);
    window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: record.assetId } }));
  });

  (ipcRenderer as any).on('tabs:change', (_e: unknown, mainTabs: MainTabRecord[]) => {
    mirrorMainTabs(mainTabs);
  });

  if (isTabHost) {
    ipcRenderer.on('internal-tab-view:reload-document', (_e: unknown, tabId: string, documentFile: { fileId: string; path?: string; collectionId?: string | null; reloadNonce?: number }) => {
      if (!tabId || !documentFile || typeof documentFile !== 'object' || typeof documentFile.fileId !== 'string') return;
      const target = tabs.find(t => t.id === tabId);
      if (!target || target.mode !== 'paper') return;
      const nextPath = typeof documentFile.path === 'string' && documentFile.path
        ? documentFile.path
        : (target.documentFile?.path || '');
      const nextCollectionId = documentFile.collectionId === null
        ? undefined
        : (typeof documentFile.collectionId === 'string' ? documentFile.collectionId : target.documentFile?.collectionId);
      const incomingNonce = typeof documentFile.reloadNonce === 'number' && Number.isFinite(documentFile.reloadNonce)
        ? documentFile.reloadNonce
        : undefined;
      const currentNonce = typeof target.documentFile?.reloadNonce === 'number' && Number.isFinite(target.documentFile.reloadNonce)
        ? target.documentFile.reloadNonce
        : undefined;
      const nextNonce = incomingNonce !== undefined
        ? (currentNonce !== undefined && incomingNonce <= currentNonce ? currentNonce + 1 : incomingNonce)
        : currentNonce;
      target.documentFile = {
        fileId: documentFile.fileId,
        path:   nextPath,
        ...(nextCollectionId !== undefined ? { collectionId: nextCollectionId } : {}),
        ...(nextNonce !== undefined ? { reloadNonce: nextNonce } : {}),
      };
      if (nextPath) target.title = nextPath.split('/').at(-1) || 'Paper';
      target.lastAccessedAt = Date.now();
    });
  }
} catch {
  // Non-Electron context (tests) — skip.
}

// Tabs saved before the old Agents and Usage screens were removed now
// open their Studio replacements: Live Agents and Token Usage.
function migrateLegacyMode<T extends { mode?: string; title?: string; studioSection?: StudioSection }>(tab: T): T {
  if (tab?.mode === 'agents') return { ...tab, mode: 'marketplace', title: 'Abilities', studioSection: 'live' } as T;
  if (tab?.mode === 'usage') return { ...tab, mode: 'marketplace', title: 'Abilities', studioSection: 'usage' } as T;

  return tab;
}

// ── Closed-tab history ──

function loadClosedTabs(): ClosedTab[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(migrateLegacyMode);
  } catch {
    return [];
  }
}

function persistClosedTabs(list: ClosedTab[]): void {
  if (!shouldPersistTabList(window.location.search)) return;
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
  } catch { /* best-effort */ }
}

const closedTabs = reactive<ClosedTab[]>(isTabHost ? [] : loadClosedTabs());

watch(closedTabs, (current) => {
  persistClosedTabs([...current]);
}, { deep: true });

// ── Tab order persistence ──

function loadTabOrder(): string[] {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistTabOrder(order: string[]): void {
  if (!shouldPersistTabList(window.location.search)) return;
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(order));
  } catch { /* best-effort */ }
}

const tabOrder = ref<string[]>(isTabHost ? [] : loadTabOrder());

watch(tabOrder, (current) => {
  persistTabOrder([...current]);
}, { deep: true });

// ── Pinned tabs ──

function loadPinnedTabs(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);

    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function persistPinnedTabs(ids: string[]): void {
  if (!shouldPersistTabList(window.location.search)) return;
  try {
    localStorage.setItem(PINNED_KEY, JSON.stringify(ids));
  } catch { /* best-effort */ }
}

export function orderPinnedFirst(ids: string[], pinnedIds: readonly string[]): string[] {
  const pinned = new Set(pinnedIds);

  return [
    ...ids.filter(id => pinned.has(id)),
    ...ids.filter(id => !pinned.has(id)),
  ];
}

const pinnedTabIds = ref<string[]>(isTabHost ? [] : loadPinnedTabs());

watch(pinnedTabIds, (current) => {
  persistPinnedTabs([...current]);
}, { deep: true });

// ── Active tab persistence ──
// Persisted separately so AgentRouter can navigate to the last-active tab on
// restart instead of always landing on tabs[0].

export function getPersistedActiveTabId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_TAB_KEY);
  } catch {
    return null;
  }
}

export function persistActiveTabId(id: string | null): void {
  if (!shouldPersistTabList(window.location.search)) return;
  try {
    if (id) {
      localStorage.setItem(ACTIVE_TAB_KEY, id);
    } else {
      localStorage.removeItem(ACTIVE_TAB_KEY);
    }
  } catch { /* best-effort */ }
}

// ── Preview tab (bookmark browsing) ──
// At most one tab is a "preview": the tab the bookmarks pane opened. Clicking
// further bookmarks re-navigates that same tab instead of piling up new ones.
// The first real interaction with the tab (click/keypress in the page, address
// bar, back/forward, double-click on the tab) promotes it to a normal tab.
// Deliberately not persisted — after a restart every tab is a normal tab.
const previewTabId = ref<string | null>(null);

function generateId(): string {
  return `tab_${ Date.now().toString(36) }_${ Math.random().toString(36).slice(2, 8) }`;
}

// ── Conversation history IPC helpers ──

function recordTabToHistory(tab: BrowserTab): void {
  try {
    const historyType = tab.mode === 'chat' ? 'chat' : 'browser';

    // Skip welcome/blank tabs that aren't chat
    if (tab.mode === 'welcome' || (tab.url === 'about:blank' && tab.mode !== 'chat')) return;

    // Include the durable controller thread id whenever this tab already has
    // one. The history row must be self-contained; relying only on a later
    // best-effort link event loses the transcript when startup or Postgres
    // races the renderer.
    const threadId = localStorage.getItem('chat:tab:' + tab.id) || undefined;
    ipcRenderer.send('conversation-history:record', {
      id:        tab.id,
      type:      historyType,
      title:     tab.title,
      url:       tab.url,
      favicon:   tab.favicon,
      tab_id:    tab.id,
      thread_id: threadId,
      status:    'active',
    });
  } catch {
    // IPC may not be available in non-Electron contexts
  }
}

function closeTabInHistory(tabId: string): void {
  try {
    ipcRenderer.send('conversation-history:close', tabId);
  } catch {
    // Best-effort
  }
}

export function useBrowserTabs() {
  const tabStripLayoutStorageKey = storageKey('tab-strip-layout');
  const tabStripLayoutRepository = new TabStripLayoutRepository(isTabHost ? new EmptyTabHostStorage() : localStorage, tabStripLayoutStorageKey);
  const tabGroupModel = new TabGroupModel(tabStripLayoutRepository);
  const orderTabIds = (ids: readonly string[], pins: readonly string[] = pinnedTabIds.value) =>
    tabGroupModel.orderTabIds(ids, pins);

  const MODE_TITLES: Record<BrowserTabMode, string> = {
    welcome:           'New Tab',
    browser:           'New Tab',
    chat:              'New Chat',
    calendar:          'Calendar',
    integrations:      'Integrations',
    document:          'Document',
    secretary:         'Secretary',
    conversations:     'Conversations',
    vault:             'Password Manager',
    account:           'My Account',
    history:           'History',
    routines:          'Routines',
    marketplace:       'Abilities',
    labs:              'Labs',
    'file-editor':     'Editor',
    terminal:          'Terminal',
    files:             'File Manager',
    paper:             'Paper',
    decide:            'Decide',
    preferences:       'Preferences',
    docker:            'Docker',
    'support-session': 'Support session',
    'capture-studio':  'Capture Studio',
  };

  function createTab(url = 'about:blank', opts?: { mode?: BrowserTabMode; title?: string; initialAgentId?: string; initialPrompt?: string; initialPromptMode?: WorkspaceChatPromptMode; agentChat?: BrowserTab['agentChat']; filesNavigation?: FilesNavigationPayload; documentFile?: BrowserTab['documentFile']; recipeAppSlug?: string; studioSection?: StudioSection; section?: string; supportSession?: BrowserTab['supportSession']; agentOpener?: BrowserTab['agentOpener'] }): BrowserTab {
    const mode: BrowserTabMode = opts?.mode ?? (url === 'about:blank' ? 'welcome' : 'browser');
    const tab: BrowserTab = {
      id:             generateId(),
      url,
      title:          opts?.title || MODE_TITLES[mode] || 'New Tab',
      favicon:        '',
      loading:        false,
      mode,
      lastAccessedAt: Date.now(),
      ...(mode === 'chat' ? { openStartedAt: Date.now() } : {}),
      ...(opts?.initialAgentId ? { initialAgentId: opts.initialAgentId } : {}),
      ...(opts?.initialPrompt ? { initialPrompt: opts.initialPrompt } : {}),
      ...(opts?.initialPromptMode ? { initialPromptMode: opts.initialPromptMode } : {}),
      ...(opts?.agentChat ? { agentChat: opts.agentChat } : {}),
      ...(opts?.filesNavigation ? { filesNavigation: opts.filesNavigation } : {}),
      ...(opts?.documentFile ? { documentFile: opts.documentFile } : {}),
      ...(opts?.recipeAppSlug ? { recipeAppSlug: opts.recipeAppSlug } : {}),
      ...(opts?.studioSection ? { studioSection: opts.studioSection } : {}),
      ...(opts?.section ? { section: opts.section } : {}),
      ...(opts?.supportSession ? { supportSession: opts.supportSession } : {}),
      ...(opts?.agentOpener?.callerId ? { agentOpener: { callerId: opts.agentOpener.callerId } } : {}),
    };

    tabs.push(tab);

    // Record to conversation history
    recordTabToHistory(tab);

    return tab;
  }

  /**
   * Ensure at least one chat tab exists.
   * Returns the existing or newly created tab.
   */
  /**
   * Show `url` in the preview tab, creating it if there isn't a live one.
   * Returns the tab so the caller can route to it.
   */
  function openInPreviewTab(url: string, title?: string): BrowserTab {
    const existing = previewTabId.value ? tabs.find(t => t.id === previewTabId.value) : undefined;

    if (existing) {
      // Store the URL too: if the tab's BrowserTab hasn't mounted yet (two
      // quick clicks), it reads tab.url on mount instead of the event below.
      updateTab(existing.id, title ? { url, title } : { url });
      try {
        window.dispatchEvent(new CustomEvent('sulla:tab-navigate', { detail: { tabId: existing.id, url } }));
      } catch { /* non-browser context */ }

      return existing;
    }

    const tab = createTab(url, { mode: 'browser' });
    if (title) updateTab(tab.id, { title });
    previewTabId.value = tab.id;

    return tab;
  }

  /** Make `id` a normal tab if it is currently the preview tab. */
  function promoteTab(id: string): void {
    if (previewTabId.value === id) previewTabId.value = null;
  }

  function ensureOneTab(): BrowserTab | undefined {
    if (!shouldEnsureOneTab()) return undefined;
    if (tabs.length > 0) {
      return tabs[0];
    }

    if (adoptPending) {
      if (!adoptFallback) adoptFallback = setTimeout(() => {
        adoptFallback = null;
        adoptPending = false;
        if (tabs.length === 0) createTab('about:blank', { mode: 'chat' });
      }, 5000);
      return undefined;
    }

    return createTab('about:blank', { mode: 'chat' });
  }

  function removeTab(id: string): void {
    const idx = tabs.findIndex(t => t.id === id);

    if (idx !== -1) {
      // Record closure in conversation history
      closeTabInHistory(id);
      const removed = tabs[idx];
      tabGroupModel.moveTabToGroup(`browser-${ id }`);
      if (removed.mode === 'chat') window.dispatchEvent(new CustomEvent('sulla:chat-tab-closed', { detail: { tabId: id } }));
      if (previewTabId.value === id) previewTabId.value = null;

      // Save to closed-tab history (skip blank/welcome tabs)
      if (removed.url !== 'about:blank' || removed.mode === 'chat') {
        closedTabs.unshift({
          id:       removed.id,
          url:      removed.url,
          title:    removed.title,
          favicon:  removed.favicon,
          mode:     removed.mode,
          ...(removed.initialAgentId ? { initialAgentId: removed.initialAgentId } : {}),
          closedAt: Date.now(),
        });
        // Trim to max
        if (closedTabs.length > MAX_HISTORY) {
          closedTabs.splice(MAX_HISTORY);
        }
      }

      tabs.splice(idx, 1);
    }

    // Always keep at least one tab open
    if (tabs.length === 0) {
      ipcRenderer.send('agent-window:close-self');
    }
  }

  function closeTab(id: string): Promise<boolean> {
    if (!tabs.some(tab => tab.id === id)) return Promise.resolve(false);
    return tabCloseGuards.requestClose(id, () => removeTab(id));
  }

  /** Remove a tab for an in-window transfer without closing its conversation. */
  function releaseTab(id: string): BrowserTab | null {
    const index = tabs.findIndex(tab => tab.id === id);
    if (index < 0) return null;
    const [tab] = tabs.splice(index, 1);
    tabGroupModel.moveTabToGroup(`browser-${ id }`);
    if (previewTabId.value === id) previewTabId.value = null;
    const headerId = `browser-${ id }`;
    tabOrder.value = tabOrder.value.filter(existing => existing !== headerId);
    pinnedTabIds.value = pinnedTabIds.value.filter(existing => existing !== headerId);
    flushPersistTabs();
    return tab;
  }

  /** Adopt a transferred tab with its stable id and persisted chat storage identity. */
  function adoptTab(descriptor: BrowserTab, index = tabs.length, transient?: Record<string, unknown>): BrowserTab {
    const duplicate = tabs.find(tab => tab.id === descriptor.id);
    if (duplicate) return duplicate;
    const editorState = transient?.fileEditor as BrowserTab['transferState'] | undefined;
    const adopted = { ...descriptor, ...(editorState ? { transferState: editorState } : {}), loading: false };
    adoptPending = false;
    if (adoptFallback) { clearTimeout(adoptFallback); adoptFallback = null; }
    tabs.splice(Math.max(0, Math.min(index, tabs.length)), 0, adopted);
    const headerId = `browser-${ adopted.id }`;
    if (transient?.pinned === true && !pinnedTabIds.value.includes(headerId)) pinnedTabIds.value = [...pinnedTabIds.value, headerId];
    const orderedIds = orderPinnedFirst([...tabOrder.value], pinnedTabIds.value);
    const pinnedCount = orderedIds.filter(existing => pinnedTabIds.value.includes(existing)).length;
    const insertionIndex = transient?.pinned === true ? Math.min(index, pinnedCount) : Math.max(index, pinnedCount);
    orderedIds.splice(Math.max(0, Math.min(insertionIndex, orderedIds.length)), 0, headerId);
    tabOrder.value = orderTabIds(orderedIds);
    flushPersistTabs();
    return adopted;
  }

  function restoreClosedTab(index: number): BrowserTab | null {
    if (index < 0 || index >= closedTabs.length) return null;

    const entry = closedTabs[index];
    closedTabs.splice(index, 1);

    // Re-create the tab with its original ID so localStorage-keyed
    // thread state (messages, threadId) is automatically restored.
    const tab: BrowserTab = {
      id:      entry.id,
      url:     entry.url,
      title:   entry.title,
      favicon: entry.favicon,
      loading: false,
      mode:    entry.mode,
      ...(entry.initialAgentId ? { initialAgentId: entry.initialAgentId } : {}),
    };

    tabs.push(tab);

    return tab;
  }

  function clearClosedTabs() {
    closedTabs.splice(0, closedTabs.length);
  }

  function updateTab(id: string, updates: Partial<Omit<BrowserTab, 'id'>>) {
    const tab = tabs.find(t => t.id === id);

    if (tab) {
      // Apply only the fields that actually change. Navigation state updates
      // repeat the same url/title several times per page load; each no-op
      // write used to re-persist the tab list and re-record history (an IPC
      // + DB upsert) for nothing.
      const changed = (Object.keys(updates) as (keyof typeof updates)[])
        .filter(key => (tab as any)[key] !== updates[key]);
      if (changed.length === 0) return;

      // Track whether this update turns a user tab into an agent tab, so we
      // only run the cap check when it's meaningful.
      const becameAgentTab = !tab.assetId && !!updates.assetId;

      for (const key of changed) (tab as any)[key] = updates[key];
      tab.lastAccessedAt = Date.now();

      // Re-record when URL or title changes (navigation event)
      if (changed.includes('url') || changed.includes('title')) {
        recordTabToHistory(tab);
      }

      if (becameAgentTab) enforceAgentTabCap();
    }
  }

  function getTab(id: string): BrowserTab | undefined {
    return tabs.find(t => t.id === id);
  }

  function isTabPinned(id: string): boolean {
    return pinnedTabIds.value.includes(id);
  }

  function setTabPinned(id: string, pinned: boolean): void {
    const nextPinned = pinnedTabIds.value.filter(tabId => tabId !== id);

    if (pinned) nextPinned.push(id);

    if (pinned) tabGroupModel.moveTabToGroup(id);

    const ids = tabOrder.value.filter(tabId => tabId !== id);
    const pinnedSet = new Set(nextPinned);
    const boundary = ids.filter(tabId => pinnedSet.has(tabId)).length;

    ids.splice(boundary, 0, id);
    pinnedTabIds.value = nextPinned;
    tabOrder.value = orderTabIds(ids, nextPinned);
  }

  function prunePinnedTabs(validIds: readonly string[]): void {
    const valid = new Set(validIds);
    const next = pinnedTabIds.value.filter(id => valid.has(id));

    if (next.length !== pinnedTabIds.value.length) pinnedTabIds.value = next;
  }

  function reorderTabs(fromIndex: number, toIndex: number): void {
    tabOrder.value = tabGroupModel.reorderTabIds(
      tabOrder.value,
      fromIndex,
      toIndex,
      pinnedTabIds.value,
    );
  }

  /**
   * Re-open a conversation from history by its original tab ID.
   * If a tab with that ID is already open, returns it. Otherwise creates a new
   * chat tab with the SAME id so LocalStoragePersister finds its thread state.
   */
  function restoreHistoryTab(tabId: string, title: string, favicon = ''): BrowserTab {
    const existing = tabs.find(t => t.id === tabId);
    if (existing) return existing;

    const tab: BrowserTab = {
      id:      tabId,
      url:     'about:blank',
      title:   title || 'Chat',
      favicon,
      loading: false,
      mode:    'chat',
    };
    tabs.push(tab);
    recordTabToHistory(tab);
    return tab;
  }

  return {
    tabs:                     readonly(tabs),
    closedTabs:               readonly(closedTabs),
    previewTabId:             readonly(previewTabId),
    pinnedTabIds:             readonly(pinnedTabIds),
    tabOrder,
    createTab,
    openInPreviewTab,
    promoteTab,
    closeTab,
    releaseTab,
    adoptTab,
    updateTab,
    getTab,
    isTabPinned,
    setTabPinned,
    prunePinnedTabs,
    ensureOneTab,
    restoreClosedTab,
    restoreHistoryTab,
    clearClosedTabs,
    reorderTabs,
    tabGroupModel,
    tabStripLayoutRepository,
    tabStripLayoutStorageKey,
  };
}

/** The shell owns the tab list, including tabs opened from an isolated renderer. */
export async function openWorkspaceTab(request: WorkspaceTabRequest): Promise<void> {
  const validated = WorkspaceTabRequestValidator.validate(request);
  if (!shouldPersistTabList(window.location.search)) {
    await ipcRenderer.invoke('internal-tab-view:open-workspace-tab', validated);
    return;
  }
  const store = useBrowserTabs();
  const launcher = WorkspaceTabLauncher.shared(() => ({
    getTabs:         () => tabs,
    createTab:       (url, opts) => store.createTab(url, opts),
    updateTab:       (id, updates) => store.updateTab(id, updates),
    openDocumentTab: (doc, focus) => openDocumentTab(doc, focus),
    focusTab:        (tabId) => {
      try {
        window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId } }));
      } catch { /* non-browser context */ }
    },
    getArtifactById: artifactId => ipcRenderer.invoke('chat-artifacts:get-by-id', { artifactId }),
  }));
  await launcher.open(validated);
}

/** Open one durable Paper tab per Files identity and focus it. */
export function openDocumentTab(documentFile: WorkspaceDocumentFile, focus = true, agentOpener?: BrowserTab['agentOpener']): BrowserTab {
  const { createTab } = useBrowserTabs();
  const plainInput = internalTabIpcSerializer.serializeDocumentFile(documentFile);
  const existing = tabs.find(tab => tab.mode === 'paper' && tab.documentFile?.fileId === plainInput.fileId);
  const tab = existing ?? createTab('about:blank', {
    mode:         'paper',
    title:        plainInput.path.split('/').at(-1) || 'Paper',
    documentFile: plainInput,
    // Only a tab created here is the agent's; a reused human tab keeps its owner.
    ...(agentOpener?.callerId ? { agentOpener } : {}),
  });

  if (existing) {
    const existingPlain = existing.documentFile
      ? internalTabIpcSerializer.serializeDocumentFile(existing.documentFile)
      : undefined;
    const isReloadRequest = plainInput.reloadNonce !== undefined;
    const docChanged = existingPlain?.path !== plainInput.path
      || (plainInput.collectionId !== undefined && existingPlain?.collectionId !== plainInput.collectionId)
      || isReloadRequest;
    if (docChanged) {
      const nextNonce = isReloadRequest
        ? Math.max(plainInput.reloadNonce!, (existingPlain?.reloadNonce ?? 0) + 1)
        : existingPlain?.reloadNonce;
      const nextDoc = internalTabIpcSerializer.serializeDocumentFile({
        ...(existingPlain ?? {}),
        ...plainInput,
        ...(nextNonce !== undefined ? { reloadNonce: nextNonce } : {}),
      });
      existing.documentFile = nextDoc;
      existing.title = nextDoc.path.split('/').at(-1) || 'Paper';
      existing.lastAccessedAt = Date.now();
      if (isReloadRequest) {
        try {
          void Promise.resolve(ipcRenderer.invoke('internal-tab-view:reload-document', existing.id, nextDoc)).catch(() => undefined);
        } catch { /* non-Electron context */ }
      }
    }
  }
  if (focus) {
    try {
      window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: tab.id } }));
    } catch { /* non-browser context */ }
  }

  return tab;
}

/**
 * Close a browser tab by its assetId (the bridge/tool identifier).
 * Standalone function (not inside the composable) so it can be called
 * from non-Vue code like HostBridgeIpcRenderer.
 *
 * Returns true if a tab was found and closed.
 */
export function closeTabByAssetId(assetId: string): Promise<boolean> {
  const tab = tabs.find(t => t.assetId === assetId);
  if (!tab) return Promise.resolve(false);

  return tabCloseGuards.requestClose(tab.id, () => {
    const idx = tabs.findIndex(t => t.id === tab.id);
    if (idx === -1) return;

  // Record closure in conversation history
  closeTabInHistory(tab.id);

  // Save to closed-tab history
  if (tab.url !== 'about:blank' || tab.mode === 'chat') {
    closedTabs.unshift({
      id:       tab.id,
      url:      tab.url,
      title:    tab.title,
      favicon:  tab.favicon,
      mode:     tab.mode,
      ...(tab.initialAgentId ? { initialAgentId: tab.initialAgentId } : {}),
      closedAt: Date.now(),
    });
    if (closedTabs.length > MAX_HISTORY) {
      closedTabs.splice(MAX_HISTORY);
    }
  }

  tabs.splice(idx, 1);

  // Always keep at least one tab — create a new chat tab and
  // dispatch a custom event so AgentHeader can navigate the router
  if (tabs.length === 0) {
    const newTab = {
      id:      `tab_${ Date.now().toString(36) }_${ Math.random().toString(36).slice(2, 8) }`,
      url:     'about:blank',
      title:   'New Chat',
      favicon: '',
      loading: false,
      mode:    'chat' as BrowserTabMode,
    };
    tabs.push(newTab);

    // Notify the UI to navigate to the new tab
    try {
      window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: newTab.id } }));
    } catch { /* non-browser context */ }
  }

  });
}

export function applyTransferAdoption(adopt: (descriptor: BrowserTab) => unknown, descriptor: BrowserTab, acknowledge: () => void): void {
  if (!descriptor.id) return;
  closingAfterTransfer = false;
  adopt(descriptor);
  acknowledge();
}

export interface TabDropTarget {
  id:    string;
  left:  number;
  width: number;
}

/** Return the insertion position in the destination's visual tab order. */
export function tabDropIndexInVisualOrder(localX: number, visualOrder: readonly string[], targets: readonly TabDropTarget[]): number {
  for (const target of targets) {
    if (localX < target.left + target.width / 2) {
      const index = visualOrder.indexOf(target.id);
      if (index >= 0) return index;
    }
  }
  return visualOrder.length;
}

/** Insertion index for a screen coordinate, resolved against the displayed grouped order. */
export function transferDropIndex(screenX: number | undefined, visualOrder: readonly string[]): number {
  const tabEls = Array.from(document.querySelectorAll<HTMLElement>('.tab-item')).filter(el => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  });
  if (tabEls.length === 0) return visualOrder.length;
  const localX = (screenX ?? window.screenX) - window.screenX;
  const targets = tabEls.flatMap(el => {
    const rect = el.getBoundingClientRect();
    const headerId = el.dataset.tabId || `browser-${ el.getAttribute('href')?.match(/\/Browser\/([^/?#]+)/)?.[1] || '' }`;
    return headerId && visualOrder.includes(headerId) ? [{ id: headerId, left: rect.left, width: rect.width }] : [];
  });
  return tabDropIndexInVisualOrder(localX, visualOrder, targets);
}

/** Adopt a dropped tab at its drop position. Works before the UI is mounted (no DOM tabs means append). */
export function adoptTransferredTab(
  store: Pick<ReturnType<typeof useBrowserTabs>, 'tabs' | 'tabOrder' | 'adoptTab'>,
  descriptor: BrowserTab,
  transient: Record<string, unknown> | undefined,
  screenX: number | undefined,
): BrowserTab {
  return store.adoptTab(descriptor, transferDropIndex(screenX, store.tabOrder.value), transient);
}

/**
 * Release a tab leaving this window. If it is the active tab, first navigate to a neighbour,
 * then release, then wait for Vue to flush so ChatPage unmounts and saves chat state before the
 * target adopts the tab. The ack is sent only after that flush.
 */
export async function releaseTransferredTab(
  store: Pick<ReturnType<typeof useBrowserTabs>, 'tabs' | 'releaseTab'>,
  transferId: string,
  tabId: string,
  acknowledge: (transferId: string, tabId: string) => void,
): Promise<void> {
  const index = store.tabs.findIndex(tab => tab.id === tabId);
  if (index < 0) return;
  window.dispatchEvent(new CustomEvent('sulla:browser-tab-transfer-release', { detail: { tabId } }));
  if (getPersistedActiveTabId() === tabId) {
    const neighbour = store.tabs[index + 1] ?? store.tabs[index - 1];
    if (neighbour) window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: neighbour.id } }));
  }
  if (!store.releaseTab(tabId)) return;
  closingAfterTransfer = store.tabs.length === 0;
  await nextTick();
  acknowledge(transferId, tabId);
}

// Transfer IPC is registered as the store module evaluates, before AgentRouter mounts.
// This lets a freshly-created window acknowledge adoption while its UI is still booting.
const transferTabs = useBrowserTabs();
ipcRenderer.on('tabs:release', (_event: unknown, transferId: string, tabId: string) => {
  void releaseTransferredTab(transferTabs, transferId, tabId, (id, released) => ipcRenderer.send('tabs:transfer-released', id, released));
});
ipcRenderer.on('tabs:adopt', (_event: unknown, transferId: string, descriptor: BrowserTab, transient?: Record<string, unknown>, screenX?: number) => {
  const tabId = String(descriptor.id || '');
  pendingTransferredTabIds.add(tabId);
  applyTransferAdoption(value => adoptTransferredTab(transferTabs, value, transient, screenX), descriptor, () => ipcRenderer.send('tabs:transfer-adopted', transferId, tabId));
});
ipcRenderer.on('tabs:activate', (_event: unknown, _transferId: string, tabId: string) => {
  pendingTransferredTabIds.delete(tabId);
  window.dispatchEvent(new CustomEvent('sulla:browser-tab-transfer-activated', { detail: { tabId } }));
  if (transferTabs.tabs.some(tab => tab.id === tabId)) {
    persistActiveTabId(tabId);
    window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId } }));
  }
});
ipcRenderer.on('tabs:release-finalize', () => {
  if (shouldCloseAfterTransfer(transferTabs.tabs.length)) ipcRenderer.send('agent-window:close-self');
});
ipcRenderer.send('tabs:transfer-ready');
