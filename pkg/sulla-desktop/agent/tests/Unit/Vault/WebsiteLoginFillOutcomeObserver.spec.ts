// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import { WebsiteLoginFillOutcomeObserver } from '../../../../main/startup/WebsiteLoginFillOutcomeObserver';

interface SyntheticOutcomeState {
  mfa_required: boolean;
  signed_in: boolean;
  has_error: boolean;
  password_input_present: boolean;
  visible_error_text: string;
}

class SyntheticLoginPage extends EventEmitter {
  url = 'https://login.ripplecore.app/sign-in';

  constructor(
    private readonly inspection: SyntheticOutcomeState,
    private readonly redirectTo?: string,
    private readonly reflectedError?: string,
    private readonly filledSecret?: string,
  ) { super(); }

  getURL(): string { return this.url; }

  async executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
    const code = scripts[0]?.code ?? '';
    if (worldId === 7313) return true;
    if (code.includes("const key = '__sullaVaultFillOutcomeState'")) {
      if (this.redirectTo) {
        this.url = this.redirectTo;
        this.emit('did-navigate', {}, this.url, 200, 'OK', true);
      }
      return true;
    }
    if (code.includes('const explicitErrors')) {
      if (!this.reflectedError) return this.inspection;
      const errorNode = { getClientRects: () => [{}], innerText: `Incorrect password: ${ this.reflectedError }`, textContent: '' };
      const document = {
        querySelectorAll: (selector: string) => selector.includes('[role="alert"]') ? [errorNode] : [],
        querySelector: (selector: string) => selector === 'input[type="password"]' ? {} : null,
        getElementById: () => null,
      };
      return runInNewContext(code, {
        document,
        location: { pathname: '/sign-in' },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
        __sullaVaultFillOutcomeState: { secrets: this.filledSecret ? [this.filledSecret] : [] },
      });
    }
    return true;
  }
}

const metadata = new WebsiteLoginMetadata();
const savedSite = metadata.sitePartsFrom('https://*.ripplecore.app')!;
const fields = { username: true, password: true };

function setup(inspection: Partial<SyntheticOutcomeState> = {}, redirectTo?: string, reflectedError?: string, filledSecret?: string) {
  const state: SyntheticOutcomeState = {
    mfa_required: false,
    signed_in: false,
    has_error: false,
    password_input_present: true,
    visible_error_text: 'No visible error.',
    ...inspection,
  };
  const page = new SyntheticLoginPage(state, redirectTo, reflectedError, filledSecret);
  const guard = CredentialFilledDocumentGuard.forWebContents(page as any, metadata);
  guard.markCredentialFilled(savedSite, true);
  return { page, guard, startingGeneration: guard.getDocumentGeneration() };
}

describe('website-login fill outcome', () => {
  it('accepts only a positive signed-in marker for a same-document success', async() => {
    const { page, guard, startingGeneration } = setup({ signed_in: true });
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(page as any, guard, savedSite, true, fields, true, startingGeneration);

    expect(result).toMatchObject({ fields, submit_observed: true, authenticated: true, outcome: 'accepted' });
  });

  it('rejects a same-page wrong-password state and redacts split, case-folded values', async() => {
    const secret = '  SYNTHETIC-secret-42  ';
    const reflected = 's y n t h e t i c - s e c r e t - 4 2';
    const { page, guard, startingGeneration } = setup({ has_error: true }, undefined, reflected, secret);
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(page as any, guard, savedSite, true, fields, true, startingGeneration);

    expect(result.outcome).toBe('rejected');
    expect(result.reason).toBe('invalid_credentials');
    expect(result.visible_error_text).toContain('[redacted]');
    expect(result.visible_error_text).not.toContain(secret.trim());
    expect(result.visible_error_text).not.toContain(reflected);
    expect(result.visible_error_text.length).toBeLessThanOrEqual(200);
  });

  it('reports MFA without promoting a verification step to authentication', async() => {
    const { page, guard, startingGeneration } = setup({ mfa_required: true });
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(page as any, guard, savedSite, true, fields, true, startingGeneration);

    expect(result).toMatchObject({ authenticated: false, outcome: 'mfa_required', reason: 'mfa_required' });
  });

  it('leaves submit disabled unless explicitly requested', async() => {
    const { page, guard, startingGeneration } = setup();
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(page as any, guard, savedSite, true, fields, false, startingGeneration);

    expect(result).toMatchObject({ fields, submit_observed: false, authenticated: false, outcome: 'unknown', reason: 'unknown' });
  });

  it('accepts a full navigation to a matching wildcard subdomain only', async() => {
    const { page, guard, startingGeneration } = setup({ password_input_present: false }, 'https://staging.ripplecore.app/home');
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(page as any, guard, savedSite, true, fields, true, startingGeneration);

    expect(result).toMatchObject({ outcome: 'accepted', authenticated: true, new_origin: 'https://staging.ripplecore.app' });
  });

  it('does not accept a sibling redirect or a same-document route change', async() => {
    const sibling = setup({ password_input_present: false }, 'https://evilripplecore.app/home');
    const denied = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(sibling.page as any, sibling.guard, savedSite, true, fields, true, sibling.startingGeneration);
    expect(denied.outcome).not.toBe('accepted');
    expect(denied.new_origin).toBeUndefined();

    const sameDocument = setup({ password_input_present: false });
    sameDocument.page.url = 'https://staging.ripplecore.app/home'; // pushState does not emit did-navigate.
    const unchanged = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 0)
      .observe(sameDocument.page as any, sameDocument.guard, savedSite, true, fields, true, sameDocument.startingGeneration);
    expect(unchanged.outcome).not.toBe('accepted');
  });
});
