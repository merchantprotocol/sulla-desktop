// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QuotaGateEntry } from './QuotaGateTypes';

export interface QuotaReasonFormatterOptions {
  locale?:   string;
  /** IANA zone; defaults to the machine's local zone. */
  timeZone?: string;
}

/**
 * Plain-English wait text in local time, e.g.
 * "waiting for Codex quota reset at Thu Dec 18, 9:12 AM".
 */
export class QuotaReasonFormatter {
  private readonly dateTime: Intl.DateTimeFormat;

  constructor(options: QuotaReasonFormatterOptions = {}) {
    this.dateTime = new Intl.DateTimeFormat(options.locale ?? 'en-US', {
      weekday: 'short',
      month:   'short',
      day:     'numeric',
      hour:    'numeric',
      minute:  '2-digit',
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    });
  }

  reason(entry: Pick<QuotaGateEntry, 'providerId' | 'kind' | 'untilMs' | 'notIncluded' | 'providerReset'>): string {
    const provider = this.providerLabel(entry.providerId);
    const at = this.localTime(entry.untilMs);
    if (entry.notIncluded) {
      return `waiting: ${ provider } isn't included in the connected account's plan; trying again at ${ at } (or switch provider/account)`;
    }
    if (entry.kind === 'rate_limit') return `waiting for ${ provider } rate limit to clear at ${ at }`;
    return entry.providerReset
      ? `waiting for ${ provider } quota reset at ${ at }`
      : `waiting for ${ provider } quota; trying again at ${ at }`;
  }

  /** "Thu Dec 18, 9:12 AM" in the configured zone. */
  localTime(epochMs: number): string {
    const parts = this.dateTime.formatToParts(new Date(epochMs));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '';
    const dayPeriod = part('dayPeriod');
    const clock = `${ part('hour') }:${ part('minute') }${ dayPeriod ? ` ${ dayPeriod }` : '' }`;
    return `${ part('weekday') } ${ part('month') } ${ part('day') }, ${ clock }`;
  }

  /** The name people know a provider by. */
  providerLabel(providerId: string): string {
    const normalized = providerId.trim().toLowerCase();
    if (normalized.includes('codex')) return 'Codex';
    if (normalized.includes('claude') || normalized === 'anthropic') return 'Claude';
    if (normalized === 'openai' || normalized === 'chatgpt') return 'OpenAI';
    if (normalized.includes('cursor')) return 'Cursor';
    if (normalized.includes('gemini') || normalized.includes('google') || normalized.includes('antigravity')) return 'Gemini';
    return providerId.trim() || 'the model provider';
  }
}
