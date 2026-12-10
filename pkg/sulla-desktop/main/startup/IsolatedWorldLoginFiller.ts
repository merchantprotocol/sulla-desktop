// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { WebsiteLoginDomFill } from './WebsiteLoginDomFill';
import type { WebsiteLoginFillCredentials } from './MainProcessFillKey';

/** Outcome codes only; the renderer never returns field values. */
export type IsolatedWorldFillOutcome = 'filled' | 'origin_changed' | 'no_form' | 'failed';

export interface IsolatedWorldLoginFillResult {
  status: IsolatedWorldFillOutcome;
  fields: { username: boolean; password: boolean };
}

/** The subset of Electron.WebContents the filler needs. */
export interface IsolatedWorldFillTarget {
  getURL(): string;
  readonly mainFrame?: { readonly origin?: string } | null;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>, userGesture?: boolean): Promise<unknown>;
}

/**
 * Dedicated isolated world for vault fills. 0 is the page's main world and 999
 * is Electron's context-isolation preload world; neither is used here.
 */
export const VAULT_FILL_WORLD_ID = 7311;

/**
 * Writes a website login into a page from the trusted side, for pages that are
 * not secure contexts (plain http). The script runs in its own isolated world:
 * it shares the DOM with the page but none of its JavaScript globals, so the
 * page cannot shadow `location`, the input value setter, or a bridge object,
 * and it never sees the credential in a global or an event payload. The site
 * is checked in main just before injection and again inside the world at fill
 * time, against the frame's live location.
 */
export class IsolatedWorldLoginFiller {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly worldId: number = VAULT_FILL_WORLD_ID,
  ) {}

  async fill(
    target: IsolatedWorldFillTarget,
    savedSite: WebsiteLoginSiteParts,
    credentials: WebsiteLoginFillCredentials,
    humanItem = false,
  ): Promise<IsolatedWorldFillOutcome> {
    return (await this.fillFields(target, savedSite, credentials, humanItem)).status;
  }

  async fillFields(
    target: IsolatedWorldFillTarget,
    savedSite: WebsiteLoginSiteParts,
    credentials: WebsiteLoginFillCredentials,
    _humanItem = false,
    deadline = Number.POSITIVE_INFINITY,
    attemptKey = '',
  ): Promise<IsolatedWorldLoginFillResult> {
    const empty = { status: 'failed' as IsolatedWorldFillOutcome, fields: { username: false, password: false } };
    if (!this.frameStillMatches(target, savedSite)) return { ...empty, status: 'origin_changed' };

    let code = this.buildScript(savedSite, credentials, deadline, attemptKey);
    try {
      const outcome = await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code }], false);
      if (outcome === 'filled') return { status: 'filled', fields: { username: true, password: true } };
      if (outcome === 'origin_changed' || outcome === 'no_form') return { status: outcome, fields: { username: false, password: false } };
      if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return empty;
      const value = outcome as Record<string, unknown>;
      const rawFields = value.fields && typeof value.fields === 'object' && !Array.isArray(value.fields)
        ? value.fields as Record<string, unknown>
        : {};
      const status = value.status === 'filled' || value.status === 'origin_changed' || value.status === 'no_form'
        ? value.status
        : 'failed';
      return {
        status,
        fields: { username: rawFields.username === true, password: rawFields.password === true },
      };
    } catch {
      // The script source holds the credential; never log or rethrow the error.
      return empty;
    } finally {
      code = '';
    }
  }

  async submit(target: IsolatedWorldFillTarget, attemptKey: string, deadline = Number.POSITIVE_INFINITY): Promise<unknown> {
    try {
      return await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: WebsiteLoginDomFill.submitSource(attemptKey, deadline) }], false);
    } catch {
      return false;
    }
  }

  async clearAttempt(target: IsolatedWorldFillTarget, attemptKey: string): Promise<void> {
    try {
      await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: WebsiteLoginDomFill.clearAttemptSource(attemptKey) }], false);
    } catch {
      // A document may navigate while its autofill attempt is being cleaned up.
    }
  }

  /** Both the committed URL and the main frame's security origin must match the saved site. */
  private frameStillMatches(target: IsolatedWorldFillTarget, savedSite: WebsiteLoginSiteParts): boolean {
    try {
      const url = target.getURL();
      const frameOrigin = target.mainFrame?.origin;
      const saved = `${ savedSite.protocol }//${ savedSite.hostname }${ savedSite.port ? `:${ savedSite.port }` : '' }`;
      // This filler is only for plain-http pages; a page that went https uses the page-key path.
      return typeof frameOrigin === 'string' &&
        new URL(url).protocol === 'http:' &&
        this.websiteLoginMetadata.concreteOriginFrom(url) === saved &&
        this.websiteLoginMetadata.concreteOriginFrom(frameOrigin) === saved;
    } catch {
      return false;
    }
  }

  /**
   * Self-contained script. Uses only this world's own globals; never touches
   * window.sullaBridge (the page world can replace it while context isolation is off).
   * Field detection mirrors GuestBridgePreload.detectLoginForm.
   */
  private buildScript(savedSite: WebsiteLoginSiteParts, credentials: WebsiteLoginFillCredentials, deadline: number, attemptKey: string): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    const payload = JSON.stringify({ username: credentials.username, password: credentials.password });
    return `
      (function() {
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        var credentials = ${ payload };
        var deadline = ${ deadline };
        var result = { status: 'failed', fields: { username: false, password: false } };
        try {
          if (location.protocol !== 'http:' ||
              !matchesSite(savedSite, { protocol: location.protocol, hostname: location.hostname, port: location.port })) {
            result.status = 'origin_changed';
            return result;
          }
          ${ WebsiteLoginDomFill.source(attemptKey) }
        } catch (error) {
          return result;
        } finally {
          credentials.username = '';
          credentials.password = '';
          credentials = null;
        }
      })();
    `;
  }

}
