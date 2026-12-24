// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * When the Google account's plan is used up, `agy` does not fail the turn. It
 * streams a normal assistant reply such as
 * "⚠ Individual quota reached. Please upgrade your subscription to increase
 * your limits. Resets in 16h11m51s." and exits successfully. Without this
 * check, a delegated worker settles as `completed`, its parent relaunches it
 * into the same dead quota, and the quota gate never learns the reset time.
 *
 * Only a reply that is the banner itself counts. A worker that merely writes
 * about quotas is never treated as a quota failure.
 */
export class AntigravityQuotaBanner {
  private static readonly BANNER = /^\W{0,4}individual quota reached\b/i;
  private static readonly MAX_BANNER_CHARS = 400;
  private static readonly RESET = /\bresets in\s+((?:\d+\s*(?:d|h|m|s)\s*)+)/i;
  private static readonly PART = /(\d+)\s*(d|h|m|s)/gi;
  private static readonly UNIT_SECONDS: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };

  /** The banner's reset wait in seconds, `null` when it names none, or undefined when the text is not the banner. */
  static match(text: string | null | undefined): { resetsInSeconds?: number } | undefined {
    const reply = (text ?? '').trim();
    if (!reply || reply.length > this.MAX_BANNER_CHARS || !this.BANNER.test(reply)) return undefined;
    const reset = reply.match(this.RESET)?.[1];
    if (!reset) return {};
    let total = 0;
    for (const part of reset.matchAll(this.PART)) total += Number(part[1]) * this.UNIT_SECONDS[part[2].toLowerCase()];
    return total > 0 ? { resetsInSeconds: total } : {};
  }
}
