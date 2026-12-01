// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { getCloudPreferences, onCloudPreferencesChanged } from '@pkg/main/cloud/cloudSettings';

import { ExecFilePowerCommandRunner, PmsetBatteryPresenceDetector, type BatteryPresenceSource } from './BatteryPresenceDetector';
import { CaffeinateSystemSleepAssertion, ElectronKeepAwakePowerSource } from './SystemSleepAdapters';

export type PowerSourceEvent = 'on-ac' | 'on-battery';

export interface KeepAwakePowerSource {
  isOnBatteryPower(): boolean;
  on(event: PowerSourceEvent, listener: () => void): void;
  removeListener(event: PowerSourceEvent, listener: () => void): void;
}

/** A system-sleep assertion (caffeinate -s), which macOS honours in DarkWake too. */
export interface SystemSleepAssertion {
  acquire(label: string): void;
  release(label: string): void;
}

export interface KeepAwakeSettingStore {
  read(): Promise<boolean>;
  write(enabled: boolean): Promise<void>;
}

/** The Cloud "Reach this Mac" switch. The relay socket can stay paired while it is off. */
export interface RemoteAccessPreference {
  read(): Promise<boolean>;
  onChange(listener: (enabled: boolean) => void): () => void;
}

export interface KeepAwakeLogger {
  log(line: string): void;
}

/**
 * Opt-in "Keep this Mac awake for remote access (plugged in only)".
 *
 * Electron's prevent-app-suspension only stops idle sleep from a full wake. Once
 * an unattended Mac drops into Maintenance Sleep / DarkWake, it cycles ~45 s
 * asleep, ~45 s awake, and every phone or web send waits out the sleep. When the
 * human turns this on, Sulla holds a system-sleep assertion while remote access
 * is on, the Mac is on AC power and the relay is connected, and drops it on
 * battery, on disconnect, or when either setting goes off. Until the human saves a
 * choice it defaults on for a Mac with no battery and off for a laptop (see
 * SullaKeepAwakeSettingStore).
 */
export class RemoteAccessKeepAwake {
  static readonly HOLD_LABEL = 'remote-access-keep-awake';

  private enabled = false;
  private remoteAccessAllowed = false;
  private stopFollowingRemoteAccess: (() => void) | null = null;
  private onBattery = false;
  private held = false;
  private started = false;
  private readonly relayHolders = new Set<string>();
  private readonly handleAc = () => { this.onBattery = false; this.sync('on AC power') };
  private readonly handleBattery = () => { this.onBattery = true; this.sync('on battery') };

  constructor(
    private readonly power: KeepAwakePowerSource,
    private readonly assertion: SystemSleepAssertion,
    private readonly settings: KeepAwakeSettingStore,
    private readonly logger: KeepAwakeLogger,
    private readonly remoteAccess: RemoteAccessPreference,
  ) {}

  get holding(): boolean {
    return this.held;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Loads the saved choice and follows AC/battery changes. Safe to call twice. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.onBattery = this.power.isOnBatteryPower();
    this.power.on('on-ac', this.handleAc);
    this.power.on('on-battery', this.handleBattery);
    this.stopFollowingRemoteAccess = this.remoteAccess.onChange(allowed => this.setRemoteAccessAllowed(allowed));
    const [enabled, allowed] = await Promise.all([
      this.settings.read().catch(() => false),
      this.remoteAccess.read().catch(() => false),
    ]);

    this.enabled = enabled;
    this.remoteAccessAllowed = allowed;
    this.sync('started');
  }

  async setEnabled(enabled: boolean): Promise<boolean> {
    await this.settings.write(enabled);
    this.enabled = enabled;
    this.sync(enabled ? 'setting turned on' : 'setting turned off');

    return this.enabled;
  }

  /** Turning remote access off releases the hold even though the paired relay socket stays open. */
  setRemoteAccessAllowed(allowed: boolean): void {
    if (allowed === this.remoteAccessAllowed) return;
    this.remoteAccessAllowed = allowed;
    this.sync(allowed ? 'remote access turned on' : 'remote access turned off');
  }

  relayConnected(holder: string): void {
    if (!holder || this.relayHolders.has(holder)) return;
    this.relayHolders.add(holder);
    this.sync('relay connected');
  }

  relayDisconnected(holder: string): void {
    if (!this.relayHolders.delete(holder)) return;
    this.sync('relay disconnected');
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.power.removeListener('on-ac', this.handleAc);
    this.power.removeListener('on-battery', this.handleBattery);
    this.stopFollowingRemoteAccess?.();
    this.stopFollowingRemoteAccess = null;
    this.sync('stopped');
  }

  private sync(reason: string): void {
    const shouldHold = this.started && this.enabled && this.remoteAccessAllowed && !this.onBattery && this.relayHolders.size > 0;

    if (shouldHold === this.held) return;
    this.held = shouldHold;
    if (shouldHold) this.assertion.acquire(RemoteAccessKeepAwake.HOLD_LABEL);
    else this.assertion.release(RemoteAccessKeepAwake.HOLD_LABEL);
    this.logger.log(`[RemoteAccessKeepAwake] ${ shouldHold ? 'holding' : 'released' } system-sleep assertion: ${ reason }`);
  }
}

/** Human-only IPC for Settings → Account. Agents can't reach it; the key is a protected Cloud setting. */
export class RemoteAccessKeepAwakeIpc {
  constructor(private readonly keepAwake: Pick<RemoteAccessKeepAwake, 'isEnabled' | 'setEnabled' | 'holding'>) {}

  register(ipc: { handle(channel: string, handler: (...args: any[]) => unknown): void }): void {
    ipc.handle('sulla-remote-access:get-keep-awake', async() => this.status());
    ipc.handle('sulla-remote-access:set-keep-awake', async(_event: unknown, enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
      await this.keepAwake.setEnabled(enabled);

      return this.status();
    });
  }

  private status(): { enabled: boolean; holding: boolean } {
    return { enabled: this.keepAwake.isEnabled(), holding: this.keepAwake.holding };
  }
}

export interface KeepAwakeSettingsModel {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}

/**
 * Starts with "cloudRemoteAccess" so isProtectedSetting() keeps agent settings tools off it.
 * Unsaved, it defaults ON for a Mac with no battery (an unattended desktop) and OFF
 * for a laptop or when detection fails. A value the human saved always wins.
 */
export class SullaKeepAwakeSettingStore implements KeepAwakeSettingStore {
  static readonly KEY = 'cloudRemoteAccessKeepAwake';

  constructor(
    private readonly model: KeepAwakeSettingsModel = SullaSettingsModel,
    private readonly battery: BatteryPresenceSource = new PmsetBatteryPresenceDetector(new ExecFilePowerCommandRunner()),
  ) {}

  async read(): Promise<boolean> {
    const value = await this.model.get(SullaKeepAwakeSettingStore.KEY, null);

    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;

    return this.defaultForThisMac();
  }

  async write(enabled: boolean): Promise<void> {
    await this.model.set(SullaKeepAwakeSettingStore.KEY, enabled, 'boolean');
  }

  private async defaultForThisMac(): Promise<boolean> {
    try {
      return (await this.battery.detect()) === 'absent';
    } catch {
      return false;
    }
  }
}

class CloudRemoteAccessPreference implements RemoteAccessPreference {
  async read(): Promise<boolean> {
    return (await getCloudPreferences()).remoteAccess;
  }

  onChange(listener: (enabled: boolean) => void): () => void {
    return onCloudPreferencesChanged((prefs, changed) => { if (changed.includes('remoteAccess')) listener(prefs.remoteAccess) });
  }
}

/** The main process's one instance; it does nothing until start(). */
export const remoteAccessKeepAwake = new RemoteAccessKeepAwake(
  new ElectronKeepAwakePowerSource(),
  new CaffeinateSystemSleepAssertion(),
  new SullaKeepAwakeSettingStore(),
  { log: line => console.log(line) },
  new CloudRemoteAccessPreference(),
);
