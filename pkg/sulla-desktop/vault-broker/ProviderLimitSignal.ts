// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The structured fields of a provider error body that describe a limit. */
export interface ProviderLimitError {
  code?:            string;
  type?:            string;
  /** Seconds until the limit resets, from `resets_in_seconds` or `resets_at`. */
  resetsInSeconds?: number;
}

export type ProviderDiagnosticCode =
  | 'rate_limit_exceeded'
  | 'rate_limit_error'
  | 'usage_limit_reached'
  | 'usage_not_included'
  | 'overloaded_error'
  | 'service_unavailable';

/** What a 429 actually means, reduced to log-safe values. */
export interface ProviderLimitMatch {
  /** The provider's error code (or type) as a short safe token; never free text. */
  code?:            string;
  /**
   * The connected account's plan cap (Codex `usage_limit_reached`,
   * `usage_not_included`), not a short request-rate limit. Retrying before it
   * resets can only fail the same way.
   */
  usageLimit:       boolean;
  /** The account is not entitled to Codex at all; no reset will help. */
  notIncluded:      boolean;
  resetsInSeconds?: number;
}

/**
 * Tells a plan usage cap apart from a short rate limit. OpenAI's Codex backend
 * answers a ChatGPT account that used up its plan with HTTP 429
 * `{"error":{"type":"usage_limit_reached","resets_in_seconds":N,...}}`, and a
 * busy model with 429 `rate_limit_exceeded` plus `retry-after`. The Codex CLI
 * prints the first as "You've hit your usage limit ...".
 */
export class ProviderLimitSignal {
  static readonly USAGE_LIMIT_CODE = 'usage_limit_reached';
  static readonly NOT_INCLUDED_CODE = 'usage_not_included';
  static readonly MAX_SECONDS = 30 * 24 * 60 * 60;

  private static readonly SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
  private static readonly USAGE_LIMIT_TEXT: readonly RegExp[] = [
    /\busage_limit_reached\b/i,
    /\byou(?:'|’)?ve hit your usage limit\b/i,
    /\byou have hit your usage limit\b/i,
    /\busage limit (?:has been |was )?reached\b/i,
  ];

  private static readonly NOT_INCLUDED_TEXT: readonly RegExp[] = [
    /\busage_not_included\b/i,
    /\bto use codex with your chatgpt plan, upgrade\b/i,
  ];

  /** A provider error token, or undefined when it is not a short identifier. */
  static safeCode(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const token = value.trim();
    return this.SAFE_CODE.test(token) ? token : undefined;
  }

  /** Only these provider codes are useful and safe to persist in local diagnostics. */
  static diagnosticCode(error: ProviderLimitError | undefined): ProviderDiagnosticCode | undefined {
    if (!error) return undefined;
    const tokens = [this.safeCode(error.code), this.safeCode(error.type)].map(token => token?.toLowerCase());
    return tokens.find((token): token is ProviderDiagnosticCode => token === 'rate_limit_exceeded' ||
      token === 'rate_limit_error' || token === 'usage_limit_reached' || token === 'usage_not_included' ||
      token === 'overloaded_error' || token === 'service_unavailable');
  }

  /** Seconds until reset from `resets_in_seconds`, else the `resets_at` epoch (seconds or ms). */
  static resetsInSeconds(resetsInSeconds: unknown, resetsAt: unknown, nowMs: number): number | undefined {
    const seconds = Number(resetsInSeconds);
    if (resetsInSeconds !== null && resetsInSeconds !== '' && Number.isFinite(seconds) && seconds >= 0) return this.bounded(seconds);
    const at = Number(resetsAt);
    if (resetsAt === null || resetsAt === '' || !Number.isFinite(at) || at <= 0) return undefined;
    const atMs = at < 1e12 ? at * 1000 : at;
    return this.bounded(Math.max(0, (atMs - nowMs) / 1000));
  }

  /** Classify a structured provider error body (the bridge's bounded copy). */
  static fromProviderError(error: ProviderLimitError | undefined): ProviderLimitMatch | undefined {
    if (!error) return undefined;
    const code = this.safeCode(error.code);
    const type = this.safeCode(error.type);
    const tokens = [code, type].map(token => token?.toLowerCase());
    const notIncluded = tokens.includes(this.NOT_INCLUDED_CODE);
    const usageLimit = notIncluded || tokens.includes(this.USAGE_LIMIT_CODE);
    // Prefer the token that explains the limit; a generic type like `invalid_request_error` explains nothing.
    const explaining = [code, type].find(token => token && [this.USAGE_LIMIT_CODE, this.NOT_INCLUDED_CODE].includes(token.toLowerCase()));
    const chosen = explaining ?? code ?? type;
    if (!chosen && error.resetsInSeconds === undefined) return undefined;
    return {
      ...(chosen ? { code: chosen } : {}),
      usageLimit,
      notIncluded,
      ...(error.resetsInSeconds !== undefined ? { resetsInSeconds: this.bounded(error.resetsInSeconds) } : {}),
    };
  }

  /** Recognise a plan usage cap in CLI or provider text; undefined for anything else. */
  static fromText(text: string, nowMs: number): ProviderLimitMatch | undefined {
    if (!text) return undefined;
    const notIncluded = this.NOT_INCLUDED_TEXT.some(pattern => pattern.test(text));
    if (!notIncluded && !this.USAGE_LIMIT_TEXT.some(pattern => pattern.test(text))) return undefined;
    const resetsInSeconds = notIncluded ? undefined : this.resetFromText(text, nowMs);
    return {
      code:       notIncluded ? this.NOT_INCLUDED_CODE : this.USAGE_LIMIT_CODE,
      usageLimit: true,
      notIncluded,
      ...(resetsInSeconds !== undefined ? { resetsInSeconds } : {}),
    };
  }

  /** Walk an error's cause chain (CLI faults wrap the provider text). */
  static fromError(error: unknown, nowMs: number): ProviderLimitMatch | undefined {
    let current: any = error;
    for (let depth = 0; current && depth < 8; depth++) {
      const text = typeof current === 'string' ? current : String(current?.message ?? '');
      const found = this.fromText(text, nowMs);
      if (found) return found;
      current = typeof current === 'object' ? current.cause : undefined;
    }
    return undefined;
  }

  /** A short rate limit's wait, from "try again in 20s" / "retry-after: 9" style text. */
  static retryAfterFromText(text: string): number | undefined {
    if (!text) return undefined;
    const header = text.match(/\bretry[-_ ]after(?:[-_ ]seconds)?["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*s?\b/i);
    if (header) return this.bounded(Number(header[1]));
    return this.durationAfter(text, /\btry again in\s+/i);
  }

  private static resetFromText(text: string, nowMs: number): number | undefined {
    const inSeconds = text.match(/["']?resets_in_seconds["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i)?.[1];
    const at = text.match(/["']?resets_at["']?\s*[:=]\s*(\d{10,13})/i)?.[1];
    const structured = this.resetsInSeconds(inSeconds ?? null, at ?? null, nowMs);
    if (structured !== undefined) return structured;
    return this.durationAfter(text, /\btry again in\s+/i);
  }

  /** "2 hours 5 minutes", "3 days 2 hours", "1.5s", "45 min" after the given lead-in. */
  private static durationAfter(text: string, leadIn: RegExp): number | undefined {
    const start = text.search(leadIn);
    if (start < 0) return undefined;
    const rest = text.slice(start).replace(leadIn, '');
    const unit = /^(?:,?\s*(?:and\s+)?)(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s|ms)\b/i;
    let remaining = rest;
    let total = 0;
    let matched = false;
    for (let parts = 0; parts < 4; parts++) {
      const part = remaining.match(unit);
      if (!part) break;
      matched = true;
      total += Number(part[1]) * this.unitSeconds(part[2].toLowerCase());
      remaining = remaining.slice(part[0].length);
    }
    return matched ? this.bounded(total) : undefined;
  }

  private static unitSeconds(unit: string): number {
    if (unit === 'ms') return 0.001;
    if (unit.startsWith('d')) return 86_400;
    if (unit.startsWith('h')) return 3_600;
    if (unit.startsWith('m')) return 60;
    return 1;
  }

  private static bounded(seconds: number): number {
    return Math.min(Math.max(Math.ceil(seconds), 0), this.MAX_SECONDS);
  }
}

/** Renders a wait for people: "45 s", "12 min", "2 h 5 min", "3 days 2 h". */
export class ProviderWaitFormatter {
  static format(seconds: number): string {
    const total = Math.max(0, Math.ceil(seconds));
    if (total < 60) return `${ total } s`;
    if (total < 3_600) return `${ Math.ceil(total / 60) } min`;
    if (total < 2 * 86_400) {
      const hours = Math.floor(total / 3_600);
      const minutes = Math.ceil((total % 3_600) / 60);
      if (minutes === 60) return `${ hours + 1 } h`;
      return minutes ? `${ hours } h ${ minutes } min` : `${ hours } h`;
    }
    const days = Math.floor(total / 86_400);
    const hours = Math.round((total % 86_400) / 3_600);
    return hours ? `${ days } days ${ hours } h` : `${ days } days`;
  }
}
