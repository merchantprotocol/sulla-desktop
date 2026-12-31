// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { MacLinkError, type MacLink, type PeerDeviceId } from '@pkg/main/macLink/MacLinkContract';
import type { MacLinkChatEgressGuard } from '@pkg/main/macLink/chat/MacLinkChatEgressGuard';
import type { MacLinkChatMetrics } from '@pkg/main/macLink/chat/MacLinkChatMetrics';

type Frame = Record<string, unknown>;
type HistoryPage = { messages: unknown[]; removedMessageIds?: string[]; nextCursor: string; hasMore: boolean };
type HistoryReply = { status: number; page?: HistoryPage };
type PendingHistory = { peerId: PeerDeviceId; resolve: (reply: HistoryReply) => void; timer: ReturnType<typeof setTimeout> };

/** Renderer-facing adapter for the existing remote-chat frame protocol over the durable MacLink channel. */
export class MacLinkChatViewer {
  private readonly threadPeers = new Map<string, PeerDeviceId>();
  private readonly pendingHistory = new Map<string, PendingHistory>();
  private readonly streamOffsets = new Map<string, number>();
  private readonly runThreads = new Map<string, string>();

  constructor(
    private readonly link: MacLink,
    private readonly emit: (frame: Frame) => void,
    private readonly guard: MacLinkChatEgressGuard,
    private readonly metrics: MacLinkChatMetrics,
    private readonly debug: (line: string) => void = () => undefined,
  ) {}

  canRoute(frame: Frame): boolean {
    const target = typeof frame.targetDeviceId === 'string' ? frame.targetDeviceId : '';
    return !!target && !!this.link.peer(target);
  }

  async send(frame: Frame): Promise<boolean> {
    const target = typeof frame.targetDeviceId === 'string' ? frame.targetDeviceId : '';
    if (!target || !this.canRoute(frame)) return false;
    if (frame.type === 'maclink_inventory') {
      if (typeof frame.requestId !== 'string') return false;
      return this.sendDurable(target, 'chat.inventory', { requestId: frame.requestId }, frame.requestId, true);
    }
    const conversationId = typeof frame.conversationId === 'string' ? frame.conversationId : '';
    if (!conversationId) return false;
    this.threadPeers.set(conversationId, target);
    switch (frame.type) {
    case 'chat': {
      const command = this.guard.chatCommand(frame, target);
      if (!command) return false;
      const runId = String(command.userMessageId);
      this.runThreads.set(`${ target }:${ runId }`, conversationId);
      this.metrics.sent(runId);
      const sent = await this.sendDurable(target, 'chat.command', command, runId, true);
      if (!sent) {
        this.metrics.complete(runId);
        this.runThreads.delete(`${ target }:${ runId }`);
      }
      return sent;
    }
    case 'relay_subscribe':
      if (typeof frame.subscriptionId !== 'string') return false;
      return this.sendDurable(target, 'chat.subscribe', { conversationId, targetDeviceId: target, subscriptionId: frame.subscriptionId }, frame.subscriptionId, true);
    case 'relay_receipt':
      if (typeof frame.userMessageId !== 'string') return false;
      return this.sendDurable(target, 'chat.receipt', { conversationId, targetDeviceId: target, userMessageId: frame.userMessageId }, undefined, true);
    case 'relay_unsubscribe':
      return this.sendDurable(target, 'chat.unsubscribe', { conversationId, targetDeviceId: target }, undefined, false);
    case 'cancel': {
      if (typeof frame.clientRunId !== 'string') return false;
      this.metrics.stopRequested(frame.clientRunId);
      const sent = await this.sendDurable(target, 'chat.cancel', { conversationId, targetDeviceId: target, clientRunId: frame.clientRunId },
        `cancel:${ conversationId }:${ frame.clientRunId }`, false, true);
      if (!sent) this.metrics.complete(frame.clientRunId);
      return sent;
    }
    default:
      return false;
    }
  }

  hasThread(threadId: string): boolean { return this.threadPeers.has(threadId) }

  async history(thread: string, cursor: string, ids: string[], reconcileOnly: boolean): Promise<HistoryReply> {
    const peerId = this.threadPeers.get(thread);
    if (!peerId) return { status: 404 };
    const requestId = randomUUID();
    const reply = new Promise<HistoryReply>(resolve => {
      const timer = setTimeout(() => {
        this.pendingHistory.delete(requestId);
        resolve({ status: 503 });
      }, 12_000);
      this.pendingHistory.set(requestId, { peerId, resolve, timer });
    });
    const sent = await this.sendDurable(peerId, 'chat.history.request', {
      requestId, conversationId: thread, cursor, ids: ids.slice(0, 96), reconcileOnly: reconcileOnly === true,
    }, requestId, true);
    if (!sent) {
      const pending = this.pendingHistory.get(requestId);
      if (pending) { clearTimeout(pending.timer); this.pendingHistory.delete(requestId); pending.resolve({ status: 503 }); }
    }
    return reply;
  }

  receive(peerId: PeerDeviceId, type: string, body: unknown): void {
    if (!this.link.peer(peerId)) return;
    if (type === 'chat.history.page' || type === 'chat.history.error') {
      if (!this.isRecord(body) || typeof body.requestId !== 'string') return;
      const pending = this.pendingHistory.get(body.requestId);
      if (!pending || pending.peerId !== peerId) return;
      clearTimeout(pending.timer);
      this.pendingHistory.delete(body.requestId);
      pending.resolve(type === 'chat.history.page' && this.isHistoryPage(body.page)
        ? { status: 200, page: body.page }
        : { status: type === 'chat.history.error' && body.status === 403 ? 403 : 503 });
      return;
    }
    if (type === 'chat.frame' && this.isRecord(body)) {
      const frame = this.guard.frame(body.frame);
      if (!frame) return;
      if (frame.type === 'relay_subscribed' && typeof frame.conversationId === 'string' && typeof frame.clientRunId === 'string') {
        this.runThreads.set(`${ peerId }:${ frame.clientRunId }`, frame.conversationId);
      }
      this.recordMetric(frame);
      this.clearStream(frame, peerId);
      this.emit({ ...frame, deviceId: peerId, transport: 'mac-link' });
      return;
    }
    if ((type === 'chat.chunk' || type === 'chat.activity') && this.isRecord(body)) {
      const streamId = typeof body.streamId === 'string' ? body.streamId : '';
      const offset = Number(body.offset);
      const delta = typeof body.delta === 'string' ? this.guard.sanitizeText(body.delta) : undefined;
      if (!streamId || !Number.isSafeInteger(offset) || offset < 1 || delta === undefined) return;
      const key = `${ peerId }:${ streamId }`;
      const previous = this.streamOffsets.get(key) ?? 0;
      if (offset <= previous) return;
      this.streamOffsets.set(key, offset);
      const conversationId = this.runThreads.get(key);
      if (!conversationId) return;
      if (offset !== previous + 1) this.emit({ type: 'relay_history_changed', conversationId, deviceId: peerId, transport: 'mac-link' });
      const frame = type === 'chat.chunk'
        ? { type: 'chunk', conversationId, clientRunId: streamId, delta }
        : { type: 'activity', conversationId, clientRunId: streamId, message: delta };
      this.recordMetric(frame);
      this.emit({ ...frame, deviceId: peerId, transport: 'mac-link' });
    }
  }

  metricsSnapshot(): ReturnType<MacLinkChatMetrics['snapshot']> { return this.metrics.snapshot() }

  private async sendDurable(peerId: PeerDeviceId, type: string, body: unknown, id?: string, requireOnline = false, urgent = false): Promise<boolean> {
    try {
      await this.link.send(peerId, 'chat', type, body, { ...(id ? { id } : {}), ...(requireOnline ? { requireOnline: true } : {}), ...(urgent ? { urgent: true } : {}) });
      return true;
    } catch (error) {
      if (!(error instanceof MacLinkError)) this.debug('MacLink chat request could not be queued');
      return false;
    }
  }

  private recordMetric(frame: Frame): void {
    if (frame.type === 'ack' && typeof frame.clientRunId === 'string') this.metrics.acknowledged(frame.clientRunId);
    if (frame.type === 'chunk' && typeof frame.clientRunId === 'string') this.metrics.firstChunk(frame.clientRunId);
    if (frame.type === 'stopped' && typeof frame.clientRunId === 'string') this.metrics.stopped(frame.clientRunId);
    if (frame.type === 'done' && typeof frame.clientRunId === 'string') this.metrics.complete(frame.clientRunId);
    if (frame.type === 'error' && typeof frame.clientRunId === 'string') this.metrics.complete(frame.clientRunId);
  }

  private clearStream(frame: Frame, peerId: PeerDeviceId): void {
    if (!['done', 'stopped', 'error'].includes(String(frame.type)) || typeof frame.clientRunId !== 'string') return;
    const key = `${ peerId }:${ frame.clientRunId }`;
    this.streamOffsets.delete(key);
    this.runThreads.delete(key);
  }

  private isHistoryPage(value: unknown): value is HistoryPage {
    if (!this.isRecord(value)) return false;
    return Array.isArray(value.messages) && typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && typeof value.hasMore === 'boolean';
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
