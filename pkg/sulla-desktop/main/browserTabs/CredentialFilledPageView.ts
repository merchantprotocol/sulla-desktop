// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebContents } from 'electron';

const WORLD_ID = 7312; // Separate from the page, preload, and vault-fill worlds.
const MAX_CONTROLS = 100;
const MAX_CANDIDATES = 500;

const LABELS = ['Continue', 'Sign in', 'Log in', 'Next', 'Submit', 'Verify', 'Confirm', 'Cancel', 'Back'] as const;

interface SafeControl {
  kind: 'button' | 'link' | 'field';
  handle: string;
  label: string;
}

/** Reduced action view for credential-fill-tainted tabs. The DOM is untrusted, including its
 * stamped handles and labels. Never call a page-world serializer for this view. */
export class CredentialFilledPageView {
  constructor(private readonly webContents: WebContents, private readonly metadata = new WebsiteLoginMetadata()) {}

  async controls(scrollDirection?: 'up' | 'down'): Promise<SafeControl[]> {
    const result = await this.run('null', scrollDirection);
    return Array.isArray(result) ? result as SafeControl[] : [];
  }

  async markdown(scrollDirection?: 'up' | 'down'): Promise<string> {
    const controls = await this.controls(scrollDirection);
    return controls.map(({ kind, handle, label }) => handle ? `- **${ handle }** "${ label }"` : `- ${ kind }: ${ label }`).join('\n');
  }

  /** No page-world serializers, link destinations, document titles or route headers. */
  async releasedText(): Promise<string> {
    try {
      const result = await this.webContents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: `
        (() => {
          const route = location.pathname + location.search + location.hash;
          let text = String(document.body?.innerText || '').slice(0, 100000);
          for (const part of [location.href, route, location.pathname]) {
            if (part.length > 1) text = text.split(part).join(location.origin);
          }
          return text;
        })()
      ` }], false);
      if (typeof result !== 'string') return '';
      // This is visible body text rather than markup. Absolute URLs printed as text
      // are still URLs: project them to origins, never preserve link paths.
      return result.replace(/(?:https?:)?\/\/[^\s<>"']+/gi, value =>
        this.metadata.safeFilledDocumentUrl(value.startsWith('//') ? `https:${ value }` : value));
    } catch { return ''; }
  }

  async click(handle: string): Promise<boolean> {
    if (!/^@(?:btn|link)-[1-9][0-9]*$/.test(handle)) return false;
    return (await this.run(JSON.stringify(handle))) === true;
  }

  private async run(handle: string, scrollDirection?: 'up' | 'down'): Promise<unknown> {
    try {
      return await this.webContents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: `
        (() => {
          const state = globalThis.__sullaCredentialActions ??= {
            handles: new WeakMap(), targets: new Map(), next: 1,
          };
          const visible = (el) => {
            const style = getComputedStyle(el);
            return style.visibility !== 'hidden' && style.display !== 'none' && el.getClientRects().length > 0;
          };
          const requested = ${ handle };
          if (requested !== null) {
            const el = state.targets.get(requested);
            if (!el?.isConnected || !visible(el) || el.disabled) return false;
            // Match normal browser/click behavior for links that request a new tab.
            if (el.matches('a[target]')) el.removeAttribute('target');
            el.click();
            return true;
          }

          const scroll = ${ scrollDirection === 'up' ? -1 : scrollDirection === 'down' ? 1 : 0 };
          if (scroll) globalThis.scrollBy?.({ top: scroll * globalThis.innerHeight, behavior: 'instant' });

          // Only release fixed vocabulary, never text copied from the page.
          const labels = ${ JSON.stringify(LABELS) };
          const candidates = document.querySelectorAll('button, [role="button"], a[href], input, textarea, select');
          const controls = [];
          state.targets.clear();
          for (let i = 0; i < Math.min(candidates.length, ${ MAX_CANDIDATES }) && controls.length < ${ MAX_CONTROLS }; i++) {
            const el = candidates[i];
            if (!visible(el)) continue;
            const submit = el.matches('input[type="submit"], input[type="button"], input[type="reset"]');
            const kind = !submit && el.matches('input, textarea, select') ? 'field'
              : el.tagName === 'A' ? 'link' : 'button';
            if (kind === 'field') {
              controls.push({ kind, handle: '', label: '[hidden]' });
              continue;
            }
            const prefix = kind === 'button' ? '@btn-' : '@link-';
            let id = state.handles.get(el);
            if (!id || !id.startsWith(prefix)) {
              id = prefix + state.next++;
              state.handles.set(el, id);
            }
            const visibleLabel = kind === 'button' ? (submit ? el.value : el.innerText || '').trim().toLowerCase() : '';
            const label = labels.find((label) => label.toLowerCase() === visibleLabel) || (kind === 'button' ? 'Button' : 'Link');
            state.targets.set(id, el);
            controls.push({ kind, handle: id, label });
          }
          return controls;
        })()
      ` }], true);
    } catch {
      // Navigation or renderer teardown can invalidate either operation.
      return undefined;
    }
  }
}
