// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// E9 characterization (pre-refactor): end-to-end LocalVaultAuthority scenarios on a real,
// migrated database (PGlite, or SULLA_TEST_DATABASE_URL). Each scenario runs once on the frozen
// legacy copy and once on the current class; step results, errors, every vault table row,
// every upstream request (headers, body, credential injection) and every relay open must match.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:crypto', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9NodeDeterminism.cryptoModule(await importOriginal<Record<string, unknown>>()));
vi.mock('node:dns', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9FakeUpstream.dnsModule(await importOriginal<Record<string, unknown>>()));
vi.mock('node:https', async importOriginal => (await import('../../Support/E9Legacy/E9TestDoubles')).E9FakeUpstream.httpsModule(await importOriginal<Record<string, unknown>>()));

import { LocalVaultAuthority } from '../../../../../../services/sulla-vault/src/localAuthority';
import { SULLA_CLOUD_HOST } from '../../../../../../services/sulla-vault/src/sullaCloudRelay';
import { LocalVaultAuthority as LegacyLocalVaultAuthority } from '../../Support/E9Legacy/localAuthority.legacy';
import {
  E9_TOKENS, E9_USER_ID, E9Context, E9ScenarioRunner, E9StreamSink, type E9AuthorityConstructor, type E9Step, type E9Transcript,
} from '../../Support/E9Legacy/E9LocalAuthorityEquivalence';
import { E9Clock } from '../../Support/E9Legacy/E9TestDoubles';

const SLOW = 180_000;

/** Builders for the scripted scenarios (inputs only; every result comes from the code under test). */
class E9Scripts {
  static readonly GITHUB_FIXTURE_TOKEN = ['synthetic', 'vault', 'github', 'fixture'].join('-');
  static readonly MASTER = Buffer.alloc(32, 0x11);
  static readonly WRONG_MASTER = Buffer.alloc(32, 0x22);
  static readonly NONCE = 'n'.repeat(43);
  static readonly AGENT_POLICY = { mode: 'agents', level: 'autofill', agents: [], sites: ['api.example.test'], expiresAt: null, askFirst: false, allowServerAgents: false };

  static step(name: string, run: (context: E9Context) => unknown): E9Step { return { name, run } }

  static item(context: E9Context, key: string): string { return String(context.memory.get(key) ?? 'missing') }

  static human(context: E9Context) { return [context.sessionId, context.csrf] as const }

  static jwt(payload: Record<string, unknown>): string {
    return [Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'), Buffer.from(JSON.stringify(payload)).toString('base64url'), 'signature'].join('.');
  }

  static itemHttp(itemId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      claims: { sub: E9_USER_ID, agent_id: 'research-agent', pod_id: 'pod-1', credential_scope: { item_id: itemId } },
      operation: 'item.http', ref: { itemId }, url: 'https://api.example.test/v1/me?x=1', method: 'GET',
      headers: { accept: 'application/json', 'X-Api-Key': 'spoofed' }, injections: [], ...extra,
    };
  }

  static github(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      claims: { sub: E9_USER_ID, agent_id: 'research-agent', pod_id: 'pod-1', credential_scope: { integration_id: 'github', account_id: 'personal' } },
      operation: 'github.api', ref: { integrationId: 'github', accountId: 'personal' }, url: 'https://api.github.com/user', method: 'GET',
      headers: { accept: 'application/vnd.github+json' }, injections: [{ field: 'token', target: 'header', name: 'authorization', scheme: 'Bearer' }], ...extra,
    };
  }

  static largeGitHubJson(): E9Step[] {
    const s = E9Scripts.step;
    const target = 'GET api.github.com/repos/fixture/repo/issues';
    const path = 'https://api.github.com/repos/fixture/repo/issues';
    return [
      s('unlock', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      s('configure GitHub', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'github', {
        accountId: 'personal', values: { token: E9Scripts.GITHUB_FIXTURE_TOKEN },
      } as never)),
      s('large JSON token pass-through', async c => {
        const body = JSON.stringify({ token: E9Scripts.GITHUB_FIXTURE_TOKEN, filler: 'x'.repeat(5 * 1024 * 1024) });
        c.upstream.reply(target, {
          status: 200,
          headers: { 'content-type': 'application/vnd.github+json', 'content-length': String(Buffer.byteLength(body)) },
          body,
        });
        const result = await c.authority.execute(E9Scripts.github({ url: path, responseType: 'json' }) as never, 'broker', E9_TOKENS.broker);
        return {
          status: result.status,
          intact: JSON.stringify(result.body) === body,
          token: (result.body as { token?: unknown }).token,
          contentLength: result.headers['content-length'],
          expectedContentLength: String(Buffer.byteLength(body)),
        };
      }),
      s('malformed credential-like JSON reaches caller unchanged', async c => {
        const body = `{"token":"${ E9Scripts.GITHUB_FIXTURE_TOKEN }"`;
        c.upstream.reply(target, {
          status: 200,
          headers: { 'content-type': 'application/vnd.github+json' },
          body,
        });
        const result = await c.authority.execute(E9Scripts.github({ url: path, responseType: 'json' }) as never, 'broker', E9_TOKENS.broker);
        return { status: result.status, body: result.body, expectedBody: body };
      }),
    ];
  }

  static credentialLikeGitHubBinaryResponse(): E9Step[] {
    const s = E9Scripts.step;
    const path = 'https://api.github.com/repos/fixture/repo/releases/assets/7';
    const target = 'GET api.github.com/repos/fixture/repo/releases/assets/7';
    const body = Buffer.concat([Buffer.from([0]), Buffer.from(E9Scripts.GITHUB_FIXTURE_TOKEN), Buffer.from([255])]);
    return [
      s('unlock', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      s('configure GitHub', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'github', {
        accountId: 'personal', values: { token: E9Scripts.GITHUB_FIXTURE_TOKEN },
      } as never)),
      s('binary response with a credential-like payload passes unchanged', async c => {
        c.upstream.reply(target, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.byteLength) },
          body,
        });
        const result = await c.authority.execute(E9Scripts.github({ url: path, responseType: 'base64' }) as never, 'broker', E9_TOKENS.broker);
        return {
          status: result.status,
          body: result.body,
          expectedBody: body.toString('base64'),
          contentLength: result.headers['content-length'],
          expectedContentLength: String(body.byteLength),
        };
      }),
    ];
  }

  static grok(operation: string, url: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      claims: { sub: E9_USER_ID, agent_id: 'sulla-desktop-main', pod_id: 'desktop-main', credential_scope: { integration_id: 'grok', account_id: 'main' } },
      operation, ref: { integrationId: 'grok', accountId: 'main' }, url, method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, injections: [], ...extra,
    };
  }

  static async execute(context: E9Context, request: Record<string, unknown>): Promise<unknown> {
    return context.authority.execute(request as never, 'broker', E9_TOKENS.broker);
  }

  /** Unlock, items, agent writes, integrations, broker HTTP, streams, relays, OAuth, Sulla Cloud, lock. */
  static core(): E9Step[] {
    const s = E9Scripts.step;
    return [
      s('status locked', c => c.authority.status()),
      s('setup required', c => c.authority.isSetupRequired()),
      s('bootstrap unlock creates the vault', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      s('status unlocked', c => c.authority.status()),
      s('bootstrap unlock wrong key', c => c.bootstrap.unlock(c.authority, E9Scripts.WRONG_MASTER, E9Scripts.NONCE)),
      s('bootstrap unlock again', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      s('bootstrap unlock tampered seal', async c => {
        const challenge = c.authority.createChallenge('bootstrap', E9Scripts.NONCE, c.bootstrap.proof(`challenge:bootstrap:${ E9Scripts.NONCE }`));
        return c.authority.unlock({ callerId: 'bootstrap', challengeId: challenge.challengeId, clientProof: 'bad', sealedUnlock: 'AAAA' });
      }),
      s('setup no longer required', c => c.authority.isSetupRequired()),
      s('with unlocked user key', c => c.authority.withUnlockedUserKey(async keys => ({ userId: keys.userId, userKey: Buffer.from(keys.userKey).toString('hex') }))),
      s('with unlocked identity', c => c.authority.withUnlockedIdentity(async identity => ({ principalId: identity.principalId, publicKey: identity.publicKey, generation: identity.generation }))),
      s('human session', c => c.remember(c.authority.createHumanSession('control', E9_TOKENS.control))),
      s('save item A', async c => {
        const result = await c.authority.saveHumanItem(...E9Scripts.human(c), { item: {
          type: 'login', name: 'Example API', username: 'svc', password: 'pw-secret-1', uris: [{ uri: 'https://api.example.test' }], agentPolicy: E9Scripts.AGENT_POLICY,
          proxy: { hosts: ['api.example.test'], rules: [{ source: 'password', target: 'header', name: 'X-Api-Key', scheme: 'raw' }] },
          customFields: [{ id: 'e9c00000-0000-4000-8000-000000000001', label: 'region', type: 'text', value: 'us-east-1' }],
        } as never });
        c.memory.set('A', result.id);
        return result;
      }),
      s('save item without policy', c => c.authority.saveHumanItem(...E9Scripts.human(c), { item: { type: 'login', name: 'x' } as never })),
      s('save item with bad policy', c => c.authority.saveHumanItem(...E9Scripts.human(c), { item: { type: 'login', name: 'x', agentPolicy: { ...E9Scripts.AGENT_POLICY, level: 'root' } } as never })),
      s('save item with bad proxy', c => c.authority.saveHumanItem(...E9Scripts.human(c), { item: { type: 'login', name: 'x', agentPolicy: E9Scripts.AGENT_POLICY, proxy: { hosts: [], rules: [] } } as never })),
      s('update item A', c => c.authority.saveHumanItem(...E9Scripts.human(c), { id: E9Scripts.item(c, 'A'), revision: 1, item: {
        type: 'login', name: 'Example API v2', username: 'svc', password: 'pw-secret-1', agentPolicy: E9Scripts.AGENT_POLICY,
        proxy: { hosts: ['api.example.test'], rules: [{ source: 'password', target: 'header', name: 'X-Api-Key', scheme: 'raw' }] },
        customFields: [{ id: 'e9c00000-0000-4000-8000-000000000001', label: 'region', type: 'future-type', value: 'eu' }],
      } as never })),
      s('update item A stale revision', c => c.authority.saveHumanItem(...E9Scripts.human(c), { id: E9Scripts.item(c, 'A'), revision: 1, item: { type: 'login', name: 'stale', agentPolicy: E9Scripts.AGENT_POLICY } as never })),
      s('update item A without revision', c => c.authority.saveHumanItem(...E9Scripts.human(c), { id: E9Scripts.item(c, 'A'), item: { type: 'login', name: 'stale', agentPolicy: E9Scripts.AGENT_POLICY } as never })),
      s('save item B (ask first)', async c => {
        const result = await c.authority.saveHumanItem(...E9Scripts.human(c), { item: {
          type: 'login', name: 'Ask API', password: 'ask-secret', agentPolicy: { ...E9Scripts.AGENT_POLICY, askFirst: true },
          proxy: { hosts: ['api.example.test'], rules: [{ source: 'password', target: 'header', name: 'Authorization', scheme: 'Bearer' }] },
        } as never });
        c.memory.set('B', result.id);
        return result;
      }),
      s('list human items', c => c.authority.listHumanItems(...E9Scripts.human(c))),
      s('reveal item A', c => c.authority.revealHumanItem(...E9Scripts.human(c), E9Scripts.item(c, 'A'))),
      s('reveal unknown item', c => c.authority.revealHumanItem(...E9Scripts.human(c), 'e9d00000-0000-4000-8000-000000000009')),
      s('item activity', async c => (await c.authority.listHumanItemActivity(...E9Scripts.human(c), E9Scripts.item(c, 'A')))
        .map(({ id: _id, ...row }) => row).sort((left, right) => String(left.action).localeCompare(String(right.action)))),
      s('delete item B wrong revision', c => c.authority.deleteHumanItem(...E9Scripts.human(c), E9Scripts.item(c, 'B'), 9)),
      s('bitwarden preview', c => c.authority.previewBitwardenImport(...E9Scripts.human(c), { format: 'json', content: JSON.stringify({ encrypted: false, folders: [], items: [
        { id: 'bw-1', type: 1, name: 'BW Login', login: { username: 'bw-user', password: 'bw-pass', uris: [{ uri: 'https://bw.example.test' }] } },
        { id: 'bw-2', type: 2, name: 'BW Note', notes: 'secret note', secureNote: { type: 0 } },
      ] }) })),
      s('bitwarden import', c => c.authority.importBitwarden(...E9Scripts.human(c), { format: 'json', content: JSON.stringify({ encrypted: false, folders: [], items: [
        { id: 'bw-1', type: 1, name: 'BW Login', login: { username: 'bw-user', password: 'bw-pass', uris: [{ uri: 'https://bw.example.test' }] } },
      ] }) })),
      s('bitwarden import duplicate', c => c.authority.importBitwarden(...E9Scripts.human(c), { format: 'json', content: JSON.stringify({ encrypted: false, folders: [], items: [
        { id: 'bw-1', type: 1, name: 'BW Login', login: { username: 'bw-user', password: 'bw-pass', uris: [{ uri: 'https://bw.example.test' }] } },
      ] }) })),
      s('bitwarden bad content', c => c.authority.importBitwarden(...E9Scripts.human(c), { format: 'json', content: '{not json' })),
      s('agent creates item', async c => {
        const result = await c.authority.createAgentVaultItem('broker', E9_TOKENS.broker, { claims: c.claims(), title: ' Agent Login ', generate: true, url: 'https://site.example.test/login', tags: ['a', 2, ''], username: 'bot' } as never);
        c.memory.set('agentItem', result.itemId);
        return result;
      }),
      s('agent create with password and generate', c => c.authority.createAgentVaultItem('broker', E9_TOKENS.broker, { claims: c.claims(), title: 'x', generate: true, password: 'p' } as never)),
      s('agent create for another principal', c => c.authority.createAgentVaultItem('broker', E9_TOKENS.broker, { claims: c.claims({ sub: 'e9e00000-0000-4000-8000-000000000001' }), title: 'x', generate: true } as never)),
      s('agent updates own item', c => c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, { claims: c.claims(), itemId: E9Scripts.item(c, 'agentItem'), password: 'agent-pass', notes: 'n', tags: ['t'] } as never)),
      s('agent update bad item id', c => c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, { claims: c.claims(), itemId: 'nope', password: 'x' } as never)),
      s('agent sets integration credential (new)', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, { claims: c.claims(), integrationId: 'github', accountId: 'agent', property: 'token', value: 'ghp_agent_1' } as never)),
      s('agent sets integration credential (update)', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, { claims: c.claims(), integrationId: 'github', accountId: 'agent', property: 'token', value: 'ghp_agent_2' } as never)),
      s('import github personal', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'github', { accountId: 'personal', values: { token: 'ghp_personal_secret', account_label: 'Me' } } as never)),
      s('import openai work', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'openai', { accountId: 'work', label: ' Work ', connected: true, values: { api_key: 'sk-work-secret', base_url: 'https://api.openai.com/v1', model: 'gpt' } } as never)),
      s('import custom local', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'custom', { accountId: 'local', values: { api_key: 'sk-custom', base_url: 'https://llm.example.test/v1', gateway_url: 'https://gw.example.test/path?q=1' } } as never)),
      s('import vertex region', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'vertex-ai', { accountId: 'gcp', values: { api_key: 'vx', region: 'us-central1' } } as never)),
      s('update openai work', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'openai', { accountId: 'work', label: 'Work 2', active: false, connected: false, values: { api_key: 'sk-work-rotated' } } as never)),
      // Slack Socket Mode is no longer a vault relay (SLACK-1); Discord's gateway keeps the relay path covered.
      s('import discord', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'discord', { accountId: 'main', values: { bot_token: 'discord-bot-secret-1' } } as never)),
      s('import s3 backup', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 's3-backup', { accountId: 'main', values: { backup_kind: 's3', backup_target: 's3://bucket/path', accessKeyId: 'AKIAE9', secretAccessKey: 'SECRETE9' } } as never)),
      s('integration metadata github', c => c.authority.integrationMetadata('broker', E9_TOKENS.broker, 'github')),
      s('integration metadata openai', c => c.authority.integrationMetadata('broker', E9_TOKENS.broker, 'openai')),
      s('integration metadata custom filtered', c => c.authority.integrationMetadata('broker', E9_TOKENS.broker, 'custom', 'local')),
      s('set active openai work', c => c.authority.setActiveIntegrationAccount('broker', E9_TOKENS.broker, 'openai', 'work')),
      s('set active unknown', c => c.authority.setActiveIntegrationAccount('broker', E9_TOKENS.broker, 'openai', 'missing')),
      s('ensure grok oauth account', c => c.authority.ensureOAuthAccount('approval', E9_TOKENS.approval, 'grok', { accountId: 'main', label: 'Grok' })),
      s('ensure grok oauth account again', c => c.authority.ensureOAuthAccount('approval', E9_TOKENS.approval, 'grok', { accountId: 'main' })),
      s('backup credentials s3', async c => c.authority.backupCredentials(await c.itemIdFor('s3-backup/main'), 's3', 's3://bucket/path')),
      s('backup credentials wrong target', async c => c.authority.backupCredentials(await c.itemIdFor('s3-backup/main'), 's3', 's3://other')),
      s('backup credentials wrong kind', async c => c.authority.backupCredentials(await c.itemIdFor('s3-backup/main'), 'nas', 's3://bucket/path')),
      s('backup credentials bad id', c => c.authority.backupCredentials('not-a-uuid', 's3', 's3://bucket/path')),
      s('list broker items', c => c.authority.listBrokerItems(c.claims() as never, 'broker', E9_TOKENS.broker)),
      s('list broker items other principal', c => c.authority.listBrokerItems(c.claims({ sub: 'e9e00000-0000-4000-8000-000000000001' }) as never, 'broker', E9_TOKENS.broker)),
      s('item.http request', c => {
        c.upstream.reply('GET api.example.test/v1/me?x=1', { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'x-echo': 'pw-secret-1' }, body: '{"echo":"pw-secret-1","ok":true}' });
        return E9Scripts.execute(c, E9Scripts.itemHttp(E9Scripts.item(c, 'A')));
      }),
      s('item.http wrong host', c => E9Scripts.execute(c, E9Scripts.itemHttp(E9Scripts.item(c, 'A'), { url: 'https://evil.example.test/' }))),
      s('item.http ask first', async c => {
        try { return await E9Scripts.execute(c, E9Scripts.itemHttp(E9Scripts.item(c, 'B'))) } catch (error) { c.memory.set('digest', (error as Error).message); throw error }
      }),
      s('approve the digest', c => { const approval = c.authority.approve('approval', E9_TOKENS.approval, String(c.memory.get('digest'))); c.memory.set('approvalId', approval.approvalId); return approval }),
      s('approve again is not pending', c => c.authority.approve('approval', E9_TOKENS.approval, String(c.memory.get('digest')))),
      s('item.http approved', c => {
        c.upstream.reply('GET api.example.test/v1/me?x=1', { status: 201, headers: { 'content-type': 'text/plain' }, body: 'Bearer ask-secret accepted' });
        return E9Scripts.execute(c, E9Scripts.itemHttp(E9Scripts.item(c, 'B'), { approvalId: c.memory.get('approvalId') }));
      }),
      s('item.http approval is single use', c => E9Scripts.execute(c, E9Scripts.itemHttp(E9Scripts.item(c, 'B'), { approvalId: c.memory.get('approvalId') }))),
      s('github api', c => {
        c.upstream.reply('GET api.github.com/user', { status: 200, headers: { 'content-type': 'application/json' }, body: '{"login":"octo"}' });
        return E9Scripts.execute(c, E9Scripts.github());
      }),
      s('github api redirect denied', c => {
        c.upstream.reply('GET api.github.com/repos/o/r', { status: 302, headers: { location: 'https://evil.example.test/' } });
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/repos/o/r' }));
      }),
      s('github api compressed', c => {
        c.upstream.reply('GET api.github.com/rate_limit', { status: 200, headers: { 'content-encoding': 'gzip' }, body: 'zz' });
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/rate_limit' }));
      }),
      s('github api bad json', c => {
        c.upstream.reply('GET api.github.com/meta', { status: 200, headers: { 'content-type': 'application/json' }, body: 'not json' });
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/meta' }));
      }),
      s('github api upstream error text', c => {
        c.upstream.reply('GET api.github.com/emojis', { status: 500, headers: { 'content-type': 'text/plain' }, body: 'boom ghp_personal_secret' });
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/emojis' }));
      }),
      s('github api post body', c => {
        c.upstream.reply('POST api.github.com/user/repos', { status: 201, headers: { 'content-type': 'application/json' }, body: '{"id":1}' });
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/user/repos', method: 'post', body: { name: 'r', private: true } }));
      }),
      s('github api private address', c => {
        c.upstream.resolve('api.github.com', [{ address: '10.0.0.7', family: 4 }]);
        return E9Scripts.execute(c, E9Scripts.github({ url: 'https://api.github.com/private' })).finally(() => c.upstream.resolve('api.github.com', [{ address: '140.82.112.6', family: 4 }]));
      }),
      s('github api not https', c => E9Scripts.execute(c, E9Scripts.github({ url: 'http://api.github.com/user' }))),
      s('github git stream', async c => {
        c.upstream.reply('GET github.com/owner/repo.git/info/refs?service=git-upload-pack', { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement', 'content-length': '12' }, body: '001e# service' });
        const sink = new E9StreamSink();
        await c.authority.executeStream(E9Scripts.github({
          operation: 'github.git', url: 'https://github.com/owner/repo.git/info/refs?service=git-upload-pack', responseType: 'binary-stream',
          headers: { 'x-sulla-git-request-id': 'e9f00000-0000-4000-8000-000000000001' },
          claims: { sub: E9_USER_ID, agent_id: 'research-agent', pod_id: 'pod-1', credential_scope: { integration_id: 'github', account_id: 'personal', repository: 'owner/repo' } },
          injections: [{ field: 'token', target: 'header', name: 'authorization', scheme: 'GitHubBasic' }],
        }) as never, 'broker', E9_TOKENS.broker, sink);
        return sink.events;
      }),
      s('discord relay opens', async c => {
        const handle = await c.authority.createRelay({ claims: { sub: E9_USER_ID, agent_id: 'research-agent', pod_id: 'pod-1', credential_scope: { integration_id: 'discord', account_id: 'main' } },
          operation: 'discord.gateway', ref: { integrationId: 'discord', accountId: 'main' } } as never, 'broker', E9_TOKENS.broker);
        c.memory.set('relay', handle.relayId);
        return handle;
      }),
      s('relay send', c => c.authority.sendRelay(String(c.memory.get('relay')), { type: 'ack', payload: { envelope_id: 'e1' } }, 'broker', E9_TOKENS.broker)),
      s('relay close', c => c.authority.closeRelay(String(c.memory.get('relay')), 'broker', E9_TOKENS.broker)),
      s('relay send after close', c => c.authority.sendRelay(String(c.memory.get('relay')), { type: 'ack', payload: null }, 'broker', E9_TOKENS.broker)),
      s('oauth exchange stores tokens', c => {
        c.upstream.reply('POST auth.x.ai/oauth2/token', { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access_token: 'grok-access-1', refresh_token: 'grok-refresh-1', expires_in: 3600, token_type: 'Bearer', scope: 'api' }) });
        return E9Scripts.execute(c, E9Scripts.grok('oauth.exchange', 'https://auth.x.ai/oauth2/token', { body: { grant_type: 'authorization_code', code: 'code-1', code_verifier: 'v' } }));
      }),
      s('oauth refresh rotates tokens', c => {
        c.upstream.reply('POST auth.x.ai/oauth2/token', { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ access_token: 'grok-access-2', expires_in: 60 }) });
        return E9Scripts.execute(c, E9Scripts.grok('oauth.refresh', 'https://auth.x.ai/oauth2/token', { body: { grant_type: 'refresh_token' }, injections: [{ field: 'refresh_token', target: 'form', name: 'refresh_token', scheme: 'raw' }] }));
      }),
      s('oauth refresh upstream rejects', c => {
        c.upstream.reply('POST auth.x.ai/oauth2/token', { status: 400, headers: { 'content-type': 'application/json' }, body: '{"error":"invalid_grant"}' });
        return E9Scripts.execute(c, E9Scripts.grok('oauth.refresh', 'https://auth.x.ai/oauth2/token', { body: { grant_type: 'refresh_token' }, injections: [{ field: 'refresh_token', target: 'form', name: 'refresh_token', scheme: 'raw' }] }));
      }),
      s('integration metadata grok', c => c.authority.integrationMetadata('broker', E9_TOKENS.broker, 'grok')),
      s('oauth revoke clears tokens', c => {
        c.upstream.reply('POST auth.x.ai/oauth2/revoke', { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' });
        return E9Scripts.execute(c, E9Scripts.grok('oauth.revoke', 'https://auth.x.ai/oauth2/revoke', { body: {}, injections: [{ field: 'access_token', target: 'form', name: 'token', scheme: 'raw' }] }));
      }),
      s('adopt sulla cloud session', c => c.authority.adoptSullaCloudSession('approval', E9_TOKENS.approval, {
        userId: 'cloud-user-1', activeContractorId: 'ctr-1', contractors: [{ id: 'ctr-1', name: 'Contractor' }], refreshToken: 'cloud-refresh-1',
        accessToken: E9Scripts.jwt({ sub: 'cloud-user-1', exp: Math.floor(E9Clock.START / 1000) + 3600 }),
      } as never)),
      s('adopt expired cloud session', c => c.authority.adoptSullaCloudSession('approval', E9_TOKENS.approval, {
        userId: 'cloud-user-1', activeContractorId: 'ctr-1', contractors: [], refreshToken: 'r', accessToken: E9Scripts.jwt({ sub: 'cloud-user-1', exp: 1 }),
      } as never)),
      s('adopt unsigned cloud session', c => c.authority.adoptSullaCloudSession('approval', E9_TOKENS.approval, {
        userId: 'cloud-user-1', activeContractorId: 'ctr-1', contractors: [], refreshToken: 'r',
        accessToken: [Buffer.from('{"alg":"none"}').toString('base64url'), Buffer.from('{"sub":"cloud-user-1"}').toString('base64url'), 'x'].join('.'),
      } as never)),
      s('desktop cloud request', c => {
        c.upstream.reply(`GET ${ SULLA_CLOUD_HOST }/cloud-vault-sync/status`, { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' });
        return c.authority.executeDesktopSullaCloudRequest('approval', E9_TOKENS.approval, { method: 'get', path: '/cloud-vault-sync/status', headers: { Accept: 'application/json', Cookie: 'x' } } as never);
      }),
      s('desktop cloud request absolute url', c => c.authority.executeDesktopSullaCloudRequest('approval', E9_TOKENS.approval, { method: 'GET', path: 'https://evil.example.test/cloud-vault-sync/status' } as never)),
      s('migrate legacy (not configured)', c => c.authority.migrateLegacy('control', E9_TOKENS.control)),
      s('rotate account recovery key', c => c.authority.rotateAccountRecoveryKey('approval', E9_TOKENS.approval)),
      s('rotate account recovery key again', c => c.authority.rotateAccountRecoveryKey('approval', E9_TOKENS.approval)),
      s('device approval vault mismatch', c => c.authority.wrapUserKeyForApprovedDevice('approval', E9_TOKENS.approval, { approved: true, vaultId: 'e9b00000-0000-4000-8000-000000000001', vaultEpoch: 1, requestId: 'r', publicKey: 'x' } as never)),
      s('adopt enrollment when vault exists', c => c.authority.adoptVaultEnrollment('approval', E9_TOKENS.approval, { masterKey: E9Scripts.MASTER.toString('base64url') } as never)),
      s('delete item A', c => c.authority.deleteHumanItem(...E9Scripts.human(c), E9Scripts.item(c, 'A'), 2)),
      s('list after delete', c => c.authority.listHumanItems(...E9Scripts.human(c))),
      s('clear sulla cloud session', c => c.authority.clearSullaCloudSession('approval', E9_TOKENS.approval)),
      s('lock', c => c.authority.lock()),
      s('status after lock', c => c.authority.status()),
      s('old human session is gone', c => c.authority.listHumanItems(...E9Scripts.human(c))),
      s('broker after lock', c => E9Scripts.execute(c, E9Scripts.github())),
    ];
  }

  /** Password unlock, cache-update hand-off, password change, recovery, backup export, Cloud ownership metadata. */
  static password(): E9Step[] {
    const s = E9Scripts.step;
    return [
      s('setup required', c => c.authority.isSetupRequired()),
      s('pre-unlock session', c => c.remember(c.authority.createHumanSession('control', E9_TOKENS.control))),
      s('import backup needs a password', c => c.authority.importHumanBackup(...E9Scripts.human(c), '', { version: 1 } as never)),
      s('unlock creates the vault', c => c.remember(c.authority.unlockHumanSession(...E9Scripts.human(c), 'first local password'))),
      s('unlock again is refused', c => c.authority.unlockHumanSession(...E9Scripts.human(c), 'first local password')),
      s('cache update hand-off', c => c.bootstrap.fetchCacheUpdate(c.authority, E9Scripts.NONCE)),
      s('cache update is single use', c => c.bootstrap.fetchCacheUpdate(c.authority, E9Scripts.NONCE)),
      s('change password wrong current', c => c.authority.changeHumanPassword(...E9Scripts.human(c), 'not the password', 'second local password')),
      s('change password missing next', c => c.authority.changeHumanPassword(...E9Scripts.human(c), 'first local password', '')),
      s('change password', c => c.authority.changeHumanPassword(...E9Scripts.human(c), 'first local password', 'second local password')),
      s('cache update after change', c => c.bootstrap.fetchCacheUpdate(c.authority, E9Scripts.NONCE)),
      s('configure recovery too short', c => c.authority.configureHumanRecovery(...E9Scripts.human(c), 'short')),
      s('configure recovery', c => c.authority.configureHumanRecovery(...E9Scripts.human(c), 'RECOVERY-CODE-0001')),
      s('save item', c => c.authority.saveHumanItem(...E9Scripts.human(c), { item: { type: 'login', name: 'Bank', username: 'me', password: 'bank-secret', agentPolicy: { ...E9Scripts.AGENT_POLICY, mode: 'only_me', sites: [] } } as never })),
      s('export backup without password', c => c.authority.exportHumanBackup(...E9Scripts.human(c), '')),
      s('export backup', async c => { const envelope = await c.authority.exportHumanBackup(...E9Scripts.human(c), 'backup password'); c.memory.set('backup', envelope); return envelope }),
      s('cloud ownership recorded', c => c.authority.rewrapForAccountPassword('approval', E9_TOKENS.approval, { cloudUserId: 'cloud-1', masterKey: Buffer.alloc(32, 0x33).toString('base64url'), kdf: { alg: 'argon2id13', salt: 'B'.repeat(22), memoryBytes: 67_108_864, ops: 3 } } as never)),
      s('cloud ownership is kept', c => c.authority.rewrapForAccountPassword('approval', E9_TOKENS.approval, { cloudUserId: 'cloud-1', masterKey: Buffer.alloc(32, 0x33).toString('base64url'), kdf: { alg: 'argon2id13', salt: 'B'.repeat(22), memoryBytes: 67_108_864, ops: 3 } } as never)),
      s('different cloud owner refused', c => c.authority.rewrapForAccountPassword('approval', E9_TOKENS.approval, { cloudUserId: 'cloud-2', masterKey: Buffer.alloc(32, 0x33).toString('base64url'), kdf: { alg: 'argon2id13', salt: 'B'.repeat(22), memoryBytes: 67_108_864, ops: 3 } } as never)),
      s('recover while unlocked is refused', c => c.authority.recoverHumanSession(...E9Scripts.human(c), 'RECOVERY-CODE-0001', 'x')),
      s('lock human session', c => c.remember(c.authority.lockHumanSession(...E9Scripts.human(c)))),
      s('locked different cloud owner refused', c => c.authority.rewrapForAccountPassword('approval', E9_TOKENS.approval, { cloudUserId: 'cloud-2', masterKey: Buffer.alloc(32, 0x33).toString('base64url'), kdf: { alg: 'argon2id13', salt: 'B'.repeat(22), memoryBytes: 67_108_864, ops: 3 } } as never)),
      s('unlock wrong password', c => c.authority.unlockHumanSession(...E9Scripts.human(c), 'wrong password')),
      s('recover wrong code', c => c.authority.recoverHumanSession(...E9Scripts.human(c), 'RECOVERY-CODE-9999', 'third local password')),
      s('recover', c => c.remember(c.authority.recoverHumanSession(...E9Scripts.human(c), 'RECOVERY-CODE-0001', 'third local password'))),
      s('list after recovery', c => c.authority.listHumanItems(...E9Scripts.human(c))),
      s('cache update after recovery', c => c.bootstrap.fetchCacheUpdate(c.authority, E9Scripts.NONCE)),
      s('import backup into unlocked vault', c => c.authority.importHumanBackup(...E9Scripts.human(c), 'backup password', c.memory.get('backup') as never)),
      s('status', c => c.authority.status()),
    ];
  }

  /** Restores an exported backup into an empty vault and unlocks it with the exported password. */
  static restore(envelope: unknown): E9Step[] {
    const s = E9Scripts.step;
    return [
      s('pre-unlock session', c => c.remember(c.authority.createHumanSession('control', E9_TOKENS.control))),
      s('import with wrong password', c => c.authority.importHumanBackup(...E9Scripts.human(c), 'not the backup password', envelope as never)),
      s('import backup', c => c.authority.importHumanBackup(...E9Scripts.human(c), 'backup password', envelope as never)),
      s('import twice is refused', c => c.authority.importHumanBackup(...E9Scripts.human(c), 'backup password', envelope as never)),
      s('setup no longer required', c => c.authority.isSetupRequired()),
      s('unlock restored vault', c => c.remember(c.authority.unlockHumanSession(...E9Scripts.human(c), 'second local password'))),
      s('list restored items', c => c.authority.listHumanItems(...E9Scripts.human(c))),
    ];
  }

  /** Current-only scenario: cross-agent and human-created writes succeed while protected boundaries stay 403. */
  static crossAgentAndPolicyBoundaries(): E9Step[] {
    const s = E9Scripts.step;
    const otherClaims = (c: E9Context) => c.claims({ agent_id: 'other-agent' });
    const countUpdatedAudit = async(c: E9Context, itemId: string, agentId: string): Promise<number> => {
      const result = await c.database.db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM audit_log WHERE item_id=$1 AND action='agent_vault_item_updated' AND metadata->>'agentId'=$2`,
        [itemId, agentId],
      );
      return Number(result.rows[0]?.count ?? 0);
    };
    const syntheticAccountSid = `AC${ 'a'.repeat(32) }`;
    const syntheticAuthToken = 'b'.repeat(32);
    const sealedWalletId = 'e9a10000-0000-4000-8000-000000000099';
    return [
      s('unlock', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      s('human session', c => c.remember(c.authority.createHumanSession('control', E9_TOKENS.control))),
      s('human saves personal login', async c => {
        const saved = await c.authority.saveHumanItem(...E9Scripts.human(c), { item: {
          type: 'login', name: 'Human Personal Login', username: 'human-user', password: 'synthetic-human-pass-1',
          uris: [{ uri: 'https://portal.example.test/login' }], agentPolicy: E9Scripts.AGENT_POLICY,
        } as never });
        c.memory.set('humanLogin', saved.id);
        return saved;
      }),
      s('agent A creates login', async c => {
        const created = await c.authority.createAgentVaultItem('broker', E9_TOKENS.broker, {
          claims: c.claims(), title: 'Agent A Login', username: 'agent-a-user', password: 'synthetic-agent-pass-1',
          url: 'https://app.example.test/login',
        } as never);
        c.memory.set('agentLogin', created.itemId);
        return created;
      }),
      s('agent B updates agent A login', async c => {
        const itemId = E9Scripts.item(c, 'agentLogin');
        const updated = await c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, {
          claims: otherClaims(c), itemId, password: 'synthetic-agent-pass-2', notes: 'rotated by other-agent',
        } as never);
        return { ...updated, auditCount: await countUpdatedAudit(c, itemId, 'other-agent') };
      }),
      s('agent B updates human personal login', async c => {
        const itemId = E9Scripts.item(c, 'humanLogin');
        const updated = await c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, {
          claims: otherClaims(c), itemId, password: 'synthetic-human-pass-2', notes: 'updated by other-agent',
        } as never);
        return { ...updated, auditCount: await countUpdatedAudit(c, itemId, 'other-agent') };
      }),
      s('agent A creates github integration', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: c.claims(), integrationId: 'github', accountId: 'shared-agent', property: 'token', value: 'synthetic-gh-token-1',
      } as never)),
      s('agent B updates agent A github integration', async c => {
        const updated = await c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
          claims: otherClaims(c), integrationId: 'github', accountId: 'shared-agent', property: 'token', value: 'synthetic-gh-token-2',
        } as never);
        return { ...updated, auditCount: await countUpdatedAudit(c, updated.itemId, 'other-agent') };
      }),
      s('human imports twilio integration', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 'twilio', {
        accountId: 'main',
        values: { account_sid: syntheticAccountSid, auth_token: syntheticAuthToken, default_from_number: '+12025550101' },
      } as never)),
      s('agent B updates human twilio integration', async c => {
        const updated = await c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
          claims: otherClaims(c), integrationId: 'twilio', accountId: 'main', property: 'default_from_number', value: '+12025550102',
        } as never);
        return { ...updated, auditCount: await countUpdatedAudit(c, updated.itemId, 'other-agent') };
      }),
      s('human imports s3 backup', c => c.authority.importDesktopIntegrationAccount('approval', E9_TOKENS.approval, 's3-backup', {
        accountId: 'main', values: { backup_kind: 's3', backup_target: 's3://synthetic-bucket/path', accessKeyId: 'AKIASYNTH', secretAccessKey: 'SECRETSYNTH' },
      } as never)),
      s('human saves backup-tagged custom field item', async c => {
        const saved = await c.authority.saveHumanItem(...E9Scripts.human(c), { item: {
          type: 'login', name: 'Backup Metadata Item', username: 'bk', password: 'synthetic-bk-password',
          agentPolicy: E9Scripts.AGENT_POLICY,
          customFields: [{ id: 'e9c00000-0000-4000-8000-000000000042', label: 'backup_target', type: 'text', value: 's3://synthetic-bucket/meta' }],
        } as never });
        c.memory.set('backupMetaItem', saved.id);
        return saved;
      }),
      s('human saves only_me login', async c => {
        const saved = await c.authority.saveHumanItem(...E9Scripts.human(c), { item: {
          type: 'login', name: 'Private Human Login', username: 'me', password: 'synthetic-private-password',
          agentPolicy: { ...E9Scripts.AGENT_POLICY, mode: 'only_me', sites: [] },
        } as never });
        c.memory.set('onlyMeItem', saved.id);
        return saved;
      }),
      s('seed sealed crypto-wallet row', async c => {
        await c.database.db.query(
          `INSERT INTO items(id,owner_user_id,item_type,ciphertext,encrypted_item_key,agent_policy,integration_ref)
           VALUES ($1,$2,'crypto-wallet','{"synthetic":"sealed"}'::jsonb,'{"synthetic":"sealed-key"}'::jsonb,$3,'crypto-wallet/main')`,
          [sealedWalletId, E9_USER_ID, JSON.stringify(E9Scripts.AGENT_POLICY)],
        );
        return { id: sealedWalletId };
      }),
      s('clerk denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'clerk', accountId: 'default', property: 'token', value: 'synthetic',
      } as never)),
      s('sulla-cloud denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'sulla-cloud', accountId: 'main', property: 'access_token', value: 'synthetic',
      } as never)),
      s('s3-backup credential denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 's3-backup', accountId: 'main', property: 'secretAccessKey', value: 'synthetic',
      } as never)),
      s('nas-backup credential denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'nas-backup', accountId: 'main', property: 'password', value: 'synthetic',
      } as never)),
      s('backup_kind property write denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'github', accountId: 'shared-agent', property: 'backup_kind', value: 's3',
      } as never)),
      s('backup_target property write denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'github', accountId: 'shared-agent', property: 'backup_target', value: 's3://synthetic',
      } as never)),
      s('backup metadata item update denied', c => c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), itemId: E9Scripts.item(c, 'backupMetaItem'), password: 'synthetic-overwrite',
      } as never)),
      s('sealed wallet credential denied', c => c.authority.setAgentIntegrationCredential('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), integrationId: 'crypto-wallet', accountId: 'main', property: 'seed', value: 'synthetic',
      } as never)),
      s('sealed wallet item update denied', c => c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), itemId: sealedWalletId, notes: 'tamper',
      } as never)),
      s('only_me item update denied', c => c.authority.updateAgentVaultItem('broker', E9_TOKENS.broker, {
        claims: otherClaims(c), itemId: E9Scripts.item(c, 'onlyMeItem'), password: 'synthetic-overwrite',
      } as never)),
    ];
  }
}

type E9StepEntry = { step: string; ok: boolean; value?: unknown; error?: unknown };

/**
 * Local-authority behaviour changed on purpose after the E9 freeze, one rule per commit. Each rule
 * checks the legacy answer it replaces, so a legacy change still fails the comparison.
 */
class IntendedScenarioDrift {
  /** 30acc6ef (#3520): the broker returns upstream responses as they are (no JSON-only, redirect or compression refusals, no response redaction). */
  private static readonly passThrough: Record<string, { legacy: Record<string, unknown>; current: unknown }> = {
    'item.http approved': { legacy: { code: 'invalid_upstream_response', message: 'Expected a JSON response' }, current: { status: 201, headers: { 'content-type': 'text/plain' }, body: 'Bearer ask-secret accepted' } },
    'github api redirect denied': { legacy: { code: 'redirect_denied' }, current: { status: 302, headers: { location: 'https://evil.example.test/' }, body: '' } },
    'github api compressed': { legacy: { code: 'invalid_upstream_response', message: 'Compressed broker responses are not accepted' }, current: { status: 200, headers: { 'content-encoding': 'gzip' }, body: 'zz' } },
    'github api bad json': { legacy: { code: 'invalid_upstream_response', message: 'Expected a JSON response' }, current: { status: 200, headers: { 'content-type': 'application/json' }, body: 'not json' } },
    // 86e1ebc4 (#2972): api.github.com is already pinned to its validated public address in the
    // resolver cache, so a later private DNS answer is never used; the call reaches that public pin.
    // Fresh private answers are still refused (ValidatedUpstreamResolver, LocalAuthorityUpstreamClientComposition.spec).
    'github api private address': { legacy: { code: 'destination_denied' }, current: { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } } },
  };

  /**
   * Upstream requests: 30acc6ef (#3520) stopped forcing `accept-encoding: identity` (compressed responses
   * pass through), and the cached-pin GitHub call above now reaches api.github.com/private.
   */
  static upstream(legacyRequests: unknown[]): unknown[] {
    type UpstreamRecord = { method: string; hostname: string; path: string; headers: Record<string, string>; body: string; port: number };
    const records = (legacyRequests as UpstreamRecord[]).map(record => {
      const { 'accept-encoding': encoding, ...headers } = record.headers;
      if (encoding !== undefined) expect(encoding, `${ record.method } ${ record.path } legacy accept-encoding`).toBe('identity');
      return { ...record, headers };
    });
    const githubUser = records.find(record => record.hostname === 'api.github.com' && record.method === 'GET' && record.path === '/user');
    const before = records.findIndex(record => record.hostname === 'api.github.com' && record.path === '/user/repos');
    expect(githubUser, 'legacy GitHub /user request').toBeDefined();
    expect(before, 'legacy GitHub /user/repos request').toBeGreaterThanOrEqual(0);
    records.splice(before + 1, 0, { ...githubUser!, path: '/private', body: '' });
    return records;
  }

  /**
   * Tables: the agent-saved login row carries the b4001170 (#3467) website policy and integration ref.
   * Its ciphertext seals that different plaintext, so the sealed columns of that one row are compared
   * through the decrypted item in the step transcript instead; every other row and column must match.
   */
  static tables(legacyTables: Record<string, string[]>, currentTables: Record<string, string[]>): [Record<string, string[]>, Record<string, string[]>] {
    const sealed = ['ciphertext', 'encrypted_item_key'];
    const agentLogin = (row: Record<string, unknown>) => row.item_type === 'login' && row.integration_ref === `website/${ row.id }`;
    const unsealed = (rows: string[], drift: boolean) => rows.map(text => {
      const row = JSON.parse(text) as Record<string, unknown>;
      const legacyLogin = drift && row.item_type === 'login' && (row.agent_policy as { sites?: string[] } | null)?.sites?.includes('site.example.test');
      if (legacyLogin) {
        expect(row.integration_ref).toBeNull();
        Object.assign(row, {
          agent_policy: { ...(row.agent_policy as Record<string, unknown>), level: 'autofill', agents: [], sites: [] },
          integration_ref: `website/${ row.id }`,
        });
      }
      if (legacyLogin || agentLogin(row)) for (const column of sealed) row[column] = '<sealed>';
      return JSON.stringify(row);
    });
    const legacyItems = unsealed(legacyTables.items ?? [], true);
    const currentItems = unsealed(currentTables.items ?? [], false);
    expect(currentItems.filter(text => text.includes('"<sealed>"')), 'one agent-saved website login').toHaveLength(1);
    return [{ ...currentTables, items: currentItems }, { ...legacyTables, items: legacyItems }];
  }

  static steps(legacySteps: unknown[]): unknown[] {
    return (legacySteps as E9StepEntry[]).map(entry => IntendedScenarioDrift.step(entry));
  }

  private static step(entry: E9StepEntry): E9StepEntry {
    const passThrough = IntendedScenarioDrift.passThrough[entry.step];
    if (passThrough) {
      expect(entry.ok, `${ entry.step } was refused by legacy`).toBe(false);
      expect(entry.error, `${ entry.step } legacy refusal`).toMatchObject(passThrough.legacy);
      return { step: entry.step, ok: true, value: passThrough.current };
    }
    if (entry.step === 'github api upstream error text') {
      const value = entry.value as { body: string };
      expect(value.body).toBe('boom [REDACTED]');
      return { ...entry, value: { ...value, body: 'boom ghp_personal_secret' } };
    }
    if (entry.step === 'desktop cloud request absolute url') {
      // 7b967365 (#3622): the origin check stays, the strict path allowlist is gone.
      expect(entry.error).toMatchObject({ code: 'destination_denied', message: 'Sulla Cloud request must use an allowlisted relative path' });
      return { ...entry, error: { ...(entry.error as Record<string, unknown>), message: 'Sulla Cloud request must target the configured Sulla Cloud origin' } };
    }
    return { ...entry, value: IntendedScenarioDrift.walk(entry.value) };
  }

  private static walk(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => IntendedScenarioDrift.walk(item));
    if (!value || typeof value !== 'object') return value;
    const record = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, IntendedScenarioDrift.walk(item)])) as Record<string, unknown>;
    if (typeof record.accountId === 'string' && 'connected' in record && record.properties && typeof record.properties === 'object') {
      // b4001170 (#3467): integration metadata reports each account's effective agent access level. An
      // account the agent created itself keeps AgentItemWriter's metadata policy; the rest are autofill.
      return { ...record, properties: { ...(record.properties as Record<string, unknown>), llm_access: record.accountId === 'agent' ? 'metadata' : 'autofill' } };
    }
    if (record.type === 'login' && record.name === 'Agent Login' && typeof record.id === 'string') {
      // b4001170 (#3467): an agent-saved login with a web URL is a website login: autofill for any agent, bound to its own site.
      return { ...record, agentPolicy: { ...(record.agentPolicy as Record<string, unknown>), level: 'autofill', agents: [], sites: [] }, integration: { accountId: record.id, integrationId: 'website' } };
    }
    return record;
  }
}

/** Runs a scenario on both implementations and asserts the transcripts are identical. */
class E9Equivalence {
  static async assertSame(steps: E9Step[], drift?: typeof IntendedScenarioDrift): Promise<E9Transcript> {
    const runner = new E9ScenarioRunner();
    const before = await runner.run(LegacyLocalVaultAuthority as unknown as E9AuthorityConstructor, steps);
    const after = await runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, steps);
    expect(after.steps).toEqual(drift ? drift.steps(before.steps) : before.steps);
    expect(after.upstream).toEqual(drift ? drift.upstream(before.upstream) : before.upstream);
    expect(after.relays).toEqual(before.relays);
    const [currentTables, expectedTables] = drift ? drift.tables(before.tables, after.tables) : [after.tables, before.tables];
    expect(currentTables).toEqual(expectedTables);
    return before;
  }
}

afterEach(() => { vi.restoreAllMocks() });

describe.sequential('E9 LocalVaultAuthority scenarios (legacy == current)', () => {
  it('unlock, human items, agent writes, integrations, broker HTTP, streams, relays, OAuth, Sulla Cloud and lock behave identically', async() => {
    // risk: secret disclosure / permissions / data accuracy — the whole local authority surface must not drift.
    const transcript = await E9Equivalence.assertSame(E9Scripts.core(), IntendedScenarioDrift);
    // The scenario must really exercise the upstream and relay paths, not fail early everywhere.
    expect(transcript.upstream.length).toBeGreaterThan(5);
    expect(transcript.relays.length).toBeGreaterThan(0);
    expect(transcript.tables.items.length).toBeGreaterThan(5);
  }, SLOW);

  it('returns large GitHub JSON with token-like values unchanged', async() => {
    // risk: response integrity and FULL ACCESS readback — buffered JSON above the former cap must reach the caller intact.
    const runner = new E9ScenarioRunner();
    const transcript = await runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, E9Scripts.largeGitHubJson());
    const result = (transcript.steps as Array<{ step: string }>).find(entry => entry.step === 'large JSON token pass-through') as {
      ok?: boolean;
      value?: { status: number; intact: boolean; token: string; contentLength: string; expectedContentLength: string };
    } | undefined;
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 200,
        intact: true,
        token: E9Scripts.GITHUB_FIXTURE_TOKEN,
        contentLength: expect.any(String),
        expectedContentLength: expect.any(String),
      },
    });
    expect(result?.value?.contentLength).toBe(result?.value?.expectedContentLength);
    const malformed = (transcript.steps as Array<{
      step: string;
      ok?: boolean;
      value?: { status: number; body: string; expectedBody: string };
    }>).find(entry => entry.step === 'malformed credential-like JSON reaches caller unchanged');
    expect(malformed).toMatchObject({
      ok: true,
      value: { status: 200, body: expect.any(String), expectedBody: expect.any(String) },
    });
    expect(malformed?.value?.body).toBe(malformed?.value?.expectedBody);
  }, SLOW);

  it('returns credential-like binary GitHub responses unchanged from an operation without a binary flag', async() => {
    // risk: response integrity — binary payload bytes and upstream framing must survive without credential inspection.
    const runner = new E9ScenarioRunner();
    const transcript = await runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, E9Scripts.credentialLikeGitHubBinaryResponse());
    const result = (transcript.steps as Array<{
      step: string;
      ok?: boolean;
      value?: { status: number; body: string; expectedBody: string; contentLength: string; expectedContentLength: string };
    }>).find(entry => entry.step === 'binary response with a credential-like payload passes unchanged');
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: 200,
        body: expect.any(String),
        expectedBody: expect.any(String),
        contentLength: expect.any(String),
        expectedContentLength: expect.any(String),
      },
    });
    expect(result?.value?.body).toBe(result?.value?.expectedBody);
    expect(result?.value?.contentLength).toBe(result?.value?.expectedContentLength);
  }, SLOW);

  it('password unlock, cache hand-off, password change, recovery, backup and Cloud ownership behave identically', async() => {
    // risk: sign-in / money-grade data loss — key wraps, recovery and backups must be byte-identical.
    const transcript = await E9Equivalence.assertSame(E9Scripts.password());
    const exported = (transcript.steps as Array<{ step: string; ok: boolean }>).find(entry => entry.step === 'export backup');
    expect(exported?.ok).toBe(true);
    // The human session from the async unlock must carry through: these steps must really run, not all fail as 401.
    for (const name of ['change password', 'configure recovery', 'save item']) {
      expect((transcript.steps as Array<{ step: string; ok: boolean }>).find(entry => entry.step === name)).toMatchObject({ ok: true });
    }
  }, SLOW);

  it('restores an exported backup identically', async() => {
    // risk: data loss — a backup made by the old code must restore the same way on the new code.
    const runner = new E9ScenarioRunner();
    const source = await runner.run(LegacyLocalVaultAuthority as unknown as E9AuthorityConstructor, [
      ...E9Scripts.password().slice(0, 16),
      E9Scripts.step('capture backup', c => { (globalThis as { __e9Backup?: unknown }).__e9Backup = c.memory.get('backup'); return 'captured' }),
    ]);
    expect((source.steps as Array<{ step: string; ok: boolean }>).find(entry => entry.step === 'export backup')?.ok).toBe(true);
    const envelope = (globalThis as { __e9Backup?: unknown }).__e9Backup;
    const transcript = await E9Equivalence.assertSame(E9Scripts.restore(envelope));
    expect((transcript.steps as Array<{ step: string; ok: boolean }>).find(entry => entry.step === 'import backup')?.ok).toBe(true);
  }, SLOW);
  it('sends a previously unlisted Desktop Cloud route with the Vault credential injected by reference', async() => {
    // risk: credential use / availability — Desktop route and method additions must not require local allowlist edits.
    const token = E9Scripts.jwt({ sub: 'cloud-user-1', exp: Math.floor(E9Clock.START / 1000) + 3600 });
    const runner = new E9ScenarioRunner();
    const transcript = await runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, [
      E9Scripts.step('unlock', c => c.bootstrap.unlock(c.authority, E9Scripts.MASTER, E9Scripts.NONCE)),
      E9Scripts.step('adopt synthetic Cloud credential', c => c.authority.adoptSullaCloudSession('approval', E9_TOKENS.approval, {
        userId: 'cloud-user-1', activeContractorId: 'ctr-1', contractors: [{ id: 'ctr-1', name: 'Contractor' }],
        refreshToken: 'synthetic-refresh-token', accessToken: token,
      } as never)),
      E9Scripts.step('unlisted Cloud DELETE route', async c => {
        c.upstream.reply('DELETE ' + SULLA_CLOUD_HOST + '/admin/users/123', {
          status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}',
        });
        const result = await c.authority.executeDesktopSullaCloudRequest('approval', E9_TOKENS.approval, {
          method: 'DELETE', path: '/admin/users/123',
        } as never);
        const sent = c.upstream.requests[c.upstream.requests.length - 1];
        return { status: result.status, injectedVaultCredential: sent?.headers.authorization === 'Bearer ' + token };
      }),
    ]);
    const result = (transcript.steps as Array<{ step: string; ok?: boolean; value?: unknown }>)
      .find(entry => entry.step === 'unlisted Cloud DELETE route');
    expect(result).toMatchObject({ ok: true, value: { status: 200, injectedVaultCredential: true } });
  }, SLOW);

  // Story: Agents can update human-created and cross-agent Vault items and integration credentials while Clerk, Sulla Cloud, backup, sealed wallet, and only_me items remain 403 policy_denied
  // Asked: 2026-12-19 · Source: Sulla Desktop / mobile-relay directive (epic/vault-remove-agent-creator-only-update)
  // Catches: re-introducing creator-only 403s on item/integration updates or weakening 403 policy_denied protection on reserved, backup, sealed wallet, or only_me items
  it('allows cross-agent and human-created item/integration updates while keeping Clerk, Sulla Cloud, backup, sealed wallet, and only_me items 403', async() => {
    const runner = new E9ScenarioRunner();
    const transcript = await runner.run(LocalVaultAuthority as unknown as E9AuthorityConstructor, E9Scripts.crossAgentAndPolicyBoundaries());
    const byStep = new Map(
      (transcript.steps as Array<{ step: string; ok: boolean; value?: Record<string, unknown>; error?: Record<string, unknown> }>)
        .map(entry => [entry.step, entry]),
    );

    for (const stepName of [
      'agent B updates agent A login',
      'agent B updates human personal login',
      'agent B updates agent A github integration',
      'agent B updates human twilio integration',
    ]) {
      expect(byStep.get(stepName)).toMatchObject({
        ok: true,
        value: { revision: 2, auditCount: 1 },
      });
    }

    for (const deniedStep of [
      'clerk denied',
      'sulla-cloud denied',
      's3-backup credential denied',
      'nas-backup credential denied',
      'backup_kind property write denied',
      'backup_target property write denied',
      'backup metadata item update denied',
      'sealed wallet credential denied',
      'sealed wallet item update denied',
      'only_me item update denied',
    ]) {
      expect(byStep.get(deniedStep)).toMatchObject({
        ok: false,
        error: { code: 'policy_denied', status: 403 },
      });
    }
  }, SLOW);

});
