// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

const REASONS = ['invalid_credentials', 'account_not_found', 'mfa_required', 'rate_limited', 'captcha', 'unknown_error', 'none'] as const;

export type WebsiteLoginOutcomeReason = typeof REASONS[number];

/** Classifies page-visible sign-in errors while preserving their displayed text. */
export class WebsiteLoginVisibleError {
  static reason(value: unknown): WebsiteLoginOutcomeReason {
    return typeof value === 'string' && (REASONS as readonly string[]).includes(value) ? value as WebsiteLoginOutcomeReason : 'none';
  }

  static classifierSource(): string {
    return `({${ Function.prototype.toString.call(this.classify).replace(/^static /, '') }}).classify`;
  }

  /** Runs in the isolated world and returns actual visible page text with its best-effort category. */
  private static classify(): { reason: WebsiteLoginOutcomeReason; visibleError: string } {
    const explicit = '[role="alert"], .cl-formFieldErrorText, [data-field-error="true"], [aria-invalid="true"]';
    const candidates = document.querySelectorAll(explicit + ', [aria-live]:not([aria-live="off"])');
    let reason: WebsiteLoginOutcomeReason = 'none';
    const messages: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const node = candidates[i];
      if (!node.getClientRects().length) continue;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const element = node as HTMLElement;
      const text = typeof element.innerText === 'string' ? element.innerText.trim() : (element.textContent ?? '').trim();
      if (!text || messages.includes(text)) continue;
      messages.push(text);
      if (/captcha|not a robot/i.test(text)) reason = 'captcha';
      else if (/rate.?limit|too many|try again later|temporarily blocked/i.test(text)) reason = 'rate_limited';
      else if (/account (?:was )?not found|no account|user not found|email not found|not registered/i.test(text)) reason = 'account_not_found';
      else if (/verification required|enter (?:your |the )?(?:verification|security) code/i.test(text)) reason = 'mfa_required';
      else if (/invalid (?:username|password|credentials|login)|incorrect (?:username|password|credentials)|wrong password|credentials do not match/i.test(text)) reason = 'invalid_credentials';
      else if (node.matches(explicit) || /error|invalid|incorrect|wrong|failed|try again/i.test(text)) reason = 'unknown_error';
    }
    return { reason, visibleError: messages.join('\n') };
  }
}
