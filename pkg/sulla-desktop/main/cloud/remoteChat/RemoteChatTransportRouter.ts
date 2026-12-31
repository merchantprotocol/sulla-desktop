// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { RemoteChatViewer } from './RemoteChatViewer';
import { MacLinkRegistry } from '@pkg/main/macLink/MacLinkRegistry';
import { MacLinkChatEgressGuard } from '@pkg/main/macLink/chat/MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from '@pkg/main/macLink/chat/MacLinkChatHistoryRedactor';
import { MacLinkChatHistoryRepository } from '@pkg/main/macLink/chat/Repositories/MacLinkChatHistoryRepository';
import { MacLinkChatHost } from '@pkg/main/macLink/chat/MacLinkChatHost';
import { MacLinkChatMetrics } from '@pkg/main/macLink/chat/MacLinkChatMetrics';
import { MacLinkChatViewer } from './MacLinkChatViewer';
import { getDesktopRelayClient } from '@pkg/main/desktopRelay';
import Logging from '@pkg/utils/logging';

type Frame = Record<string, unknown>;
type Scope = { accountId: string; workspaceId: string; deviceId?: string };
type HistoryReply = ReturnType<RemoteChatViewer['history']> extends Promise<infer T> ? T : never;

/** Selects exactly one transport for each command: paired devices use MacLink; others keep Cloud relay. */
export class RemoteChatTransportRouter {
  private readonly macViewer: MacLinkChatViewer;
  private readonly host: MacLinkChatHost;
  private readonly link = MacLinkRegistry.instance();
  private readonly relay = getDesktopRelayClient();
  private lastCloudScope?: Scope;

  constructor(private readonly cloud: RemoteChatViewer, private readonly emit: (frame: Frame) => void) {
    const metrics = new MacLinkChatMetrics(() => Date.now(), line => Logging.background.debug(line));
    const guard = new MacLinkChatEgressGuard();
    const redactor = new MacLinkChatHistoryRedactor(guard);
    this.macViewer = new MacLinkChatViewer(this.link, emit, guard, metrics, line => Logging.background.debug(line));
    this.host = new MacLinkChatHost(this.link, this.relay,
      new MacLinkChatHistoryRepository(undefined, guard, redactor), this.macViewer, guard, redactor,
      line => Logging.background.debug(line));
    this.host.start();
  }

  async connect(): Promise<Scope | null> {
    try {
      await this.cloud.connect();
      const scope = this.cloud.context();
      if (scope) this.lastCloudScope = scope;
      if (scope) return scope;
    } catch { /* Paired MacLink remains usable without a Cloud socket. */ }
    if (!this.link.peers().length) return null;
    return this.lastCloudScope ?? {
      accountId: `mac-link:${ this.link.localDeviceId() }`, workspaceId: 'mac-link', deviceId: this.link.localDeviceId(),
    };
  }

  send(frame: Frame): Promise<boolean> {
    const target = typeof frame.targetDeviceId === 'string' ? frame.targetDeviceId : '';
    const linkPeer = !!target && !!this.link.peer(target);
    if (frame.route === 'mac-link' || linkPeer) {
      if (!target || !linkPeer || !this.relay.pairedPeerAuthorized(target)) return Promise.resolve(false);
      return this.macViewer.send(frame);
    }
    if (target && this.relay.pairedPeerRevokedOrUnconfigured(target)) return Promise.resolve(false);
    return this.cloud.send(frame);
  }

  /** Cloud inventory can list same-account Macs; only non-paired, non-revoked devices reach the capsule. */
  emitCloudFrame(frame: Frame): void {
    if (frame.type === 'relay_inventory_device' && this.isRecord(frame.device)
        && typeof frame.device.id === 'string' && !this.allowCloudInventoryDevice(frame.device.id)) return;
    if (frame.type === 'relay_inventory_complete' && Array.isArray(frame.offline)) {
      frame = { ...frame, offline: frame.offline.filter((id): id is string => typeof id === 'string' && this.allowCloudInventoryDevice(id)) };
    }
    this.emit({ ...frame, transport: 'cloud' });
  }

  history(thread: unknown, cursor: unknown, ids: unknown, reconcileOnly: unknown): Promise<HistoryReply> {
    if (typeof thread === 'string' && this.macViewer.hasThread(thread)) {
      return this.macViewer.history(thread, typeof cursor === 'string' ? cursor : '', Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [], reconcileOnly === true) as Promise<HistoryReply>;
    }
    return this.cloud.history(thread, cursor, ids, reconcileOnly) as Promise<HistoryReply>;
  }

  checkIdentity(): Promise<unknown> { return this.cloud.checkIdentity() }

  metrics(): ReturnType<MacLinkChatMetrics['snapshot']> { return this.macViewer.metricsSnapshot() }

  reset(invalidate = false): void {
    this.cloud.reset(invalidate);
    if (invalidate) this.lastCloudScope = undefined;
  }

  private allowCloudInventoryDevice(deviceId: string): boolean {
    return !this.link.peer(deviceId) && !this.relay.pairedPeerKnown(deviceId)
      && !this.relay.pairedPeerRevokedOrUnconfigured(deviceId);
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
