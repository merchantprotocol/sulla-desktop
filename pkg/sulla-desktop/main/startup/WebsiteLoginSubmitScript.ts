// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MAX_CANDIDATES, MAX_CONTROLS } from '@pkg/main/browserTabs/CredentialFilledPageView';
import type { WebsiteLoginAttempt } from './WebsiteLoginDomFill';

/** An attempt's form is known only from references recorded in the fill world. */
export class WebsiteLoginSubmitScript {
  static build(attempt: WebsiteLoginAttempt, origin: string): string {
    const source = this.submit.toString().replace(/^static /, 'function ').replace(/^submit\(/, 'function submit(');
    return `(${ source })(${ JSON.stringify(attempt) }, ${ JSON.stringify(origin) }, ${ MAX_CANDIDATES }, ${ MAX_CONTROLS })`;
  }

  private static submit(attempt: WebsiteLoginAttempt, origin: string, maxCandidates: number, maxControls: number): 'observed' | 'refused' | 'unobserved' {
    const state = (globalThis as any)[attempt.key];
    if (!state || state.document !== document || Date.now() >= attempt.deadline || location.origin !== origin) return 'refused';
    const { usernameField, passwordField, form } = state as {
      usernameField: HTMLInputElement; passwordField: HTMLInputElement; form?: HTMLFormElement;
    };
    if (!form || !form.isConnected || !usernameField.isConnected || !passwordField.isConnected ||
        usernameField.ownerDocument !== document || passwordField.ownerDocument !== document ||
        usernameField.form !== form || passwordField.form !== form) return 'refused';

    // R3-02/R4-01: click-equivalent only. The submitter must be the filled form's own enabled submit
    // button AND a button the restricted page view exposes (same selector, visibility rule and
    // limits as CredentialFilledPageView), activated with a real click so page click handling runs.
    const isVisible = (el: Element) => {
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && el.getClientRects().length > 0;
    };
    const exposedButtons = new Set<Element>();
    const all = document.querySelectorAll('button, [role="button"], a[href], input, textarea, select');
    let controls = 0;
    for (let i = 0; i < Math.min(all.length, maxCandidates) && controls < maxControls; i++) {
      const el = all[i];
      if (!isVisible(el)) continue;
      controls++;
      const inputButton = el.matches('input[type="submit"], input[type="button"], input[type="reset"]');
      if (inputButton || !el.matches('input, textarea, select')) exposedButtons.add(el);
    }
    const candidates = form.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input[type="submit"]');
    const own = (form.id ? document.querySelectorAll<HTMLButtonElement | HTMLInputElement>(`[form="${ CSS.escape(form.id) }"]`) : []);
    const submitter = [...Array.from(candidates), ...Array.from(own)].find(el =>
      el.form === form && el.type === 'submit' && !el.matches(':disabled') && exposedButtons.has(el));
    if (!submitter) return 'refused';
    const safeSubmission = () => {
      const attribute = (key: string) => submitter.getAttribute('form' + key) ?? form.getAttribute(key);
      const destination = attribute('action');
      const url = new URL(destination || document.URL, document.baseURI);
      const target = attribute('target') || document.querySelector('base[target]')?.getAttribute('target') || '';
      return Date.now() < attempt.deadline && location.origin === origin &&
        form.isConnected && usernameField.isConnected && passwordField.isConnected &&
        usernameField.form === form && passwordField.form === form &&
        submitter.isConnected && submitter.form === form &&
        url.origin === origin && !url.username && !url.password &&
        attribute('method')?.toLowerCase() === 'post' && (target === '' || target.toLowerCase() === '_self');
    };

    let observed = false;
    let refused = false;
    const onSubmit = (event: SubmitEvent) => {
      if (!event.isTrusted || event.target !== form || event.submitter !== submitter) return;
      try { refused = !safeSubmission(); } catch { refused = true; }
      if (refused) event.preventDefault();
      else observed = true;
    };

    try {
      if (!safeSubmission()) return 'refused';
      form.addEventListener('submit', onSubmit);
      HTMLElement.prototype.click.call(submitter);
      return refused ? 'refused' : observed ? 'observed' : 'unobserved';
    } catch { return 'refused'; } finally {
      form.removeEventListener('submit', onSubmit);
    }
  }
}
