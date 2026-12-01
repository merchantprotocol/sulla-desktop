// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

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
