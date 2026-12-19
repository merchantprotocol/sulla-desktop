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
    expect(envelope.accepts({ path: '/v1/Services', host: 'messaging.twilio.com', bodyEncoding: 'json' }, 'proxy')).toBe(true);
    expect(envelope.accepts({ path: '/v1/Services', accountId: 'alpha' }, 'proxy')).toBe(false);
    expect(envelope.accepts({ params: { path: '/v1/Services' } }, 'tool')).toBe(false);
    expect(envelope.accepts({ url: 'https://api.twilio.com/2010-04-01/Accounts.json' }, 'tool')).toBe(false);
    expect(envelope.accepts(null, 'tool')).toBe(false);

    expect(envelope.refusal({ path: '/v1/Services', limit: 5 }, 'tool')).toMatch(
      /^Twilio raw_request does not accept the field "limit"\. Allowed top-level fields: method, path, host, query, body, bodyEncoding, confirm, headers, accountId\./,
    );
    expect(envelope.refusal({ path: '/v1/Services', accountId: 'alpha' }, 'proxy')).toContain('the field "accountId"');
    expect(envelope.refusal({ a: 1, b: 2, c: 3, d: 4 }, 'tool')).toContain('the fields "a", "b", "c" and 1 more');

    const fakeKeySid = `${ 'SK' }${ 'a'.repeat(32) }`;
    const refusal = envelope.refusal({ [fakeKeySid]: 1, ['x'.repeat(500)]: 1 }, 'tool')!;
    expect(refusal).toContain('"[REDACTED]"');
    expect(refusal).not.toContain(fakeKeySid);
    expect(refusal).not.toContain('x'.repeat(41));
  });

  // Story: Twilio raw_request accepts all official *.twilio.com product and regional *.<region>.twilio.com hosts and GET/POST/PUT/PATCH/DELETE methods while rejecting non-Twilio hosts and unsupported methods
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3, Break-it Charter)
  // Catches: blocking official Twilio product/regional hosts or PATCH, or permitting non-Twilio/spoofed hosts and unsupported HTTP verbs
  it('validates official *.twilio.com and regional *.<region>.twilio.com hosts and GET/POST/PUT/PATCH/DELETE methods while rejecting non-Twilio hosts', () => {
    const allowedHosts = [
      'api.twilio.com',
      'messaging.twilio.com',
      'voice.twilio.com',
      'trusthub.twilio.com',
      'lookups.twilio.com',
      'studio.twilio.com',
      'verify.twilio.com',
      'conversations.twilio.com',
      'monitor.twilio.com',
      'serverless.twilio.com',
      'sip.twilio.com',
      'taskrouter.twilio.com',
      'video.twilio.com',
      'events.twilio.com',
      'api.ie1.twilio.com',
      'messaging.au1.twilio.com',
      'verify.de1.twilio.com',
      'studio.sg1.twilio.com',
      'api.us1.twilio.com',
    ] as const;

    for (const host of allowedHosts) {
      const validated = envelope.validate({
        host: host.toUpperCase(),
        method: 'get',
        path: host.startsWith('api.') ? `/2010-04-01/Accounts/${ ACCOUNT_SID }.json` : '/v1/Services',
      });
      expect(validated.host).toBe(host);
      expect(validated.method).toBe('GET');
      expect(validated.url.origin).toBe(`https://${ host }`);
    }

    // PATCH is supported alongside GET/POST/PUT/DELETE.
    const patched = envelope.validate({
      host: 'conversations.twilio.com',
      method: 'patch',
      path: '/v1/Conversations/CH11111111111111111111111111111111',
      bodyEncoding: 'json',
      body: { friendly_name: 'Updated', attributes: { topic: 'support' } },
    });
    expect(patched.method).toBe('PATCH');
    expect(patched.bodyEncoding).toBe('json');
    expect(patched.body).toEqual({ friendly_name: 'Updated', attributes: { topic: 'support' } });

    // Defaults: host -> api.twilio.com, method -> GET, bodyEncoding -> form.
    const defaults = envelope.validate({ path: `/2010-04-01/Accounts/${ ACCOUNT_SID }.json` });
    expect(defaults.host).toBe('api.twilio.com');
    expect(defaults.method).toBe('GET');
    expect(defaults.bodyEncoding).toBe('form');

    const disallowedHosts = [
      'evil.example',
      'twilio.com',
      'twilio.com.evil.example',
      'api.twilio.com.evil.example',
      'api.us10.twilio.com',
      'api.1a1.twilio.com',
      'a.b.c.twilio.com',
      'api.twilio.com:443',
      'https://api.twilio.com',
      '//evil.example',
    ];
    for (const badHost of disallowedHosts) {
      expect(() => envelope.validate({ host: badHost, path: '/v1/Alerts' }), `host=${ badHost }`).toThrowError(TwilioError);
    }

    for (const badMethod of ['HEAD', 'OPTIONS', 'TRACE', 123]) {
      expect(() => envelope.validate({ method: badMethod, path: '/v1/Services', host: 'messaging.twilio.com' })).toThrowError(TwilioError);
    }
  });

  // Story: Twilio raw_request permits safe custom headers and form/JSON bodies up to 256 KiB while blocking auth/hop-by-hop/CRLF headers, oversized payloads, path traversal, and method-override smuggling
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 3, Break-it Charter)
  // Catches: path escape, URL/host override in path, blocked header injection (Authorization/Cookie/Host/Proxy-Authorization/CRLF), oversized headers or >256 KiB bodies, or _method smuggling
  it('rejects host/path traversal, blocked/CRLF/oversized headers, >256 KiB bodies, GET/DELETE bodies, and method-override smuggling while accepting safe headers and JSON bodies', () => {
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

    // Allows safe non-auth custom headers (e.g. Idempotency-Key, X-Twilio-Webhook-Enabled).
    const withSafeHeaders = envelope.validate({
      method: 'POST',
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: { 'Idempotency-Key': 'idem-safe-001', 'X-Twilio-Webhook-Enabled': 'true' },
      body: { To: '+15551234567', Body: 'Hello' },
    });
    expect(withSafeHeaders.headers).toEqual({
      'Idempotency-Key': 'idem-safe-001',
      'X-Twilio-Webhook-Enabled': 'true',
    });

    // Empty headers object is tolerated and omitted.
    expect(envelope.validate({
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: {},
    }).headers).toBeUndefined();

    // Rejects blocked auth/cookie/host/hop-by-hop/proxy/forwarding/method-override headers and case-insensitive duplicates (TWILIO-R2-MF-4).
    const blockedHeaders: Array<Record<string, string>> = [
      { Authorization: 'Basic ZmFrZQ==' },
      { Cookie: 'session=stolen' },
      { Host: 'evil.example' },
      { 'Proxy-Authorization': 'Basic ZmFrZQ==' },
      { 'Proxy-Connection': 'keep-alive' },
      { 'X-Forwarded-For': '127.0.0.1' },
      { Forwarded: 'for=192.0.2.60;proto=http' },
      { 'X-HTTP-Method-Override': 'DELETE' },
      { 'X-Method-Override': 'DELETE' },
      { 'X-HTTP-Method': 'DELETE' },
      { 'Content-Type': 'application/json' },
      { 'Content-Length': '99' },
      { Connection: 'close' },
      { 'Transfer-Encoding': 'chunked' },
      { 'Idempotency-Key': 'val\r\nX-Injected: 1' },
      { 'Idempotency-Key': 'a'.repeat(2_049) },
      { 'Bad Header Name': 'val' },
      { 'Idempotency-Key': 'idem-1', 'idempotency-key': 'idem-2' },
    ];
    for (const headers of blockedHeaders) {
      expect(() => envelope.validate({
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        headers,
      }), `headers=${ JSON.stringify(headers) }`).toThrowError(TwilioError);
    }

    // Rejects >16 custom headers.
    const tooManyHeaders: Record<string, string> = {};
    for (let i = 0; i < 17; i++) tooManyHeaders[`X-Safe-${ i }`] = 'ok';
    expect(() => envelope.validate({
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      headers: tooManyHeaders,
    })).toThrowError(TwilioError);

    // Rejects method-override keys (including bare method/Method) in query, form body, and JSON body (TWILIO-R2-MF-4).
    for (const overrideKey of ['_method', 'method', 'Method', 'X-HTTP-Method-Override', 'x_http_method_override', 'X-Method-Override', 'X-HTTP-Method']) {
      expect(() => envelope.validate({
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        query: { [overrideKey]: 'DELETE' },
      })).toThrowError(TwilioError);

      expect(() => envelope.validate({
        method: 'POST',
        path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
        body: { [overrideKey]: 'DELETE' },
      })).toThrowError(TwilioError);

      expect(() => envelope.validate({
        method: 'POST',
        path: '/v1/Services',
        host: 'messaging.twilio.com',
        bodyEncoding: 'json',
        body: { [overrideKey]: 'DELETE' },
      })).toThrowError(TwilioError);
    }

    // Rejects bodies on GET and DELETE, nested objects in form mode, and >256 KiB bodies (413) in form or JSON mode.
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

    expect(() => envelope.validate({
      method: 'POST',
      path: `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json`,
      body: { Body: 'x'.repeat(256 * 1024 + 1) },
    })).toThrowError(expect.objectContaining({ status: 413 }));

    expect(() => envelope.validate({
      method: 'POST',
      host: 'events.twilio.com',
      path: '/v1/Subscriptions',
      bodyEncoding: 'json',
      body: { payload: 'x'.repeat(256 * 1024 + 1) },
    })).toThrowError(expect.objectContaining({ status: 413 }));

    expect(() => envelope.validate({
      method: 'POST',
      path: '/v1/Services',
      host: 'messaging.twilio.com',
      bodyEncoding: 'xml' as unknown as 'json',
      body: { a: '1' },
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
      {
        method: 'PATCH',
        path: `/2010-04-01/Accounts/${ TARGET_SID }.json`,
        body: { Status: 'closed' },
      },
      {
        method: 'PATCH',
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

    const validV2010Regional = envelope.validateV2010PageUri(
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/Messages.json?Page=2`,
      `/2010-04-01/Accounts/${ ACCOUNT_SID }/`,
      'api.ie1.twilio.com',
    );
    expect(validV2010Regional.origin).toBe('https://api.ie1.twilio.com');

    const validV1 = envelope.validateVersionedPageUrl(
      'https://messaging.au1.twilio.com/v1/Services?PageSize=20&Page=1',
      'messaging.au1.twilio.com',
    );
    expect(validV1.origin).toBe('https://messaging.au1.twilio.com');

    expect(() => envelope.validateVersionedPageUrl(
      'https://api.twilio.com/v1/Services?Page=1',
      'messaging.twilio.com',
    )).toThrowError(TwilioError);
    expect(() => envelope.validateVersionedPageUrl(
      'https://messaging.twilio.com:443/v1/Services?Page=1',
      'messaging.twilio.com',
    )).toThrowError(TwilioError);
  });

  // Story: Path-scoped versioned pageUrl validation pins Monitor v1 Alerts to /v1/Alerts and Messaging Services to /v1/Services on their exact host
  // Asked: 2026-12-18 · Source: Epic D ACCEPTANCE.md Criterion 6 & Epic D-Fix 3 brief
  // Catches: following untrusted pageUrl links to other /v1/ endpoints (/v1/Events, /v1/Services, /v1/AlphaSenders), wrong hosts, embedded credentials, custom ports, or traversal paths
  it('enforces exact requiredPath on validateVersionedPageUrl for Monitor v1 Alerts and Messaging Services', () => {
    const validAlerts = envelope.validateVersionedPageUrl(
      'https://monitor.twilio.com/v1/Alerts?PageSize=20&Page=1&PageToken=PT123',
      'monitor.twilio.com',
      '/v1/Alerts',
    );
    expect(validAlerts.href).toBe('https://monitor.twilio.com/v1/Alerts?PageSize=20&Page=1&PageToken=PT123');

    const validRegionalAlerts = envelope.validateVersionedPageUrl(
      'https://monitor.ie1.twilio.com/v1/Alerts?Page=1&PageToken=PT456',
      'monitor.ie1.twilio.com',
      '/v1/Alerts',
    );
    expect(validRegionalAlerts.origin).toBe('https://monitor.ie1.twilio.com');
    expect(validRegionalAlerts.pathname).toBe('/v1/Alerts');

    const badAlertPageUrls = [
      'https://monitor.twilio.com/v1/Events?Page=1',
      'https://monitor.twilio.com/v1/Services?Page=1',
      'https://monitor.twilio.com/v1/Alerts/NO11111111111111111111111111111111',
      'https://monitor.twilio.com/v1/Alerts/?Page=1',
      'https://api.twilio.com/v1/Alerts?Page=1',
      'https://monitor.ie1.twilio.com/v1/Alerts?Page=1',
      'https://user:pass@monitor.twilio.com/v1/Alerts?Page=1',
      'https://monitor.twilio.com:443/v1/Alerts?Page=1',
      'https://monitor.twilio.com/v1/Alerts/../Events?Page=1',
      'https://monitor.twilio.com/v1/%2e%2e/v1/Alerts?Page=1',
      'https://monitor.twilio.com/v1/Alerts?Page=1#frag',
      'https://monitor.twilio.com/v1/Alerts?_method=DELETE',
    ];
    for (const badUrl of badAlertPageUrls) {
      expect(
        () => envelope.validateVersionedPageUrl(badUrl, 'monitor.twilio.com', '/v1/Alerts'),
        `alerts pageUrl=${ badUrl }`,
      ).toThrowError(TwilioError);
    }

    const validServices = envelope.validateVersionedPageUrl(
      'https://messaging.twilio.com/v1/Services?PageSize=10&Page=1',
      'messaging.twilio.com',
      '/v1/Services',
    );
    expect(validServices.href).toBe('https://messaging.twilio.com/v1/Services?PageSize=10&Page=1');

    for (const badServicesUrl of [
      'https://messaging.twilio.com/v1/Alerts?Page=1',
      'https://messaging.twilio.com/v1/AlphaSenders?Page=1',
      'https://messaging.twilio.com/v1/Services/MG11111111111111111111111111111111',
    ]) {
      expect(
        () => envelope.validateVersionedPageUrl(badServicesUrl, 'messaging.twilio.com', '/v1/Services'),
        `services pageUrl=${ badServicesUrl }`,
      ).toThrowError(TwilioError);
    }
  });
});
