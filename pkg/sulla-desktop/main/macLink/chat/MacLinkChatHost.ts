// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope, LinkEphemeralFrame, MacLink, PeerDeviceId } from '../MacLinkContract';
import { MAC_LINK_CHAT_REPLY_CHANNEL } from '../MacLinkChannelNames';
import type { DesktopRelayClient } from '@pkg/main/cloud/relay/DesktopRelayClient';
import type { RelayIncomingFrame } from '@pkg/main/cloud/relay/DesktopRelayPorts';

import { MacLinkChatEgressGuard } from './MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from './MacLinkChatHistoryRedactor';
import type { MacLinkChatHistoryRepository } from './Repositories/MacLinkChatHistoryRepository';
import type { MacLinkChatViewer } from '@pkg/main/cloud/remoteChat/MacLinkChatViewer';

type Frame = Record<string, unknown>;
type Body = Frame;
type HistoryPart = NonNullable<Awaited<ReturnType<MacLinkChatHistoryRepository['contentPart']>>>;
const MAX_DURABLE_CHAT_FRAME_BYTES = 192 * 1024;
const MAX_EPHEMERAL_SNAPSHOT_CHARS = 64 * 1024;

/** Bridges durable MacLink chat requests into the existing DesktopRelay run/outbox and local history. */
export class MacLinkChatHost {
  private readonly routesByPeer = new Map<PeerDeviceId, Set<string>>();
  private readonly inboundStreamOffsets = new Map<string, number>();
  private readonly outboundStreamOffsets = new Map<string, number>();
  private readonly threadTails = new Map<string, Promise<void>>();
  private readonly inFlightEnvelopes = new Map<string, Promise<void>>();
  private readonly consumedEnvelopes = new Map<string, true>();
  private stopHandler?: () => void;
  private stopReplyHandler?: () => void;
  private stopEphemeral?: () => void;
  private stopEvents?: () => void;

  constructor(
    private readonly link: MacLink,
    private readonly relay: DesktopRelayClient,
    private readonly history: MacLinkChatHistoryRepository,
    private readonly viewer: MacLinkChatViewer,
    private readonly guard: MacLinkChatEgressGuard,
    private readonly redactor: MacLinkChatHistoryRedactor,
    private readonly debug: (line: string) => void = () => undefined,
  ) {}

  start(): void {
    if (this.stopHandler) return;
    this.stopHandler = this.link.handle<Body>('chat', envelope => this.receive(envelope));
    this.stopReplyHandler = this.link.handle<Body>(MAC_LINK_CHAT_REPLY_CHANNEL, envelope => this.receiveReply(envelope));
    this.stopEphemeral = this.link.onEphemeral<Body>(MAC_LINK_CHAT_REPLY_CHANNEL, frame => this.receiveEphemeral(frame));
    this.stopEvents = this.link.on(event => {
      if (event.type === 'peer-revoked') this.clearPeer(event.deviceId);
    });
  }

  dispose(): void {
    this.stopHandler?.();
    this.stopReplyHandler?.();
    this.stopEphemeral?.();
    this.stopEvents?.();
    this.stopHandler = this.stopReplyHandler = this.stopEphemeral = this.stopEvents = undefined;
  }

  private async receive(envelope: LinkEnvelope<Body>): Promise<void> {
    const peerId = envelope.from;
    if (!this.link.peer(peerId) || !this.relay.pairedPeerCanUseThisMac(peerId) || envelope.to !== this.link.localDeviceId()) return;
    if (envelope.type === 'chat.command') {
      const conversationId = typeof envelope.body.conversationId === 'string' ? envelope.body.conversationId : '';
      if (!conversationId) return;
      await this.enqueueCommand(envelope, peerId, conversationId);
      return;
    }
    await this.processEnvelope(envelope);
  }

  private receiveReply(envelope: LinkEnvelope<Body>): void {
    const peerId = envelope.from;
    const peer = this.link.peer(peerId);
    if (!peer || !peer.grants.thisMacCanUse || !this.relay.pairedPeerAuthorized(peerId)
        || envelope.to !== this.link.localDeviceId()) return;
    this.viewer.receive(peerId, envelope.type, envelope.body);
  }

  /** Serializes short command acceptance per thread and suppresses replay by durable envelope id. */
  private enqueueCommand(envelope: LinkEnvelope<Body>, peerId: PeerDeviceId, conversationId: string): Promise<void> {
    const envelopeKey = `${ peerId }:${ envelope.id }`;
    const existing = this.inFlightEnvelopes.get(envelopeKey);
    if (existing) return existing;
    if (this.consumedEnvelopes.has(envelopeKey)) return Promise.resolve();
    const threadKey = `${ peerId }:${ conversationId }`;
    const previous = this.threadTails.get(threadKey) ?? Promise.resolve();
    let queued!: Promise<void>;
    queued = previous.catch(() => undefined).then(() => this.processEnvelope(envelope)).then(() => {
      this.consumedEnvelopes.set(envelopeKey, true);
      while (this.consumedEnvelopes.size > 2048) this.consumedEnvelopes.delete(this.consumedEnvelopes.keys().next().value!);
    }).finally(() => {
      this.inFlightEnvelopes.delete(envelopeKey);
      if (this.threadTails.get(threadKey) === queued) this.threadTails.delete(threadKey);
    });
    this.threadTails.set(threadKey, queued);
    this.inFlightEnvelopes.set(envelopeKey, queued);
    return queued;
  }

  private async processEnvelope(envelope: LinkEnvelope<Body>): Promise<void> {
    const peerId = envelope.from;
    if (!this.link.peer(peerId) || !this.relay.pairedPeerCanUseThisMac(peerId) || envelope.to !== this.link.localDeviceId()) return;
    if (envelope.type === 'chat.inventory') { await this.inventory(peerId, envelope.body); return }
    if (envelope.type === 'chat.history.part.request') { await this.historyPartRequest(peerId, envelope.body); return }
    if (envelope.type === 'chat.history.request') { await this.historyRequest(peerId, envelope.body); return }
    const message = this.asRelayFrame(envelope.type, peerId, envelope.body);
    if (!message) {
      if (envelope.type === 'chat.command' && this.isRecord(envelope.body)) {
        const conversationId = typeof envelope.body.conversationId === 'string'
          && /^remote_[A-Za-z0-9_-]{12,180}$/.test(envelope.body.conversationId) ? envelope.body.conversationId : undefined;
        const userMessageId = typeof envelope.body.userMessageId === 'string'
          && /^[A-Za-z0-9_.:-]{1,200}$/.test(envelope.body.userMessageId) ? envelope.body.userMessageId : undefined;
        await this.sendFrame(peerId, { type: 'error', reason: 'invalid_chat_command', definitelyNotAccepted: true,
          ...(conversationId ? { conversationId } : {}), ...(userMessageId ? { userMessageId } : {}) });
      }
      return;
    }
    const conversationId = typeof message.conversationId === 'string' ? message.conversationId : '';
    if (conversationId && (envelope.type === 'chat.command' || envelope.type === 'chat.subscribe')) {
      const routes = this.routesByPeer.get(peerId) ?? new Set<string>();
      routes.add(conversationId);
      this.routesByPeer.set(peerId, routes);
    }
    await this.relay.handlePairedPeerCommand(peerId, message, frame => this.sendFrame(peerId, frame));
    if (envelope.type === 'chat.unsubscribe' && conversationId) this.routesByPeer.get(peerId)?.delete(conversationId);
  }

  private receiveEphemeral(frame: LinkEphemeralFrame<Body>): void {
    const peer = this.link.peer(frame.from);
    if (!peer || !peer.grants.thisMacCanUse || !this.relay.pairedPeerAuthorized(frame.from)) return;
    const body = frame.body;
    const streamId = typeof body.streamId === 'string' ? body.streamId : '';
    const offset = Number(body.offset);
    if (!streamId || !Number.isSafeInteger(offset) || offset < 1 || typeof body.delta !== 'string') return;
    const key = `${ frame.from }:${ streamId }`;
    if (offset <= (this.inboundStreamOffsets.get(key) ?? 0)) return;
    this.inboundStreamOffsets.set(key, offset);
    this.viewer.receive(frame.from, frame.type, body);
  }

  private asRelayFrame(type: string, peerId: PeerDeviceId, body: Body): RelayIncomingFrame | undefined {
    const targetDeviceId = this.link.localDeviceId();
    if (type === 'chat.command') {
      if (!this.isRecord(body) || body.targetDeviceId !== targetDeviceId) return undefined;
      const frame = this.guard.chatCommand({ ...body, type: 'chat' }, targetDeviceId);
      return frame ? { ...frame, type: 'chat' } as RelayIncomingFrame : undefined;
    }
    if (!this.isRecord(body) || typeof body.conversationId !== 'string' || body.targetDeviceId !== targetDeviceId) return undefined;
    if (type === 'chat.subscribe' && typeof body.subscriptionId === 'string') return { ...body, type: 'relay_subscribe', requestId: body.subscriptionId };
    if (type === 'chat.receipt' && typeof body.userMessageId === 'string') return { ...body, type: 'relay_receipt' };
    if (type === 'chat.cancel' && typeof body.clientRunId === 'string') return { ...body, type: 'cancel' };
    if (type === 'chat.unsubscribe') return { ...body, type: 'relay_unsubscribe' };
    void peerId;
    return undefined;
  }

  private async inventory(peerId: PeerDeviceId, body: Body): Promise<void> {
    if (!this.isRecord(body) || typeof body.requestId !== 'string') return;
    const context = await this.relay.pairedPeerChatContext(peerId);
    if (!context) return this.sendInventoryComplete(peerId, body.requestId, []);
    const result = await this.relay.pairedPeerChatInventory(peerId);
    const device = {
      id: this.link.localDeviceId(), name: this.link.peer(peerId)?.name ?? 'Device',
      models: result?.models ?? [], threads: result?.threads ?? [], source: 'mac-link',
    };
    await this.sendFrame(peerId, { type: 'relay_inventory_device', requestId: body.requestId, device });
    await this.sendInventoryComplete(peerId, body.requestId, []);
  }

  private async sendInventoryComplete(peerId: PeerDeviceId, requestId: string, offline: string[]): Promise<void> {
    await this.sendFrame(peerId, { type: 'relay_inventory_complete', requestId, offline });
  }

  private async historyRequest(peerId: PeerDeviceId, body: Body): Promise<void> {
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
    const cursor = typeof body.cursor === 'string' ? body.cursor : '';
    const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string').slice(0, 96) : [];
    if (!requestId || !conversationId || !cursor || body.reconcileOnly !== undefined && typeof body.reconcileOnly !== 'boolean') return;
    const context = await this.relay.pairedPeerChatContext(peerId);
    if (!context) return this.sendHistoryError(peerId, requestId, 403);
    const page = await this.history.page({ ...context, conversationId }, cursor, ids, body.reconcileOnly === true).catch(() => undefined);
    const redacted = page ? this.redactor.historyPage(page) : undefined;
    const safePage = redacted ? this.guard.historyPage(redacted) : undefined;
    if (!safePage) return this.sendHistoryError(peerId, requestId, 503);
    if (!await this.sendDurable(peerId, 'chat.history.page', { requestId, page: safePage })) {
      await this.sendHistoryError(peerId, requestId, 503);
    }
  }

  private async historyPartRequest(peerId: PeerDeviceId, body: Body): Promise<void> {
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';
    const messageId = typeof body.messageId === 'string' ? body.messageId : '';
    const offset = Number(body.offset);
    if (!requestId || !conversationId || !messageId || !Number.isSafeInteger(offset) || offset < 0) return;
    const context = await this.relay.pairedPeerChatContext(peerId);
    const part: HistoryPart | undefined = context
      ? await this.history.contentPart({ ...context, conversationId }, messageId, offset).catch(() => undefined)
      : undefined;
    const sent = await this.sendDurable(peerId, 'chat.history.part', part
      ? { requestId, ...part }
      : { requestId, messageId, offset, status: context ? 404 : 403 });
    if (!sent) this.debug('MacLink chat history part could not be queued');
  }

  private async sendHistoryError(peerId: PeerDeviceId, requestId: string, status: number): Promise<void> {
    await this.sendDurable(peerId, 'chat.history.error', { requestId, status });
  }

  private async sendFrame(peerId: PeerDeviceId, value: Frame): Promise<void> {
    const type = String(value.type ?? '');
    const streamId = typeof value.clientRunId === 'string' ? value.clientRunId : '';
    const streamKey = streamId ? `${ peerId }:${ streamId }` : '';
    let output = value;
    if (type === 'chunk' && streamId && typeof value.delta === 'string') {
      const redactedSnapshot = this.redactor.frame(value);
      if (!redactedSnapshot || typeof redactedSnapshot.delta !== 'string') return;
      const safeSnapshot = this.guard.streamSnapshot(streamKey, redactedSnapshot.delta);
      if (safeSnapshot === undefined) return;
      output = { ...redactedSnapshot, delta: safeSnapshot.slice(0, MAX_EPHEMERAL_SNAPSHOT_CHARS) };
    }
    if (['done', 'stopped', 'error'].includes(type) && streamId) {
      const tail = this.guard.flushStream(streamKey);
      if (tail !== undefined) this.sendEphemeral(peerId, 'chat.chunk', streamId, tail);
    }
    const redacted = this.redactor.frame(output);
    let frame = redacted ? this.guard.frame(redacted) : undefined;
    if (!frame) return;
    if (frame.type === 'chunk' || frame.type === 'activity') {
      const outgoingStreamId = typeof frame.clientRunId === 'string' ? frame.clientRunId : '';
      if (!outgoingStreamId) return;
      const delta = frame.type === 'chunk' && typeof frame.delta === 'string' ? frame.delta
        : frame.type === 'activity' && typeof frame.message === 'string' ? frame.message : undefined;
      if (delta === undefined) return;
      this.sendEphemeral(peerId, frame.type === 'chunk' ? 'chat.chunk' : 'chat.activity', outgoingStreamId, delta);
      return;
    }
    const frameBytes = Buffer.byteLength(JSON.stringify({ frame }), 'utf8');
    if (frameBytes > MAX_DURABLE_CHAT_FRAME_BYTES && frame.type === 'message') {
      if (typeof frame.conversationId === 'string') {
        await this.sendDurable(peerId, 'chat.frame', { frame: { type: 'relay_history_changed', conversationId: frame.conversationId } });
      }
      return;
    }
    if (frameBytes > MAX_DURABLE_CHAT_FRAME_BYTES && frame.type === 'done') {
      const content = typeof frame.content === 'string' ? frame.content : '';
      frame = { ...frame, content: content.slice(0, 16 * 1024), contentTruncated: true, contentLength: content.length };
    }
    const terminal = ['done', 'stopped', 'error'].includes(String(frame.type));
    let sent = await this.sendDurable(peerId, 'chat.frame', { frame });
    if (!sent && terminal) {
      const substitute = frame.type === 'stopped'
        ? { type: 'stopped', conversationId: frame.conversationId, clientRunId: frame.clientRunId, outcome: 'stopped' }
        : frame.type === 'done' && typeof frame.id === 'string'
          ? { type: 'done', conversationId: frame.conversationId, clientRunId: frame.clientRunId, id: frame.id, content: '', outcome: frame.outcome }
          : { type: 'error', conversationId: frame.conversationId, clientRunId: frame.clientRunId, reason: 'terminal_delivery_unavailable' };
      sent = await this.sendDurable(peerId, 'chat.frame', { frame: substitute });
      if (!sent) this.debug('MacLink chat terminal and substitute could not be queued');
    } else if (!sent) this.debug(`MacLink chat ${ String(frame.type) } frame could not be queued`);
    if (['done', 'stopped', 'error'].includes(String(frame.type)) && typeof frame.clientRunId === 'string') {
      this.outboundStreamOffsets.delete(`${ peerId }:${ frame.clientRunId }`);
      this.guard.clearStream(`${ peerId }:${ frame.clientRunId }`);
    }
    if (terminal && typeof frame.conversationId === 'string') {
      // The run-outcome card is committed before the terminal frame. Reconcile after it so it appears live too.
      await this.sendDurable(peerId, 'chat.frame', { frame: { type: 'relay_history_changed', conversationId: frame.conversationId } });
    }
  }

  private sendEphemeral(peerId: PeerDeviceId, type: string, streamId: string, delta: string): void {
    if (!this.link.peer(peerId) || !this.relay.pairedPeerCanUseThisMac(peerId)) return;
    const redactedDelta = this.redactor.text(delta);
    if (redactedDelta === undefined) return;
    const safeDelta = this.guard.sanitizeText(redactedDelta);
    const key = `${ peerId }:${ streamId }`;
    const offset = (this.outboundStreamOffsets.get(key) ?? 0) + 1;
    this.outboundStreamOffsets.set(key, offset);
    const sent = this.link.sendEphemeral(peerId, MAC_LINK_CHAT_REPLY_CHANNEL, type, {
      streamId, offset, delta: safeDelta.slice(0, MAX_EPHEMERAL_SNAPSHOT_CHARS),
    });
    if (!sent) this.debug('MacLink chat ephemeral frame was not delivered');
  }

  private async sendDurable(peerId: PeerDeviceId, type: string, body: unknown): Promise<boolean> {
    if (!this.link.peer(peerId) || !this.relay.pairedPeerCanUseThisMac(peerId)) return false;
    try { await this.link.send(peerId, MAC_LINK_CHAT_REPLY_CHANNEL, type, body); return true }
    catch { this.debug(`MacLink chat ${ type } frame could not be queued`); return false }
  }

  private clearPeer(peerId: PeerDeviceId): void {
    for (const threadId of this.routesByPeer.get(peerId) ?? []) this.relay.clearPairedPeerRoute(peerId, threadId);
    this.routesByPeer.delete(peerId);
    for (const key of this.inboundStreamOffsets.keys()) if (key.startsWith(`${ peerId }:`)) this.inboundStreamOffsets.delete(key);
    for (const key of this.outboundStreamOffsets.keys()) if (key.startsWith(`${ peerId }:`)) this.outboundStreamOffsets.delete(key);
    for (const key of this.inFlightEnvelopes.keys()) if (key.startsWith(`${ peerId }:`)) this.inFlightEnvelopes.delete(key);
    for (const key of this.consumedEnvelopes.keys()) if (key.startsWith(`${ peerId }:`)) this.consumedEnvelopes.delete(key);
    for (const key of this.threadTails.keys()) if (key.startsWith(`${ peerId }:`)) this.threadTails.delete(key);
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
