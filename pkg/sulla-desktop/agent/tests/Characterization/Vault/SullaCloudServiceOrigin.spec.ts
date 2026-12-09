// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Focused real LocalVaultAuthority coverage for the Desktop Sulla Cloud request origin guard.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:crypto', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9NodeDeterminism.cryptoModule(await importOriginal<Record<string, unknown>>()));
vi.mock('node:dns', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9FakeUpstream.dnsModule(await importOriginal<Record<string, unknown>>()));
vi.mock('node:https', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9FakeUpstream.httpsModule(await importOriginal<Record<string, unknown>>()));

import { LocalVaultAuthority } from '../../../../../../services/sulla-vault/src/localAuthority';
import { SULLA_CLOUD_HOST } from '../../../../../../services/sulla-vault/src/sullaCloudRelay';
import {
  E9_TOKENS, E9ScenarioRunner, type E9AuthorityConstructor, type E9Step, type E9Transcript,
} from '../../Support/E9Legacy/E9LocalAuthorityEquivalence';

const SLOW = 180_000;
const CLOUD_USER_ID = 'cloud-user-origin-test';
const MASTER = Buffer.alloc(32, 0x11);
const NONCE = 'n'.repeat(43);

class SullaCloudOriginScenario {
  private readonly runner = new E9ScenarioRunner();

  async run(): Promise<E9Transcript> {
    const accessToken = [
      Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
      Buffer.from(JSON.stringify({ sub: CLOUD_USER_ID, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'),
      'synthetic-signature',
    ].join('.');
    const steps: E9Step[] = [
      { name: 'unlock', run: context => context.bootstrap.unlock(context.authority, MASTER, NONCE) },
      {
        name: 'adopt synthetic Sulla Cloud session',
        run: context => context.authority.adoptSullaCloudSession('approval', E9_TOKENS.approval, {
          userId: CLOUD_USER_ID,
          activeContractorId: 'contractor-origin-test',
          contractors: [{ id: 'contractor-origin-test', name: 'Synthetic contractor' }],
          refreshToken: 'synthetic-refresh-token',
          accessToken,
        } as never),
      },
      this.acceptedRequest('relative path with query and fragment', '/any/path/is/allowed?view=full#client-section'),
      this.acceptedRequest('absolute same-origin URL', `https://${ SULLA_CLOUD_HOST }/another/arbitrary/path?mode=full`),
      this.deniedRequest('different host absolute URL', 'https://evil.example.test/anything'),
      this.deniedRequest('different host protocol-relative URL', '//evil.example.test/anything'),
      this.deniedRequest('different scheme', `http://${ SULLA_CLOUD_HOST }/anything`),
      this.deniedRequest('different port', `https://${ SULLA_CLOUD_HOST }:444/anything`),
    ];
    return this.runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, steps);
  }

  private acceptedRequest(name: string, path: string): E9Step {
    return {
      name,
      run: async context => {
        const target = new URL(path, `https://${ SULLA_CLOUD_HOST }`);
        const requestPath = `${ target.pathname }${ target.search }`;
        context.upstream.reply(`GET ${ target.hostname }${ requestPath }`, {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}',
        });
        const response = await context.authority.executeDesktopSullaCloudRequest('approval', E9_TOKENS.approval, {
          method: 'GET', path,
        } as never);
        const sent = context.upstream.requests.at(-1);
        return {
          status: response.status,
          origin: `https://${ sent?.hostname }${ sent?.port === 443 ? '' : `:${ sent?.port }` }`,
          path: sent?.path,
        };
      },
    };
  }

  private deniedRequest(name: string, path: string): E9Step {
    return {
      name,
      run: async context => {
        const requestsBefore = context.upstream.requests.length;
        try {
          const response = await context.authority.executeDesktopSullaCloudRequest('approval', E9_TOKENS.approval, {
            method: 'GET', path,
          } as never);
          return { refused: false, status: response.status, requestsAfter: context.upstream.requests.length };
        } catch (error) {
          const failure = error as { code?: string; status?: number; message?: string };
          return {
            refused: true,
            code: failure.code,
            status: failure.status,
            message: failure.message,
            requestsBefore,
            requestsAfter: context.upstream.requests.length,
          };
        }
      },
    };
  }
}

afterEach(() => { vi.restoreAllMocks() });

describe.sequential('Sulla Cloud request origin guard', () => {
  it('allows any same-origin path and refuses different origins before sending', async() => {
    // risk: credential disclosure — Desktop Cloud credentials must never be sent to a different origin.
    const transcript = await new SullaCloudOriginScenario().run();
    const results = transcript.steps as Array<{ step: string; ok: boolean; value?: Record<string, unknown> }>;
    const result = (name: string) => results.find(entry => entry.step === name);
    const origin = `https://${ SULLA_CLOUD_HOST }`;

    expect(result('relative path with query and fragment')).toMatchObject({
      ok: true,
      value: { status: 200, origin, path: '/any/path/is/allowed?view=full' },
    });
    expect(result('absolute same-origin URL')).toMatchObject({
      ok: true,
      value: { status: 200, origin, path: '/another/arbitrary/path?mode=full' },
    });
    for (const name of [
      'different host absolute URL',
      'different host protocol-relative URL',
      'different scheme',
      'different port',
    ]) {
      expect(result(name)).toMatchObject({
        ok: true,
        value: {
          refused: true,
          code: 'destination_denied',
          status: 403,
          message: 'Sulla Cloud request must target the configured Sulla Cloud origin',
          requestsBefore: 2,
          requestsAfter: 2,
        },
      });
    }
    expect(transcript.upstream).toHaveLength(2);
  }, SLOW);
});
