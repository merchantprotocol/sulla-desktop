// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'node:os';
import path from 'node:path';

import { resolveSullaLogsDir } from '../utils/sullaPaths';

import type { Settings } from '@pkg/config/settings';
import { getSettings } from '@pkg/config/settingsImpl';
import mainEvents from '@pkg/main/mainEvents';

/** The saved `application.trainingLogs` value as it appears in settings.json. */
export interface TrainingLogsSettingsValue {
  enabled?:   unknown;
  directory?: unknown;
}

/** The resolved training-logs choice the logger acts on. */
export interface TrainingLogsState {
  enabled:   boolean;
  /** Absolute folder conv_<id>.jsonl files go to. */
  directory: string;
}

export type TrainingLogsListener = (state: TrainingLogsState) => void;

/** Where the saved choice comes from and how changes arrive. */
export interface TrainingLogsSettingsSource {
  /** The saved value right now, or undefined when nothing is saved. */
  current(): TrainingLogsSettingsValue | undefined;
  /** Calls `listener` with the new saved value every time settings are written. */
  subscribe(listener: (value: TrainingLogsSettingsValue | undefined) => void): void;
}

/** Main-process settings.json plus the `settings-update` event every save emits. */
export class EngineTrainingLogsSettingsSource implements TrainingLogsSettingsSource {
  current(): TrainingLogsSettingsValue | undefined {
    return getSettings()?.application?.trainingLogs;
  }

  subscribe(listener: (value: TrainingLogsSettingsValue | undefined) => void): void {
    mainEvents.on('settings-update', (settings: Settings) => listener(settings?.application?.trainingLogs));
  }
}

/**
 * The "Training logs" preference (Preferences → General, the old Application
 * page). Off unless the user turned it on: a missing or malformed saved value
 * reads as off, so upgraded installs with no saved choice stay off.
 *
 * isEnabled() and directory() are synchronous and cached; the cache is
 * refreshed from every settings save, so a flip takes effect at once with no
 * restart. Listeners hear only real changes.
 */
export class TrainingLogsPreference {
  private state: TrainingLogsState | undefined;
  private readonly listeners = new Set<TrainingLogsListener>();

  constructor(
    private readonly source: TrainingLogsSettingsSource = new EngineTrainingLogsSettingsSource(),
    private readonly defaultDirectory: () => string = resolveSullaLogsDir,
    private readonly homeDirectory: () => string = os.homedir,
  ) {}

  isEnabled(): boolean {
    return this.snapshot().enabled;
  }

  /** Absolute folder for conv_<id>.jsonl; ~/sulla/logs unless the user chose another. */
  directory(): string {
    return this.snapshot().directory;
  }

  /** Both values at once, so a caller never mixes an old flag with a new folder. */
  snapshot(): TrainingLogsState {
    if (!this.state) {
      this.state = this.resolve(this.source.current());
      this.source.subscribe(value => this.apply(value));
    }

    return this.state;
  }

  /** Hears every change to the switch or the folder. Returns an unsubscribe function. */
  onChange(listener: TrainingLogsListener): () => void {
    this.snapshot();
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Turns a saved folder value into the absolute folder it means. */
  resolveDirectory(raw: unknown): string {
    const value = typeof raw === 'string' ? raw.trim() : '';

    if (!value) {
      return this.defaultDirectory();
    }
    if (value === '~' || value.startsWith(`~${ path.sep }`) || value.startsWith('~/')) {
      return path.join(this.homeDirectory(), value.slice(1));
    }

    return path.resolve(value);
  }

  /** True when the folder is the built-in default rather than one the user chose. */
  isDefaultDirectory(directory: string): boolean {
    return path.resolve(directory) === path.resolve(this.defaultDirectory());
  }

  private apply(value: TrainingLogsSettingsValue | undefined): void {
    const next = this.resolve(value);
    const previous = this.state;

    this.state = next;
    if (previous && previous.enabled === next.enabled && previous.directory === next.directory) {
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener({ ...next });
      } catch (err) {
        console.error('[TrainingLogsPreference] change listener failed:', err);
      }
    }
  }

  private resolve(value: TrainingLogsSettingsValue | undefined): TrainingLogsState {
    return {
      enabled:   value?.enabled === true,
      directory: this.resolveDirectory(value?.directory),
    };
  }
}

/** The one main-process instance the logger and Preferences share. */
export const trainingLogsPreference = new TrainingLogsPreference();
