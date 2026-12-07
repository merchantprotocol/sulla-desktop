// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

const MESSAGES = {
  invalid_credentials: 'The site says the username or password is incorrect.',
  account_not_found: 'The site says no account matches.',
  mfa_required: 'The site asks for a verification code.',
  rate_limited: 'The site says too many attempts; wait and retry.',
  captcha: 'The site shows a CAPTCHA.',
  unknown_error: 'The site shows an error Sulla could not classify.',
  none: 'No visible error.',
  submit_refused: 'No visible error.',
} as const;

export type WebsiteLoginOutcomeReason = keyof typeof MESSAGES;

/** The only page-outcome vocabulary allowed across the renderer boundary. */
export class WebsiteLoginVisibleError {
  static reason(value: unknown): WebsiteLoginOutcomeReason {
    return typeof value === 'string' && Object.hasOwn(MESSAGES, value) ? value as WebsiteLoginOutcomeReason : 'none';
  }

  static message(reason: WebsiteLoginOutcomeReason): string {
    return MESSAGES[reason];
  }

  static classifierSource(): string {
    return `({${ Function.prototype.toString.call(this.classify).replace(/^static /, '') }}).classify`;
  }

  /** Runs in the isolated world. Neither raw DOM text nor matched substrings are returned. */
  private static classify(): Exclude<WebsiteLoginOutcomeReason, 'submit_refused'> {
    const explicit = '[role="alert"], .cl-formFieldErrorText, [data-field-error="true"], [aria-invalid="true"]';
    const candidates = document.querySelectorAll(explicit + ', [aria-live]:not([aria-live="off"])');
    let fallback: 'unknown_error' | 'none' = 'none';
    for (let i = 0; i < Math.min(candidates.length, 20); i++) {
      const node = candidates[i];
      if (!node.getClientRects().length) continue;
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const textNodes = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let text = '';
      // Avoid innerText/textContent, which would materialize every descendant.
      for (let j = 0; j < 20 && text.length < 500; j++) {
        const next = textNodes.nextNode() as Text | null;
        if (!next) break;
        text += next.substringData(0, 500 - text.length);
      }
      if (/captcha|not a robot/i.test(text)) return 'captcha';
      if (/rate.?limit|too many|try again later|temporarily blocked/i.test(text)) return 'rate_limited';
      if (/account (?:was )?not found|no account|user not found|email not found|not registered/i.test(text)) return 'account_not_found';
      if (/verification required|enter (?:your |the )?(?:verification|security) code/i.test(text)) return 'mfa_required';
      if (/invalid (?:username|password|credentials|login)|incorrect (?:username|password|credentials)|wrong password|credentials do not match/i.test(text)) return 'invalid_credentials';
      if (node.matches(explicit) || /error|invalid|incorrect|wrong|failed|try again/i.test(text)) fallback = 'unknown_error';
    }
    return fallback;
  }
}
