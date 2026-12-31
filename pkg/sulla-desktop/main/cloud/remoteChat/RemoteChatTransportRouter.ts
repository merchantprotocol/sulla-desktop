// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RemoteChatViewer } from './RemoteChatViewer';
import type { MacLink } from '@pkg/main/macLink/MacLinkContract';
import { MacLinkChatEgressGuard } from '@pkg/main/macLink/chat/MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from '@pkg/main/macLink/chat/MacLinkChatHistoryRedactor';
import { MacLinkChatHistoryRepository } from '@pkg/main/macLink/chat/Repositories/MacLinkChatHistoryRepository';
import { MacLinkChatHost } from '@pkg/main/macLink/chat/MacLinkChatHost';
import { MacLinkChatMetrics } from '@pkg/main/macLink/chat/MacLinkChatMetrics';
import { MacLinkChatViewer } from './MacLinkChatViewer';
import type { DesktopRelayClient } from '@pkg/main/cloud/relay/DesktopRelayClient';
import Logging from '@pkg/utils/logging';

type Frame = Record<string, unknown>;
type Scope = { accountId: string; workspaceId: string; deviceId?: string };
type HistoryReply = ReturnType<RemoteChatViewer['history']> extends Promise<infer T> ? T : never;
export type RemoteChatRouterDependencies = { resolveLink(): MacLink; resolveRelay(): DesktopRelayClient };

/** Selects exactly one transport for each command: paired devices use MacLink; others keep Cloud relay. */
export class RemoteChatTransportRouter {
  private link?: MacLink;
  private relay?: DesktopRelayClient;
  private macViewer?: MacLinkChatViewer;
  private host?: MacLinkChatHost;
  private guard?: MacLinkChatEgressGuard;
  private redactor?: MacLinkChatHistoryRedactor;
  private lastCloudScope?: Scope;

  constructor(private readonly cloud: RemoteChatViewer, private readonly emit: (frame: Frame) => void,
    private readonly dependencies: RemoteChatRouterDependencies) {}

  private ensureMacLink(): { link: MacLink; relay: DesktopRelayClient; viewer: MacLinkChatViewer } {
    const link = this.dependencies.resolveLink();
    const relay = this.dependencies.resolveRelay();
    if (this.link !== link || this.relay !== relay || !this.macViewer) {
      this.stopMacLinkHost();
      this.macViewer?.dispose();
      const metrics = new MacLinkChatMetrics(() => Date.now(), line => Logging.background.debug(line));
      const guard = new MacLinkChatEgressGuard();
      const redactor = new MacLinkChatHistoryRedactor(guard);
      this.guard = guard;
      this.redactor = redactor;
      this.macViewer = new MacLinkChatViewer(link, this.emit, guard, metrics,
        line => Logging.background.debug(line), peerId => relay.pairedPeerAuthorized(peerId) && !!link.peer(peerId)?.grants.thisMacCanUse);
      this.macViewer.start();
      this.link = link;
      this.relay = relay;
    }
    return { link, relay, viewer: this.macViewer };
  }

  /** Called by the startup lifecycle after MacLinkRegistry has installed the real link. */
  startMacLinkHost(): void {
    const { link, relay, viewer } = this.ensureMacLink();
    if (this.host) return;
    if (!this.guard || !this.redactor) return;
    this.host = new MacLinkChatHost(link, relay,
      new MacLinkChatHistoryRepository(undefined, this.guard, this.redactor), viewer, this.guard, this.redactor,
      line => Logging.background.debug(line));
    this.host.start();
  }

  stopMacLinkHost(): void {
    this.host?.dispose();
    this.host = undefined;
  }

  async connect(): Promise<Scope | null> {
    const { link } = this.ensureMacLink();
    try {
      await this.cloud.connect();
      const scope = this.cloud.context();
      if (scope) this.lastCloudScope = scope;
      if (scope) return scope;
    } catch { /* Paired MacLink remains usable without a Cloud socket. */ }
    if (!link.peers().length) return null;
    return this.lastCloudScope ?? {
      accountId: `mac-link:${ link.localDeviceId() }`, workspaceId: 'mac-link', deviceId: link.localDeviceId(),
    };
  }

  send(frame: Frame): Promise<boolean> {
    const { link, relay, viewer } = this.ensureMacLink();
    const target = typeof frame.targetDeviceId === 'string' ? frame.targetDeviceId : '';
    const linkPeer = !!target && !!link.peer(target);
    if (frame.route === 'mac-link' || linkPeer) {
      if (!target || !linkPeer || !relay.pairedPeerAuthorized(target) || !link.peer(target)?.grants.thisMacCanUse) return Promise.resolve(false);
      return viewer.send(frame);
    }
    if (target && relay.pairedPeerRevokedOrUnconfigured(target)) return Promise.resolve(false);
    return this.cloud.send(frame);
  }

  /** Cloud inventory can list same-account hosts; only non-paired, non-revoked devices reach the capsule. */
  emitCloudFrame(frame: Frame): void {
    const { link, relay } = this.ensureMacLink();
    if (frame.type === 'relay_inventory_device' && this.isRecord(frame.device)
        && typeof frame.device.id === 'string' && !this.allowCloudInventoryDevice(link, relay, frame.device.id)) return;
    if (frame.type === 'relay_inventory_complete' && Array.isArray(frame.offline)) {
      frame = { ...frame, offline: frame.offline.filter((id): id is string => typeof id === 'string' && this.allowCloudInventoryDevice(link, relay, id)) };
    }
    this.emit({ ...frame, transport: 'cloud' });
  }

  history(thread: unknown, cursor: unknown, ids: unknown, reconcileOnly: unknown): Promise<HistoryReply> {
    const { viewer } = this.ensureMacLink();
    if (typeof thread === 'string' && viewer.hasThread(thread)) {
      return viewer.history(thread, typeof cursor === 'string' ? cursor : '', Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [], reconcileOnly === true) as Promise<HistoryReply>;
    }
    return this.cloud.history(thread, cursor, ids, reconcileOnly) as Promise<HistoryReply>;
  }

  checkIdentity(): Promise<unknown> { return this.cloud.checkIdentity() }

  metrics(): ReturnType<MacLinkChatMetrics['snapshot']> { return this.ensureMacLink().viewer.metricsSnapshot() }

  reset(invalidate = false): void {
    this.cloud.reset(invalidate);
    if (invalidate) this.lastCloudScope = undefined;
  }

  private allowCloudInventoryDevice(link: MacLink, relay: DesktopRelayClient, deviceId: string): boolean {
    return !link.peer(deviceId) && !relay.pairedPeerKnown(deviceId) && !relay.pairedPeerRevokedOrUnconfigured(deviceId);
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
