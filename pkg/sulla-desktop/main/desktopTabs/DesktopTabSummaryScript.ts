// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface DesktopTabSummaryControl {
  label:     string;
  disabled?: boolean;
}

export interface DesktopTabSummaryInput {
  type:      string;
  label:     string;
  value?:    string;
  checked?:  boolean;
  /** True when the field looks sensitive (password, token, card...) and its value was withheld. */
  redacted?: boolean;
}

export interface DesktopTabSummary {
  title:     string;
  url?:      string;
  text:      string;
  truncated: boolean;
  headings:  { level: number; text: string }[];
  buttons:   DesktopTabSummaryControl[];
  inputs:    DesktopTabSummaryInput[];
}

export const DESKTOP_TAB_TEXT_LIMIT = 12_000;

/**
 * The read-only DOM summary run inside a tab's renderer, plus the main-side
 * normalizer that bounds whatever comes back. The script never reads cookies
 * or storage, never returns hidden inputs, and withholds the value of every
 * password-like field. Page content stays untrusted input for the caller.
 */
export class DesktopTabSummaryScript {
  constructor(private readonly textLimit: number = DESKTOP_TAB_TEXT_LIMIT) {}

  source(): string {
    return `(() => {
  const clip = (value, max) => { const s = String(value == null ? '' : value).replace(/\\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max) + '…' : s; };
  const shown = (el) => { if (!el.getClientRects().length) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const SENSITIVE = /pass|secret|token|api.?key|otp|one.?time|cvv|cvc|card|iban|ssn|\\bpin\\b/i;
  const labelFor = (el) => {
    let byFor = '';
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) byFor = l.innerText; }
    const wrap = el.closest('label');
    return clip(el.getAttribute('aria-label') || byFor || (wrap ? wrap.innerText : '') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '', 120);
  };
  const headings = [...document.querySelectorAll('h1,h2,h3,[role=heading]')].filter(shown).slice(0, 40)
    .map(h => ({ level: Number((h.tagName.match(/^H(\\d)$/) || [])[1] || h.getAttribute('aria-level') || 2), text: clip(h.innerText, 160) }))
    .filter(h => h.text);
  const buttons = [...document.querySelectorAll('button,[role=button],input[type=button],input[type=submit],[role=tab],[role=menuitem]')].filter(shown).slice(0, 80)
    .map(b => ({ label: clip(b.getAttribute('aria-label') || b.innerText || b.value || b.title, 120), disabled: !!b.disabled || b.getAttribute('aria-disabled') === 'true' }))
    .filter(b => b.label);
  const inputs = [...document.querySelectorAll('input,textarea,select')].filter(el => el.type !== 'hidden' && shown(el)).slice(0, 60).map(el => {
    const type = String(el.type || el.tagName).toLowerCase();
    const label = labelFor(el);
    const sensitive = type === 'password' || SENSITIVE.test(label) || SENSITIVE.test(el.name || '') || SENSITIVE.test(el.id || '') || /password|cc-|one-time-code/.test(el.autocomplete || '');
    const out = { type, label };
    if (type === 'checkbox' || type === 'radio') out.checked = !!el.checked;
    else if (sensitive) out.redacted = true;
    else if (type !== 'file') out.value = clip(el.value, 200);
    return out;
  });
  const body = document.body ? document.body.innerText : '';
  return { title: document.title, text: String(body).replace(/\\n{3,}/g, '\\n\\n').trim(), headings, buttons, inputs };
})()`;
  }

  normalize(raw: unknown, url?: string): DesktopTabSummary {
    const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const text = typeof value.text === 'string' ? value.text : '';
    const truncated = text.length > this.textLimit;
    return {
      title:    typeof value.title === 'string' ? value.title.slice(0, 300) : '',
      ...(url ? { url } : {}),
      text:     truncated ? `${ text.slice(0, this.textLimit) }…` : text,
      truncated,
      headings: this.list(value.headings, 40).map(h => ({ level: Number(h.level) || 2, text: String(h.text ?? '').slice(0, 200) })),
      buttons:  this.list(value.buttons, 80).map(b => ({ label: String(b.label ?? '').slice(0, 160), ...(b.disabled === true ? { disabled: true } : {}) })),
      inputs:   this.list(value.inputs, 60).map(i => this.input(i)),
    };
  }

  /** Title, URL and visible text only: what background_browse read returns for a human tab. */
  textOnly(title: string, url: string, text: string): DesktopTabSummary {
    return this.normalize({ title, text, headings: [], buttons: [], inputs: [] }, url);
  }

  private input(raw: Record<string, unknown>): DesktopTabSummaryInput {
    const out: DesktopTabSummaryInput = { type: String(raw.type ?? '').slice(0, 40), label: String(raw.label ?? '').slice(0, 160) };
    if (typeof raw.checked === 'boolean') out.checked = raw.checked;
    if (raw.redacted === true || out.type === 'password') out.redacted = true;
    else if (typeof raw.value === 'string') out.value = raw.value.slice(0, 240);
    return out;
  }

  private list(value: unknown, max: number): Record<string, unknown>[] {
    return Array.isArray(value) ? value.filter(item => item && typeof item === 'object').slice(0, max) as Record<string, unknown>[] : [];
  }
}
