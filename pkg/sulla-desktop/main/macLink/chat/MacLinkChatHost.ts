// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkEnvelope, LinkEphemeralFrame, MacLink, PeerDeviceId } from '../MacLinkContract';
import type { DesktopRelayClient } from '@pkg/main/cloud/relay/DesktopRelayClient';
import type { RelayIncomingFrame } from '@pkg/main/cloud/relay/DesktopRelayPorts';

import { MacLinkChatEgressGuard } from './MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from './MacLinkChatHistoryRedactor';
import type { MacLinkChatHistoryRepository } from './Repositories/MacLinkChatHistoryRepository';
import type { MacLinkChatViewer } from '@pkg/main/cloud/remoteChat/MacLinkChatViewer';

type Frame = Record<string, unknown>;
type Body = Frame;

/** Bridges durable MacLink chat requests into the existing DesktopRelay run/outbox and local history. */
export class MacLinkChatHost {
  private readonly routesByPeer = new Map<PeerDeviceId, Set<string>>();
  private readonly inboundStreamOffsets = new Map<string, number>();
  private readonly outboundStreamOffsets = new Map<string, number>();
  private stopHandler?: () => void;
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
    this.stopEphemeral = this.link.onEphemeral<Body>('chat', frame => this.receiveEphemeral(frame));
    this.stopEvents = this.link.on(event => {
      if (event.type === 'peer-revoked') this.clearPeer(event.deviceId);
    });
  }

  dispose(): void {
    this.stopHandler?.();
    this.stopEphemeral?.();
    this.stopEvents?.();
    this.stopHandler = this.stopEphemeral = this.stopEvents = undefined;
  }

  private async receive(envelope: LinkEnvelope<Body>): Promise<void> {
    const peerId = envelope.from;
    if (!this.link.peer(peerId) || envelope.to !== this.link.localDeviceId()) return;
    if (envelope.type === 'chat.frame' || envelope.type === 'chat.history.page' || envelope.type === 'chat.history.error') {
      this.viewer.receive(peerId, envelope.type, envelope.body);
      return;
    }
    if (envelope.type === 'chat.inventory') { await this.inventory(peerId, envelope.body); return }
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
    if (!this.link.peer(frame.from)) return;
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
      id: this.link.localDeviceId(), name: this.link.peer(peerId)?.name ?? 'Mac',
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
    if (!safePage) return this.sendHistoryError(peerId, requestId, 403);
    await this.sendDurable(peerId, 'chat.history.page', { requestId, page: safePage });
  }

  private async sendHistoryError(peerId: PeerDeviceId, requestId: string, status: number): Promise<void> {
    await this.sendDurable(peerId, 'chat.history.error', { requestId, status });
  }

  private async sendFrame(peerId: PeerDeviceId, value: Frame): Promise<void> {
    const redacted = this.redactor.frame(value);
    const frame = redacted ? this.guard.frame(redacted) : undefined;
    if (!frame) return;
    if (frame.type === 'chunk' || frame.type === 'activity') {
      const streamId = typeof frame.clientRunId === 'string' ? frame.clientRunId : '';
      if (!streamId) return;
      const key = `${ peerId }:${ streamId }`;
      const offset = (this.outboundStreamOffsets.get(key) ?? 0) + 1;
      this.outboundStreamOffsets.set(key, offset);
      const delta = frame.type === 'chunk' && typeof frame.delta === 'string' ? frame.delta
        : frame.type === 'activity' && typeof frame.message === 'string' ? frame.message : undefined;
      if (delta === undefined) return;
      const sent = this.link.sendEphemeral(peerId, 'chat', frame.type === 'chunk' ? 'chat.chunk' : 'chat.activity', { streamId, offset, delta });
      if (!sent) this.debug('MacLink chat ephemeral frame was not delivered');
      return;
    }
    await this.sendDurable(peerId, 'chat.frame', { frame });
    if (['done', 'stopped', 'error'].includes(String(frame.type)) && typeof frame.clientRunId === 'string') {
      this.outboundStreamOffsets.delete(`${ peerId }:${ frame.clientRunId }`);
    }
    if (['done', 'stopped'].includes(String(frame.type)) && typeof frame.conversationId === 'string') {
      // The run-outcome card is committed before the terminal frame. Reconcile after it so it appears live too.
      await this.sendDurable(peerId, 'chat.frame', { frame: { type: 'relay_history_changed', conversationId: frame.conversationId } });
    }
  }

  private async sendDurable(peerId: PeerDeviceId, type: string, body: unknown): Promise<void> {
    if (!this.link.peer(peerId)) return;
    try { await this.link.send(peerId, 'chat', type, body) }
    catch { this.debug('MacLink chat durable frame could not be queued') }
  }

  private clearPeer(peerId: PeerDeviceId): void {
    for (const threadId of this.routesByPeer.get(peerId) ?? []) this.relay.clearPairedPeerRoute(peerId, threadId);
    this.routesByPeer.delete(peerId);
    for (const key of this.inboundStreamOffsets.keys()) if (key.startsWith(`${ peerId }:`)) this.inboundStreamOffsets.delete(key);
    for (const key of this.outboundStreamOffsets.keys()) if (key.startsWith(`${ peerId }:`)) this.outboundStreamOffsets.delete(key);
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
