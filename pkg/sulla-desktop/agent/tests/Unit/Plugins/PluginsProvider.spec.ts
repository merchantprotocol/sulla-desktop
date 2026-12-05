// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, expect, it, vi } from 'vitest';

const providerMocks = vi.hoisted(() => {
  const on = vi.fn();
  return { app: { getPath: vi.fn(() => '/tmp/plugins-provider-spec'), on }, on };
});

vi.mock('electron', () => ({ app: providerMocks.app, ipcMain: { handle: vi.fn() }, session: { fromPartition: vi.fn() } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { warn: vi.fn() } } }));
vi.mock('@pkg/utils/paths', () => ({ default: { resources: '/tmp/plugin-resources' } }));
vi.mock('@pkg/main/marketplace/client', () => ({ fetchPublicTemplate: vi.fn(), downloadBundleToFile: vi.fn() }));
vi.mock('@pkg/main/plugins/PluginElectronAdapters', () => {
  class Sources {
    snapshot = async() => ({ rows: [] });
    listForConversation = async() => [];
    resultTrackingForParentThread = async() => [];
    query = async() => [];
    onAgentsChanged(): () => void { return () => undefined }
    onDecisionChanged(): () => void { return () => undefined }
  }
  class Theme {
    isDark(): boolean { return false }
    onChange(): () => void { return () => undefined }
  }
  class Trust { isTrustedHost(): boolean { return true } }
  class Guests { fromId(): null { return null } }
  class Notifier { changed(): void {} }
  return {
    MainPluginChatSources: Sources, ElectronPluginThemeMode: Theme, ElectronPluginHostTrust: Trust,
    ElectronPluginGuestLookup: Guests, ElectronPluginChangeNotifier: Notifier,
  };
});

import { PluginsProvider } from '@pkg/main/plugins/PluginsProvider';

class FakeIpc {
  readonly channels = new Set<string>();
  handle(channel: string): void { this.channels.add(channel) }
}

afterEach(() => providerMocks.on.mockClear());

// risk: availability — production composition installs the sandbox before plugin views can attach.
it('installs the sandbox host and registers the main bind-view channel', () => {
  const ipc = new FakeIpc();
  new PluginsProvider(ipc as any).register();
  expect(providerMocks.on).toHaveBeenCalledWith('web-contents-created', expect.any(Function));
  expect(ipc.channels.has('plugins:bind-view')).toBe(true);
});
