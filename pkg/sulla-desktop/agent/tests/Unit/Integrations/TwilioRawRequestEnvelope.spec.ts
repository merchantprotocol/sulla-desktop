// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { TwilioError } from '../../../integrations/twilio/TwilioError';
import { TwilioRawRequestEnvelope } from '../../../integrations/twilio/TwilioRawRequestEnvelope';

const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const TARGET_SID = 'AC22222222222222222222222222222222';
const PHONE_SID = 'PN33333333333333333333333333333333';

describe('TwilioRawRequestEnvelope', () => {
  const envelope = new TwilioRawRequestEnvelope();

  // Story: Twilio raw_request accepts only flat documented top-level fields and redacts key-shaped unexpected field names
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criteria 1, 2, 3)
  // Catches: accepting nested wrapper objects, proxy-mode accountId smuggling, or echoing API key SIDs in refusal messages
  it('accepts only flat top-level fields, separates tool vs proxy mode, and redacts SK-shaped or oversized field names', () => {
    expect(envelope.accepts({ path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`, method: 'GET' }, 'tool')).toBe(true);
    expect(envelope.accepts({ path: '/v1/Services', host: 'messaging.twilio.com', accountId: 'alpha' }, 'tool')).toBe(true);
    expect(envelope.accepts({ path: '/v1/Services', host: 'messaging.twilio.com' }, 'proxy')).toBe(true);
    expect(envelope.accepts({ path: '/v1/Services', accountId: 'alpha' }, 'proxy')).toBe(false);
    expect(envelope.accepts({ params: { path: '/v1/Services' } }, 'tool')).toBe(false);
    expect(envelope.accepts({ url: 'https://api.twilio.com/2010-04-01/Accounts.json' }, 'tool')).toBe(false);
    expect(envelope.accepts(null, 'tool')).toBe(false);

    expect(envelope.refusal({ path: '/v1/Services', limit: 5 }, 'tool')).toMatch(
      /^Twilio raw_request does not accept the field "limit"\. Allowed top-level fields: method, path, host, query, body, confirm, headers, accountId\./,
    );
    expect(envelope.refusal({ path: '/v1/Services', accountId: 'alpha' }, 'proxy')).toContain('the field "accountId"');
    expect(envelope.refusal({ a: 1, b: 2, c: 3, d: 4 }, 'tool')).toContain('the fields "a", "b", "c" and 1 more');

    const fakeKeySid = `${ 'SK' }${ 'a'.repeat(32) }`;
    const refusal = envelope.refusal({ [fakeKeySid]: 1, ['x'.repeat(500)]: 1 }, 'tool')!;
    expect(refusal).toContain('"[REDACTED]"');
    expect(refusal).not.toContain(fakeKeySid);
    expect(refusal).not.toContain('x'.repeat(41));
  });

  // Story: Twilio raw_request pins requests exclusively to the 5 allowlisted Twilio hosts and 4 allowed HTTP methods
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 3, Break-it Charter)
  // Catches: routing raw_request to monitor.twilio.com, arbitrary hosts, or unsupported HTTP methods like PATCH
  it('validates the 5 allowed Twilio hosts and GET/POST/PUT/DELETE methods while rejecting disallowed hosts and methods', () => {
    const allowedHosts = [
      'api.twilio.com',
      'messaging.twilio.com',
      'voice.twilio.com',
      'trusthub.twilio.com',
      'lookups.twilio.com',
    ] as const;

    for (const host of allowedHosts) {
      const validated = envelope.validate({
        host: host.toUpperCase(),
        method: 'get',
        path: host === 'api.twilio.com' ? `/2010-04-01/Accounts/${ ACCOUNT_SID }.json` : '/v1/Services',
      });
      expect(validated.host).toBe(host);
      expect(validated.method).toBe('GET');
      expect(validated.url.origin).toBe(`https://${ host }`);
    }

    // Defaults: host -> api.twilio.com, method -> GET.
    const defaults = envelope.validate({ path: `/2010-04-01/Accounts/${ ACCOUNT_SID }.json` });
    expect(defaults.host).toBe('api.twilio.com');
    expect(defaults.method).toBe('GET');

    for (const badHost of ['monitor.twilio.com', 'evil.example', 'api.twilio.com:443', 'https://api.twilio.com']) {
      expect(() => envelope.validate({ host: badHost, path: '/v1/Alerts' })).toThrowError(TwilioError);
    }

    for (const badMethod of ['PATCH', 'HEAD', 'OPTIONS', 123]) {
      expect(() => envelope.validate({ method: badMethod, path: '/v1/Services', host: 'messaging.twilio.com' })).toThrowError(TwilioError);
    }
  });

  // Story: Twilio raw_request rejects non-canonical paths, traversal, encoded slashes, full URLs, header smuggling, and method-override parameters
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 3, Break-it Charter)
  // Catches: path escape, URL/host override in path, caller-supplied Authorization headers, or _method / X-HTTP-Method-Override smuggling
  it('rejects host/path traversal, encoded separators, caller headers, GET/DELETE bodies, and method-override smuggling', () => {
    const badPaths = [
      'https://evil.example/2010-04-01/Accounts.json',
      '//evil.example/2010-04-01/Accounts.json',
      '2010-04-01/Accounts.json',
      '/../Accounts.json',
      '/2010-04-01/Accounts/../Messages.json',
      '/2010-04-01/%2f..%2fAccounts.json',
      '/2010-04-01/%5cAccounts.json',
      '/2010-04-01/%2e%2e/Accounts.json',
      '/2010-04-01/%00Accounts.json',
      '/2010-04-01/Accounts.json?PageSize=10',
      '/2010-04-01/Accounts.json#frag',
      '/2010-04-01/Accounts.json;param=1',
      '/2010-04-01//Accounts.json',
      '/2010-04-01/Accounts/%ZZ.json',
    ];
    for (const path of badPaths) {
      expect(() => envelope.validate({ path }), `path=${ path }`).toThrowError(TwilioError);
    }

    // Rejects any caller-supplied headers (including Authorization and X-HTTP-Method-Override).
    expect(() => envelope.validate({
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: { Authorization: 'Basic ZmFrZQ==' },
    })).toThrowError(TwilioError);
    expect(() => envelope.validate({
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: { 'X-HTTP-Method-Override': 'DELETE' },
    })).toThrowError(TwilioError);
    // Empty headers object is tolerated.
    expect(envelope.validate({
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: {},
    }).method).toBe('GET');

    // Rejects method-override keys in query or body.
    for (const overrideKey of ['_method', 'X-HTTP-Method-Override', 'x_http_method_override', 'X-Method-Override']) {
      expect(() => envelope.validate({
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        query: { [overrideKey]: 'DELETE' },
      })).toThrowError(TwilioError);

      expect(() => envelope.validate({
        method: 'POST',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        body: { [overrideKey]: 'DELETE' },
      })).toThrowError(TwilioError);
    }

    // Rejects bodies on GET and DELETE, and nested objects in query/body.
    expect(() => envelope.validate({
      method: 'GET',
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      body: { To: '+15551234567' },
    })).toThrowError(TwilioError);

    expect(() => envelope.validate({
      method: 'DELETE',
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
      body: { Force: true },
      confirm: true,
    })).toThrowError(TwilioError);

    expect(() => envelope.validate({
      method: 'POST',
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      body: { Nested: { disallowed: true } },
    })).toThrowError(TwilioError);
  });

  // Story: Twilio raw_request enforces strict raw boolean confirm: true for DELETE, number purchases, subaccount closes, and number transfers
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 4, Break-it Charter)
  // Catches: allowing unconfirmed or string-"true" destructive raw_request calls through the client envelope
  it('enforces strict raw-boolean confirm: true on destructive raw_request operations', () => {
    const destructiveInputs: Array<Record<string, unknown>> = [
      {
        method: 'DELETE',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
      },
      {
        method: 'POST',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers.json`,
        body: { PhoneNumber: '+15551234567' },
      },
      {
        method: 'POST',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers/Local.json`,
        body: { PhoneNumber: '+15551234567' },
      },
      {
        method: 'POST',
        path: `/2010-04-01/Accounts/${ TARGET_SID }.json`,
        body: { status: 'CLOSED' },
      },
      {
        method: 'POST',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/IncomingPhoneNumbers/${ PHONE_SID }.json`,
        body: { AccountSid: TARGET_SID },
      },
    ];

    for (const input of destructiveInputs) {
      for (const badConfirm of [undefined, false, 'true', 1, {}]) {
        const candidate = badConfirm === undefined ? input : { ...input, confirm: badConfirm };
        expect(() => envelope.validate(candidate)).toThrowError(TwilioError);
      }
      const allowed = envelope.validate({ ...input, confirm: true });
      expect(allowed.confirm).toBe(true);
    }

    // Non-destructive POST passes without confirm.
    const nonDestructive = envelope.validate({
      method: 'POST',
      path: `/2010-04-01/Accounts/${ TARGET_SID }.json`,
      body: { Status: 'suspended' },
    });
    expect(nonDestructive.confirm).toBe(false);
  });

  // Story: Twilio pagination helpers pin next-page URLs to their exact account path prefix or allowlisted host
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Criterion 3)
  // Catches: following untrusted pagination links to another host, another account, or with method-override query params
  it('pins v2010 pageUri and v1/v2 pageUrl against host, prefix, and method-override escapes', () => {
    const validV2010 = envelope.validateV2010PageUri(
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json?PageSize=20&Page=1`,
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/`,
    );
    expect(validV2010.href).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json?PageSize=20&Page=1`);

    expect(() => envelope.validateV2010PageUri(
      `https://evil.example/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/`,
    )).toThrowError(TwilioError);
    expect(() => envelope.validateV2010PageUri(
      `/2010-04-01/Accounts/${ TARGET_SID }/Messages.json`,
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/`,
    )).toThrowError(TwilioError);
    expect(() => envelope.validateV2010PageUri(
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json?_method=DELETE`,
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/`,
    )).toThrowError(TwilioError);

    const validV1 = envelope.validateVersionedPageUrl(
      'https://messaging.twilio.com/v1/Services?PageSize=20&Page=1',
      'messaging.twilio.com',
    );
    expect(validV1.origin).toBe('https://messaging.twilio.com');

    expect(() => envelope.validateVersionedPageUrl(
      'https://api.twilio.com/v1/Services?Page=1',
      'messaging.twilio.com',
    )).toThrowError(TwilioError);
    expect(() => envelope.validateVersionedPageUrl(
      'https://messaging.twilio.com:443/v1/Services?Page=1',
      'messaging.twilio.com',
    )).toThrowError(TwilioError);
  });
});
