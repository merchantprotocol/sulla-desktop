// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { effectScope } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import {
  CHAT_DRAWER_SETTING_CHANGED_EVENT, CHAT_DRAWER_SETTING_KEY,
} from '@pkg/config/chatDrawerSetting';
import {
  ChatDrawerSettingController, type ChatDrawerSettingsStore, useChatDrawerSetting,
} from './useChatDrawerSetting';

const rendererEvents = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, enabled: boolean) => void>(),
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    on: vi.fn((channel: string, listener: (event: unknown, enabled: boolean) => void) => {
      rendererEvents.listeners.set(channel, listener);
    }),
    removeListener: vi.fn((channel: string, listener: (event: unknown, enabled: boolean) => void) => {
      if (rendererEvents.listeners.get(channel) === listener) rendererEvents.listeners.delete(channel);
    }),
  },
}));

interface SettingsModelState {
  isReady:                 boolean;
  installationLockFile:    string | null;
  pendingBootstrapWrites:  Map<string, unknown>;
  localCache:              Map<string, { value: unknown; expiresAt: number }>;
}

class SettingEventHarness {
  private readonly listeners = new Set<(event: unknown, enabled: boolean) => void>();

  on(_channel: string, listener: (event: unknown, enabled: boolean) => void): void {
    this.listeners.add(listener);
  }

  removeListener(_channel: string, listener: (event: unknown, enabled: boolean) => void): void {
    this.listeners.delete(listener);
  }
}

describe('useChatDrawerSetting', () => {
  let temporaryDirectory: string;
  let modelState: SettingsModelState;
  let previousState: SettingsModelState;
  let previousInstallationFile: string | null;

  beforeEach(async() => {
    modelState = SullaSettingsModel as unknown as SettingsModelState;
    previousState = {
      isReady:                modelState.isReady,
      installationLockFile:   modelState.installationLockFile,
      pendingBootstrapWrites: new Map(modelState.pendingBootstrapWrites),
      localCache:             new Map(modelState.localCache),
    };
    try {
      previousInstallationFile = SullaSettingsModel.getFallbackFilePath();
    } catch {
      previousInstallationFile = null;
    }

    temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-drawer-setting-'));
    SullaSettingsModel.setFallbackFilePath(path.join(temporaryDirectory, 'settings.json'));
    modelState.isReady = false;
    modelState.pendingBootstrapWrites.clear();
    modelState.localCache.clear();
    rendererEvents.listeners.clear();
  });

  afterEach(async() => {
    modelState.isReady = previousState.isReady;
    modelState.installationLockFile = previousInstallationFile;
    modelState.pendingBootstrapWrites.clear();
    for (const [key, value] of previousState.pendingBootstrapWrites) modelState.pendingBootstrapWrites.set(key, value);
    modelState.localCache.clear();
    for (const [key, value] of previousState.localCache) modelState.localCache.set(key, value);
    rendererEvents.listeners.clear();
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
  });

  // risk: data accuracy — profiles without the new key must not unexpectedly enable the drawer.
  it('defaults to off when the stored preference is missing', async() => {
    const events = new SettingEventHarness();
    const controller = new ChatDrawerSettingController(SullaSettingsModel, events as any);

    await controller.reload();

    expect(await SullaSettingsModel.get(CHAT_DRAWER_SETTING_KEY, false)).toBe(false);
    expect(controller.enabled.value).toBe(false);
    controller.dispose();
  });

  // risk: data accuracy — the user choice must survive a fresh controller reading the durable settings file.
  it('persists true and reads it back after reloading the settings store', async() => {
    const events = new SettingEventHarness();
    const first = new ChatDrawerSettingController(SullaSettingsModel, events as any);
    await first.reload();
    await first.setEnabled(true);

    const second = new ChatDrawerSettingController(SullaSettingsModel, events as any);
    await second.reload();

    expect(await SullaSettingsModel.get(CHAT_DRAWER_SETTING_KEY, false)).toBe(true);
    expect(second.enabled.value).toBe(true);
    first.dispose();
    second.dispose();
  });

  // risk: cross-window data accuracy — a preference broadcast updates the hook's live readonly ref without restart.
  it('updates the composable value when another window changes the preference', async() => {
    await SullaSettingsModel.set(CHAT_DRAWER_SETTING_KEY, false, 'boolean');
    const scope = effectScope();
    const enabled = scope.run(() => useChatDrawerSetting())!;
    await vi.waitFor(() => expect(enabled.value).toBe(false));

    rendererEvents.listeners.get(CHAT_DRAWER_SETTING_CHANGED_EVENT)?.({}, true);

    expect(enabled.value).toBe(true);
    scope.stop();
    expect(rendererEvents.listeners.has(CHAT_DRAWER_SETTING_CHANGED_EVENT)).toBe(false);
  });

  // risk: data accuracy — a failed write must not leave the UI reporting an unsaved opt-in as enabled.
  it('rolls back the toggle and reports a save failure', async() => {
    const events = new SettingEventHarness();
    const failingStore: ChatDrawerSettingsStore = {
      get: async(_key, fallback) => fallback,
      set: async() => { throw new Error('disk full'); },
    };
    const controller = new ChatDrawerSettingController(failingStore, events as any);

    await controller.setEnabled(true);

    expect(controller.enabled.value).toBe(false);
    expect(controller.error.value).toContain('disk full');
    controller.dispose();
  });
});
