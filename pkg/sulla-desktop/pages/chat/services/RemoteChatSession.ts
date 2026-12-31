// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, ref, watch, type Ref } from 'vue';
import { MessageTimestampPolicy } from '@pkg/shared/MessageTimestampPolicy';

import type { ChatController } from '../controller/ChatController';
import type { Message } from '../models/Message';
import type { RecordedField } from '../models/LiveThreadEdits';
import type { RemoteThreadBinding } from '../models/Thread';
import { asMessageId, type MessageId } from '../types/chat';
import { RemoteChatHistory } from './RemoteChatHistory';
import { RemoteDeviceInventoryCache } from './RemoteDeviceInventoryCache';
import type { PendingThreadRestore } from './ThreadDbRestore';
import { RemoteUnsentMessages } from './RemoteUnsentMessages';

type Frame = Record<string, unknown>;
type Scope = { accountId: string; workspaceId: string; deviceId?: string };
export interface RemoteChatTransport {
  connect(): Promise<Scope | null>;
  send(frame: Frame): Promise<boolean>;
  listen(receive: (frame: Frame) => void): () => void;
  history: ConstructorParameters<typeof RemoteChatHistory>[0];
  pairedDevices?(): Promise<unknown>;
}
export type RemoteModel = { providerId: string; modelId: string };
export type RemoteDevice = {
  id: string; name: string; models: RemoteModel[]; keyTag?: string; threads?: { id: string; updatedAt: number }[];
  route?: 'direct' | 'cloud' | 'offline'; lastSeenAt?: number; rttMs?: number; source?: 'cloud' | 'mac-link'; online?: boolean;
};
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
  private macLinkPeers: RemoteDevice[] = [];
  private readonly macLinkDeviceIds = new Set<string>();
  private pendingMacLinkInventory = new Set<string>();
  private cloudInventoryComplete = false;
  private cloudInventoryOffline: unknown = [];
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
  private readonly unsent: RemoteUnsentMessages;
  private readonly timestamps = new MessageTimestampPolicy();

  constructor(private readonly chat: ChatController, private readonly transport: RemoteChatTransport,
    private readonly acceptedDraft: (text: string) => void, private readonly active: () => boolean,
    private readonly restore: PendingThreadRestore | null = null,
    private readonly inventoryCache: RemoteDeviceInventoryCache = new RemoteDeviceInventoryCache()) {
    this.history = new RemoteChatHistory((...args) => transport.history(...args));
    this.running = chat.remoteRunning;
    this.unsent = new RemoteUnsentMessages(chat);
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
    this.chat.remoteResend = id => { void this.resend(id) };
    this.cleanup = () => {
      this.disposed = true;
      this.unsubscribe();
      clearTimeout(this.inventoryTimer);
      this.inventory = '';
      this.offline(true, false);
      this.chat.remoteStop = undefined;
      this.chat.remoteResend = undefined;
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
    return { type, conversationId: binding.threadId, targetDeviceId: binding.deviceId,
      ...(this.isMacLinkDevice(binding.deviceId) ? { route: 'mac-link' } : {}), ...extra };
  }

  async refresh(catchUp = false): Promise<void> {
    try {
      const [scope, paired] = await Promise.all([
        this.transport.connect(),
        this.transport.pairedDevices ? this.transport.pairedDevices().catch(() => []) : Promise.resolve([]),
      ]);
      if (this.disposed) return;
      this.updateMacLinkPeers(paired);
      if (!scope) return;
      this.ready(scope);
      const binding = this.bound.value;
      if (catchUp && binding && this.subscribed === binding.threadId && !this.buffer && !binding.pending) {
        void this.catchUp(binding);
      }
    } catch { /* No Cloud dependency for local mode. */ }
  }

  private ready(scope: Scope): void {
    const previous = this.inventoryScope;
    const directBinding = this.bound.value && this.isMacLinkDevice(this.bound.value.deviceId);
    if (previous && !directBinding && (previous.accountId !== scope.accountId || previous.workspaceId !== scope.workspaceId
        || previous.deviceId !== scope.deviceId)) this.offline(true, true);
    this.inventoryScope = this.scope = scope;
    if (this.active() && !this.inventory) {
      this.inventory = crypto.randomUUID();
      const requestId = this.inventory;
      this.inventoryRows = [];
      this.pendingMacLinkInventory = new Set();
      this.cloudInventoryComplete = false;
      this.cloudInventoryOffline = [];
      for (const peer of this.macLinkPeers) {
        if (peer.online === false || peer.route === 'offline') continue;
        this.pendingMacLinkInventory.add(peer.id);
        void this.send({ type: 'maclink_inventory', targetDeviceId: peer.id, requestId });
      }
      const cached = this.mergedKnownDevices(scope).slice(0, 24).map(({ id, keyTag }) => ({ id, keyTag }));
      void this.send({ type: 'relay_inventory', requestId, cached });
      this.inventoryTimer = setTimeout(() => {
        if (this.inventory !== requestId) return;
        this.inventory = '';
        this.applyInventory(undefined, true);
      }, 8000);
    }
    const binding = this.bound.value;
    if (!binding || this.routing || this.subscribed) return;
    if (!this.isMacLinkDevice(binding.deviceId) && (binding.accountId !== scope.accountId || binding.workspaceId !== scope.workspaceId)) {
      this.status.value = 'Access unavailable';
      return;
    }
    if (binding.pending) this.checkReceipt();
    else this.subscribe(binding);
  }

  private mergedKnownDevices(scope: Scope | undefined): { id: string; name: string; keyTag?: string }[] {
    const seen = new Set<string>();
    const merged: { id: string; name: string; keyTag?: string }[] = [];
    const persisted = scope ? this.inventoryCache.read(scope) : [];
    for (const device of [...this.macLinkPeers, ...this.pickerDevices.value, ...persisted]) {
      const isMacLink = 'source' in device && device.source === 'mac-link';
      if (this.macLinkDeviceIds.has(device.id) && !isMacLink
          && !this.macLinkPeers.some(peer => peer.id === device.id)) continue;
      if (seen.has(device.id)) continue;
      seen.add(device.id);
      merged.push({ id: device.id, name: device.name, keyTag: device.keyTag });
    }
    return merged;
  }

  private applyInventory(offline: unknown = [], timedOut = false): void {
    const directRows = new Map(this.inventoryRows.filter(device => device.source === 'mac-link').map(device => [device.id, device]));
    const cloudRows = this.inventoryRows.filter(device => !this.macLinkDeviceIds.has(device.id) && device.source !== 'mac-link');
    const current = new Set(cloudRows.map(device => device.id));
    if (timedOut) {
      const linkOffline = this.macLinkPeers.filter(device => device.online === false || device.route === 'offline')
        .map(device => ({ ...device, models: [] }));
      this.offlineDevices.value = [...this.offlineDevices.value.filter(device => !current.has(device.id) && !this.macLinkDeviceIds.has(device.id)), ...linkOffline];
    } else {
      const pool = this.mergedKnownDevices(this.scope);
      const cloudOffline = Array.isArray(offline)
        ? pool.filter(device => !this.macLinkDeviceIds.has(device.id) && !current.has(device.id) && offline.includes(device.id))
          .map(({ id, name, keyTag }) => ({ id, name, keyTag, models: [], source: 'cloud' as const, route: 'offline' as const }))
        : [];
      const linkOffline = this.macLinkPeers.filter(device => device.online === false || device.route === 'offline')
        .map(device => ({ ...device, models: [] }));
      this.offlineDevices.value = [...cloudOffline, ...linkOffline];
      if (this.scope) {
        this.inventoryCache.write(this.scope, [...cloudRows, ...this.offlineDevices.value.filter(device => device.source !== 'mac-link')]);
      }
    }
    const onlineMacLink = this.macLinkPeers.filter(device => device.online !== false && device.route !== 'offline').map(peer => {
      const inventory = directRows.get(peer.id);
      return { ...peer, models: inventory?.models ?? peer.models, threads: inventory?.threads ?? peer.threads };
    });
    this.devices.value = [...cloudRows.map(device => ({ ...device, source: 'cloud' as const })), ...onlineMacLink];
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
    if (selected && !this.pickerDevices.value.some(device => device.id === selected.id)
        && !this.macLinkPeers.some(device => device.id === selected.id)) {
      // Keep the draft in remote mode; never silently route it to This device.
      this.selected.value = { id: selected.id, name: 'Device', models: [] };
      this.model.value = undefined;
    }
  }

  private offline(invalidate = false, clearPersistedCache = false): void {
    this.unsubscribe(false);
    if (clearPersistedCache && this.inventoryScope) this.inventoryCache.clear(this.inventoryScope);
    this.offlineDevices.value = invalidate ? [] : this.pickerDevices.value.map(({ id, name, keyTag }) => ({ id, name, keyTag, models: [] }));
    this.devices.value = [];
    if (invalidate) {
      this.inventoryScope = undefined;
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
    return !!this.scope && !!model && !b?.pending && !this.routing && !this.running.value && (!b || (!!this.subscribed && status.startsWith('Connected')))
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
    if (this.restore?.pending && this.restore.id === selectedThread) {
      // The binding is unknown until the restore settles, so nothing binds or sends yet. The message
      // joins the thread now (shown, and saved by the restore's held/flush path, so closing the tab
      // or quitting keeps it) and is sent under its own id once the restore settles.
      const held = this.unsent.hold(text);
      this.acceptedDraft(text);
      if (await this.afterRestore(selectedThread)) await this.deliver(held.text, held.id);
      return;
    }
    await this.deliver(text);
  }

  /** Send a remote message that is still unsent or failed, under its own id. Never while a send is in flight. */
  async resend(id: MessageId): Promise<void> {
    const message = this.unsent.find(id);
    if (!message || this.bound.value?.pending) return;
    if (!this.canSend()) { this.note.value = 'Can\'t send yet: connect to the device and pick its model. Your message is saved here.'; return }
    await this.deliver(message.text, message.id);
  }

  /** Bind against the current (settled) binding and send. `messageId` is a message already in the thread. */
  private async deliver(text: string, messageId?: MessageId): Promise<void> {
    const selectedThread = this.chat.thread.value.id;
    const target = this.chosen.value, chosenModel = this.model.value, scope = this.scope;
    if (!target || !chosenModel || !scope) return;
    const previous = this.bound.value;
    const pending = { id: messageId ?? crypto.randomUUID(), text };
    const direct = this.isMacLinkDevice(target.id);
    if (direct && !messageId) this.unsent.hold(text, asMessageId(pending.id));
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
      if (messageId || direct) this.unsent.failed(asMessageId(pending.id));
      if (direct) {
        this.acceptedDraft(text);
        this.note.value = 'Not sent. Your message is saved; retry it when the device is back online.';
      } else this.note.value = messageId ? 'Device unavailable. Your message wasn\'t sent.' : 'Device unavailable. Your draft stays here.';
      return;
    }
    this.sendTimer = setTimeout(() => { this.routing = false; this.checkReceipt() }, 8000);
  }

  /**
   * Wait for the pending restore (composer locked as "Connecting…"). True when the send can go
   * ahead against the settled binding; false when it can't (the session ended, the chat moved on,
   * or the settled thread is bound to a device thread not joined yet): the message stays unsent.
   */
  private async afterRestore(threadId: string): Promise<boolean> {
    this.routing = true;
    this.status.value = 'Connecting…';
    // False when the tab or app closed first, or the chat moved on: the message stays saved, unsent.
    const holdsThread = await this.restore!.settled();
    if (!holdsThread || this.disposed || this.chat.thread.value.id !== threadId) return false;
    this.routing = false;
    if (this.canSend() && this.chosen.value) return true;
    // e.g. the stored copy was bound to a device thread this session hasn't subscribed to yet.
    this.status.value = this.subscribed ? 'Connected' : 'Offline';
    this.note.value = 'Not connected to the device yet. Your message is saved here.';
    void this.refresh();
    return false;
  }

  private updateBinding(remote: RemoteThreadBinding | undefined): void {
    this.chat.bindRemote(remote);
    this.chat.persistThread();
  }

  /** The device never took send `pendingId`: put the binding back without recording a deliberate clear. */
  private rollbackBinding(pendingId: string | undefined, previous: RemoteThreadBinding | undefined): void {
    // Only a recorded tentative bind for this exact send can supply the prior; with no
    // tentative, undefined === undefined must not match (it would read a missing record).
    const tentative = this.tentative;
    const prior = tentative && tentative.pendingId === pendingId ? tentative.prior : this.chat.recordedRemote();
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
    const existingById = new Map(this.chat.messages.value.map(message => [String(message.id), message]));
    const merged = new Map<string, Message>();
    for (const message of result.messages) {
      const id = String(message.id);
      const existing = existingById.get(id);
      merged.set(id, existing ? this.timestamps.keepDurableCreatedAt(message, existing) : message);
    }
    const unconfirmed = new Set(this.bound.value?.unconfirmedMessageIds ?? []);
    for (const id of result.confirmed) unconfirmed.delete(id);
    for (const [id, message] of live) {
      const existing = merged.get(id);
      if (existing) {
        merged.set(id, this.timestamps.keepDurableCreatedAt(existing, message));
        continue;
      }
      merged.set(id, message);
      unconfirmed.add(id);
    }
    // A message the device has never received exists only here: the device's history can't drop it.
    for (const message of this.unsent.local(this.chat.messages.value)) if (!merged.has(String(message.id))) merged.set(String(message.id), message);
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
    const directBinding = this.bound.value && this.isMacLinkDevice(this.bound.value.deviceId);
    if (frame.type === 'mac_link_peer_online' && typeof frame.deviceId === 'string') {
      if (this.bound.value?.deviceId === frame.deviceId || this.selected.value?.id === frame.deviceId) void this.refresh(true);
      return;
    }
    if (frame.type === 'viewer_invalidated') { if (!directBinding) this.offline(true, true); return }
    if (frame.type === 'viewer_disconnected') { if (!directBinding || frame.transport === 'mac-link') this.offline(false, false); return }
    if (frame.type === 'relay_device_ready' && typeof frame.accountId === 'string' && typeof frame.workspaceId === 'string') {
      this.ready({ accountId: frame.accountId, workspaceId: frame.workspaceId, deviceId: typeof frame.deviceId === 'string' ? frame.deviceId : undefined });
      return;
    }
    if (this.inventory && frame.requestId === this.inventory) {
      if (frame.type === 'relay_inventory_device' && frame.device) {
        const device = frame.device as RemoteDevice;
        if (frame.transport !== 'cloud' || !this.macLinkDeviceIds.has(device.id)) this.inventoryRows.push(device);
        if (frame.transport === 'mac-link') this.pendingMacLinkInventory.delete(device.id);
      }
      if (frame.type === 'relay_inventory_complete') {
        if (frame.transport === 'mac-link' && typeof frame.deviceId === 'string') this.pendingMacLinkInventory.delete(frame.deviceId);
        else { this.cloudInventoryComplete = true; this.cloudInventoryOffline = frame.offline; }
        if (this.pendingMacLinkInventory.size === 0 && this.cloudInventoryComplete) this.finishInventory(this.cloudInventoryOffline);
      }
      return;
    }
    const b = this.bound.value;
    const direct = !!b && this.isMacLinkDevice(b.deviceId);
    if (!b || !this.scope || (!direct && (b.accountId !== this.scope.accountId || b.workspaceId !== this.scope.workspaceId))
        || frame.conversationId !== b.threadId || (frame.deviceId != null && frame.deviceId !== b.deviceId)) return;

    if (frame.type === 'card' && typeof frame.id === 'string' && typeof frame.content === 'string') {
      const card = this.history.toolCard(frame.id, frame.content, this.frameTimestamp(frame));
      if (card) this.committed(card);
      return;
    }

    if (b.pending && frame.userMessageId === b.pending.id) {
      if (frame.type === 'ack' || (frame.type === 'relay_receipt' && frame.accepted === true)) {
        clearTimeout(this.sendTimer);
        const { pending, ...binding } = b;
        this.routing = false;
        const thread = this.chat.thread.value;
        const serverTimestamp = this.frameTimestamp(frame);
        const accepted: Message = { kind: 'user', id: asMessageId(pending.id), text: pending.text, createdAt: serverTimestamp };
        const unconfirmedMessageIds = [...new Set([...(binding.unconfirmedMessageIds ?? []), pending.id])];
        const nextMessages = thread.messages.some(message => message.id === pending.id)
          ? this.unsent.delivered(thread.messages, pending.id).map(message =>
            message.id === pending.id ? this.timestamps.keepDurableCreatedAt(message, accepted) : message)
          : [...thread.messages, accepted];
        this.chat.bindRemote({ ...binding, unconfirmedMessageIds }, nextMessages);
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
        this.unsent.failed(asMessageId(b.pending.id));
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
        this.liveRun = typeof frame.clientRunId === 'string' ? frame.clientRunId : '';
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
      else {
        const startedAt = this.frameTimestamp(frame);
        this.chat.appendMessage({ kind: 'streaming', id: stream, text: frame.delta, createdAt: startedAt, startedAt });
      }
    }
    if (['done', 'message'].includes(String(frame.type)) && typeof frame.id === 'string' && typeof frame.content === 'string' && frame.content) {
      this.chat.thread.value = { ...thread, messages: thread.messages.filter(message => message.id !== stream) };
      this.committed({ kind: 'sulla', id: asMessageId(frame.id), text: frame.content, model: '', createdAt: this.frameTimestamp(frame) });
    }
    if (frame.type === 'done' || frame.type === 'stopped') {
      this.liveRun = '';
      this.running.value = false;
      this.chat.thread.value = { ...this.chat.thread.value, messages: this.chat.messages.value.filter(message => message.id !== stream) };
      if (frame.outcome === 'failed') this.note.value = 'The remote run failed.';
      this.chat.persistThread();
    }
  }

  /** Prefer a finite positive server timestamp on the relay frame over local Date.now(). */
  private frameTimestamp(frame: Frame): number {
    for (const candidate of [frame.createdAt, frame.created_at, frame.timestamp]) {
      if (this.timestamps.isValidTimestamp(candidate)) return candidate;
      if (typeof candidate === 'string') {
        const parsed = Date.parse(candidate);
        if (this.timestamps.isValidTimestamp(parsed)) return parsed;
      }
    }
    return Date.now();
  }

  private updateMacLinkPeers(value: unknown): void {
    const candidates = Array.isArray(value) ? value : [];
    const peers = candidates.flatMap(candidate => {
      if (!candidate || typeof candidate !== 'object') return [];
      const entry = candidate as Record<string, unknown>;
      const id = typeof entry.deviceId === 'string' ? entry.deviceId : entry.id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) return [];
      const route = entry.route === 'direct' || entry.route === 'cloud' || entry.route === 'offline' ? entry.route : undefined;
      const online = typeof entry.online === 'boolean' ? entry.online : route !== 'offline';
      const models = Array.isArray(entry.models) ? entry.models.filter((model): model is RemoteModel => !!model && typeof model === 'object'
        && typeof (model as RemoteModel).providerId === 'string' && typeof (model as RemoteModel).modelId === 'string') : [];
      const threads = Array.isArray(entry.threads) ? entry.threads.filter((thread): thread is { id: string; updatedAt: number } => !!thread && typeof thread === 'object'
        && typeof (thread as { id?: unknown }).id === 'string' && typeof (thread as { updatedAt?: unknown }).updatedAt === 'number'
        && Number.isFinite((thread as { updatedAt: number }).updatedAt)) : [];
      const lastSeenAt = typeof entry.lastSeenAt === 'number' && Number.isFinite(entry.lastSeenAt) ? entry.lastSeenAt : 0;
      const rttMs = typeof entry.rttMs === 'number' && Number.isFinite(entry.rttMs) ? entry.rttMs : undefined;
      this.macLinkDeviceIds.add(id);
      const peer: RemoteDevice = { id, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : 'Device', models,
        route: route ?? (online ? 'direct' : 'offline'), online, lastSeenAt, ...(rttMs !== undefined ? { rttMs } : {}),
        source: 'mac-link', ...(threads.length ? { threads } : {}) };
      return [peer];
    });
    for (const id of this.inventoryCache.readMacLinkPeerIds()) this.macLinkDeviceIds.add(id);
    for (const peer of peers) this.macLinkDeviceIds.add(peer.id);
    this.macLinkPeers = peers;
    this.inventoryCache.writeMacLinkPeerIds(this.macLinkDeviceIds);
  }

  private isMacLinkDevice(deviceId: string): boolean { return this.macLinkDeviceIds.has(deviceId) }

  private finishInventory(offline: unknown): void {
    clearTimeout(this.inventoryTimer);
    this.applyInventory(offline);
    this.inventory = '';
    this.pendingMacLinkInventory.clear();
  }
}
