// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { logVoiceSpan, voiceTurnRoute } from '@pkg/agent/utils/voiceTurn';
import { describeTurnForAgent, normalizeMobileContent, transcriptText, type NormalizedMobileTurn } from '@pkg/main/mobileRelayContent';

import { MOBILE_RELAY_CHANNEL, type DesktopRelayAgentBridge } from './DesktopRelayAgentBridge';
import type { DesktopRelayConversationOutbox } from './DesktopRelayConversationOutbox';
import type { DesktopRelayAgentChannel, DesktopRelayChatPorts, DesktopRelayLog, RelayFrameSink, RelayIncomingFrame, ScopedRelayBinding } from './DesktopRelayPorts';
import type { DesktopRelayTurnScribe } from './DesktopRelayTurnScribe';
import type { PeerDirectory } from '@pkg/main/macLink/PeerDirectory';
import type { MacLinkChatDispatchRepository } from '@pkg/main/macLink/chat/Repositories/MacLinkChatDispatchRepository';

/** The desktop identity the handlers stamp on cards; resolved lazily for secure-channel commands. */
export interface DesktopRelayIdentity {
  deviceId: string;
}

/**
 * Handles mobile chat, inject, cancel and companion requests, from the relay
 * room or the secure desktop channel. The relay is a pure bridge: a chat
 * becomes a `user_message` on the local `mobile-relay` channel and runs
 * through the normal agent loop (same AgentNode, strip and tools).
 */
export class DesktopRelayRequestHandlers {
  private readonly preparing = new Map<string, { id: string; stopped: boolean }>();
  private readonly claims = new Map<string, Promise<void>>();
  private readonly pairedRoutes = new Map<string, string>();
  private readonly pairedDispatchDrains = new Set<string>();

  private validId(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
  }

  constructor(
    private readonly identity: DesktopRelayIdentity,
    private readonly resolveDeviceId: () => Promise<string>,
    private readonly outbox: DesktopRelayConversationOutbox,
    private readonly bridge: DesktopRelayAgentBridge,
    private readonly scribe: DesktopRelayTurnScribe,
    private readonly channel: () => DesktopRelayAgentChannel,
    private readonly chat: DesktopRelayChatPorts,
    private readonly log: DesktopRelayLog,
    private peerDirectory?: Pick<PeerDirectory, 'get'>,
    private readonly pairedDispatches?: MacLinkChatDispatchRepository,
  ) {}

  setPeerDirectory(directory: Pick<PeerDirectory, 'get'>): void { this.peerDirectory = directory }

  /**
   * Entry point for commands that arrived over the secure desktop channel and
   * were already verified by secureChannel.ts. `reply` delivers conversation
   * frames to the client(s) following that conversation; `respond` answers
   * this one request (companion responses, validation errors).
   */
  async handleRemoteCommand(msg: RelayIncomingFrame, reply: RelayFrameSink, respond: RelayFrameSink): Promise<void> {
    if (!this.identity.deviceId) this.identity.deviceId = await this.resolveDeviceId();
    if (msg.conversationId?.startsWith('remote_') || String(msg.params?.conversationId ?? '').startsWith('remote_')) return;
    if (msg.type === 'companion_request') {
      if (!msg.requestId) return;
      const threadId = typeof msg.params?.conversationId === 'string' ? msg.params.conversationId : '';
      if (threadId) this.outbox.setSecureRoute(threadId, reply);
      await this.companion(msg, respond);
      return;
    }
    const conversationId = msg.conversationId;
    if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 200) {
      respond({ type: 'error', reason: 'missing_conversation_id', userMessageId: msg.userMessageId });
      return;
    }
    this.outbox.setSecureRoute(conversationId, reply);
    if (msg.type === 'chat') await this.handleChat(msg, frame => respond({ ...frame, conversationId, deviceId: this.identity.deviceId }));
    else if (msg.type === 'cancel') this.handleCancel(msg);
    else if (msg.type === 'inject') await this.handleInject(msg);
  }

  async companion(msg: RelayIncomingFrame, respond: RelayFrameSink): Promise<void> {
    try {
      const result = msg.method === 'chat.runs'
        ? { conversations: this.outbox.activeConversationIds().filter(id => !id.startsWith('remote_')) }
        : await this.chat.companionRequest(msg.method || '', msg.params || {},
          msg.method === 'chat.answer' || msg.method === 'decisions.resolve' ? { kind: 'human' } : undefined);
      if (msg.method === 'chat.answer' || (msg.method === 'decisions.resolve' && (result as any)?.settled)) {
        const threadId = String(msg.params?.conversationId || '');
        const content = JSON.stringify({ sullaCard: { version: 1, kind: 'decision_result', deviceId: this.identity.deviceId, content: 'Your response was received.', answeredId: msg.params?.id, answers: msg.params?.answers, decision: msg.params?.decision || msg.params?.action } });
        const id = await this.scribe.scribeDerived(threadId, 'tool', content);
        this.outbox.sendChatFrame(threadId, { type: 'card', content, id });
      }
      respond({ type: 'companion_response', requestId: msg.requestId, result });
    } catch (error) {
      respond({ type: 'companion_response', requestId: msg.requestId, error: error instanceof Error ? error.message : 'Request failed' });
    }
  }

  async handleInventory(msg: RelayIncomingFrame): Promise<void> {
    if (!msg.relayRequest || !msg.viewerId || !msg.viewerKey || !this.validId(msg.workspaceId)
        || msg.accountId !== await this.chat.currentRelayAccount?.()
        || !msg.targetDeviceId || msg.targetDeviceId !== await this.resolveDeviceId()) return;
    if (!msg.accountId) return;
    const scope = { accountId: msg.accountId, workspaceId: msg.workspaceId, hostDeviceId: msg.targetDeviceId };
    const allowed = !this.isRevokedCloudViewer(msg.viewerId)
      && await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey) === true;
    const models = allowed ? await this.chat.modelCapabilities?.().catch(() => []) ?? [] : [];
    const consent = allowed && await this.chat.allowScopedHistory?.() === true;
    const threads = consent ? await this.chat.discoverThreads?.(scope).catch(() => []) ?? [] : [];
    const currentConsent = threads.length > 0 && await this.chat.allowScopedHistory?.() === true;
    const current = allowed && !this.isRevokedCloudViewer(msg.viewerId)
      && await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey) === true
      && msg.accountId === await this.chat.currentRelayAccount?.();
    this.outbox.send({ type: 'relay_inventory_result', relayScope: 'v1', relayRequest: msg.relayRequest,
      allowed: current, models: current ? models : [], threads: current && currentConsent ? threads : [] });
  }

  async handleScopedCommand(msg: RelayIncomingFrame): Promise<void> {
    const thread = msg.conversationId;
    if (!thread || !/^remote_[A-Za-z0-9_-]{12,180}$/.test(thread)
        || !msg.relayRequest || !msg.viewerId || !msg.viewerKey) return;
    const respond: RelayFrameSink = frame => this.outbox.sendScoped(thread, frame, msg.relayRequest);
    const accountId = await this.chat.currentRelayAccount?.();
    const hostDeviceId = await this.resolveDeviceId();
    if (this.isRevokedCloudViewer(msg.viewerId)) {
      respond({ type: 'error', reason: 'peer_revoked', definitelyNotAccepted: true });
      return;
    }
    if (!accountId || msg.accountId !== accountId || !this.validId(msg.workspaceId)
        || !hostDeviceId || msg.targetDeviceId !== hostDeviceId
        || !await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey)) {
      respond({ type: 'error', reason: 'thread_not_authorized', definitelyNotAccepted: true });
      return;
    }
    const scope = { accountId, workspaceId: msg.workspaceId, hostDeviceId };
    if (msg.type === 'relay_admit') {
      if (await this.chat.admitRelayThread?.(thread, false, scope)) respond({ type: 'relay_admitted' });
      else respond({ type: 'error', reason: 'thread_not_authorized' });
    }
    if (msg.type === 'chat') await this.handleChat(msg, respond, scope);
    if (msg.type === 'cancel') {
      if (await this.chat.admitRelayThread?.(thread, true, scope)) this.handleCancel(msg, respond);
      else respond({ type: 'error', reason: 'thread_not_authorized' });
    }
    if (msg.type === 'relay_history_check') {
      const allowed = await this.chat.admitRelayThread?.(thread, true, scope)
        && await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey)
        && await this.chat.allowScopedHistory?.()
        && accountId === await this.chat.currentRelayAccount?.();
      respond({ type: allowed ? 'relay_history_allowed' : 'error', reason: allowed ? undefined : 'thread_not_authorized' });
    }
    if (msg.type === 'relay_receipt' && this.validId(msg.userMessageId)) {
      const accepted = await this.chat.hasScopedReceipt?.(thread, msg.userMessageId, scope) === true;
      if (await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey)) {
        respond({ type: 'relay_receipt', accepted, userMessageId: msg.userMessageId, clientRunId: msg.userMessageId });
      }
    }
    if (msg.type === 'relay_subscribe') {
      if (await this.chat.admitRelayThread?.(thread, true, scope) && await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey)) {
        respond({ type: 'relay_subscribed', clientRunId: this.outbox.activeRun(thread) });
      }
      else respond({ type: 'error', reason: 'thread_not_authorized' });
    }
  }

  /** Context used to isolate direct MacLink threads from Cloud-scoped history. */
  async pairedPeerChatContext(peerDeviceId: string): Promise<ScopedRelayBinding | undefined> {
    if (!this.validId(peerDeviceId)) return undefined;
    const peer = this.peerDirectory?.get(peerDeviceId);
    if (!peer || peer.revokedAt) return undefined;
    const [accountId, hostDeviceId] = await Promise.all([this.chat.currentRelayAccount?.(), this.resolveDeviceId()]);
    if (!accountId || !hostDeviceId || hostDeviceId === peerDeviceId) return undefined;
    return { accountId, workspaceId: `mac-link:${ peerDeviceId }`, hostDeviceId };
  }

  async pairedPeerChatInventory(peerDeviceId: string): Promise<{ models: readonly { providerId: string; modelId: string }[]; threads: { id: string; updatedAt: number }[] } | undefined> {
    const context = await this.pairedPeerChatContext(peerDeviceId);
    if (!context) return undefined;
    const models = await this.chat.modelCapabilities?.().catch(() => []) ?? [];
    const threads = await this.chat.discoverThreads?.(context).catch(() => []) ?? [];
    return { models, threads };
  }

  /** Authenticated MacLink entry point; paired identity comes from the link envelope, never caller-supplied Cloud claims. */
  async handlePairedPeerCommand(peerDeviceId: string, msg: RelayIncomingFrame, reply: RelayFrameSink): Promise<void> {
    if (!this.pairedPeerCanUseThisMac(peerDeviceId)) return;
    const localDeviceId = await this.resolveDeviceId();
    const conversationId = typeof msg.conversationId === 'string' ? msg.conversationId : '';
    const context = await this.pairedPeerChatContext(peerDeviceId);
    const respond: RelayFrameSink = frame => reply({ ...frame,
      ...(conversationId ? { conversationId } : {}), deviceId: localDeviceId });
    if (!context || !conversationId || !/^remote_[A-Za-z0-9_-]{12,180}$/.test(conversationId)
        || msg.targetDeviceId !== localDeviceId) {
      respond({ type: 'error', reason: 'thread_not_authorized', definitelyNotAccepted: true, userMessageId: msg.userMessageId });
      return;
    }
    if (msg.type === 'chat') {
      const chat = msg.messages ? msg : { ...msg, messages: [{ role: 'user' as const, content: msg.text ?? '' }] };
      this.bindPairedRoute(peerDeviceId, conversationId, reply);
      await this.enqueuePairedChat(peerDeviceId, chat, context, respond);
      return;
    }
    if (msg.type === 'relay_subscribe') {
      if (await this.chat.admitRelayThread?.(conversationId, true, context)) {
        this.bindPairedRoute(peerDeviceId, conversationId, reply);
        respond({ type: 'relay_subscribed', subscriptionId: msg.requestId, clientRunId: this.outbox.activeRun(conversationId) });
        this.drainPairedDispatch(peerDeviceId, conversationId);
      } else respond({ type: 'error', reason: 'thread_not_authorized', subscriptionId: msg.requestId });
      return;
    }
    if (msg.type === 'relay_receipt' && this.validId(msg.userMessageId)) {
      const accepted = await this.chat.hasScopedReceipt?.(conversationId, msg.userMessageId, context) === true;
      respond({ type: 'relay_receipt', accepted, userMessageId: msg.userMessageId, clientRunId: accepted ? msg.userMessageId : undefined });
      return;
    }
    if (msg.type === 'cancel') {
      if (await this.chat.admitRelayThread?.(conversationId, true, context)) {
        this.bindPairedRoute(peerDeviceId, conversationId, reply);
        const hostDeviceId = context.hostDeviceId;
        const activeRun = this.outbox.activeRun(conversationId);
        if (activeRun === msg.clientRunId) {
          await respond({ type: 'ack', userMessageId: msg.clientRunId, clientRunId: msg.clientRunId });
          queueMicrotask(() => this.handleCancel(msg, respond));
        } else if (this.pairedDispatches) {
          await respond({ type: 'ack', userMessageId: msg.clientRunId, clientRunId: msg.clientRunId });
          void this.pairedDispatches.cancelPending(hostDeviceId, conversationId, String(msg.clientRunId ?? ''))
            .then(cancelled => cancelled
              ? respond({ type: 'stopped', clientRunId: msg.clientRunId, userMessageId: msg.clientRunId, outcome: 'stopped' })
              : respond({ type: 'error', reason: 'stale_run', clientRunId: msg.clientRunId }))
            .catch(() => respond({ type: 'error', reason: 'cancel_unavailable', clientRunId: msg.clientRunId }));
        } else respond({ type: 'error', reason: 'stale_run', clientRunId: msg.clientRunId });
      } else respond({ type: 'error', reason: 'thread_not_authorized', clientRunId: msg.clientRunId });
      return;
    }
    if (msg.type === 'relay_unsubscribe') this.clearPairedPeerRoute(peerDeviceId, conversationId);
  }

  pairedPeerAuthorized(peerDeviceId: string): boolean {
    const peer = this.peerDirectory?.get(peerDeviceId);
    return !!peer && !peer.revokedAt;
  }

  pairedPeerCanUseThisMac(peerDeviceId: string): boolean {
    const peer = this.peerDirectory?.get(peerDeviceId);
    return !!peer && !peer.revokedAt && peer.grants.useThisMac;
  }

  pairedPeerKnown(peerDeviceId: string): boolean {
    return !!this.peerDirectory?.get(peerDeviceId) || this.chat.isPairedMacViewer?.(peerDeviceId) === true;
  }

  pairedPeerRevokedOrUnconfigured(peerDeviceId: string): boolean {
    return this.isPeerRevokedOrUnconfiguredPaired(peerDeviceId);
  }

  private async enqueuePairedChat(
    peerDeviceId: string,
    msg: RelayIncomingFrame,
    scope: ScopedRelayBinding,
    respond: RelayFrameSink,
  ): Promise<void> {
    const conversationId = typeof msg.conversationId === 'string' ? msg.conversationId : '';
    const id = msg.userMessageId;
    const identity = { userMessageId: id, clientRunId: id };
    const reject = (reason: string) => respond({ type: 'error', reason, ...identity, definitelyNotAccepted: true });
    if (!this.validId(conversationId) || !this.validId(id)) return reject('missing_user_message_id');
    if (!this.pairedDispatches) return reject('dispatch_queue_unavailable');
    if (this.chat.admitRelayThread && !await this.chat.admitRelayThread(conversationId, false, scope)) return reject('thread_not_authorized');
    const messages = Array.isArray(msg.messages) ? msg.messages : [];
    const turn = normalizeMobileContent([...messages].reverse().find(message => message?.role === 'user')?.content);
    if (!turn.text && !turn.files.length) return reject('empty_user_message');
    if (turn.files.length) return reject('unsupported_attachments');
    let selection: Awaited<ReturnType<DesktopRelayChatPorts['validateSelection']>>;
    try { selection = await this.chat.validateSelection(msg) }
    catch { return reject('selection_unavailable') }
    if ((['providerId', 'modelId', 'agentId'] as const).some(key => msg[key] != null && msg[key] !== (selection as Record<string, unknown>)[key])) {
      return reject('selection_unavailable');
    }
    if (!selection.providerId || !selection.modelId) return reject('selection_unavailable');
    const content = transcriptText(turn);
    let acceptance: 'accepted' | 'duplicate' | 'conflict';
    try {
      acceptance = await this.scribe.acceptUserTurn(conversationId, id, content, scope, undefined, {
        hostDeviceId: scope.hostDeviceId, peerDeviceId,
        providerId: selection.providerId, modelId: selection.modelId,
        ...(selection.agentId ? { agentId: selection.agentId } : {}),
      });
    } catch { return reject('acceptance_unavailable') }
    if (acceptance === 'conflict') return reject('message_identity_conflict');
    this.bridge.ensureBridged();
    await respond({ type: 'ack', ...identity, ...(acceptance === 'duplicate' ? { duplicate: true } : {}) });
    this.drainPairedDispatch(peerDeviceId, conversationId);
  }

  private drainPairedDispatch(peerDeviceId: string, conversationId: string): void {
    if (!this.pairedDispatches) return;
    const drainKey = `${ peerDeviceId }:${ conversationId }`;
    if (this.pairedDispatchDrains.has(drainKey)) return;
    this.pairedDispatchDrains.add(drainKey);
    void this.runPairedDispatchQueue(peerDeviceId, conversationId)
      .catch(() => this.log.warn('[DesktopRelay] Paired chat dispatch queue failed'))
      .finally(() => this.pairedDispatchDrains.delete(drainKey));
  }

  private async runPairedDispatchQueue(peerDeviceId: string, conversationId: string): Promise<void> {
    if (!this.pairedDispatches) return;
    const hostDeviceId = await this.resolveDeviceId();
    for (let count = 0; count < 64; count++) {
      if (this.outbox.activeRun(conversationId)) await this.outbox.waitForIdle(conversationId);
      const item = (await this.pairedDispatches.pending(hostDeviceId, conversationId))
        .find(candidate => candidate.peerDeviceId === peerDeviceId);
      if (!item || !this.pairedPeerCanUseThisMac(peerDeviceId)) return;
      if (this.outbox.activeRun(conversationId)) continue;
      this.bridge.ensureBridged();
      this.outbox.registerRun(conversationId, item.sendId);
      this.outbox.beginRun(conversationId);
      try {
        this.channel().send(MOBILE_RELAY_CHANNEL, {
          type: 'user_message',
          data: {
            content: item.content, threadId: conversationId, relayRunId: item.sendId,
            humanSend: { sendId: item.sendId, route: 'idle', path: 'queued', enqueuedAtMs: Date.now() },
            metadata: {
              source: 'mobile-relay', inputSource: 'keyboard', conversationId,
              providerId: item.providerId, modelId: item.modelId,
              ...(item.agentId ? { agentId: item.agentId } : {}),
              inputProducerId: this.scribe.inputProducerId(conversationId, item.sendId),
            },
          },
          timestamp: Date.now(),
        });
      } catch {
        this.outbox.completeRun(conversationId, { type: 'error', reason: 'dispatch_unavailable', ...{ userMessageId: item.sendId, clientRunId: item.sendId } });
        return;
      }
    }
  }

  clearPairedPeerRoute(peerDeviceId: string, conversationId: string): void {
    if (this.pairedRoutes.get(conversationId) !== peerDeviceId) return;
    this.pairedRoutes.delete(conversationId);
    this.outbox.clearSecureRoute(conversationId);
  }

  private bindPairedRoute(peerDeviceId: string, conversationId: string, reply: RelayFrameSink): void {
    this.pairedRoutes.set(conversationId, peerDeviceId);
    this.outbox.setSecureRoute(conversationId, reply);
  }

  private isPeerRevokedOrUnconfiguredPaired(peerDeviceId: string): boolean {
    const peer = this.peerDirectory?.get(peerDeviceId);
    if (peer) return !!peer.revokedAt;
    return !this.peerDirectory && this.chat.isPairedMacViewer?.(peerDeviceId) === true;
  }

  /** Cloud viewer ids share the paired device-id namespace, but only a durable directory record makes that mapping authoritative. */
  private pairedDeviceIdForCloudViewer(viewerId: unknown): string | undefined {
    if (!this.validId(viewerId)) return undefined;
    const peer = this.peerDirectory?.get(viewerId);
    if (peer) return peer.deviceId;
    // During startup before pairing services install their durable directory,
    // retain the existing legacy paired-viewer refusal path.
    return !this.peerDirectory && this.chat.isPairedMacViewer?.(viewerId) === true ? viewerId : undefined;
  }

  private isRevokedCloudViewer(viewerId: unknown): boolean {
    const peerDeviceId = this.pairedDeviceIdForCloudViewer(viewerId);
    return !!peerDeviceId && this.isPeerRevokedOrUnconfiguredPaired(peerDeviceId);
  }

  handleCancel(msg: RelayIncomingFrame, respond?: RelayFrameSink): void {
    const conversationId = msg.conversationId;
    const runId = msg.clientRunId || msg.userMessageId;
    if (!conversationId || !runId || this.outbox.activeRun(conversationId) !== runId) {
      respond?.({ type: 'error', reason: 'stale_run', clientRunId: runId });
      return;
    }
    const preparing = this.preparing.get(conversationId);
    if (preparing?.id === runId) preparing.stopped = true;
    else this.channel().send(MOBILE_RELAY_CHANNEL, {
      type: 'stop_run', data: { threadId: conversationId, relayRunId: runId }, timestamp: Date.now(),
    });
    // Request acknowledgment isn't a terminal event. The backend emits the
    // exact run's settled result after its execution has actually unwound.
    respond?.({ type: 'relay_cancel_requested', clientRunId: runId });
  }

  /** Mobile sent a mid-run message: inject it without aborting; the agent picks it up at the next loop boundary. */
  async handleInject(msg: RelayIncomingFrame): Promise<void> {
    const lastUser = (msg.messages ?? []).slice().reverse().find((m: any) => m.role === 'user');
    const turn = normalizeMobileContent(lastUser?.content);
    if (!turn.text && !turn.files.length) return;
    const conversationId = msg.conversationId;
    if (!conversationId) {
      this.log.warn('[DesktopRelay] Rejecting inject without conversationId');
      this.outbox.sendMissingConversationError(msg.userMessageId);
      return;
    }
    this.log.log(`[DesktopRelay] Inject received for conversationId=${ conversationId ?? '(none)' }`);
    const relayRunId = this.outbox.activeRun(conversationId);
    if (!relayRunId) return;
    const selection = await this.chat.validateSelection(msg);
    if (this.outbox.activeRun(conversationId) !== relayRunId) return;
    const savedPaths = await this.saveAttachments(conversationId, msg.userMessageId, turn);
    // Injected mid-run turns are part of the conversation record too.
    await this.scribe.scribe(conversationId, 'user', transcriptText(turn), { id: msg.userMessageId });
    this.channel().send(MOBILE_RELAY_CHANNEL, {
      type: 'inject_message',
      data: {
        content:  describeTurnForAgent(turn, savedPaths),
        threadId: conversationId,
        relayRunId,
        metadata: {
          source:      'mobile-relay',
          inputSource: 'keyboard',
          conversationId,
          ...selection,
          ...(turn.images.length ? { attachments: turn.images } : {}),
        },
      },
      timestamp: Date.now(),
    });
  }

  /** Bridge a mobile chat request onto the local agent channel. */
  async handleChat(msg: RelayIncomingFrame, origin?: RelayFrameSink, scope?: ScopedRelayBinding): Promise<void> {
    const conversationId = msg.conversationId;
    if (!this.validId(conversationId)) {
      this.outbox.sendMissingConversationError(msg.userMessageId);
      return;
    }
    const respond = origin ?? (frame => this.outbox.sendChatFrame(conversationId, frame));
    const id = msg.userMessageId;
    if (!this.validId(id)) {
      respond({ type: 'error', reason: 'missing_user_message_id', ...(scope ? { definitelyNotAccepted: true } : {}) });
      return;
    }
    // Mobile already uses the persisted message ID as its clientRunId. Use
    // that canonical identity even if a retry supplies a different hint.
    const identity = { userMessageId: id, clientRunId: id };
    let enteredCommit = false;
    const error = (reason: string) => respond({
      type: 'error', reason, ...identity, ...(scope && !enteredCommit ? { definitelyNotAccepted: true } : {}),
    });
    const messages = Array.isArray(msg.messages) ? msg.messages : [];
    const turn = normalizeMobileContent([...messages].reverse().find(m => m?.role === 'user')?.content);
    if (!turn.text && !turn.files.length) return error('empty_user_message');
    if (scope && turn.files.length) return error('unsupported_attachments');

    while (this.claims.has(conversationId)) {
      await this.claims.get(conversationId);
    }
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve });
    this.claims.set(conversationId, settled);
    try {
      if (this.chat.admitRelayThread && !await this.chat.admitRelayThread(conversationId, false, scope)) {
        this.log.warn(`[DesktopRelay] Chat admission rejected: thread_not_authorized conversationId=${ conversationId }`);
        return error('thread_not_authorized');
      }
      const voiceRoute = voiceTurnRoute(msg);
      const selection = voiceRoute ?? await this.chat.validateSelection(msg);
      if (msg.relayScope && (['providerId', 'modelId', 'agentId'] as const).some(key =>
        msg[key] != null && msg[key] !== (selection as Record<string, unknown>)[key])) return error('selection_unavailable');
      // A mobile send can race the previous run's terminal frame (the phone
      // sends cancel, then queues the replacement turn). Wait for that run to
      // settle instead of rejecting the continuation as thread_busy.
      await this.outbox.waitForIdle(conversationId);
      // Recheck scoped access after asynchronous validation and the wait above.
      if (msg.relayScope && (!msg.viewerId || !msg.viewerKey || !await this.chat.approveViewer?.(msg.viewerId, msg.viewerKey))) {
        return error('thread_not_authorized');
      }
      const binding = scope && msg.viewerId && msg.viewerKey ? { ...scope, viewerId: msg.viewerId, viewerKey: msg.viewerKey } : undefined;
      const delivery = binding && await this.chat.allowScopedHistory?.() === true ? { ...binding, run: id } : undefined;
      enteredCommit = true;
      const acceptance = await this.scribe.acceptUserTurn(conversationId, id, transcriptText(turn), scope, delivery);
      if (acceptance === 'conflict') {
        this.log.warn(`[DesktopRelay] Chat acceptance rejected: message_identity_conflict conversationId=${ conversationId }`);
        return error('message_identity_conflict');
      }
      if (acceptance === 'duplicate') {
        respond({ type: 'ack', duplicate: true, ...identity });
        return;
      }

      const preparation = { id, stopped: false };
      this.preparing.set(conversationId, preparation);
      this.bridge.ensureBridged();
      this.outbox.registerRun(conversationId, id, binding);
      this.outbox.beginRun(conversationId);
      respond({ type: 'ack', ...identity });
      // Attachment writes are effects of the durable claim winner only.
      const savedPaths = await this.saveAttachments(conversationId, id, turn);
      this.preparing.delete(conversationId);
      if (preparation.stopped) {
        this.channel().send(MOBILE_RELAY_CHANNEL, {
          type: 'relay_dispatch_complete', data: { thread_id: conversationId, relayRunId: id, outcome: 'stopped' },
        });
        return;
      }
      logVoiceSpan(voiceRoute?.voiceTurnId, 'desktop.relay_received');
      this.channel().send(MOBILE_RELAY_CHANNEL, {
        type: 'user_message',
        data: {
          content: describeTurnForAgent(turn, savedPaths),
          threadId: conversationId,
          relayRunId: id,
          metadata: {
            source: 'mobile-relay',
            inputSource: voiceRoute ? 'voice' : 'keyboard',
            conversationId,
            ...selection,
            inputProducerId: this.scribe.inputProducerId(conversationId, id),
            ...(turn.images.length ? { attachments: turn.images } : {}),
          },
        },
        timestamp: Date.now(),
      });
    } catch {
      this.log.warn('[DesktopRelay] Relay turn could not be accepted or dispatched');
      error('acceptance_unavailable');
    } finally {
      this.preparing.delete(conversationId);
      if (this.claims.get(conversationId) === settled) this.claims.delete(conversationId);
      settle();
    }
  }

  /** Save phone attachments where agent tools can open them; never throws. */
  private async saveAttachments(conversationId: string, messageId: string | undefined, turn: NormalizedMobileTurn): Promise<string[]> {
    if (!turn.files.length) return [];
    try {
      return await this.chat.persistAttachments(conversationId, messageId || String(Date.now()), turn);
    } catch (err) {
      this.log.warn(`[DesktopRelay] Failed to save mobile attachments for ${ conversationId }:`, err);
      return [];
    }
  }
}
