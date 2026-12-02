// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginBoundView, PluginEventHub, PluginViewPort } from './PluginEventHub';
import type { PluginLifecycleService } from './PluginLifecycleService';
import type { PluginPermissionService } from './PluginPermissionService';
import type { PluginThreadProjectionStore } from './PluginThreadProjectionStore';
import type { PluginHostPage, PluginViewHosts } from './PluginViewHosts';

import type { IpcController, IpcRegistrar } from '@pkg/main/ipc/IpcController';
import type {
  PluginBindViewPayload, PluginGrantRestorePayload, PluginGrantRevokePayload, PluginIdPayload, PluginInstallPayload,
  PluginInstallPreviewPayload, PluginProjectionPayload, PluginSetEnabledPayload, PluginUnbindViewPayload,
} from '@pkg/shared/plugins/PluginHostIpc';
import { PLUGIN_VIEW_SLOTS, type PluginViewSlot } from '@pkg/shared/plugins/PluginManifest';

/** The invoke event fields the trust check reads. */
export interface PluginHostInvokeEvent {
  sender:       PluginHostPage;
  senderFrame?: unknown;
}

/** Trusted app window check, like sullaApprovalEvents `trusted()` (main frame of an app:/file: window). */
export interface PluginHostSenderTrust {
  isTrustedHost(event: PluginHostInvokeEvent): boolean;
}

/** A guest webContents as found by id (Electron `webContents.fromId`). */
export interface PluginGuestCandidate {
  readonly hostWebContents: unknown;
  getType(): string;
  isDestroyed(): boolean;
}

export interface PluginGuestLookup {
  fromId(id: number): PluginGuestCandidate | null;
}

/** PR2 PluginViewRegistry: bind/unbind plus the read/push slice. */
export interface PluginViewBinder extends PluginViewPort {
  bind(input: {
    viewId: string; pluginId: string; slot: PluginViewSlot; threadId: string;
    activeVersion: string; permissionHash: string; guest: any; host: any;
  }): PluginBoundView;
  unbind(viewId: string): void;
}

export interface PluginIpcControllerDependencies {
  trust:       PluginHostSenderTrust;
  guests:      PluginGuestLookup;
  views:       PluginViewBinder;
  hosts:       PluginViewHosts;
  events:      PluginEventHub;
  permissions: PluginPermissionService;
  lifecycle:   PluginLifecycleService;
  projection:  PluginThreadProjectionStore;
}

/**
 * Host-facing `plugins:*` channels. Every channel refuses anything but a trusted app window's
 * main frame (so a plugin guest, browser tab or preview can never call them). `bind-view` binds
 * a view only to a live plugin webview of that plugin embedded by the calling page itself.
 */
export class PluginIpcController implements IpcController {
  private static readonly VIEW_SLOTS: ReadonlySet<string> = new Set<string>(PLUGIN_VIEW_SLOTS);
  private static readonly MAX_ID = 256;

  constructor(private readonly ipc: IpcRegistrar, private readonly deps: PluginIpcControllerDependencies) {}

  register(): void {
    const { lifecycle } = this.deps;
    this.handle('plugins:list', () => lifecycle.list());
    this.handle('plugins:set-enabled', (input: PluginSetEnabledPayload) => lifecycle.setEnabled(this.id(input?.id), input?.enabled));
    this.handle('plugins:uninstall', (input: PluginIdPayload) => lifecycle.uninstall(this.id(input?.id)));
    this.handle('plugins:grants-get', (input: PluginIdPayload) => lifecycle.grants(this.id(input?.id)));
    this.handle('plugins:grants-revoke', (input: PluginGrantRevokePayload) => lifecycle.revoke(this.id(input?.id), input?.permission));
    this.handle('plugins:grants-restore', (input: PluginGrantRestorePayload) => lifecycle.restore(this.id(input?.id), input?.permission));
    this.handle('plugins:install-preview', (input: PluginInstallPreviewPayload) => lifecycle.preview(this.text(input?.templateId, 'templateId')));
    this.handle('plugins:install', (input: PluginInstallPayload) => lifecycle.install(this.text(input?.ticketId, 'ticketId')));
    this.handle('plugins:bind-view', (input: PluginBindViewPayload, event) => { this.bind(input, event) });
    this.handle('plugins:unbind-view', (input: PluginUnbindViewPayload, event) => { this.unbind(input, event) });
    this.handle('plugins:projection', (input: PluginProjectionPayload) => { this.deps.projection.put(input) });
  }

  bind(input: PluginBindViewPayload, event: PluginHostInvokeEvent): PluginBoundView {
    const { views, guests, hosts, events, permissions } = this.deps;
    const viewId = this.text(input?.viewId, 'viewId');
    const pluginId = this.id(input?.pluginId);
    const slot = input?.slot;
    const threadId = input?.threadId;
    if (typeof slot !== 'string' || !PluginIpcController.VIEW_SLOTS.has(slot)) throw new Error('slot must be a plugin view slot.');
    if (typeof threadId !== 'string' || threadId.length > PluginIpcController.MAX_ID) throw new Error('threadId must be a string.');
    if (slot === 'chat_side_panel' ? !threadId : threadId !== '') {
      throw new Error(slot === 'chat_side_panel' ? 'A chat side panel must be bound to a chat.' : `A ${ slot } view is not bound to a chat; threadId must be ''.`);
    }
    if (!Number.isSafeInteger(input?.webContentsId) || input.webContentsId <= 0) throw new Error('webContentsId is required.');

    const entry = permissions.entry(pluginId);
    if (!entry) throw new Error('This plugin is not enabled.');
    if (!entry.manifest.contributions?.[slot as PluginViewSlot]) throw new Error(`This plugin has no ${ slot } view.`);
    const guest = guests.fromId(input.webContentsId);
    if (!guest || guest.isDestroyed() || guest.getType() !== 'webview') throw new Error('That view is not a live plugin webview.');
    if (guest.hostWebContents !== event.sender) throw new Error('That view is not embedded by this page.');

    const previous = views.list(view => view.viewId === viewId)[0];
    // PR2's registry also checks the guest's session belongs to pluginId and that the guest isn't bound under another viewId.
    const binding = permissions.current(pluginId);
    if (!binding) throw new Error('This plugin has no active binding state.');
    const bound = views.bind({ viewId, pluginId, slot: slot as PluginViewSlot, threadId, ...binding, guest, host: event.sender });
    hosts.set(viewId, event.sender);
    if (previous && previous.threadId !== bound.threadId) events.threadChanged(bound);
    return bound;
  }

  unbind(input: PluginUnbindViewPayload, event: PluginHostInvokeEvent): void {
    const { views, hosts, events } = this.deps;
    const viewId = this.text(input?.viewId, 'viewId');
    const bound = views.list(view => view.viewId === viewId)[0];
    if (!bound) {
      hosts.delete(viewId);
      events.viewClosed(viewId);
      return;
    }
    if (hosts.get(viewId) !== event.sender) throw new Error('Only the page that shows a plugin view can close it.');
    views.unbind(viewId);
    hosts.delete(viewId);
    events.viewClosed(viewId);
  }

  private handle(channel: string, work: (input: any, event: PluginHostInvokeEvent) => unknown): void {
    this.ipc.handle(channel, async(event: PluginHostInvokeEvent, input: unknown) => {
      if (!event || !this.deps.trust.isTrustedHost(event)) throw new Error('Only the Desktop application can manage plugins.');
      return await work(input, event);
    });
  }

  private id(value: unknown): string {
    return this.text(value, 'id');
  }

  private text(value: unknown, name: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > PluginIpcController.MAX_ID) throw new Error(`${ name } is required.`);
    return value;
  }
}
