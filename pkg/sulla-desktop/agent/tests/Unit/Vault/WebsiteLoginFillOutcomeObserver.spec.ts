// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import { WebsiteLoginFillOutcomeObserver } from '../../../../main/startup/WebsiteLoginFillOutcomeObserver';
import { WebsiteLoginOutcomeContextStore } from '../../../../main/startup/WebsiteLoginOutcomeContextStore';
import { WebsiteLoginVisibleError } from '../../../../main/startup/WebsiteLoginVisibleError';

const FILLED_ORIGIN = 'https://staging.ripplecore-synthetic.com';
const fields = { username: true, password: true };

interface PageState { outcome_reason: string; visible_error: string; password_input_present: boolean }

/** A synthetic sign-in tab that exposes a page outcome probe and navigation events. */
class SyntheticSignInTab extends EventEmitter {
  url = `${ FILLED_ORIGIN }/sign-in`;
  scripts: string[] = [];
  onProbe?: () => void;
  probe?: () => Promise<unknown>;

  constructor(private readonly pageState: PageState) { super(); }

  getURL(): string { return this.url; }

  async executeJavaScriptInIsolatedWorld(_worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
    this.scripts.push(scripts[0]?.code ?? '');
    this.onProbe?.();
    return this.probe ? this.probe() : this.pageState;
  }
}

const metadata = new WebsiteLoginMetadata();

function contextFor(tab: SyntheticSignInTab) {
  const contextStore = WebsiteLoginOutcomeContextStore.forWebContents(tab as any, metadata);
  const fillEpoch = contextStore.beginFill();
  contextStore.rememberLoginOutcomeContext(FILLED_ORIGIN, fields, contextStore.getDocumentGeneration(), fillEpoch);
  return { contextStore, context: contextStore.getLoginOutcomeContext()! };
}

async function read(tab: SyntheticSignInTab, timeoutMs = 25) {
  const { contextStore, context } = contextFor(tab);
  return new WebsiteLoginFillOutcomeObserver(metadata, 7311, timeoutMs).read(tab as any, contextStore, context);
}

function navigate(tab: SyntheticSignInTab, url: string): void {
  tab.url = url;
  tab.emit('did-navigate', {}, url, 200, 'OK', true);
}

describe('website-login fill outcome', () => {
  it('reads an outcome after a same-origin full navigation with no password input', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', visible_error: '', password_input_present: false });
    const { contextStore, context } = contextFor(tab);
    navigate(tab, `${ FILLED_ORIGIN }/home`);
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, contextStore, context);

    expect(result).toMatchObject({ authenticated: true, outcome: 'accepted', reason: 'none', new_origin: FILLED_ORIGIN });
    expect(result).not.toHaveProperty('submit_observed');
  });

  it('ignores stale fill completions instead of publishing or clearing current outcome context', () => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', visible_error: '', password_input_present: false });
    const contextStore = WebsiteLoginOutcomeContextStore.forWebContents(tab as any, metadata);
    const staleEpoch = contextStore.beginFill();
    const generation = contextStore.getDocumentGeneration();

    const currentEpoch = contextStore.beginFill();
    contextStore.rememberLoginOutcomeContext(FILLED_ORIGIN, fields, generation, staleEpoch);
    expect(contextStore.getLoginOutcomeContext()).toBeNull();

    contextStore.rememberLoginOutcomeContext(FILLED_ORIGIN, fields, generation, currentEpoch);
    const currentContext = contextStore.getLoginOutcomeContext();
    contextStore.rememberLoginOutcomeContext(FILLED_ORIGIN, { username: false, password: false }, generation, staleEpoch);

    expect(contextStore.getLoginOutcomeContext()).toEqual(currentContext);
  });

  it('enforces the deadline across a pending renderer probe and discards its late result', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', visible_error: '', password_input_present: false });
    const { contextStore, context } = contextFor(tab);
    navigate(tab, `${ FILLED_ORIGIN }/home`);
    let resolveProbe!: (state: PageState) => void;
    tab.probe = () => new Promise(resolve => { resolveProbe = resolve });
    const pending = new WebsiteLoginFillOutcomeObserver(metadata, 7311, 10).read(tab as any, contextStore, context);

    const result = await Promise.race([
      pending,
      new Promise<null>(resolve => setTimeout(() => resolve(null), 40)),
    ]);
    resolveProbe({ outcome_reason: 'none', visible_error: '', password_input_present: false });

    expect(result).toMatchObject({ outcome: 'timed_out', authenticated: false });
    expect(await pending).toEqual(result);
  });

  it('coalesces concurrent observations for the same tab into one renderer read', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'mfa_required', visible_error: 'Enter your verification code.', password_input_present: false });
    const { contextStore, context } = contextFor(tab);
    const resolves: Array<(state: PageState) => void> = [];
    tab.probe = () => new Promise(resolve => { resolves.push(resolve) });
    const firstObserver = new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25);
    const secondObserver = new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25);

    const first = firstObserver.read(tab as any, contextStore, context);
    const second = secondObserver.read(tab as any, contextStore, context);
    const probeCount = tab.scripts.length;
    for (const resolve of resolves) resolve({ outcome_reason: 'mfa_required', visible_error: 'Enter your verification code.', password_input_present: false });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(probeCount).toBe(1);
    expect(firstResult).toEqual(secondResult);
  });

  it('does not accept a redirect to a sibling host the saved wildcard would also allow', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'none', visible_error: '', password_input_present: false });
    const { contextStore, context } = contextFor(tab);
    navigate(tab, 'https://other.ripplecore-synthetic.com/home');
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, contextStore, context);

    expect(result).toMatchObject({ authenticated: false, outcome: 'unknown' });
    expect(result).not.toHaveProperty('new_origin');
    expect(tab.scripts).toEqual([]);
  });

  it('does not treat a same-document form disappearance as confirmed authentication', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'none', visible_error: '', password_input_present: false }));

    expect(result).toMatchObject({ authenticated: false, outcome: 'timed_out' });
  });

  it('reports the page actual error text for a rejected sign-in', async() => {
    const pageError = 'Email or password is incorrect.';
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'invalid_credentials', visible_error: pageError, password_input_present: true }));

    expect(result).toMatchObject({ outcome: 'rejected', reason: 'invalid_credentials', authenticated: false });
    expect(result.visible_error).toBe(pageError);
  });

  it('reports MFA without promoting it to authentication', async() => {
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'mfa_required', visible_error: 'Enter your verification code.', password_input_present: false }));

    expect(result).toMatchObject({ outcome: 'mfa_required', reason: 'mfa_required', authenticated: false });
  });

  it('returns unknown if the document generation changes during the isolated probe', async() => {
    const tab = new SyntheticSignInTab({ outcome_reason: 'invalid_credentials', visible_error: 'Incorrect password.', password_input_present: true });
    const { contextStore, context } = contextFor(tab);
    tab.onProbe = () => navigate(tab, `${ FILLED_ORIGIN }/next`);
    const result = await new WebsiteLoginFillOutcomeObserver(metadata, 7311, 25).read(tab as any, contextStore, context);

    expect(result).toMatchObject({ outcome: 'unknown', authenticated: false, reason: 'none' });
  });

  it('passes through the page-visible error text with its best-effort category', async() => {
    const pageError = 'Password expired; contact your workspace administrator.';
    const result = await read(new SyntheticSignInTab({ outcome_reason: 'unknown_error', visible_error: pageError, password_input_present: true }));

    expect(result).toMatchObject({ outcome: 'rejected', reason: 'unknown_error', visible_error: pageError });
  });
});

describe('isolated-world error classifier', () => {
  function classify(errorText: string): unknown {
    const node = {
      getClientRects: () => [{}],
      matches: () => true,
      innerText: errorText,
      textContent: errorText,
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

  it('returns the actual visible error text alongside its category', () => {
    const errorText = 'Incorrect password for qa-user@example.test';
    expect(classify(errorText)).toEqual({ reason: 'invalid_credentials', visibleError: errorText });
  });

  it('returns unrecognized visible error text instead of replacing it with canned wording', () => {
    const errorText = 'Something odd happened while signing in.';
    expect(classify(errorText)).toEqual({ reason: 'unknown_error', visibleError: errorText });
  });
});
