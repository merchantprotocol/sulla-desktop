// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';

class SyntheticWebContents extends EventEmitter {
  url = 'https://staging.ripplecore-synthetic.com/sign-in';

  getURL(): string { return this.url; }
}

const metadata = new WebsiteLoginMetadata();
// Main marks the fill with the concrete tab origin it authorized, never the saved wildcard rule.
const site = metadata.sitePartsFrom('https://staging.ripplecore-synthetic.com')!;

function navigate(webContents: SyntheticWebContents, url: string): void {
  webContents.url = url;
  webContents.emit('did-navigate', {}, url, 200, 'OK', true);
  webContents.emit('did-finish-load');
}

describe('credential-filled document restriction', () => {
  it('stays tainted for the WebContents after cleared fields, route changes and a clean same-origin navigation', () => {
    const webContents = new SyntheticWebContents();
    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any, metadata);
    guard.markCredentialFilled(site, true);

    webContents.emit('did-navigate-in-page', {}, 'https://staging.ripplecore-synthetic.com/home', false, true);
    expect(guard.isCredentialFillTainted()).toBe(true);

    navigate(webContents, 'https://staging.ripplecore-synthetic.com/home');
    expect(guard.isCredentialFillTainted()).toBe(true);
    expect(guard.getCommittedOrigin()).toBe('https://staging.ripplecore-synthetic.com');
    // Agent-visible address is origin only.
    expect(guard.getCredentialFilledProjection()?.url).toBe('https://staging.ripplecore-synthetic.com');
  });

  it('advances the fill epoch on every fill so stale observers can detect a re-fill', () => {
    const webContents = new SyntheticWebContents();
    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any, metadata);
    guard.markCredentialFilled(site, true);
    const first = guard.getFillEpoch();
    guard.markCredentialFilled(site, true);

    expect(guard.getFillEpoch()).toBeGreaterThan(first);
  });

  it('taints a popup that already existed when its opener is filled (SEC-12)', () => {
    const openerContents = new SyntheticWebContents();
    const popupContents = new SyntheticWebContents();
    const opener = CredentialFilledDocumentGuard.forWebContents(openerContents as any, metadata);
    const popup = CredentialFilledDocumentGuard.forWebContents(popupContents as any, metadata);
    popup.inheritCredentialTaintFrom(opener);
    expect(popup.isCredentialFillTainted()).toBe(false);

    opener.markCredentialFilled(site, true);
    expect(popup.isCredentialFillTainted()).toBe(true);

    navigate(popupContents, 'https://staging.ripplecore-synthetic.com/elsewhere');
    expect(popup.isCredentialFillTainted()).toBe(true);
  });
});
