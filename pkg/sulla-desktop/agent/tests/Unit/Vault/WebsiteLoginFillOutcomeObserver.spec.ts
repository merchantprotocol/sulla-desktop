// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import { WebsiteLoginFillOutcomeObserver } from '../../../../main/startup/WebsiteLoginFillOutcomeObserver';
import { WebsiteLoginVisibleError } from '../../../../main/startup/WebsiteLoginVisibleError';

const FILLED_ORIGIN = 'https://staging.ripplecore-synthetic.com';
const SECRET = 'Synthetic-Secret-42';
const fields = { username: true, password: true };

interface PageState { outcome_reason: string; password_input_present: boolean }

/** A synthetic sign-in tab that exposes only the observer's fixed-code probe result. */
class SyntheticSignInTab extends EventEmitter {
  url = `${ FILLED_ORIGIN }/sign-in`;
  scripts: string[] = [];
  onProbe?: () => void;

  constructor(private readonly pageState: PageState) { super(); }

  getURL(): string { return this.url; }

  async executeJavaScriptInIsolatedWorld(_worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
    this.scripts.push(scripts[0]?.code ?? '');
    this.onProbe?.();
    return this.pageState;
  }
}

const metadata = new WebsiteLoginMetadata();

function contextFor(tab: SyntheticSignInTab) {
  const guard = CredentialFilledDocumentGuard.forWebContents(tab as any, metadata);
  guard.markCredentialFilled(metadata.sitePartsFrom(FILLED_ORIGIN)!, true);
  guard.rememberLoginOutcomeContext(FILLED_ORIGIN, fields, guard.getDocumentGeneration());
  return { guard, context: guard.getLoginOutcomeContext()! };
}

async function read(tab: SyntheticSignInTab, timeoutMs = 25) {
  const { guard, context } = contextFor(tab);
  return new WebsiteLoginFillOutcomeObserver(metadata, 7311, timeoutMs).read(tab as any, guard, context);
}

function navigate(tab: SyntheticSignInTab, url: string): void {
  tab.url = url;
  tab.emit('did-navigate', {}, url, 200, 'OK', true);
}

describe('website-login fill outcome', () => {
  it('reads a fixed outcome after a same-origin full navigation with no password input', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', password_input_present: false });
    const { guard, context } = contextFor(tab);
    navigate(tab, `${ FILLED_ORIGIN }/home`);
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, guard, context);

    expect(result).toMatchObject({ authenticated: true, outcome: 'accepted', reason: 'none', new_origin: FILLED_ORIGIN });
    expect(result).not.toHaveProperty('submit_observed');
  });

  it('does not accept a redirect to a sibling host the saved wildcard would also allow', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', password_input_present: false });
    const { guard, context } = contextFor(tab);
    navigate(tab, 'https://other.ripplecore-synthetic.com/home');
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, guard, context);

    expect(result).toMatchObject({ authenticated: false, outcome: 'unknown' });
    expect(result).not.toHaveProperty('new_origin');
    expect(tab.scripts).toEqual([]);
  });

  it('does not treat a same-document form disappearance as confirmed authentication', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'none', password_input_present: false }));

    expect(result).toMatchObject({ authenticated: false, outcome: 'timed_out' });
  });

  it('reports a same-page wrong password with a fixed message', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'invalid_credentials', password_input_present: true }));

    expect(result).toMatchObject({ outcome: 'rejected', reason: 'invalid_credentials', authenticated: false });
    expect(result.visible_error).toBe(WebsiteLoginVisibleError.message('invalid_credentials'));
  });

  it('reports MFA without promoting it to authentication', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'mfa_required', password_input_present: false }));

    expect(result).toMatchObject({ outcome: 'mfa_required', reason: 'mfa_required', authenticated: false });
  });

  it('returns unknown if the document generation changes during the isolated probe', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'invalid_credentials', password_input_present: true });
    const { guard, context } = contextFor(tab);
    tab.onProbe = () => navigate(tab, `${ FILLED_ORIGIN }/next`);
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, guard, context);

    expect(result).toMatchObject({ outcome: 'unknown', authenticated: false, reason: 'none' });
  });

  it('maps an unrecognized page value to a fixed code instead of passing it through', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: `Wrong password ${ SECRET }`, password_input_present: true }));

    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe('isolated-world error classifier', () => {
  function classify(errorText: string): unknown {
    const node = {
      getClientRects: () => [{}],
      matches: () => true,
      text: errorText,
    };
    const document = {
      querySelectorAll: () => [node],
      createTreeWalker: (root: { text: string }) => {
        let done = false;
        return { nextNode: () => {
          if (done) return null;
          done = true;
          return { substringData: (start: number, count: number) => root.text.substr(start, count) };
        } };
      },
    };
    return runInNewContext(`(${ WebsiteLoginVisibleError.classifierSource() })()`, {
      document, NodeFilter: { SHOW_TEXT: 4 }, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    });
  }

  it('returns only a fixed code even when the page reflects the filled secret', () => {
    for (const reflected of [SECRET, SECRET.toUpperCase(), SECRET.split('').join(' '), `${ SECRET.slice(0, 8) }​${ SECRET.slice(8) }`]) {
      const code = classify(`Incorrect password for ${ reflected }`);
      expect(code).toBe('invalid_credentials');
      expect(WebsiteLoginVisibleError.message(WebsiteLoginVisibleError.reason(code))).not.toContain(SECRET.slice(0, 6));
    }
  });

  it('classifies an unrecognized explicit error as unknown_error, not page text', () => {
    expect(classify(`Something odd happened ${ SECRET }`)).toBe('unknown_error');
  });
});
