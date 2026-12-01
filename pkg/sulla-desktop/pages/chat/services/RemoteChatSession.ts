// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, ref, watch, type Ref } from 'vue';

import type { ChatController } from '../controller/ChatController';
import type { Message } from '../models/Message';
import type { RecordedField } from '../models/LiveThreadEdits';
import type { RemoteThreadBinding } from '../models/Thread';
import { asMessageId } from '../types/chat';
import { RemoteChatHistory } from './RemoteChatHistory';
import type { PendingThreadRestore } from './ThreadDbRestore';

type Frame = Record<string, unknown>;
type Scope = { accountId: string; workspaceId: string; deviceId?: string; historyOnly?: boolean };
export interface RemoteChatTransport {
  connect(bound?: boolean): Promise<Scope | null>;
  send(frame: Frame): Promise<boolean>;
  listen(receive: (frame: Frame) => void): () => void;
  history: ConstructorParameters<typeof RemoteChatHistory>[0];
}
export type RemoteModel = { providerId: string; modelId: string };
export type RemoteDevice = { id: string; name: string; models: RemoteModel[]; keyTag?: string; threads?: { id: string; updatedAt: number }[] };
type State = 'Connecting…' | 'Connected' | 'Connected · Catching up…' | 'Connected · History unavailable' | 'Offline' | 'Access unavailable';

export class RemoteChatSession {
  readonly devices = ref<RemoteDevice[]>([]);
  readonly offlineDevices = ref<RemoteDevice[]>([]);
  readonly pickerDevices = computed(() => [
    ...this.devices.value.map(device => ({ ...device, online: true })),
    ...this.offlineDevices.value.map(device => ({ ...device, online: false })),
  ]);
  readonly selected = ref<RemoteDevice>();
  readonly model = ref<RemoteModel>();
  readonly status = ref<State>('Offline');
  readonly note = ref('');
  readonly available = ref(false);
  /** Shared with the controller so the transcript's typing bubble and the composer read one running source. */
  readonly running: Ref<boolean>;
  readonly bound = computed(() => this.chat.thread.value.remote);
  readonly chosen = computed(() => this.devices.value.find(device => device.id === (this.bound.value?.deviceId ?? this.selected.value?.id)));
  readonly remote = computed(() => Boolean(this.bound.value || this.selected.value));
  readonly models = computed(() => this.chosen.value?.models ?? []);
  private scope?: Scope;
  private inventoryScope?: Scope;
  private inventory = '';
  private inventoryRows: RemoteDevice[] = [];
  private inventoryTimer?: ReturnType<typeof setTimeout>;
  private subscribed = '';
  private routeBinding?: RemoteThreadBinding;
  private subscription = '';
  private routing = false;
  private revision = 0;
  private liveRun = '';
  private sendTimer?: ReturnType<typeof setTimeout>;
  private subscribeTimer?: ReturnType<typeof setTimeout>;
  private buffer?: Map<string, Message>;
  private historyDirty = false;
  private history: RemoteChatHistory;
  private cleanup?: () => void;
  private disposed = false;
  /** The bind a send in flight made, and what was recorded for the binding before it. */
  private tentative?: { pendingId: string; prior: RecordedField<'remote'> };

  constructor(private readonly chat: ChatController, private readonly transport: RemoteChatTransport,
    private readonly acceptedDraft: (text: string) => void, private readonly active: () => boolean,
    private readonly restore: PendingThreadRestore | null = null) {
    this.history = new RemoteChatHistory((...args) => transport.history(...args));
    this.running = chat.remoteRunning;
  }

  mount(): void {
    this.disposed = false;
    const stopListening = this.transport.listen(frame => { void this.receive(frame) });
    const unwatch = watch(() => this.chat.thread.value.id, () => {
      this.unsubscribe();
      this.select(undefined);
      this.note.value = '';
      void this.refresh();
    });
    this.chat.remoteStop = () => this.stop();
    this.cleanup = () => {
      this.disposed = true;
      this.unsubscribe();
      clearTimeout(this.inventoryTimer);
      this.inventory = '';
      this.offline(true);
      this.chat.remoteStop = undefined;
      this.chat.remoteDraftSelected = false;
      this.chat.remoteDiscoveries.value = [];
      stopListening();
      unwatch();
    };
  }

  dispose(): void { this.cleanup?.(); this.cleanup = undefined }

  select(device: RemoteDevice | undefined): void {
    this.selected.value = device;
    this.chat.remoteDraftSelected = Boolean(device);
    this.model.value = undefined;
    this.note.value = '';
  }

  private async send(frame: Frame): Promise<boolean> {
    try { return await this.transport.send(frame) } catch { return false }
  }

  private command(type: string, binding: RemoteThreadBinding, extra: Frame = {}): Frame {
    return { type, conversationId: binding.threadId, targetDeviceId: binding.deviceId, ...extra };
  }

  async refresh(catchUp = false): Promise<void> {
    try {
      const scope = await this.transport.connect(Boolean(this.bound.value && !this.bound.value.pending));
      if (this.disposed || !scope) return;
      this.ready(scope);
      const binding = this.bound.value;
      if (catchUp && binding && this.subscribed === binding.threadId && !this.buffer && !binding.pending) {
        void this.catchUp(binding);
      }
    } catch { /* No Cloud dependency for local mode. */ }
  }

  private ready(scope: Scope): void {
    const previous = this.inventoryScope;
    if (previous && (previous.accountId !== scope.accountId || previous.workspaceId !== scope.workspaceId
        || previous.deviceId !== scope.deviceId || !!previous.historyOnly !== !!scope.historyOnly)) this.offline(true);
    this.inventoryScope = this.scope = scope;
    this.available.value = !scope.historyOnly;
    if (!scope.historyOnly && this.active() && !this.inventory) {
      this.inventory = crypto.randomUUID();
      const requestId = this.inventory;
      this.inventoryRows = [];
      const cached = this.pickerDevices.value.slice(0, 24).map(({ id, keyTag }) => ({ id, keyTag }));
      void this.send({ type: 'relay_inventory', requestId, cached });
      this.inventoryTimer = setTimeout(() => {
        if (this.inventory !== requestId) return;
        this.inventory = '';
        this.applyInventory();
      }, 8000);
    }
    const binding = this.bound.value;
    if (!binding || this.routing || this.subscribed) return;
    if (binding.accountId !== scope.accountId || binding.workspaceId !== scope.workspaceId) {
      this.status.value = 'Access unavailable';
      return;
    }
    if (binding.pending) { if (!scope.historyOnly) this.checkReceipt() }
    else this.subscribe(binding);
  }

  private applyInventory(offline: unknown = []): void {
    const current = new Set(this.inventoryRows.map(device => device.id));
    const previous = this.pickerDevices.value;
    this.offlineDevices.value = Array.isArray(offline) ? previous.filter(device => !current.has(device.id) && offline.includes(device.id))
      .map(({ id, name, keyTag }) => ({ id, name, keyTag, models: [] })) : [];
    this.devices.value = this.inventoryRows;
    this.redactUnavailableSelection();
    const scope = this.scope;
    this.chat.remoteDiscoveries.value = scope ? this.devices.value.flatMap(device =>
      (device.threads ?? []).map(thread => ({ updatedAt: thread.updatedAt,
        binding: { accountId: scope.accountId, workspaceId: scope.workspaceId, threadId: thread.id, deviceId: device.id, name: device.name } }))) : [];
    const b = this.bound.value;
    if (b && this.subscribed && !this.devices.value.some(device => device.id === b.deviceId)) {
      this.unsubscribe();
      this.status.value = 'Offline';
    }
  }

  private checkReceipt(): void {
    const binding = this.bound.value;
    if (!binding?.pending || !this.scope || this.routing || this.disposed) return;
    this.routing = true;
    this.note.value = 'Checking whether the device accepted your message…';
    const id = binding.pending.id;
    void this.send(this.command('relay_receipt', binding, { userMessageId: id }));
    clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => {
      if (this.bound.value?.pending?.id !== id) return;
      this.routing = false;
      this.note.value = 'Acceptance is unknown. Your message was not resent.';
    }, 8000);
  }

  private subscribe(binding: RemoteThreadBinding): void {
    this.routing = true;
    this.status.value = 'Connecting…';
    this.routeBinding = binding;
    this.subscription = crypto.randomUUID();
    const subscriptionId = this.subscription;
    void this.send(this.command('relay_subscribe', binding, { subscriptionId }));
    clearTimeout(this.subscribeTimer);
    this.subscribeTimer = setTimeout(() => {
      if (this.subscription !== subscriptionId) return;
      this.routing = false;
      this.subscription = '';
      this.status.value = 'Offline';
    }, 8000);
  }

  private redactUnavailableSelection(): void {
    const selected = this.selected.value;
    if (selected && !this.pickerDevices.value.some(device => device.id === selected.id)) {
      // Keep the draft in remote mode; never silently route it to This device.
      this.selected.value = { id: selected.id, name: 'Device', models: [] };
      this.model.value = undefined;
    }
  }

  private offline(invalidate = false): void {
    this.unsubscribe(false);
    this.offlineDevices.value = invalidate ? [] : this.pickerDevices.value.map(({ id, name, keyTag }) => ({ id, name, keyTag, models: [] }));
    this.devices.value = [];
    if (invalidate) {
      this.inventoryScope = undefined;
      this.available.value = false;
      this.redactUnavailableSelection();
    }
    this.chat.remoteDiscoveries.value = [];
    this.inventory = '';
    clearTimeout(this.inventoryTimer);
    this.scope = undefined;
    this.status.value = 'Offline';
  }

  private unsubscribe(send = true): void {
    const binding = this.routeBinding;
    if (send && binding) void this.send(this.command('relay_unsubscribe', binding));
    this.routeBinding = undefined;
    this.subscription = this.subscribed = this.liveRun = '';
    this.routing = false;
    this.running.value = false;
    this.buffer = undefined;
    this.historyDirty = false;
    this.revision++;
    clearTimeout(this.sendTimer);
    clearTimeout(this.subscribeTimer);
  }

  canSend(): boolean {
    const status = this.status.value;
    const b = this.bound.value;
    const model = this.model.value;
    return !!this.scope && !this.scope.historyOnly && !!model && !b?.pending && !this.routing && !this.running.value && (!b || (!!this.subscribed && status.startsWith('Connected')))
      && this.models.value.some(candidate => candidate.providerId === model.providerId && candidate.modelId === model.modelId);
  }

  async sendDraft(text: string): Promise<void> {
    const device = this.chosen.value;
    if (!device) { this.note.value = 'Device unavailable. Your draft stays here.'; return }
    const model = this.model.value;
    if (!model || !this.models.value.some(entry => entry.providerId === model.providerId && entry.modelId === model.modelId)) {
      this.note.value = 'Choose a model available on this device.';
      return;
    }
    if (!text.trim() || !this.canSend() || !this.scope) return;
    this.note.value = '';
    const selectedThread = this.chat.thread.value.id;
    if (this.restore?.pending && this.restore.id === selectedThread && !await this.afterRestore(selectedThread)) return;
    // Read after any wait: the restore may have changed the binding (and with it the device).
    const target = this.chosen.value, chosenModel = this.model.value, scope = this.scope;
    if (!target || !chosenModel || !scope) return;
    const previous = this.bound.value;
    const pending = { id: crypto.randomUUID(), text };
    const binding = { ...(previous ?? { accountId: scope.accountId, workspaceId: scope.workspaceId, threadId: `remote_${ crypto.randomUUID() }`, deviceId: target.id, name: target.name }), pending };
    // The bind is tentative until the device takes the send: a failure undoes it exactly.
    this.tentative = { pendingId: pending.id, prior: this.chat.recordedRemote() };
    this.updateBinding(binding);
    this.routing = true;
    this.status.value = 'Connecting…';
    const sent = await this.send(this.command('chat', binding, { ...chosenModel, text, userMessageId: pending.id }));
    if (this.disposed || this.chat.thread.value.id !== selectedThread || this.bound.value?.pending?.id !== pending.id) return;
    if (!sent) {
      this.routing = false;
      this.rollbackBinding(pending.id, previous);
      this.status.value = this.subscribed ? 'Connected' : 'Offline';
      this.note.value = 'Device unavailable. Your draft stays here.';
      return;
    }
    this.sendTimer = setTimeout(() => { this.routing = false; this.checkReceipt() }, 8000);
  }

  /**
   * The chat's stored copy is still being read: its binding is unknown, so nothing may bind or
   * send yet. The draft stays visible in the composer, locked as "Connecting…", until the restore
   * settles; then the send runs against the settled binding. False when it can't go ahead (the
   * chat moved on, or the settled binding isn't ready for this send): the draft stays, unsent.
   */
  private async afterRestore(threadId: string): Promise<boolean> {
    this.routing = true;
    this.status.value = 'Connecting…';
    await this.restore!.settled();
    if (this.disposed || this.chat.thread.value.id !== threadId) return false;
    this.routing = false;
    if (this.canSend() && this.chosen.value) return true;
    // e.g. the stored copy was bound to a device thread this session hasn't subscribed to yet.
    this.status.value = this.subscribed ? 'Connected' : 'Offline';
    this.note.value = 'This chat was still loading. Your draft stays here.';
    void this.refresh();
    return false;
  }

  private updateBinding(remote: RemoteThreadBinding | undefined): void {
    this.chat.bindRemote(remote);
    this.chat.persistThread();
  }

  /** The device never took send `pendingId`: put the binding back without recording a deliberate clear. */
  private rollbackBinding(pendingId: string | undefined, previous: RemoteThreadBinding | undefined): void {
    const prior = this.tentative?.pendingId === pendingId ? this.tentative.prior : this.chat.recordedRemote();
    this.tentative = undefined;
    this.chat.rollbackRemote(previous, prior);
    this.chat.persistThread();
  }

  stop(): void {
    const b = this.bound.value;
    if (b && this.subscribed === b.threadId && this.liveRun) void this.send(this.command('cancel', b, { clientRunId: this.liveRun }));
  }

  private committed(message: Message): void {
    if (this.buffer) { this.buffer.set(message.id, message); return }
    const thread = this.chat.thread.value;
    if (thread.messages.some(existing => existing.id === message.id) || !thread.remote) return;
    const unconfirmedMessageIds = [...new Set([...(thread.remote.unconfirmedMessageIds ?? []), String(message.id)])];
    this.chat.bindRemote({ ...thread.remote, unconfirmedMessageIds });
    this.chat.appendMessage(message);
    this.chat.persistThread();
  }

  private async catchUp(binding: RemoteThreadBinding): Promise<void> {
    this.historyDirty = false;
    const ticket = ++this.revision;
    const alive = () => !this.disposed && this.revision === ticket && this.bound.value?.threadId === binding.threadId && this.subscribed === binding.threadId;
    const live = this.buffer = new Map<string, Message>();
    this.status.value = 'Connected · Catching up…';
    const result = await this.history.catchUp(binding, this.chat.messages.value, alive).catch(() => undefined);
    if (!alive()) return;
    this.buffer = undefined;
    if (!result) {
      this.status.value = 'Connected · History unavailable';
      for (const message of live.values()) this.committed(message);
      if (this.historyDirty) void this.catchUp(binding);
      return;
    }
    const merged = new Map(result.messages.map(message => [String(message.id), message]));
    const unconfirmed = new Set(this.bound.value?.unconfirmedMessageIds ?? []);
    for (const id of result.confirmed) unconfirmed.delete(id);
    for (const [id, message] of live) {
      if (merged.has(id)) continue;
      merged.set(id, message);
      unconfirmed.add(id);
    }
    const messages = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const stream = this.chat.messages.value.find(message => message.kind === 'streaming');
    if (stream) messages.push(stream);
    const removedFromCache = result.removed.filter(id => !merged.has(id));
    this.chat.bindRemote({ ...this.bound.value!, cursor: result.cursor, removedFromCache, unconfirmedMessageIds: [...unconfirmed] }, messages);
    this.chat.persistThread();
    this.chat.bindRemote({ ...this.bound.value!, removedFromCache: undefined });
    this.status.value = 'Connected';
    if (this.historyDirty) void this.catchUp(this.bound.value!);
  }

  private async receive(frame: Frame): Promise<void> {
    if (this.disposed) return;
    if (frame.type === 'viewer_invalidated') { this.offline(true); return }
    if (frame.type === 'viewer_disconnected') { this.offline(); return }
    if (frame.type === 'relay_device_ready' && typeof frame.accountId === 'string' && typeof frame.workspaceId === 'string') {
      this.ready({ accountId: frame.accountId, workspaceId: frame.workspaceId, deviceId: typeof frame.deviceId === 'string' ? frame.deviceId : undefined, historyOnly: frame.historyOnly === true });
      return;
    }
    if (this.inventory && frame.requestId === this.inventory) {
      if (frame.type === 'relay_inventory_device' && frame.device) this.inventoryRows.push(frame.device as RemoteDevice);
      if (frame.type === 'relay_inventory_complete') {
        clearTimeout(this.inventoryTimer);
        this.applyInventory(frame.offline);
        this.inventory = '';
      }
      return;
    }
    const b = this.bound.value;
    if (!b || !this.scope || b.accountId !== this.scope.accountId || b.workspaceId !== this.scope.workspaceId
        || frame.conversationId !== b.threadId || (frame.deviceId != null && frame.deviceId !== b.deviceId)) return;

    if (b.pending && frame.userMessageId === b.pending.id) {
      if (frame.type === 'ack' || (frame.type === 'relay_receipt' && frame.accepted === true)) {
        clearTimeout(this.sendTimer);
        const { pending, ...binding } = b;
        this.routing = false;
        const thread = this.chat.thread.value;
        const accepted: Message = { kind: 'user', id: asMessageId(pending.id), text: pending.text, createdAt: Date.now() };
        const unconfirmedMessageIds = [...new Set([...(binding.unconfirmedMessageIds ?? []), pending.id])];
        this.chat.bindRemote({ ...binding, unconfirmedMessageIds },
          thread.messages.some(message => message.id === pending.id) ? thread.messages : [...thread.messages, accepted]);
        this.chat.persistThread();
        if (this.chat.thread.value.title === 'New chat') {
          this.chat.renameThread(pending.text.trim().slice(0, 44));
        }
        this.acceptedDraft(pending.text);
        this.note.value = '';
        if (frame.type === 'ack') {
          this.routeBinding = binding;
          this.subscribed = b.threadId;
          this.liveRun = pending.id;
          this.running.value = true;
          await this.catchUp(this.bound.value!);
        } else this.subscribe(this.bound.value!);
        return;
      }
      if (frame.type === 'error' && frame.definitelyNotAccepted === true) {
        clearTimeout(this.sendTimer);
        this.routing = false;
        const { pending: _pending, ...binding } = b;
        if (this.subscribed) this.updateBinding(binding);
        else this.rollbackBinding(b.pending?.id, undefined);
        this.status.value = this.subscribed ? 'Connected' : 'Offline';
        this.note.value = frame.reason === 'selection_unavailable' ? 'Choose a model available on this device.' : 'Message rejected. Your draft stays here.';
        return;
      }
    }

    if (frame.subscriptionId === this.subscription && this.subscription) {
      clearTimeout(this.subscribeTimer);
      this.subscription = '';
      this.routing = false;
      if (frame.type === 'relay_subscribed') {
        this.subscribed = b.threadId;
        if (frame.historyOnly === true && !this.scope.historyOnly) {
          this.scope.historyOnly = true;
          this.available.value = false;
          this.inventory = '';
          clearTimeout(this.inventoryTimer);
          this.inventoryRows = [];
          this.offlineDevices.value = [];
          this.devices.value = [];
          this.chat.remoteDiscoveries.value = [];
          this.redactUnavailableSelection();
        }
        this.liveRun = frame.historyOnly !== true && typeof frame.clientRunId === 'string' ? frame.clientRunId : '';
        this.running.value = !!this.liveRun;
        await this.catchUp(b);
      } else if (frame.type === 'error') {
        this.status.value = frame.reason === 'peer_offline' ? 'Offline' : 'Access unavailable';
      }
      return;
    }
    if (frame.type === 'relay_history_changed' && this.subscribed === b.threadId) {
      if (this.buffer) this.historyDirty = true;
      else void this.catchUp(b);
      return;
    }
    if (this.subscribed !== b.threadId || !this.liveRun || frame.clientRunId !== this.liveRun) return;
    const thread = this.chat.thread.value;
    const stream = asMessageId(`relay-draft:${ this.liveRun }`);
    if (frame.type === 'chunk' && typeof frame.delta === 'string') {
      if (thread.messages.some(message => message.id === stream)) this.chat.updateMessage(stream, { text: frame.delta });
      else this.chat.appendMessage({ kind: 'streaming', id: stream, text: frame.delta, createdAt: Date.now(), startedAt: Date.now() });
    }
    if (['done', 'message'].includes(String(frame.type)) && typeof frame.id === 'string' && typeof frame.content === 'string' && frame.content) {
      this.chat.thread.value = { ...thread, messages: thread.messages.filter(message => message.id !== stream) };
      this.committed({ kind: 'sulla', id: asMessageId(frame.id), text: frame.content, model: '', createdAt: Date.now() });
    }
    if (frame.type === 'done' || frame.type === 'stopped') {
      this.liveRun = '';
      this.running.value = false;
      this.chat.thread.value = { ...this.chat.thread.value, messages: this.chat.messages.value.filter(message => message.id !== stream) };
      if (frame.outcome === 'failed') this.note.value = 'The remote run failed.';
      this.chat.persistThread();
    }
  }
}
