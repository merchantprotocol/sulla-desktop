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

  // risk: privacy — R1: concatenated credential names (no separators) must still be recognised as secret keys.
  const CONCATENATED_SECRET_NAMES = ['apikey', 'APIKEY', 'PGPASSWORD', 'accesstoken', 'ACCESSTOKEN', 'refreshtoken', 'authtoken', 'secretkey', 'privatekey', 'clientsecret', 'apitoken', 'sessionid', 'JSESSIONID', 'csrftoken', 'githubtoken', 'dbpassword', 'rootpassword', 'appsecret'];
  it.each(CONCATENATED_SECRET_NAMES)('R1 redacts concatenated secret name %s via scrub, redact and stringify', name => {
    expect(scrubber.isSecretKey(name)).toBe(true);
    expect(scrubber.scrub(`${ name }=${ VALUE }`)).toBe(`${ name }=[REDACTED]`);
    expect(scrubber.scrub(`{"${ name }":"${ VALUE }"}`)).toBe(`{"${ name }":"[REDACTED]"}`);
    expect(scrubber.redact({ [name]: VALUE })).toEqual({ [name]: '[REDACTED]' });
    expect(scrubber.stringify({ [name]: VALUE })).toBe(`{"${ name }":"[REDACTED]"}`);
  });

  // risk: data accuracy — R1 substring matching must not hide ordinary identifiers that merely contain a keyword.
  it.each([
    'keyboard=split',
    'monkey=banana',
    'primary_key=42',
    'passenger=Ada',
    'compass=north',
    'bypass=cache',
    'tokenizer=cl100k_base',
    'total_tokens: 12',
    'author=Jane Doe',
  ])('R1 keeps non-secret identifier %s unchanged', input => {
    expect(scrubber.scrub(input)).toBe(input);
    const [key] = input.split(/[:=]/);
    expect(scrubber.isSecretKey(key)).toBe(key === 'total_tokens');
  });

  // risk: privacy — R2: common real-world credential shapes with no generic name=value form.
  it.each([
    ['redis URL with empty user', 'redis://:FAKEredis7@localhost:6379/0', 'redis://:[REDACTED]@localhost:6379/0'],
    ['lowercase mysql -p password', 'mysql -u root -pfakelower5 app', 'mysql -u root -p[REDACTED] app'],
    ['mysql -proot', 'mysql -h db -u root -proot', 'mysql -h db -u root -p[REDACTED]'],
    ['mysqldump lowercase -p', 'mysqldump -u backup -pfakelower5 shop > shop.sql', 'mysqldump -u backup -p[REDACTED] shop > shop.sql'],
    ['mariadb lowercase -p', 'mariadb -pfakelower5 -e "select 1"', 'mariadb -p[REDACTED] -e "select 1"'],
    ['Slack incoming webhook', 'curl -X POST https://hooks.slack.com/services/T0FAKE/B0FAKE/fakeHookSecret9', 'curl -X POST https://hooks.slack.com/services/[REDACTED]'],
    ['Discord webhook', 'post to https://discord.com/api/webhooks/123456/fakeDiscordSecret9 now', 'post to https://discord.com/api/webhooks/[REDACTED] now'],
    ['PHPSESSID pair', 'PHPSESSID=fakephpsess9', 'PHPSESSID=[REDACTED]'],
    ['connect.sid pair', 'connect.sid=s%3AfakeConnect9', 'connect.sid=[REDACTED]'],
    ['curl -u basic credentials', 'curl -u admin:FAKEcurl9 https://api.example.test', 'curl -u admin:[REDACTED] https://api.example.test'],
    ['curl --user basic credentials', 'curl --user admin:FAKEcurl9 https://api.example.test', 'curl --user admin:[REDACTED] https://api.example.test'],
    ['sshpass -p', 'sshpass -p FAKEssh9 ssh deploy@host', 'sshpass -p [REDACTED] ssh deploy@host'],
    ['docker login -p', 'docker login -u me -p FAKEdocker9 registry.example.test', 'docker login -u me -p [REDACTED] registry.example.test'],
    ['docker login --password', 'docker login --password FAKEdocker9 registry.example.test', 'docker login --password [REDACTED] registry.example.test'],
    ['.netrc one line', 'machine api.example.test login deploy password FAKEnetrc9', 'machine api.example.test login deploy password [REDACTED]'],
    ['.netrc multi line', 'machine api.example.test\n  login deploy\n  password FAKEnetrc9\n', 'machine api.example.test\n  login deploy\n  password [REDACTED]\n'],
    ['JSON array under secret key', '{"access_tokens":["FAKEarr1","FAKEarr2"],"page":2}', '{"access_tokens":"[REDACTED]","page":2}'],
    ['JSON array of api keys', '{"api_keys": ["FAKEarr1", "a]b"], "ok": true}', '{"api_keys": "[REDACTED]", "ok": true}'],
    ['JSON object under secrets', '{"secrets":{"DB":"FAKEobj1","nested":{"x":"FAKEobj2"}},"name":"app"}', '{"secrets":"[REDACTED]","name":"app"}'],
    ['escaped JSON object under secrets', String.raw`{"result":"{\"secrets\":{\"DB\":\"FAKEobj1\"},\"n\":1}"}`, String.raw`{"result":"{\"secrets\":\"[REDACTED]\",\"n\":1}"}`],
    ['YAML flow list under key', 'api_keys: [FAKEarr1, FAKEarr2]', 'api_keys: [REDACTED]'],
    ['token used as URL user', 'git clone https://FAKEurlToken0123456789abc@github.com/org/repo.git', 'git clone https://[REDACTED]@github.com/org/repo.git'],
    ['XML password element', '<server><username>me</username><password>FAKExml9</password></server>', '<server><username>me</username><password>[REDACTED]</password></server>'],
    ['XML camelCase key element', '<ns:apiKey>FAKExml9</ns:apiKey>', '<ns:apiKey>[REDACTED]</ns:apiKey>'],
    ['spaced quoted assignment keeps its quotes', 'api_key = "FAKEq9"', 'api_key = "[REDACTED]"'],
  ])('R2 redacts %s', (_name, input, expected) => {
    const output = scrubber.scrub(input);
    expect(output).toBe(expected);
    expect(output).not.toMatch(/FAKE|fake(?:lower|Hook|Discord|phpsess|Connect)/);
  });

  // risk: privacy — quoted values end at the delimiter of their own escape level, never mid-value or past the next key.
  it.each([
    ['escaped quote inside an escaped JSON value', String.raw`{"r":"{\"password\":\"a\\\"FAKEq9\",\"n\":1}"}`, String.raw`{"r":"{\"password\":\"[REDACTED]\",\"n\":1}"}`],
    ['escaped quote inside a plain JSON value', String.raw`{"password":"a\"FAKEq9","n":1}`, String.raw`{"password":"[REDACTED]","n":1}`],
    ['triple-escaped JSON value', String.raw`{\\\"token\\\":\\\"FAKEq9\\\",\\\"n\\\":1}`, String.raw`{\\\"token\\\":\\\"[REDACTED]\\\",\\\"n\\\":1}`],
    ['unterminated quoted value', 'password="FAKEq9 and the rest\nnext line', 'password="[REDACTED]\nnext line'],
  ])('redacts %s', (_name, input, expected) => {
    expect(scrubber.scrub(input)).toBe(expected);
  });

  // risk: privacy — R2: an unterminated container under a secret key (truncated log) is redacted to the end.
  it('R2 redacts an unterminated secret array to the end of the text', () => {
    expect(scrubber.scrub('{"api_keys":["FAKEarr1","FAKEarr2"')).toBe('{"api_keys":"[REDACTED]"');
  });

  // risk: data accuracy — R2 command and netrc rules stay gated on their commands and syntax.
  it.each([
    'ssh -p 2222 deploy@host',
    'docker run -u 1000:1000 alpine',
    'the default password policy is strict',
    'grep -p pattern file.txt',
    '{"items":["a","b"],"meta":{"page":1}}',
    'ssh://git@github.com/org/repo.git',
    '<author>Jane</author><keyboard>us</keyboard>',
  ])('R2 leaves ungated text %s unchanged', input => {
    expect(scrubber.scrub(input)).toBe(input);
  });

  // risk: availability — R3: hostile 320KB inputs must not trigger quadratic regex backtracking in the main process.
  it.each([
    ['repeated dotted run', 'a.'.repeat(160_000)],
    ['kebab run', 'a-b-'.repeat(80_000)],
    ['JWT-prefix run', 'eyJ-'.repeat(80_000)],
    ['repeated key words', 'key '.repeat(80_000)],
    ['repeated short flags', ' --pw'.repeat(64_000)],
    ['repeated password words', 'password '.repeat(35_556)],
    ['repeated scheme-like plus run', 'a+'.repeat(160_000)],
    ['repeated open containers', '{"api_keys":['.repeat(24_616)],
    ['repeated mysql commands', 'mysql '.repeat(53_334)],
    ['repeated netrc machines', 'machine '.repeat(40_000)],
    ['repeated unterminated quoted secrets', 'password="'.repeat(32_000)],
    ['repeated non-secret names', 'a:'.repeat(160_000)],
    ['repeated curl user flags', 'curl -u a:'.repeat(32_000)],
    ['repeated escaped quotes', String.raw`token=\"`.repeat(32_000)],
  ])('R3 scrubs a 320KB %s in under 500ms', (_name, input) => {
    const started = performance.now();
    scrubber.scrub(input);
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
