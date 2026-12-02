// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface A2aPowerSaveBlockerAdapter {
  start(type: 'prevent-app-suspension'): number;
  isStarted(id: number): boolean;
  stop(id: number): void;
}

export interface A2aWakeAssertionSettings {
  read(): Promise<boolean>;
  write(enabled: boolean): Promise<void>;
  isReady?(): boolean;
}

export interface A2aWakeAssertionLogger {
  log(line: string): void;
  warn?(...args: unknown[]): void;
}

export class ElectronA2aPowerSaveBlockerAdapter implements A2aPowerSaveBlockerAdapter {
  start(type: 'prevent-app-suspension'): number {
    return (require('electron') as typeof import('electron')).powerSaveBlocker.start(type);
  }

  isStarted(id: number): boolean {
    return (require('electron') as typeof import('electron')).powerSaveBlocker.isStarted(id);
  }

  stop(id: number): void {
    (require('electron') as typeof import('electron')).powerSaveBlocker.stop(id);
  }
}

export interface A2aWakeAssertionSettingsModel {
  get(property: string, fallback?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
  readonly ready?: boolean;
}

export class SullaA2aWakeAssertionSettings implements A2aWakeAssertionSettings {
  static readonly KEY = 'cloudA2aKeepAwakeWhileListening';

  constructor(private readonly model?: A2aWakeAssertionSettingsModel) {}

  isReady(): boolean {
    return this.getModel().ready !== false;
  }

  async read(): Promise<boolean> {
    const value = await this.getModel().get(SullaA2aWakeAssertionSettings.KEY, true);
    if (value === false || value === 'false' || value === 0 || value === '0') return false;
    return true;
  }

  async write(enabled: boolean): Promise<void> {
    await this.getModel().set(SullaA2aWakeAssertionSettings.KEY, enabled, 'boolean');
  }

  private getModel(): A2aWakeAssertionSettingsModel {
    if (this.model) return this.model;
    return (require('@pkg/agent/database/models/SullaSettingsModel') as { SullaSettingsModel: A2aWakeAssertionSettingsModel }).SullaSettingsModel;
  }
}

/** Holds exactly one Electron idle-sleep blocker while local A2A registrations are active. */
export class A2aWakeAssertionService {
  private enabled = true;
  private registrationCount = 0;
  private started = false;
  private holding = false;
  private heldRegistrationCount = 0;
  private blockerId: number | null = null;
  private settingsReadVersion = 0;
  private settingsWriteVersion = 0;
  private refreshSettingsWhenReady = false;

  constructor(
    private readonly power: A2aPowerSaveBlockerAdapter,
    private readonly settings: A2aWakeAssertionSettings,
    private readonly logger: A2aWakeAssertionLogger,
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.refreshSettingsWhenReady = !this.settingsReady();
    await this.readSetting('started');
    this.sync('started');
  }

  /** Refreshes an early bootstrap-file read after the registrar's database-ready gate opens. */
  async refreshSetting(): Promise<void> {
    if (!this.started || !this.refreshSettingsWhenReady || !this.settingsReady()) return;
    this.refreshSettingsWhenReady = false;
    await this.readSetting('settings ready');
  }

  setRegistrationCount(count: number): void {
    this.registrationCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    this.sync(this.registrationCount === 0 ? 'no registrations' : 'registration count changed');
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const version = ++this.settingsWriteVersion;
    this.settingsReadVersion++;
    await this.settings.write(enabled);
    if (version !== this.settingsWriteVersion) return;
    this.settingsReadVersion++;
    this.refreshSettingsWhenReady = false;
    this.enabled = enabled;
    this.sync(enabled ? 'setting on' : 'setting off');
  }

  stop(): void {
    this.started = false;
    this.sync('listeners stopped');
  }

  status(): { enabled: boolean; holding: boolean } {
    return { enabled: this.enabled, holding: this.holding };
  }

  private sync(reason: string): void {
    const shouldHold = this.started && this.enabled && this.registrationCount > 0;
    if (!shouldHold) {
      if (!this.holding) return;
      try {
        if (this.blockerId !== null && this.power.isStarted(this.blockerId)) this.power.stop(this.blockerId);
      } catch (error) {
        this.logger.warn?.('[A2A] Could not release wake assertion:', this.errorMessage(error));
        return;
      }
      this.blockerId = null;
      this.holding = false;
      this.heldRegistrationCount = 0;
      this.logger.log(`[A2A] Released wake assertion (${ reason })`);
      return;
    }

    try {
      const blockerStarted = this.blockerId !== null && this.power.isStarted(this.blockerId);
      if (!blockerStarted) {
        this.blockerId = this.power.start('prevent-app-suspension');
        this.holding = true;
        this.heldRegistrationCount = this.registrationCount;
        this.logger.log(`[A2A] Holding wake assertion (${ this.registrationCount } registrations)`);
        return;
      }
      this.holding = true;
      if (this.heldRegistrationCount !== this.registrationCount) {
        this.heldRegistrationCount = this.registrationCount;
        this.logger.log(`[A2A] Holding wake assertion (${ this.registrationCount } registrations)`);
      }
    } catch (error) {
      this.logger.warn?.('[A2A] Could not acquire wake assertion:', this.errorMessage(error));
    }
  }

  private async readSetting(reason: string): Promise<void> {
    const writeVersion = this.settingsWriteVersion;
    const version = ++this.settingsReadVersion;
    try {
      const enabled = await this.settings.read();
      if (version === this.settingsReadVersion && writeVersion === this.settingsWriteVersion && this.started) {
        this.enabled = enabled;
        this.sync(reason);
      }
    } catch (error) {
      this.logger.warn?.('[A2A] Could not read wake assertion setting; keeping the default enabled:', this.errorMessage(error));
      if (reason === 'settings ready' && version === this.settingsReadVersion && writeVersion === this.settingsWriteVersion) {
        this.refreshSettingsWhenReady = true;
      }
    }
  }

  private settingsReady(): boolean {
    try { return this.settings.isReady?.() !== false } catch { return false }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

export class A2aWakeAssertionIpc {
  constructor(private readonly service: Pick<A2aWakeAssertionService, 'setEnabled' | 'status'>) {}

  register(ipc: { handle(channel: string, handler: (...args: any[]) => unknown): void }): void {
    ipc.handle('sulla-a2a-wake-assertion:get-status', async() => this.service.status());
    ipc.handle('sulla-a2a-wake-assertion:set-enabled', async(_event: unknown, enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
      await this.service.setEnabled(enabled);
      return this.service.status();
    });
  }
}
