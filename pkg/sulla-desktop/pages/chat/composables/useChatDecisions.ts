// SPDX-License-Identifier: GPL-2.0-or-later
import { computed, inject, onBeforeUnmount, onMounted, provide, reactive, ref, watch, type Ref, type InjectionKey } from 'vue';

import { DecisionAttention } from '@pkg/shared/decisionAttention';
import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import type { ToolQuestionAnswerItem, ToolQuestionItem } from '../models/Message';

export interface DecisionDraft { picks: string[][]; other: string[]; customSelected: boolean[]; }
interface DraftSource {
  id: string;
  questions?: readonly ToolQuestionItem[];
  answers?: readonly ToolQuestionAnswerItem[];
}
export interface ChatDecisionStore {
  decisions:   Ref<DecisionRecord[]>;
  openCount:   Ref<number>;
  error:       Ref<string>;
  loading:     Ref<boolean>;
  hasMore:     Ref<boolean>;
  now:         Ref<number>;
  open:        Ref<boolean>;
  openVersion: Ref<number>;
  selectedId:  Ref<string | undefined>;
  inlineRecord(id: string, kind: DecisionRecord['kind']): DecisionRecord | undefined;
  checkingInline(id: string): boolean;
  inlineReadFailed: Readonly<Ref<boolean>>;
  refreshInline(): Promise<void>;
  busy(id: string): boolean;
  actionError(id: string): string | undefined;
  refresh(): Promise<void>;
  loadMore(): Promise<void>;
  show(id?: string): void;
  draft(record: DraftSource): DecisionDraft;
  /** `note` is the human's optional reason (e.g. a publish decline), passed to DecisionService unchanged. */
  resolve(record: DecisionRecord, action: Exclude<DecisionResponse['action'], 'passed'>, answers?: DecisionResponse['answers'], note?: string): Promise<void>;
  dismiss(record: DecisionRecord): Promise<void>;
}
const KEY: InjectionKey<ChatDecisionStore> = Symbol('ChatDecisionStore');
const DESCENDANT_TRANSCRIPT_HISTORY_LIMIT = 1_000;

/** One scoped subscription and shared drafts per chat; changing a dock tab cannot lose an answer. */
function createStore(threadId: Ref<string | undefined>, transcriptIds?: Ref<string[]>, includeDescendantHistory?: Ref<boolean>): ChatDecisionStore {
  const descendantHistoryScope = includeDescendantHistory ?? ref(false);
  const decisions = ref<DecisionRecord[]>([]); const error = ref(''); const loading = ref(false); const hasMore = ref(false); const now = ref(Date.now());
  const open = ref(false); const openVersion = ref(0); const selectedId = ref<string>(); const drafts = reactive(new Map<string, DecisionDraft>());
  let cursor: { at: number; id: string } | undefined; let generation = 0; let requestVersion = 0; let eventVersion = 0; const changedAt = new Map<string, number>(); let refreshTimer: ReturnType<typeof setTimeout> | undefined; let refreshRequested = false;
  let descendantHistoryGeneration = -1; let descendantHistoryLoadingGeneration = -1;
  function put(record: DecisionRecord, readAt?: number): void {
    if (readAt !== undefined && (changedAt.get(record.id) ?? 0) > readAt) return;
    if (readAt === undefined) changedAt.set(record.id, ++eventVersion);
    const previous = decisions.value.find(item => item.id === record.id) ?? history.get(record.id);
    applyDeliveryDraft(record, previous);
    decisions.value = [...decisions.value.filter(item => item.id !== record.id), record]
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }
  function applyDeliveryDraft(record: DecisionRecord, previous?: DecisionRecord): void {
    const draft = drafts.get(record.id);
    if (!draft) return;
    const interruptedNow = record.answerDelivery === 'interrupted' && previous?.answerDelivery !== 'interrupted';
    const settledWithAnswers = (record.status === 'answered' || record.attention === 'answered') && !!record.answers?.length &&
      JSON.stringify(record.answers) !== JSON.stringify(previous?.answers ?? []);
    if (interruptedNow || settledWithAnswers) {
      // Sync the inline card draft when an interrupted delivery reopens or a durable answer arrives
      // from another surface (plain chat reply, Decide, or an ancestor agent).
      const saved = makeDraft(record);
      draft.picks.splice(0, draft.picks.length, ...saved.picks);
      draft.other.splice(0, draft.other.length, ...saved.other);
      draft.customSelected.splice(0, draft.customSelected.length, ...saved.customSelected);
    }
  }
  const history = reactive(new Map<string, DecisionRecord>());
  const checked = reactive(new Set<string>());
  const checking = new Map<string, symbol>();
  const unverified = reactive(new Set<string>());
  const firstPageLoaded = ref(false);
  const inlineReadFailed = ref(false);
  const inFlight = reactive(new Map<string, symbol>());
  const actionErrors = reactive(new Map<string, string>());
  const presented = computed(() => DecisionAttention.present(decisions.value));
  const inlineRecords = computed(() => {
    const records = new Map(history);
    for (const record of decisions.value) records.set(record.id, record);
    return new Map(DecisionAttention.present([...records.values()]).map(record => [record.id, record]));
  });
  async function readTranscript(revalidate = false, page: ReadonlySet<string> = new Set()): Promise<void> {
    const owner = threadId.value;
    if (!owner || !transcriptIds || !firstPageLoaded.value) return;
    const version = generation;
    const known = inlineRecords.value;
    const ids = [...new Set(transcriptIds.value)].filter(id => {
      const record = known.get(id);
      return !page.has(id) && (!record || ChatDecisions.visibleIn(record, owner)) &&
        (revalidate || (!checked.has(id) && !checking.has(id) && !record));
    });
    if (!ids.length) return;
    const token = Symbol();
    for (const id of ids) {
      checking.set(id, token);
      if (revalidate) unverified.add(id);
    }
    inlineReadFailed.value = false;
    try {
      for (let offset = 0; offset < ids.length; offset += 500) {
        if (version !== generation || owner !== threadId.value) return;
        const batch = ids.slice(offset, offset + 500).filter(id => checking.get(id) === token);
        if (!batch.length) continue;
        const events = eventVersion;
        const records = await ipcRenderer.invoke('decisions:transcript', owner, batch);
        if (version !== generation || owner !== threadId.value) return;
        const byId = new Map(records.map(record => [record.id, record]));
        for (const id of batch) {
          if (checking.get(id) !== token || (changedAt.get(id) ?? 0) > events) continue;
          const record = byId.get(id);
          const previous = inlineRecords.value.get(id);
          if (record) {
            if (decisions.value.some(item => item.id === id)) put(record);
            else {
              applyDeliveryDraft(record, previous);
              history.set(id, record);
            }
          } else if (previous) {
            // A formerly durable card must not fall back to the legacy action route.
            unverified.add(id);
            inlineReadFailed.value = true;
            continue;
          }
          checked.add(id);
          unverified.delete(id);
        }
      }
    } catch {
      if (version === generation && owner === threadId.value) inlineReadFailed.value = true;
    } finally {
      if (version === generation) for (const id of ids) if (checking.get(id) === token) checking.delete(id);
    }
  }
  function makeDraft(record: DraftSource): DecisionDraft {
    const draft: DecisionDraft = { picks: [], other: [], customSelected: [] };
    for (const question of record.questions ?? []) {
      const selected = record.answers?.find(answer => answer.question === question.question)?.selected ?? [];
      const picks = selected.filter(value => question.options.some(option => option.label === value));
      const other = selected.filter(value => !picks.includes(value)).join(', ');
      draft.picks.push(picks);
      draft.other.push(other);
      draft.customSelected.push(!!other.trim() && (!!question.multiSelect || picks.length === 0));
    }
    return draft;
  }
  function scheduleRequestedRefresh(): void {
    if (!refreshRequested || loading.value) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!refreshRequested || loading.value) return;
      refreshRequested = false;
      void read(false);
    }, 150);
  }
  function requestRefresh(): void {
    refreshRequested = true;
    scheduleRequestedRefresh();
  }
  async function readDescendantHistory(owner: string, version: number): Promise<void> {
    if (!descendantHistoryScope.value || descendantHistoryGeneration === version || descendantHistoryLoadingGeneration === version) return;
    descendantHistoryLoadingGeneration = version;
    const events = eventVersion;
    try {
      const records = await ipcRenderer.invoke('decisions:transcript-history', owner) as DecisionRecord[];
      if (version !== generation || owner !== threadId.value) return;
      if (!Array.isArray(records)) throw new Error('Transcript history could not be loaded.');
      for (const record of records) put(record, events);
      if (records.length >= DESCENDANT_TRANSCRIPT_HISTORY_LIMIT) {
        // Keep the independent inbox page cursor: moving it to the oldest
        // descendant can skip older decisions owned by the root conversation.
        hasMore.value = true;
      }
      descendantHistoryGeneration = version;
    } catch {
      // A later focus/refresh retries this bounded, lineage-scoped history read.
    } finally {
      if (descendantHistoryLoadingGeneration === version) descendantHistoryLoadingGeneration = -1;
    }
  }
  async function run(record: DecisionRecord, action: DecisionResponse['action'] | 'dismiss', operation: () => Promise<void>): Promise<void> {
    const token = Symbol();
    const version = generation;
    const owner = threadId.value;
    try {
      if (inFlight.has(record.id)) throw new Error('This request is already being saved.');
      if (unverified.has(record.id)) throw new Error('This request has not been verified. Refresh before trying again.');
      // Judge a For You card as displayed; only transcript-only cards use merged history.
      const current = presented.value.find(item => item.id === record.id) ?? inlineRecords.value.get(record.id) ?? record;
      const answerable = action === 'answered'
        ? DecisionAttention.acceptsHumanAnswer(current, now.value)
        : action === 'dismiss'
          ? DecisionAttention.canDismiss(current, now.value)
          : DecisionAttention.humanActionable(current, now.value);
      if (!answerable) throw new Error('This request is no longer available for this action.');
      inFlight.set(record.id, token);
      actionErrors.delete(record.id);
      await operation();
      // A competing submit may have reported the save in progress.
      if (version === generation && owner === threadId.value) actionErrors.delete(record.id);
    } catch (error) {
      if (version === generation && owner === threadId.value) actionErrors.set(record.id, error instanceof Error && error.message.trim() ? error.message : 'Request could not be saved.');
      throw error;
    } finally {
      if (inFlight.get(record.id) === token) inFlight.delete(record.id);
    }
  }
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  async function read(more: boolean, attempt = 0, revalidate = false): Promise<void> {
    clearTimeout(reconnectTimer);
    const owner = threadId.value; if (!owner || (more && loading.value)) return;
    if (!more) { refreshRequested = false; clearTimeout(refreshTimer); refreshTimer = undefined; }
    const version = generation; const request = ++requestVersion; const events = eventVersion; loading.value = true; error.value = '';
    try {
      const records = await ipcRenderer.invoke('decisions:conversation', owner, more ? cursor : undefined) as DecisionRecord[];
      if (version !== generation || request !== requestVersion || owner !== threadId.value) return;
      if (!Array.isArray(records)) throw new Error('Requests could not be loaded.');
      for (const record of records) {
        put(record, events);
        unverified.delete(record.id);
        checking.delete(record.id);
      }
      if (!more) {
        // The first page is authoritative for active decisions; the backend
        // returns every open item but only the newest 100 settled records.
        // Drop cached open items omitted from that successful snapshot so a
        // stale answer cannot keep a tab marked Needs you after reload. Keep
        // events that arrived after this read began to avoid losing a new ask.
        const returned = new Set(records.map(record => record.id));
        decisions.value = decisions.value.filter(record => returned.has(record.id) ||
          !DecisionAttention.active(record, now.value) || (changedAt.get(record.id) ?? 0) > events);
        firstPageLoaded.value = true;
      }
      // Mirror the server's unpaginated `active` split; expiry-only liveness would move retained rows into the cursor.
      const past = records.filter(record => !DecisionAttention.retained(record, now.value)).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      hasMore.value = past.length >= 100;
      cursor = past.length ? { at: past[0].createdAt, id: past[0].id } : undefined;
      if (!more && revalidate) await readTranscript(true, new Set(records.map(record => record.id)));
    } catch (failure) {
      if (version !== generation || request !== requestVersion) return;
      const message = failure instanceof Error ? failure.message : 'Requests could not be loaded.';
      const transient = /connection (?:terminated|timeout)|connection timeout|ECONNRESET|ECONNREFUSED|database.*(?:unavailable|starting)/i.test(message);
      if (transient && attempt < 3) {
        error.value = 'Reconnecting to your questions. Saved answers are kept.';
        reconnectTimer = setTimeout(() => { if (version === generation && owner === threadId.value) read(more, attempt + 1, revalidate) }, 1000 * 2 ** attempt);
      } else {
        error.value = transient ? 'Questions are temporarily unavailable. Saved answers are kept. Please retry.' : message;
      }
    } finally {
      if (version === generation && request === requestVersion) {
        loading.value = false;
        scheduleRequestedRefresh();
        if (firstPageLoaded.value && owner && descendantHistoryScope.value) void readDescendantHistory(owner, version);
      }
    }
  }
  const refresh = () => {
    // Keep a history-only action disabled from the start of recovery, not just once its exact read starts.
    for (const id of transcriptIds?.value ?? []) if (checked.has(id)) unverified.add(id);
    return read(false, 0, true);
  };
  function onChanged(_event: unknown, record: DecisionRecord): void {
    if (decisions.value.some(item => item.id === record.id) || record.conversationId === threadId.value ||
        (descendantHistoryScope.value && record.relatedConversationIds?.includes(threadId.value ?? '') === true)) {
      put(record);
      checking.delete(record.id);
      unverified.delete(record.id);
    } else if (history.has(record.id)) {
      changedAt.set(record.id, ++eventVersion);
      applyDeliveryDraft(record, history.get(record.id));
      history.set(record.id, record);
      checking.delete(record.id);
      unverified.delete(record.id);
    }
    // A newly delegated thread may not be present in the currently loaded records.
    requestRefresh();
  }
  watch([threadId, descendantHistoryScope], () => {
    generation++; clearTimeout(reconnectTimer); clearTimeout(refreshTimer); refreshTimer = undefined; refreshRequested = false;
    decisions.value = []; cursor = undefined; hasMore.value = false; open.value = false; selectedId.value = undefined;
    history.clear(); checked.clear(); checking.clear(); unverified.clear(); changedAt.clear(); inFlight.clear(); actionErrors.clear();
    descendantHistoryGeneration = -1; descendantHistoryLoadingGeneration = -1;
    firstPageLoaded.value = false; inlineReadFailed.value = false;
    void read(false);
  }, { immediate: true });
  if (transcriptIds) watch([transcriptIds, firstPageLoaded], () => { void readTranscript(); }, { immediate: true });
  ipcRenderer.on('decisions:changed', onChanged);
  const onHostReload = () => { void refresh() };
  ipcRenderer.on('decisions:refresh', onHostReload);
  const clock = setInterval(() => { now.value = Date.now() }, 1000);
  const focus = () => { void refresh(); };
  onMounted(() => window.addEventListener('focus', focus));
  onBeforeUnmount(() => { generation++; refreshRequested = false; clearTimeout(reconnectTimer); clearInterval(clock); clearTimeout(refreshTimer); ipcRenderer.removeListener('decisions:changed', onChanged); ipcRenderer.removeListener('decisions:refresh', onHostReload); window.removeEventListener('focus', focus) });
  return {
    selectedId,
    inlineRecord(id, kind) {
      const record = inlineRecords.value.get(id);
      return record?.kind === kind && threadId.value && ChatDecisions.visibleIn(record, threadId.value) ? record : undefined;
    },
    checkingInline: id => unverified.has(id) || (!inlineRecords.value.has(id) && !checked.has(id)),
    inlineReadFailed: computed(() => inlineReadFailed.value || (!!error.value && (!firstPageLoaded.value || unverified.size > 0))),
    refreshInline: refresh,
    busy: id => inFlight.has(id) || unverified.has(id),
    actionError: id => actionErrors.get(id),
    decisions: presented,
    openCount: computed(() => presented.value.filter(record => DecisionAttention.humanActionable(record, now.value)).length),
    error,
    loading,
    hasMore,
    now,
    open,
    openVersion,
    refresh,
    loadMore:  () => read(true),
    show(id?: string) { selectedId.value = id; open.value = true; openVersion.value++ },
    draft(record) {
      if (!drafts.has(record.id)) drafts.set(record.id, makeDraft(record));
      return drafts.get(record.id)!;
    },
    resolve(record, action, answers, note) {
      return run(record, action, async() => {
        const owner = threadId.value; const version = generation; const started = eventVersion;
        const result = await ipcRenderer.invoke('decisions:resolve', { id: record.id, conversationId: record.conversationId, action, ...(answers ? { answers } : {}), ...(note ? { note } : {}) });
        if (!result?.settled || result.closed) throw new Error(result?.reason || 'Your answer was not recorded. Please retry.');
        if (owner !== threadId.value || version !== generation) return;
        // A delivery/settlement event can beat the response; don't overwrite newer durable state.
        if ((changedAt.get(record.id) ?? 0) <= started) put({ ...record, attention: 'answered', ...(answers ? { answers } : {}), ...(result.late ? { answerDelivery: 'queued' as const } : { status: action }) });
        await read(false);
      });
    },
    dismiss(record) {
      return run(record, 'dismiss', async() => {
        const owner = threadId.value; const version = generation; const started = eventVersion;
        const result = await ipcRenderer.invoke('decisions:dismiss', record.id, record.conversationId);
        if (!result?.settled) throw new Error('This request changed. Reopen it in this chat or in Decide before dismissing it.');
        if (owner !== threadId.value || version !== generation) return;
        if ((changedAt.get(record.id) ?? 0) <= started) put({ ...record, attention: 'dismissed' });
        await read(false);
      });
    },
  };
}
export class ChatDecisions {
  static visibleIn(record: DecisionRecord, conversationId: string): boolean {
    return record.conversationId === conversationId || record.relatedConversationIds?.includes(conversationId) === true;
  }

  static provide(threadId: Ref<string | undefined>, transcriptIds?: Ref<string[]>, includeDescendantHistory?: Ref<boolean>): ChatDecisionStore { const store = createStore(threadId, transcriptIds, includeDescendantHistory); provide(KEY, store); return store }
  static useChatDecisions(): ChatDecisionStore {
    const shared = inject(KEY, null); if (shared) return shared;
    const context = inject<{ backendThreadId: Ref<string | undefined> }>('chat:activity-context', { backendThreadId: ref(undefined) });
    return createStore(context.backendThreadId);
  }
}
