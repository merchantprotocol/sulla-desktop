// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** How one threshold input was read: used as given, switched off, clamped to the max, or rejected. */
export type RunawayLimitStatus = 'ok' | 'disabled' | 'clamped' | 'invalid';

export interface RunawayLimitReading {
  /** The effective limit, or null when that rule is off. */
  value:  number | null;
  status: RunawayLimitStatus;
  /** Plain-words hint for Settings; empty when the value was used as given. */
  hint:   string;
}

export interface RunawayAlarmThresholdValues {
  enabled:                 boolean;
  /** Empty turns one agent may have in a rolling hour before the alarm fires; null = rule off. */
  emptyTurnsPerAgentHour:  number | null;
  /** Turns the whole fleet may have in a rolling hour before the alarm fires; null = rule off. */
  fleetTurnsPerHour:       number | null;
}

export interface RunawaySettingsReader { get(property: string, defaultValue?: unknown): Promise<unknown> }

/**
 * The runaway alarm's Settings: keys, defaults and validation, shared by the
 * Settings card (renderer) and the alarm service (main) so both read a value
 * the same way. 0, blank or negative switches that rule off; a huge value is
 * clamped; a non-numeric value is rejected (the service keeps the default).
 */
export class RunawayAlarmThresholds {
  static readonly ENABLED_KEY = 'runawayAlarmEnabled';
  static readonly AGENT_KEY = 'runawayAlarmEmptyTurnsPerAgentHour';
  static readonly FLEET_KEY = 'runawayAlarmFleetTurnsPerHour';
  static readonly DEFAULT_AGENT = 20;
  static readonly DEFAULT_FLEET = 1500;
  static readonly MAX_AGENT = 100_000;
  static readonly MAX_FLEET = 1_000_000;

  constructor(readonly values: RunawayAlarmThresholdValues) {}

  static defaults(): RunawayAlarmThresholds {
    return new RunawayAlarmThresholds({ enabled: true, emptyTurnsPerAgentHour: this.DEFAULT_AGENT, fleetTurnsPerHour: this.DEFAULT_FLEET });
  }

  /** Read all three settings; a failed read keeps the safe defaults (alarm on). */
  static async load(settings: RunawaySettingsReader): Promise<RunawayAlarmThresholds> {
    const [enabled, agent, fleet] = await Promise.all([
      settings.get(this.ENABLED_KEY, true),
      settings.get(this.AGENT_KEY, this.DEFAULT_AGENT),
      settings.get(this.FLEET_KEY, this.DEFAULT_FLEET),
    ]);
    return new RunawayAlarmThresholds({
      enabled:                this.readEnabled(enabled),
      emptyTurnsPerAgentHour: this.readStored(agent, this.DEFAULT_AGENT, this.MAX_AGENT),
      fleetTurnsPerHour:      this.readStored(fleet, this.DEFAULT_FLEET, this.MAX_FLEET),
    });
  }

  static readEnabled(raw: unknown): boolean {
    if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
    return true;
  }

  /** A stored value: never set -> default; invalid text -> default (fail safe, alarm stays on). */
  static readStored(raw: unknown, fallback: number, max: number): number | null {
    if (raw === null || raw === undefined) return fallback;
    const reading = this.parseLimit(raw, max);
    return reading.status === 'invalid' ? fallback : reading.value;
  }

  /** Validate one typed limit. Blank, 0 or negative = rule off; above max = clamped; non-numeric = invalid. */
  static parseLimit(raw: unknown, max: number): RunawayLimitReading {
    const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
    if (typeof raw !== 'number' && typeof raw !== 'string') return { value: null, status: 'invalid', hint: 'Enter a whole number.' };
    if (text === '') return { value: null, status: 'disabled', hint: 'Blank switches this rule off.' };
    if (!/^[-+]?\d+(\.\d+)?$/.test(text)) return { value: null, status: 'invalid', hint: 'Enter a whole number.' };
    const n = Math.floor(Number(text));
    if (!Number.isFinite(n)) return { value: null, status: 'invalid', hint: 'Enter a whole number.' };
    if (n <= 0) return { value: null, status: 'disabled', hint: '0 or less switches this rule off.' };
    if (n > max) return { value: max, status: 'clamped', hint: `Capped at ${ max.toLocaleString('en-US') }.` };
    return { value: n, status: 'ok', hint: '' };
  }

  get perAgentActive(): boolean { return this.values.enabled && this.values.emptyTurnsPerAgentHour !== null }
  get fleetActive(): boolean { return this.values.enabled && this.values.fleetTurnsPerHour !== null }
}
