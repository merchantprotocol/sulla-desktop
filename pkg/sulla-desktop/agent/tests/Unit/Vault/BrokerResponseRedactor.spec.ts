// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { BrokerResponseRedactor } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerResponseRedactor';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError';

const SECRET = 'xoxb-SYNTHETIC/secret+token=value&1';
const R = BrokerResponseRedactor.REDACTED;
const redactor = new BrokerResponseRedactor();
const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

// Story: An agent calling an integration through the Vault proxy never receives the credential Vault injected, even when the upstream echoes it back in any common encoding
// Asked: 2026-12-21 · Source: Vault proxy/redaction epic #4355 brief (single-pass response redaction)
// Catches: an upstream response/header/error that echoes the injected token reaching the agent unredacted
describe('BrokerResponseRedactor: injected credential echoes', () => {
  const echoes: Array<[string, string]> = [
    ['raw', SECRET],
    ['URL-encoded', encodeURIComponent(SECRET)],
    ['form-encoded', new URLSearchParams({ value: SECRET }).toString().slice('value='.length)],
    ['bearer header form', `Bearer ${ SECRET }`],
    ['base64', b64(SECRET)],
    ['base64url', Buffer.from(SECRET).toString('base64url')],
  ];

  it.each(echoes)('removes a %s echo from text bodies', (_label, echo) => {
    const out = redactor.redactText(`prefix ${ echo } suffix`, [SECRET]);
    expect(out).not.toContain(echo);
    expect(out).toBe(`prefix ${ R } suffix`);
  });

  it('removes a JSON-escaped echo of a secret containing quotes and backslashes', () => {
    const quoted = 'pa"ss\\word-SYNTHETIC-1';
    const escaped = JSON.stringify(quoted).slice(1, -1);
    const out = redactor.redactText(`{"error":"bad ${ escaped }"}`, [quoted]);
    expect(out).toBe(`{"error":"bad ${ R }"}`);
  });

  it('removes echoes from nested JSON values and keys, arrays included', () => {
    const body = { ok: false, detail: `invalid_auth for ${ SECRET }`, nested: [{ [SECRET]: 'v', echo: b64(SECRET) }] };
    const json = JSON.stringify(redactor.redactStructuredJson(body, [SECRET]));
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(b64(SECRET));
    expect(json).toContain('invalid_auth');
  });

  it('redacts headers (string and array values) and the body of a response, success or error status alike', () => {
    for (const status of [200, 401, 500]) {
      const out = redactor.redactResponse(
        { status, headers: { 'x-echo': SECRET, 'set-cookie': [`a=${ SECRET }`, 'b=1'], 'content-type': 'application/json' }, body: { token: SECRET } } as never,
        'json',
        [SECRET],
      );
      expect(JSON.stringify(out)).not.toContain(SECRET);
      expect(out.status).toBe(status);
      expect(out.headers['content-type']).toBe('application/json');
    }
  });

  it('redacts text-typed bodies and refuses opaque binary bodies it cannot rewrite', () => {
    const text = redactor.redactResponse({ status: 200, headers: {}, body: `echo ${ SECRET }` } as never, 'text', [SECRET]);
    expect(text.body).toBe(`echo ${ R }`);
    expect(() => redactor.redactResponse({ status: 200, headers: {}, body: b64('bytes') } as never, 'base64', [SECRET])).toThrow();
  });

  it('replaces the longest overlapping secret first so no fragment of either survives', () => {
    const out = redactor.redactText('auth=Bearer abcd1234efgh', ['abcd1234efgh', 'Bearer abcd1234efgh']);
    expect(out).toBe(`auth=${ R }`);
    expect(out).not.toMatch(/abcd|efgh/);
  });

  it('does not re-scan its own [REDACTED] marker, even for a secret that appears inside it', () => {
    expect(redactor.redactText(`x ${ SECRET } y ${ SECRET }`, [SECRET, 'RED'])).toBe(`x ${ R } y ${ R }`);
  });

  it('ignores empty, whitespace, one-character and bare-scheme values so ordinary responses are untouched', () => {
    const text = 'Bearer ok, a b 1 {"a":1}';
    expect(redactor.redactText(text, ['', '  ', 'a', 'Bearer', 'Bearer '])).toBe(text);
  });

  it('keeps both values when two redacted keys collide', () => {
    const out = redactor.redactStructuredJson({ [SECRET]: 'one', [encodeURIComponent(SECRET)]: 'two' }, [SECRET]) as Record<string, unknown>;
    expect(Object.values(out).flat().sort()).toEqual(['one', 'two']);
  });

  it('scrubs the secret from thrown upstream errors but keeps Vault error code, status and approval metadata', () => {
    const original = new LocalVaultError('upstream_error', 502, `upstream said ${ SECRET }`, `reason ${ SECRET }`, undefined, 7);
    const scrubbed = redactor.redactError(original, [SECRET]) as LocalVaultError;
    expect(scrubbed).toBeInstanceOf(LocalVaultError);
    expect(scrubbed.message).not.toContain(SECRET);
    expect(scrubbed.reason).not.toContain(SECRET);
    expect([scrubbed.code, scrubbed.status, scrubbed.retryAfterSeconds]).toEqual(['upstream_error', 502, 7]);

    const plain = redactor.redactError(new Error(`boom ${ SECRET }`), [SECRET]) as Error;
    expect(plain.message).toBe(`boom ${ R }`);
    const untouched = new Error('fine');
    expect(redactor.redactError(untouched, [SECRET])).toBe(untouched);
  });

  it('collects the injected value and its Basic form for BasicClient credentials, but not a short generic client id', () => {
    const values = redactor.collectInjectedValues({
      value: 'client-secret-value', injected: 'Basic ' + b64('someclientid:client-secret-value'), scheme: 'BasicClient', basicClientId: 'admin',
    });
    expect(values).toContain('client-secret-value');
    expect(values).not.toContain('admin');
    expect(values).toContain(b64('someclientid:client-secret-value'));
  });

  it('fails closed instead of redacting partially when the secret set exceeds its bounds', () => {
    const many = Array.from({ length: 40 }, (_, i) => `synthetic-secret-${ i }-value`);
    expect(() => redactor.redactText('x', many)).toThrow();
  });
});
