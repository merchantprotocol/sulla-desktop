// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type RateLimitHeaderSource = { get(name: string): string | null };

/**
 * Reads the quota windows the ChatGPT Codex backend sends on every Responses
 * reply (`x-codex-primary-*`, `x-codex-secondary-*`) and shapes them as the
 * `rate_limits` event CodexLimitNormalizer already understands. Codex's own
 * `exec --json` stream never repeats these values, so the provider bridge is
 * the one place Sulla can see them.
 */
export class CodexRateLimitHeaders {
  private static readonly WINDOWS = ['primary', 'secondary'] as const;

  toEvent(headers: RateLimitHeaderSource): { rate_limits: Record<string, Record<string, number>> } | null {
    const rateLimits: Record<string, Record<string, number>> = {};
    for (const window of CodexRateLimitHeaders.WINDOWS) {
      const parsed = this.window(headers, window);
      if (parsed) rateLimits[window] = parsed;
    }
    return Object.keys(rateLimits).length ? { rate_limits: rateLimits } : null;
  }

  private window(headers: RateLimitHeaderSource, name: string): Record<string, number> | null {
    const used = this.number(headers, `x-codex-${ name }-used-percent`);
    if (used === undefined) return null;
    const window: Record<string, number> = { used_percent: used };
    const minutes = this.number(headers, `x-codex-${ name }-window-minutes`);
    if (minutes !== undefined && minutes > 0) window.window_minutes = minutes;
    const resetAt = this.number(headers, `x-codex-${ name }-reset-at`);
    const resetAfter = this.number(headers, `x-codex-${ name }-reset-after-seconds`);
    if (resetAt !== undefined && resetAt > 0) window.resets_at = resetAt;
    else if (resetAfter !== undefined && resetAfter >= 0) window.resets_in_seconds = resetAfter;
    return window;
  }

  private number(headers: RateLimitHeaderSource, name: string): number | undefined {
    const raw = headers.get(name)?.trim();
    if (!raw) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }
}
