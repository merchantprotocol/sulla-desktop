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

type SubmitAnswer = 'observed' | 'refused' | 'unobserved';
interface PageState { outcome_reason: string; password_input_present: boolean }

/** A synthetic sign-in tab: answers the observer's isolated-world scripts by kind. */
class SyntheticSignInTab extends EventEmitter {
  url = `${ FILLED_ORIGIN }/sign-in`;
  scripts: string[] = [];

  constructor(
    private readonly submitAnswer: SubmitAnswer,
    private readonly afterSubmit: PageState,
    private readonly redirectTo?: string,
  ) { super(); }

  getURL(): string { return this.url; }

  async executeJavaScriptInIsolatedWorld(_worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
    const code = scripts[0]?.code ?? '';
    this.scripts.push(code);
    if (code.includes('function submit(')) {
      if (this.submitAnswer === 'observed' && this.redirectTo) {
        this.url = this.redirectTo;
        this.emit('did-navigate', {}, this.redirectTo, 200, 'OK', true);
      }
      return this.submitAnswer;
    }
    if (code.includes('outcome_reason')) return this.afterSubmit;
    return true;
  }
}

const metadata = new WebsiteLoginMetadata();

async function observe(tab: SyntheticSignInTab, submit = true) {
  const guard = CredentialFilledDocumentGuard.forWebContents(tab as any, metadata);
  guard.markCredentialFilled(metadata.sitePartsFrom(FILLED_ORIGIN)!, true);
  const attempt = { key: '__sullaFillAttempt_test', deadline: Date.now() + 2_000 };
  return new WebsiteLoginFillOutcomeObserver(metadata, 7311, 300).observe(
    tab as any, guard, FILLED_ORIGIN, fields, submit, guard.getDocumentGeneration(), new AbortController().signal, attempt,
  );
}

describe('website-login fill outcome', () => {
  it('runs nothing in the page and reports unknown unless submit is requested', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'none', password_input_present: false });
    const result = await observe(tab, false);

    expect(result).toMatchObject({ fields, submit_observed: false, authenticated: false, outcome: 'unknown', reason: 'none' });
    expect(tab.scripts).toEqual([]);
  });

  it('accepts only after a full navigation back to the filled origin with no password input', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'none', password_input_present: false }, `${ FILLED_ORIGIN }/home`);
    const result = await observe(tab);

    expect(result).toMatchObject({ submit_observed: true, authenticated: true, outcome: 'accepted', new_origin: FILLED_ORIGIN });
  });

  it('does not accept a redirect to a sibling host the saved wildcard would also allow', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'none', password_input_present: false }, 'https://other.ripplecore-synthetic.com/home');
    const result = await observe(tab);

    expect(result).toMatchObject({ authenticated: false, outcome: 'unknown' });
    expect(result).not.toHaveProperty('new_origin');
  });

  it('does not treat a same-document success without navigation as authentication', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'none', password_input_present: false });
    const result = await observe(tab);

    expect(result).toMatchObject({ submit_observed: true, authenticated: false, outcome: 'timed_out' });
  });

  it('reports a same-page wrong password with a fixed message', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'invalid_credentials', password_input_present: true });
    const result = await observe(tab);

    expect(result).toMatchObject({ outcome: 'rejected', reason: 'invalid_credentials', authenticated: false });
    expect(result.visible_error).toBe(WebsiteLoginVisibleError.message('invalid_credentials'));
  });

  it('reports MFA without promoting it to authentication', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: 'mfa_required', password_input_present: false });
    const result = await observe(tab);

    expect(result).toMatchObject({ outcome: 'mfa_required', reason: 'mfa_required', authenticated: false });
  });

  it('reports a refused submit without claiming the form was sent', async() => {
    const tab = new SyntheticSignInTab('refused', { outcome_reason: 'none', password_input_present: true });
    const result = await observe(tab);

    expect(result).toMatchObject({ submit_observed: false, authenticated: false, outcome: 'unknown', reason: 'submit_refused' });
  });

  it('maps an unrecognized page value to none instead of passing it through', async() => {
    const tab = new SyntheticSignInTab('observed', { outcome_reason: `Wrong password ${ SECRET }`, password_input_present: true });
    const result = await observe(tab);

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
