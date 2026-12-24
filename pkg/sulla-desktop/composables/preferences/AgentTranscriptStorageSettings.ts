// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Settings > Files > Storage: the agent transcript size cap, how long agent
 * transcripts are kept, and the current transcript storage usage.
 *
 * Both values live in the one Redis-backed Sulla settings store
 * (SullaSettingsModel), the same store every other Settings toggle uses, so a
 * save takes effect on the next retention run with no restart and other windows
 * pick it up when they regain focus.
 */
import { ref, type Ref } from 'vue';

import {
  AGENT_TRANSCRIPT_CAP_GB_SETTING,
  AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING,
  AgentTranscriptStorageSettingsNormalizer,
  type AgentTranscriptStorageUsage,
} from '@pkg/shared/storageRetentionSettingsContract';
import type { SettingCast, SullaSettingsStore } from '@pkg/composables/preferences/useSullaSetting';

export type { AgentTranscriptStorageUsage };

/** Where the usage readout comes from (swappable in tests). */
export interface AgentTranscriptStorageUsageSource {
  getAgentTranscriptStorageUsage(): Promise<AgentTranscriptStorageUsage>;
}

/** Repeating timer used for the usage refresh (swappable in tests). */
export interface AgentTranscriptUsageTimer {
  every(ms: number, run: () => void): () => void;
}

/** Whether the Settings window is currently visible (swappable in tests). */
export interface AgentTranscriptVisibility {
  isVisible(): boolean;
}

export type ParsedSetting<T> = { ok: true; value: T } | { ok: false; error: string };

/** Setting keys and limits shared with the server lane (shared/storageRetentionSettingsContract.ts). */
export class AgentTranscriptStorageLimits {
  static readonly capKey = AGENT_TRANSCRIPT_CAP_GB_SETTING;
  static readonly maxAgeKey = AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING;
  static readonly defaultCapGb = AgentTranscriptStorageSettingsNormalizer.DEFAULT_CAP_GB;
  static readonly minCapGb = AgentTranscriptStorageSettingsNormalizer.MIN_CAP_GB;
  static readonly maxCapGb = AgentTranscriptStorageSettingsNormalizer.MAX_CAP_GB;
  static readonly defaultMaxAgeDays = AgentTranscriptStorageSettingsNormalizer.DEFAULT_MAX_AGE_DAYS;
  static readonly minMaxAgeDays = AgentTranscriptStorageSettingsNormalizer.MIN_MAX_AGE_DAYS;
  static readonly maxMaxAgeDays = AgentTranscriptStorageSettingsNormalizer.MAX_MAX_AGE_DAYS;
  /** "No cap" must survive a round trip as a literal null, so the cap is stored as JSON. */
  static readonly capCast: SettingCast | 'json' = 'json';
  static readonly maxAgeCast: SettingCast = 'number';
}

/** Turns what the user typed into a cap or a max age, refusing anything that isn't a plain in-range number. */
export class AgentTranscriptStorageInputParser {
  private static readonly plainDecimal = /^\d+(\.\d+)?$/;
  private static readonly plainInteger = /^\d+$/;

  parseCapGb(text: string): ParsedSetting<number> {
    const trimmed = String(text ?? '').trim();
    const value = Number(trimmed);
    const { minCapGb, maxCapGb } = AgentTranscriptStorageLimits;

    if (!AgentTranscriptStorageInputParser.plainDecimal.test(trimmed) || !Number.isFinite(value) || value < minCapGb || value > maxCapGb) {
      return { ok: false, error: 'Enter a size between 0.5 and 1,024 GB, or turn on No cap.' };
    }

    return { ok: true, value };
  }

  parseMaxAgeDays(text: string): ParsedSetting<number> {
    const trimmed = String(text ?? '').trim();
    const value = Number(trimmed);
    const { minMaxAgeDays, maxMaxAgeDays } = AgentTranscriptStorageLimits;

    if (!AgentTranscriptStorageInputParser.plainInteger.test(trimmed) || !Number.isSafeInteger(value) || value < minMaxAgeDays || value > maxMaxAgeDays) {
      return { ok: false, error: 'Enter a whole number of days between 1 and 365.' };
    }

    return { ok: true, value };
  }

  /** A stored cap: null means "no cap"; anything unusable falls back to the default. */
  readStoredCap(raw: unknown): number | null {
    if (raw === null || raw === 'null') return null;
    if (raw === undefined || raw === '') return AgentTranscriptStorageLimits.defaultCapGb;
    const parsed = this.parseCapGb(String(raw));

    return parsed.ok ? parsed.value : AgentTranscriptStorageLimits.defaultCapGb;
  }

  readStoredMaxAge(raw: unknown): number {
    if (raw === null || raw === undefined || raw === '') return AgentTranscriptStorageLimits.defaultMaxAgeDays;
    const parsed = this.parseMaxAgeDays(String(raw));

    return parsed.ok ? parsed.value : AgentTranscriptStorageLimits.defaultMaxAgeDays;
  }
}

/** Formats the usage line shown next to the cap. */
export class AgentTranscriptUsageFormatter {
  private static readonly gib = 1024 ** 3;
  private static readonly mib = 1024 ** 2;

  constructor(private readonly formatTime: (iso: string) => string = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })) {}

  bytes(value: number): string {
    const { gib, mib } = AgentTranscriptUsageFormatter;

    if (value >= gib) return `${ this.trim(value / gib) } GB`;
    if (value >= mib) return `${ this.trim(value / mib) } MB`;

    return `${ Math.max(0, Math.round(value / 1024)) } KB`;
  }

  gigabytes(value: number): string {
    return `${ this.trim(value) } GB`;
  }

  line(usage: AgentTranscriptStorageUsage | null, capGb: number | null): string {
    if (!usage) return 'Usage unavailable';
    const used = `Using ${ this.bytes(usage.totalBytes) }`;
    const cap = capGb === null ? ' · no cap' : ` of ${ this.gigabytes(capGb) }`;
    const cleanup = usage.lastPruneAt && Number.isFinite(Date.parse(usage.lastPruneAt))
      ? ` · last cleanup ${ this.formatTime(usage.lastPruneAt) }, freed ${ this.bytes(usage.lastReturnedBytes) }`
      : ' · no cleanup yet';

    return `${ used }${ cap }${ cleanup }`;
  }

  private trim(value: number): string {
    return String(Math.round(value * 10) / 10);
  }
}

/** State and actions for the agent transcript storage card. */
export class AgentTranscriptStorageController {
  static readonly refreshMs = 30_000;

  readonly capGb: Ref<number | null> = ref(AgentTranscriptStorageLimits.defaultCapGb);
  readonly maxAgeDays: Ref<number> = ref(AgentTranscriptStorageLimits.defaultMaxAgeDays);
  readonly usage: Ref<AgentTranscriptStorageUsage | null> = ref(null);
  readonly usageLoaded = ref(false);
  readonly capError = ref('');
  readonly maxAgeError = ref('');

  /** Last finite cap, so turning "No cap" back off restores it instead of the default. */
  private lastCapGb = AgentTranscriptStorageLimits.defaultCapGb;
  private stopTimer: (() => void) | undefined;

  constructor(
    private readonly settingsStore: SullaSettingsStore,
    private readonly usageSource: AgentTranscriptStorageUsageSource,
    private readonly timer: AgentTranscriptUsageTimer,
    private readonly visibility: AgentTranscriptVisibility,
    private readonly parser = new AgentTranscriptStorageInputParser(),
    readonly formatter = new AgentTranscriptUsageFormatter(),
  ) {}

  usageLine(): string {
    if (!this.usageLoaded.value) return 'Measuring usage…';

    return this.formatter.line(this.usage.value, this.capGb.value);
  }

  /** Re-read both settings from the shared store (open, focus, other window changed them). */
  reload = async(): Promise<void> => {
    try {
      const [cap, maxAge] = await Promise.all([
        this.settingsStore.get(AgentTranscriptStorageLimits.capKey, AgentTranscriptStorageLimits.defaultCapGb),
        this.settingsStore.get(AgentTranscriptStorageLimits.maxAgeKey, AgentTranscriptStorageLimits.defaultMaxAgeDays),
      ]);

      this.capGb.value = this.parser.readStoredCap(cap);
      if (this.capGb.value !== null) this.lastCapGb = this.capGb.value;
      this.maxAgeDays.value = this.parser.readStoredMaxAge(maxAge);
    } catch (err) {
      this.capError.value = `Could not load this setting: ${ this.message(err) }`;
    }
  };

  refreshUsage = async(): Promise<void> => {
    try {
      const usage = await this.usageSource.getAgentTranscriptStorageUsage();

      this.usage.value = this.isUsage(usage) ? usage : null;
    } catch {
      this.usage.value = null;
    } finally {
      this.usageLoaded.value = true;
    }
  };

  /** Save a typed cap. Returns the value the field should show (the saved one, or the previous one on refusal). */
  async saveCapText(text: string): Promise<number | null> {
    const parsed = this.parser.parseCapGb(text);

    if (!parsed.ok) {
      this.capError.value = parsed.error;

      return this.capGb.value;
    }
    await this.saveCap(parsed.value);

    return this.capGb.value;
  }

  async setNoCap(noCap: boolean): Promise<void> {
    await this.saveCap(noCap ? null : this.lastCapGb);
  }

  async saveMaxAgeText(text: string): Promise<number> {
    const parsed = this.parser.parseMaxAgeDays(text);

    if (!parsed.ok) {
      this.maxAgeError.value = parsed.error;

      return this.maxAgeDays.value;
    }
    const previous = this.maxAgeDays.value;

    this.maxAgeDays.value = parsed.value;
    this.maxAgeError.value = '';
    try {
      await this.settingsStore.set(AgentTranscriptStorageLimits.maxAgeKey, parsed.value, AgentTranscriptStorageLimits.maxAgeCast as SettingCast);
    } catch (err) {
      this.maxAgeDays.value = previous;
      this.maxAgeError.value = `Could not save this setting: ${ this.message(err) }`;
    }

    return this.maxAgeDays.value;
  }

  /** Load now and refresh usage every 30 s while the window is visible. */
  async start(): Promise<void> {
    this.stop();
    this.stopTimer = this.timer.every(AgentTranscriptStorageController.refreshMs, () => {
      if (this.visibility.isVisible()) void this.refreshUsage();
    });
    await Promise.all([this.reload(), this.refreshUsage()]);
  }

  /** The window came back into view or focus: catch up on changes made elsewhere. */
  onShown = (): void => {
    if (!this.visibility.isVisible()) return;
    void this.reload();
    void this.refreshUsage();
  };

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = undefined;
  }

  private async saveCap(next: number | null): Promise<void> {
    const previous = this.capGb.value;

    this.capGb.value = next;
    this.capError.value = '';
    try {
      // The store's type only names the plain casts; SullaSettingsModel also accepts 'json'.
      await this.settingsStore.set(AgentTranscriptStorageLimits.capKey, next, AgentTranscriptStorageLimits.capCast as SettingCast);
      if (next !== null) this.lastCapGb = next;
    } catch (err) {
      this.capGb.value = previous;
      this.capError.value = `Could not save this setting: ${ this.message(err) }`;
    }
  }

  private isUsage(value: unknown): value is AgentTranscriptStorageUsage {
    if (!value || typeof value !== 'object') return false;
    const usage = value as Record<string, unknown>;
    const isBytes = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

    return isBytes(usage.totalBytes)
      && isBytes(usage.rowCount)
      && (usage.capBytes === null || isBytes(usage.capBytes))
      && (usage.lastPruneAt === null || typeof usage.lastPruneAt === 'string')
      && isBytes(usage.lastReturnedBytes);
  }

  private message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}

/** setInterval-backed timer for the renderer. */
export class WindowUsageTimer implements AgentTranscriptUsageTimer {
  every(ms: number, run: () => void): () => void {
    const handle = setInterval(run, ms);

    return () => clearInterval(handle);
  }
}

/** Visibility from the renderer document. */
export class DocumentVisibility implements AgentTranscriptVisibility {
  isVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden';
  }
}
