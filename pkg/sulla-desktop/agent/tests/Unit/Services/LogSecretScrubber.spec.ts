// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';

import { LogSecretScrubber } from '@pkg/agent/services/LogSecretScrubber';

// Values deliberately carry NO known token prefix, so only name/shape rules can catch them.
const VALUE = 'Qz7wLm2RtY9pXv4KfN3s';

describe('LogSecretScrubber', () => {
  const scrubber = new LogSecretScrubber();

  // risk: privacy — logs are not scrubbed at write; these shapes leaked through the previous \b-anchored rules.
  it.each([
    ['env var with prefixed keyword', `export GITHUB_TOKEN=${ VALUE }`],
    ['AWS secret env var', `AWS_SECRET_ACCESS_KEY=${ VALUE }`],
    ['database password env var', `DB_PASSWORD=${ VALUE } node server.js`],
    ['oauth client secret', `client_secret=${ VALUE }`],
    ['query-string token', `curl "https://api.example.test/v1?access_token=${ VALUE }&page=2"`],
    ['camelCase JSON key', `{"accessToken":"${ VALUE }"}`],
    ['snake_case JSON key with space', `{"refresh_token": "${ VALUE }"}`],
    ['JSON Authorization Basic', `{"Authorization":"Basic ${ VALUE }"}`],
    ['JSON Authorization Bearer', `{"authorization": "Bearer ${ VALUE }"}`],
    ['header Authorization Basic', `Authorization: Basic ${ VALUE }`],
    ['CLI --token flag', `gh auth login --token ${ VALUE }`],
    ['CLI --password flag', `mysql -u root --password ${ VALUE }`],
    ['CLI --secret= flag', `deploy --secret=${ VALUE }`],
    ['CLI --api-key flag', `tool --api-key ${ VALUE }`],
    ['Cookie header', `Cookie: theme=dark; sid=${ VALUE }`],
    ['Set-Cookie header', `Set-Cookie: sid=${ VALUE }; Path=/; HttpOnly`],
    ['escaped JSON inside a JSON string', `{"result":"{\\"api_key\\":\\"${ VALUE }\\"}"}`],
    ['quoted value with spaces', `password="a b ${ VALUE }"`],
    ['single-quoted private key', `'private_key': '${ VALUE }'`],
    ['URL credentials', `git clone https://deploy:${ VALUE }@git.example.test/repo.git`],
    ['PEM block without END line', `-----BEGIN OPENSSH PRIVATE KEY-----\nb3Bl${ VALUE }\n`],
    ['signed URL signature', `https://blob.example.test/f?se=2026&sig=${ VALUE }`],
  ])('redacts %s', (_name, input) => {
    const output = scrubber.scrub(input);
    expect(output).not.toContain(VALUE);
    expect(output).toContain('[REDACTED');
    expect(output).not.toMatch(/\[REDACTED[^\]]*\]\]/);
  });

  // risk: privacy — common credential aliases and key/DSN assignments must not evade name-based scrubbing.
  it.each([
    ['bare pass env var', `DB_PASS=${ VALUE }`],
    ['SMTP pass env var', `SMTP_PASS=${ VALUE }`],
    ['pw alias', `pw=${ VALUE }`],
    ['Azure account key', `AccountKey=azFAKE==;`],
    ['Sentry DSN username', 'SENTRY_DSN=https://dsnfakekey123@o1.ingest.sentry.io/1'],
    ['service key', `STRIPE_KEY=plainfake9`],
    ['spaced API key', `api key=${ VALUE }`],
    ['bare key', `key=${ VALUE }`],
  ])('redacts %s', (_name, input) => {
    const output = scrubber.scrub(input);
    expect(output).not.toMatch(/(?:Qz7wLm2RtY9pXv4KfN3s|azFAKE|dsnfakekey123|plainfake9)/);
    expect(output).toContain('[REDACTED]');
  });

  // risk: data accuracy — identifier-like words and primary-key prose are not credentials.
  it.each([
    'keyboard=split',
    'monkey=banana',
    'primary_key column names in prose',
    'primary_key=42',
  ])('preserves non-secret key-like text %s', input => {
    expect(scrubber.scrub(input)).toBe(input);
  });

  // risk: privacy — token-shaped fields are secrets unless they are allowlisted numeric usage counts.
  it.each(['refresh_tokens', 'access_tokens'])('redacts secret %s values in text and objects', key => {
    expect(scrubber.scrub(`${ key }=${ VALUE }`)).toBe(`${ key }=[REDACTED]`);
    expect(scrubber.redact({ [key]: VALUE })).toEqual({ [key]: '[REDACTED]' });
  });

  // risk: data accuracy — only the explicit numeric usage-count fields remain visible.
  it.each(['input_tokens', 'output_tokens', 'total_tokens', 'max_tokens', 'cached_tokens', 'cached_input_tokens', 'cache_read_input_tokens', 'prompt_tokens', 'completion_tokens', 'reasoning_tokens'])(
    'preserves numeric usage count %s but redacts nonnumeric values', key => {
      expect(scrubber.scrub(`${ key }=1234`)).toBe(`${ key }=1234`);
      expect(scrubber.redact({ [key]: 1234 })).toEqual({ [key]: 1234 });
      expect(scrubber.scrub(`${ key }=not-a-count`)).toBe(`${ key }=[REDACTED]`);
      expect(scrubber.redact({ [key]: 'not-a-count' })).toEqual({ [key]: '[REDACTED]' });
    },
  );

  // risk: privacy — unquoted YAML and multiword password values must be removed as a unit.
  it.each([
    ['multiword password', 'password: correct horse battery staple', 'password: [REDACTED]'],
    ['indented empty YAML value', 'password:\n  yamlfake13', 'password:\n  [REDACTED]'],
    ['passphrase line', `passphrase: ${ VALUE } with more words`, 'passphrase: [REDACTED]'],
  ])('redacts %s', (_name, input, expected) => {
    expect(scrubber.scrub(input)).toBe(expected);
  });

  // risk: privacy — alternate CLI/URL/JSON encodings must not expose a partial credential.
  it.each([
    ['mysql -p password flag', 'mysql -pFAKEpw5', 'mysql -p[REDACTED]'],
    ['URL password containing at-sign', 'https://u:pa@ss_fake8@host', 'https://u:[REDACTED]@host'],
    ['double-escaped JSON key and value', String.raw`{\\"password\\":\\"${ VALUE }\\"}`, String.raw`{\\"password\\":\\"[REDACTED]\\"}`],
  ])('redacts %s', (_name, input, expected) => {
    expect(scrubber.scrub(input)).toBe(expected);
  });

  // risk: availability — hostile repeated candidate names cannot monopolize the Electron main process.
  it('scrubs a 320KB repeated-name adversarial value in under 500ms', () => {
    const input = 'password'.repeat(40_000);
    const started = performance.now();
    const output = scrubber.scrub(input);
    expect(output).toBe(input);
    expect(performance.now() - started).toBeLessThan(500);
  });

  // risk: privacy — provider token shapes with no telling name around them.
  it.each([
    ['GitHub user token', `ghu_${ VALUE }${ VALUE }`],
    ['GitHub refresh token', `ghr_${ VALUE }${ VALUE }`],
    ['Stripe live key', `sk_live_${ VALUE }`],
    ['Stripe restricted key', `rk_test_${ VALUE }`],
    ['GitLab PAT', `glpat-${ VALUE }`],
    ['Google API key', `AIza${ VALUE }${ VALUE }`],
    ['npm token', `npm_${ VALUE }${ VALUE }`],
    ['Hugging Face token', `hf_${ VALUE }${ VALUE }`],
    ['Slack app token', `xapp-1-${ VALUE }`],
    ['Anthropic key', `sk-ant-${ VALUE }`],
    ['Slack bot token', `xoxb-1234-${ VALUE }`],
    ['JWT', `eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.${ VALUE }`],
  ])('redacts a bare %s', (_name, input) => {
    expect(scrubber.scrub(`echo ${ input } done`)).not.toContain(VALUE);
  });

  // risk: data accuracy — a quoted value is replaced once, not re-matched into garbled output.
  it('replaces a quoted value with spaces exactly once', () => {
    expect(scrubber.scrub(`password="a b ${ VALUE }" next`)).toBe('password="[REDACTED]" next');
  });

  // risk: data accuracy — usage counts and already-redacted markers must survive unchanged.
  it.each([
    'max_tokens=4096',
    '"input_tokens": 1234',
    'author=Jane Doe',
    'password="[REDACTED]"',
    'Authorization: Bearer [REDACTED]',
    'docker login --password-stdin < pass.txt',
  ])('leaves %s unchanged', input => {
    expect(scrubber.scrub(input)).toBe(input);
  });

  // risk: privacy — structured args/results redact by key, whatever the value looks like.
  it('redacts values under credential-named keys at any depth before stringifying', () => {
    const text = scrubber.stringify({
      command: 'deploy',
      env: { STRIPE_SECRET: VALUE, PORT: 8080 },
      headers: [{ 'X-Api-Key': VALUE }],
      auth: { user: 'deploy', pass: VALUE },
      sessionId: VALUE,
      enabled: true,
    }, 2);
    expect(text).not.toContain(VALUE);
    expect(JSON.parse(text)).toEqual({
      command: 'deploy',
      env: { STRIPE_SECRET: '[REDACTED]', PORT: 8080 },
      headers: [{ 'X-Api-Key': '[REDACTED]' }],
      auth: '[REDACTED]',
      sessionId: '[REDACTED]',
      enabled: true,
    });
  });
});
