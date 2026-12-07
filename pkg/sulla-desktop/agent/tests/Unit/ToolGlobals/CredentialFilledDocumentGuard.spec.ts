// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';

class SyntheticWebContents extends EventEmitter {
  url = 'https://staging.ripplecore.app/sign-in';
  noPasswordInput = true;

  getURL(): string { return this.url; }

  async executeJavaScriptInIsolatedWorld(): Promise<unknown> {
    return this.noPasswordInput;
  }
}

const metadata = new WebsiteLoginMetadata();
// Main marks the fill with the concrete tab origin it authorized, never the saved wildcard rule.
const site = metadata.sitePartsFrom('https://staging.ripplecore.app')!;

function setup() {
  const webContents = new SyntheticWebContents();
  const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any, metadata);
  guard.markCredentialFilled(site, true);
  return { webContents, guard };
}

async function finishNavigation(webContents: SyntheticWebContents, url: string): Promise<void> {
  webContents.url = url;
  webContents.emit('did-navigate', {}, url, 200, 'OK', true);
  webContents.emit('did-finish-load');
  await new Promise(resolve => setTimeout(resolve, 260));
}

describe('credential-filled document content restriction', () => {
  it('does not lift on cleared fields or a same-document route change', () => {
    const { webContents, guard } = setup();
    webContents.url = 'https://staging.ripplecore.app/home'; // pushState only; no did-navigate.
    webContents.emit('did-navigate-in-page', {}, webContents.url, false, true);

    expect(guard.isCredentialFillTainted()).toBe(true);
    expect(guard.isCredentialContentRestricted()).toBe(true);
  });

  it('lifts content only after full navigation to an approved origin without a password input', async() => {
    const { webContents, guard } = setup();
    await finishNavigation(webContents, 'https://staging.ripplecore.app/home');

    expect(guard.isCredentialContentRestricted()).toBe(false);
    expect(guard.isCredentialFillTainted()).toBe(true);
    expect(guard.isCredentialFilledDocument()).toBe(false);
    expect(guard.getCredentialFilledProjection()?.url).toBe('https://staging.ripplecore.app');

    guard.markCredentialFilled(site, true);
    expect(guard.isCredentialContentRestricted()).toBe(true);
  });

  it('keeps a password form and a denied sibling redirect restricted', async() => {
    const passwordForm = setup();
    passwordForm.webContents.noPasswordInput = false;
    await finishNavigation(passwordForm.webContents, 'https://staging.ripplecore.app/sign-in');
    expect(passwordForm.guard.isCredentialContentRestricted()).toBe(true);

    const denied = setup();
    await finishNavigation(denied.webContents, 'https://evilripplecore.app/home');
    expect(denied.guard.isCredentialContentRestricted()).toBe(true);
    expect(denied.guard.isCredentialFillTainted()).toBe(true);

    // A sibling the saved wildcard would also allow is still not the filled origin.
    const sibling = setup();
    await finishNavigation(sibling.webContents, 'https://other.ripplecore.app/home');
    expect(sibling.guard.isCredentialContentRestricted()).toBe(true);
  });
});
