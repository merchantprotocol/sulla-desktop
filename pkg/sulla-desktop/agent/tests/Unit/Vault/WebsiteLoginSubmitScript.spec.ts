// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the real isolated-world submit script against a real DOM (jsdom), synthetic page only.

import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { MAX_CANDIDATES, MAX_CONTROLS } from '../../../../main/browserTabs/CredentialFilledPageView';
import { WebsiteLoginSubmitScript } from '../../../../main/startup/WebsiteLoginSubmitScript';

const ORIGIN = 'https://staging.ripplecore-synthetic.com';

function page(formHtml: string, options: { hideSubmit?: boolean } = {}) {
  const virtualConsole = new VirtualConsole(); // jsdom logs "form submission not implemented"; keep the test quiet.
  const dom = new JSDOM(`<!doctype html><body>${ formHtml }</body>`, {
    url: `${ ORIGIN }/sign-in`, runScripts: 'outside-only', virtualConsole,
  });
  const { window } = dom;
  // jsdom has no layout: treat every element as rendered unless it is display:none.
  window.Element.prototype.getClientRects = function(this: Element) {
    return (window.getComputedStyle(this).display === 'none' ? [] : [{}]) as unknown as DOMRectList;
  };
  if (options.hideSubmit) window.document.querySelector<HTMLElement>('[type="submit"]')!.style.display = 'none';
  const form = window.document.querySelector('form')!;
  const usernameField = window.document.querySelector<HTMLInputElement>('input[name="email"]')!;
  const passwordField = window.document.querySelector<HTMLInputElement>('input[name="password"]')!;
  const attempt = { key: '__sullaFillAttempt_spec', deadline: Date.now() + 5_000 };
  (window as any)[attempt.key] = { document: window.document, usernameField, passwordField, form };
  let submits = 0;
  form.addEventListener('submit', () => { submits++ });
  const run = () => window.eval(WebsiteLoginSubmitScript.build(attempt, ORIGIN)) as string;
  return { window, form, run, submits: () => submits };
}

const FIELDS = '<input name="email" type="email"><input name="password" type="password">';

describe('website-login submit script (click-equivalent)', () => {
  it('clicks the visible same-origin POST submit control and observes the submit', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }<button type="submit">Continue</button></form>`);
    expect(p.run()).toBe('observed');
    expect(p.submits()).toBe(1);
  });

  it('refuses when the only submit control is not visible', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }<button type="submit">Continue</button></form>`, { hideSubmit: true });
    expect(p.run()).toBe('refused');
    expect(p.submits()).toBe(0);
  });

  it('refuses a form without any submit control instead of calling requestSubmit', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }</form>`);
    expect(p.run()).toBe('refused');
    expect(p.submits()).toBe(0);
  });

  it.each([
    ['cross-origin action', `<form method="post" action="https://evil.example/collect">${ FIELDS }<button type="submit">Go</button></form>`],
    ['GET method', `<form method="get" action="/session">${ FIELDS }<button type="submit">Go</button></form>`],
    ['cross-origin formaction override', `<form method="post" action="/session">${ FIELDS }<button type="submit" formaction="https://evil.example/c">Go</button></form>`],
    ['formmethod GET override', `<form method="post" action="/session">${ FIELDS }<button type="submit" formmethod="get">Go</button></form>`],
    ['new-window target', `<form method="post" action="/session" target="_blank">${ FIELDS }<button type="submit">Go</button></form>`],
  ])('refuses a %s', (_name, html) => {
    const p = page(html);
    expect(p.run()).toBe('refused');
    expect(p.submits()).toBe(0);
  });

  it('lets the page\'s own click handler cancel the submit, like a real click', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }<button type="submit">Continue</button></form>`);
    p.window.document.querySelector('button')!.addEventListener('click', event => event.preventDefault());
    expect(p.run()).toBe('unobserved');
    expect(p.submits()).toBe(0);
  });

  // R4-01: parity with the restricted page view; auto-submit never presses a control that view does not expose.
  it('refuses an image submitter, which the restricted view lists as a handle-less field', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }<input type="image" alt="Go"></form>`);
    expect(p.run()).toBe('refused');
    expect(p.submits()).toBe(0);
  });

  it('refuses a submit button beyond the view\'s candidate limit', () => {
    const filler = '<span role="button" style="display:none"></span>'.repeat(MAX_CANDIDATES);
    const p = page(`${ filler }<form method="post" action="/session">${ FIELDS }<button type="submit">Go</button></form>`);
    expect(p.run()).toBe('refused');
  });

  it('refuses a submit button beyond the view\'s visible-control limit', () => {
    const filler = '<button type="button">x</button>'.repeat(MAX_CONTROLS);
    const p = page(`${ filler }<form method="post" action="/session">${ FIELDS }<button type="submit">Go</button></form>`);
    expect(p.run()).toBe('refused');
  });

  it('still submits when the button is inside both limits', () => {
    const filler = '<button type="button">x</button>'.repeat(MAX_CONTROLS - 5);
    const p = page(`${ filler }<form method="post" action="/session">${ FIELDS }<button type="submit">Go</button></form>`);
    expect(p.run()).toBe('observed');
  });

  it('refuses when the filled fields were moved out of the recorded form', () => {
    const p = page(`<form method="post" action="/session">${ FIELDS }<button type="submit">Go</button></form><form id="other"></form>`);
    p.window.document.getElementById('other')!.appendChild(p.window.document.querySelector('input[name="password"]')!);
    expect(p.run()).toBe('refused');
    expect(p.submits()).toBe(0);
  });
});
