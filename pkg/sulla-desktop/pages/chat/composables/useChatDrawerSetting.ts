// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getCurrentScope, onScopeDispose, readonly, ref, type Ref } from 'vue';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import {
  CHAT_DRAWER_SETTING_CHANGED_EVENT, CHAT_DRAWER_SETTING_KEY, DEFAULT_CHAT_DRAWER_ENABLED,
} from '@pkg/config/chatDrawerSetting';
import { ipcRenderer, type IpcRendererListener, type IpcRendererSubscriber } from '@pkg/utils/ipcRenderer';

export interface ChatDrawerSettingsStore {
  get(key: string, fallback: unknown): Promise<unknown>;
  set(key: string, value: unknown, cast?: 'boolean'): Promise<unknown>;
}

export interface ChatDrawerSettingControl {
  enabled:    Readonly<Ref<boolean>>;
  error:      Readonly<Ref<string>>;
  setEnabled: (enabled: boolean) => Promise<void>;
}

/** Owns one renderer's live view of the app-wide chat drawer preference. */
export class ChatDrawerSettingController {
  readonly enabled = ref(DEFAULT_CHAT_DRAWER_ENABLED);
  readonly error = ref('');

  private revision = 0;
  private readonly onSettingChanged: IpcRendererListener<typeof CHAT_DRAWER_SETTING_CHANGED_EVENT>;

  constructor(
    private readonly settings: ChatDrawerSettingsStore,
    private readonly events: IpcRendererSubscriber,
  ) {
    this.onSettingChanged = (_event, enabled) => {
      if (typeof enabled !== 'boolean') return;
      this.revision++;
      this.enabled.value = enabled;
      this.error.value = '';
    };
    this.events.on(CHAT_DRAWER_SETTING_CHANGED_EVENT, this.onSettingChanged);
  }

  /** Load the persisted preference; a missing value uses the opt-out default. */
  async reload(): Promise<void> {
    const revisionAtStart = this.revision;

    try {
      const saved = await this.settings.get(CHAT_DRAWER_SETTING_KEY, DEFAULT_CHAT_DRAWER_ENABLED);

      // Do not let a slow initial read overwrite a newer setting broadcast.
      if (revisionAtStart === this.revision) {
        this.enabled.value = saved === true || saved === 'true' || saved === '1';
        this.error.value = '';
      }
    } catch (error) {
      if (revisionAtStart === this.revision) {
        this.enabled.value = DEFAULT_CHAT_DRAWER_ENABLED;
        this.error.value = `Could not load this setting: ${ error instanceof Error ? error.message : String(error) }`;
      }
    }
  }

  /** Persist a user choice and roll it back if the authoritative store rejects it. */
  async setEnabled(enabled: boolean): Promise<void> {
    const previous = this.enabled.value;
    const writeRevision = ++this.revision;

    this.enabled.value = enabled;
    this.error.value = '';
    try {
      await this.settings.set(CHAT_DRAWER_SETTING_KEY, enabled, 'boolean');
    } catch (error) {
      if (writeRevision === this.revision) {
        this.enabled.value = previous;
        this.error.value = `Could not save this setting: ${ error instanceof Error ? error.message : String(error) }`;
        this.revision++;
      }
    }
  }

  dispose(): void {
    this.events.removeListener(CHAT_DRAWER_SETTING_CHANGED_EVENT, this.onSettingChanged);
  }
}

function useController(): ChatDrawerSettingController {
  const controller = new ChatDrawerSettingController(SullaSettingsModel, ipcRenderer);

  void controller.reload();
  if (getCurrentScope()) onScopeDispose(() => controller.dispose());

  return controller;
}

/** Read the app-wide opt-in value. Each renderer updates live from main-process broadcasts. */
export function useChatDrawerSetting(): Readonly<Ref<boolean>> {
  return readonly(useController().enabled) as Readonly<Ref<boolean>>;
}

/** Settings-only companion hook that exposes the same live value with a persistence action. */
export function useChatDrawerSettingControl(): ChatDrawerSettingControl {
  const controller = useController();

  return {
    enabled:    readonly(controller.enabled) as Readonly<Ref<boolean>>,
    error:      readonly(controller.error) as Readonly<Ref<string>>,
    setEnabled: enabled => controller.setEnabled(enabled),
  };
}
