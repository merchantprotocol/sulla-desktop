// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { CredentialReadCache } from '../src/localAuthority/CredentialReadCache.js';
import { LocalVaultAuthority } from '../src/localAuthority.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { CHATGPT_AUTH_CLAIM } from '../src/localAuthority/LocalAuthorityLimits.js';
import type { BrokerExecuteRequest } from '../src/contracts.js';
import type { Database } from '../src/db.js';
import type { BrokerStreamSink, ItemRow, UnlockedKeys } from '../src/localAuthority/LocalAuthorityTypes.js';
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';
import { ProfileGeneration } from '@sulla/vault-profiles';
import { VaultProfileSession } from '../src/profiles/VaultProfileSession.js';
import { VaultRepositories } from '../src/repositories/VaultRepositories.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ITEM_ID = '00000000-0000-4000-8000-000000000002';

class SyntheticItemDatabase extends EventEmitter {
  acquisitions = 0;
  deleted = false;
  private nextItemReadGate?: {
    snapshot: ItemRow & { item_type: string; integration_ref: string };
    started(): void;
    wait: Promise<void>;
  };
  row: ItemRow & { item_type: string; integration_ref: string } = {
    id: ITEM_ID,
    owner_user_id: USER_ID,
    collection_id: null,
    ciphertext: { marker: 'synthetic-original' } as never,
    encrypted_item_key: { marker: 'synthetic-key' } as never,
    agent_policy: {
      mode: 'agents',
      level: 'autofill',
      agents: ['synthetic-agent'],
      sites: ['api.anthropic.com'],
      expiresAt: null,
      askFirst: false,
      allowServerAgents: false,
    },
    revision: 1,
    item_type: 'login',
    integration_ref: 'anthropic/synthetic-account',
    org_id: null,
    role: null,
    can_use_by_agents: null,
    group_can_use_by_agents: false,
  };

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string | pg.QueryConfig, values: unknown[] = []): Promise<pg.QueryResult<T>> {
    return this.run<T>(sql, values);
  }

  async connect(): Promise<pg.PoolClient> {
    this.acquisitions++;
    return {
      query: async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string | pg.QueryConfig, values: unknown[] = []) => this.run<T>(sql, values),
      release: () => undefined,
    } as unknown as pg.PoolClient;
  }

  holdNextItemRead(): { started: Promise<void>; release(): void } {
    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    this.nextItemReadGate = { snapshot: { ...this.row }, started: signalStarted, wait };
    return { started, release };
  }

  async end(): Promise<void> {}

  readonly withPoolQuery = async <T>(
    operation: (client: pg.PoolClient) => Promise<T>, timing: { onPoolWait(elapsedMs: number): void; onQuery(elapsedMs: number): void },
  ): Promise<T> => {
    const acquiredAt = performance.now();
    const client = await this.connect();
    timing.onPoolWait(performance.now() - acquiredAt);
    const queryAt = performance.now();
    try { return await operation(client); }
    finally { timing.onQuery(performance.now() - queryAt); client.release(); }
  };

  private async run<T extends pg.QueryResultRow>(statement: string | pg.QueryConfig, values: unknown[]): Promise<pg.QueryResult<T>> {
    const sql = typeof statement === 'string' ? statement : statement.text;
    const parameters = typeof statement === 'string' ? values : statement.values ?? values;
    if (sql.includes('FROM items i LEFT JOIN collections')) {
      const gate = this.nextItemReadGate;
      this.nextItemReadGate = undefined;
      if (gate) {
        gate.started();
        await gate.wait;
        return { rows: this.deleted ? [] : [{ ...gate.snapshot }] as unknown as T[], rowCount: this.deleted ? 0 : 1 } as pg.QueryResult<T>;
      }
      return { rows: this.deleted ? [] : [{ ...this.row }] as unknown as T[], rowCount: this.deleted ? 0 : 1 } as pg.QueryResult<T>;
    }
    if (sql.startsWith('UPDATE items SET deleted_at=now()')) {
      this.deleted = true;
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    if (sql.includes('UPDATE items SET ciphertext=$1,encrypted_item_key=$2,agent_policy=$3')) {
      this.row = {
        ...this.row,
        ciphertext: parameters[0] as never,
        encrypted_item_key: parameters[1] as never,
        agent_policy: parameters[2] as never,
        revision: 2,
      };
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    if (sql.startsWith('UPDATE items SET ciphertext=')) {
      this.row = { ...this.row, ciphertext: parameters[0] as never, encrypted_item_key: parameters[1] as never, revision: 2 };
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    if (/\b(?:UPDATE\s+(?:ONLY\s+)?(?:[\w"]+\.)?items|MERGE\s+INTO\s+(?:[\w"]+\.)?items)\b/i.test(sql)) {
      this.row = { ...this.row, ciphertext: parameters[0] as never, revision: this.row.revision + 1 };
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<T>;
  }
}

interface SyntheticModelProvider {
  integrationId: string;
  url: string;
  injections: BrokerExecuteRequest['injections'];
  properties: Record<string, string>;
}

const SYNTHETIC_ANTHROPIC: SyntheticModelProvider = {
  integrationId: 'anthropic',
  url: 'https://api.anthropic.com/v1/messages',
  injections: [{ target: 'header', name: 'x-api-key', field: 'api_key', scheme: 'raw' }],
  properties: { api_key: 'synthetic-model-secret' },
};

class BrokerCredentialHarness {
  readonly database = new SyntheticItemDatabase();
  readonly authority: LocalVaultAuthority;
  readonly input: BrokerExecuteRequest;
  decryptions = 0;
  upstreamAttempts = 0;
  /** Runs before each upstream attempt's guard, so a test can change Vault state at that boundary. */
  onUpstreamAttempt?: (attempt: { index: number; beforeAttempt(): void; signal?: AbortSignal }) => void | Promise<void>;
  readonly forwardedBodies: string[] = [];
  readonly upstreamRequests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  private nextUpstreamGate?: { started(): void; wait: Promise<void> };

  constructor(cacheEnabled = true, private readonly provider: SyntheticModelProvider = SYNTHETIC_ANTHROPIC) {
    this.input = {
      operation: 'provider.cli',
      method: 'POST',
      claims: {
        sub: USER_ID,
        agent_id: 'synthetic-agent',
        pod_id: 'synthetic-pod',
        credential_scope: { integration_id: provider.integrationId, account_id: 'synthetic-account' },
      },
      ref: { integrationId: provider.integrationId, accountId: 'synthetic-account' },
      injections: provider.injections,
      url: provider.url,
    };
    this.database.row = {
      ...this.database.row,
      integration_ref: `${ provider.integrationId }/synthetic-account`,
      agent_policy: { ...this.database.row.agent_policy!, sites: [new URL(provider.url).hostname] },
    };
    const session = new VaultProfileSession({ profileId: 'synthetic-profile', generation: new ProfileGeneration(1) }, this.database as unknown as Database);
    const repositories = new VaultRepositories(session);
    this.authority = new LocalVaultAuthority(this.database as unknown as Database, {
      mode: 'desktop',
      port: 8787,
      databaseUrl: 'postgres://synthetic/vault',
      extensionOrigins: [],
      bootstrapServiceToken: 'synthetic-bootstrap-token-00000000000000',
      controlServiceToken: 'synthetic-control-token-000000000000000',
      approvalServiceToken: 'synthetic-approval-token-00000000000000',
      brokerServiceToken: 'synthetic-broker-token-0000000000000000',
      filesServiceToken: 'synthetic-files-token-00000000000000000',
      brokerServiceId: 'synthetic-broker',
      credentialReadCacheEnabled: cacheEnabled,
    }, undefined, repositories, undefined, undefined, undefined, host => ({
      validateTarget: async(raw: string) => Object.assign(new URL(raw), {
        pinnedAddress: '192.0.2.1', pinnedFamily: 4 as const, pinnedAddresses: [{ address: '192.0.2.1', family: 4 as const }],
      }),
      send: async(
        target: URL, method: string, headers: Record<string, string>, _body: unknown, _responseType: unknown,
        _generation: unknown, _maxRequestBytes: unknown, _timeline: unknown, signal?: AbortSignal, _allowRetry?: unknown,
        beforeAttempt?: () => void,
      ) => {
        // Like the real upstream client: the per-attempt guard runs before any request exists.
        await this.onUpstreamAttempt?.({ index: this.upstreamAttempts++, beforeAttempt: beforeAttempt ?? (() => undefined), signal });
        beforeAttempt?.();
        this.upstreamRequests.push({ url: target.toString(), method, headers: { ...headers } });
        const gate = this.nextUpstreamGate;
        this.nextUpstreamGate = undefined;
        if (gate) { gate.started(); await gate.wait; }
        return { status: 200, headers: {}, body: { ok: true } };
      },
      openUpstream: (
        target: URL,
        options: { method: string; headers: Record<string, string>; payloadStream?: Readable; beforeAttempt?: () => void },
        hooks: {
          onRequest(request: ClientRequest): void;
          onResponse(request: ClientRequest, response: IncomingMessage): void;
          onError(request: ClientRequest | undefined, error: Error): void;
        },
      ) => {
        void (async() => {
          try {
            await this.onUpstreamAttempt?.({ index: this.upstreamAttempts++, beforeAttempt: options.beforeAttempt ?? (() => undefined) });
            options.beforeAttempt?.();
          } catch (error) {
            hooks.onError(undefined, error as Error);
            return;
          }
          this.upstreamRequests.push({ url: target.toString(), method: options.method, headers: { ...options.headers } });
          if (options.payloadStream) {
            const chunks: Buffer[] = [];
            for await (const chunk of options.payloadStream) chunks.push(Buffer.from(chunk as Buffer));
            this.forwardedBodies.push(Buffer.concat(chunks).toString('utf8'));
          }
          const request = Object.assign(new EventEmitter(), { destroyed: false, destroy() { return request; } }) as unknown as ClientRequest;
          const response = Object.assign(Readable.from([Buffer.from('data: synthetic-ok\n\n')]), {
            statusCode: 200, headers: { 'content-type': 'text/event-stream' },
          }) as unknown as IncomingMessage;
          hooks.onRequest(request);
          hooks.onResponse(request, response);
        })();
      },
    } as never));
    this.installUnlockedKeys();
    this.authority.openItemText = async() => {
      this.decryptions++;
      return JSON.stringify({
        type: 'login', name: 'Synthetic model credential',
        integration: { integrationId: this.provider.integrationId, properties: { ...this.provider.properties } },
        agentPolicy: this.database.row.agent_policy,
      });
    };
  }

  holdNextUpstreamResponse(): { started: Promise<void>; release(): void } {
    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    this.nextUpstreamGate = { started: signalStarted, wait };
    return { started, release };
  }

  async read(host: string | null = null, timeline?: CallTimeline): Promise<ItemRow> {
    return this.authority.parts.brokerRequests.loadBrokerItem(this.input, host, false, timeline);
  }

  installUnlockedKeys(): void {
    const keys: UnlockedKeys = {
      userId: USER_ID,
      publicKey: 'synthetic-public-key',
      userKey: new Uint8Array([1, 2, 3]),
      privateKey: new Uint8Array([4, 5, 6]),
    };
    (this.authority as unknown as { keys: UnlockedKeys }).keys = keys;
  }

  async execute(signal?: AbortSignal): Promise<void> {
    await this.authority.execute(this.input, 'synthetic-broker', 'synthetic-broker-token-0000000000000000', undefined, signal);
  }

  async executeStream(requestBody?: IncomingMessage): Promise<string> {
    const output: Buffer[] = [];
    let ended = false;
    const sink: BrokerStreamSink = {
      start: () => undefined,
      write: chunk => { output.push(Buffer.from(chunk)); return true; },
      onceDrain: () => undefined,
      end: () => { ended = true; },
      destroy: () => undefined,
      onAbort: () => undefined,
    };
    await this.authority.executeStream(
      { ...this.input, responseType: 'stream' }, 'synthetic-broker', 'synthetic-broker-token-0000000000000000', sink, undefined, requestBody,
    );
    if (!ended) throw new Error('Synthetic broker stream did not end');
    return Buffer.concat(output).toString('utf8');
  }

  async waitForUpstreamOrFailure(request: Promise<void>, started: Promise<void>): Promise<void> {
    await Promise.race([
      started,
      request.then(
        () => Promise.reject(new Error('Synthetic broker request completed before upstream dispatch')),
        error => Promise.reject(error),
      ),
    ]);
  }
}

describe('broker credential read cache', () => {
  // Story: Agents can launch ten model sessions while the unlocked Vault serves the common
  // model credential from memory after the first database read and decrypt.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md and acceptance C1
  // Catches: the real broker request path consulting Postgres or decrypting again on warm launches
  it('serves ten sequential broker requests with one read and decrypt per cache lifetime', async() => {
    const harness = new BrokerCredentialHarness();
    const elapsedMs: number[] = [];
    let coldAcquisitions = 0;
    let coldDecryptions = 0;

    for (let launch = 0; launch < 10; launch++) {
      const startedAt = performance.now();
      await harness.execute();
      elapsedMs.push(performance.now() - startedAt);
      if (launch === 0) {
        coldAcquisitions = harness.database.acquisitions;
        coldDecryptions = harness.decryptions;
      }
    }

    const warmAcquisitions = harness.database.acquisitions - coldAcquisitions;
    const warmDecryptions = harness.decryptions - coldDecryptions;

    expect(harness.database.acquisitions).toBe(1);
    expect(harness.decryptions).toBe(1);
    expect(harness.upstreamRequests).toHaveLength(10);
    expect(harness.upstreamRequests.every(request => request.url === 'https://api.anthropic.com/v1/messages' && request.method === 'POST')).toBe(true);
    expect(harness.upstreamRequests.every(request => request.headers['x-api-key'] === 'synthetic-model-secret')).toBe(true);
    expect(elapsedMs).toHaveLength(10);
    expect(elapsedMs.every(Number.isFinite)).toBe(true);
    console.info('VAULT_CACHE_CI C1', {
      sequentialLaunches: elapsedMs.length,
      coldSqlAcquisitions: coldAcquisitions,
      warmSqlAcquisitions: warmAcquisitions,
      coldDecryptions,
      warmDecryptions,
      coldLatencyMs: Number(elapsedMs[0].toFixed(3)),
      warmTotalLatencyMs: Number(elapsedMs.slice(1).reduce((sum, elapsed) => sum + elapsed, 0).toFixed(3)),
      warmAverageLatencyMs: Number((elapsedMs.slice(1).reduce((sum, elapsed) => sum + elapsed, 0) / 9).toFixed(3)),
    });
  });

  // Story: Model credentials are sent only to their production-authoritative provider host,
  // even when an otherwise valid broker request names a legacy synthetic destination.
  // Asked: 2026-12-15 · Source: delegated broker verification brief (job agent-job-1797324327489-131)
  // Catches: a provider credential being injected into a host outside its Vault item policy
  it('denies the legacy synthetic provider URL before credential injection or upstream dispatch', async() => {
    const harness = new BrokerCredentialHarness();
    harness.input.url = 'https://synthetic.example/execute';

    await expect(harness.execute()).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(harness.upstreamRequests).toHaveLength(0);
  });

  // Story: Fifty parallel model launches share one cold Vault read/decrypt without exposing the
  // credential, while the cache-off rollback keeps the broker's permission outcome unchanged.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md break-it charter and acceptance C6-C8
  // Catches: a cold broker burst multiplying SQL/decrypt work or cache mode bypassing an access downgrade
  it('coalesces fifty cold broker requests and preserves disabled-cache permission parity', async() => {
    const burst = new BrokerCredentialHarness();
    await Promise.all(Array.from({ length: 50 }, () => burst.execute()));

    expect(burst.database.acquisitions).toBe(1);
    expect(burst.decryptions).toBe(1);
    expect(burst.upstreamRequests).toHaveLength(50);
    console.info('VAULT_CACHE_CI C7', {
      coldParallelLaunches: burst.upstreamRequests.length,
      sqlAcquisitions: burst.database.acquisitions,
      decryptions: burst.decryptions,
    });

    for (const enabled of [true, false]) {
      const harness = new BrokerCredentialHarness(enabled);
      harness.database.row.agent_policy = {
        ...harness.database.row.agent_policy,
        mode: 'only_me', level: 'metadata', agents: [],
      };
      await expect(harness.execute()).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
      expect(harness.upstreamRequests).toHaveLength(0);
    }
  });

  // Story: One model caller cancelling while a shared cold Vault read is in flight must not
  // cancel that load for another viable caller waiting on the same credential.
  // Asked: 2026-12-15 · Source: delegated Vault cache completion review, finding M4
  // Catches: the first caller's AbortSignal poisoning the coalesced load and failing every joiner
  it('lets a viable coalesced joiner finish when the first cold caller aborts', async() => {
    const harness = new BrokerCredentialHarness();
    const readGate = harness.database.holdNextItemRead();
    const firstController = new AbortController();

    const first = harness.execute(firstController.signal);
    await readGate.started;
    const joiner = harness.execute();
    await Promise.resolve();
    firstController.abort(new DOMException('Synthetic caller disconnected', 'AbortError'));
    readGate.release();

    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(joiner).resolves.toBeUndefined();
    expect(harness.database.acquisitions).toBe(1);
    expect(harness.decryptions).toBe(1);
    expect(harness.upstreamRequests).toHaveLength(1);
  });

  // Story: An unrelated credential-cache invalidation after an outbound request is already on
  // the wire must not truncate its response or duplicate its audit, while lock and profile
  // retirement still fence delivery from the same dispatch boundary. A credential that already
  // left the Vault is still recorded as used even when that fence then refuses delivery (S1).
  // Asked: 2026-12-15 · Source: delegated Vault cache completion review, findings M2 and S1
  // Catches: treating every cache generation change as an in-flight response cancellation,
  // removing the authority/profile fences, or a sent credential missing its use audit row
  it('finishes an already-dispatched response across unrelated cache invalidation but still fences authority retirement', async() => {
    const unrelated = new BrokerCredentialHarness();
    const unrelatedGate = unrelated.holdNextUpstreamResponse();
    const unrelatedAudit = vi.spyOn(unrelated.authority.parts.brokerAudit, 'audit');
    const unaffected = unrelated.execute();
    await unrelated.waitForUpstreamOrFailure(unaffected, unrelatedGate.started);
    unrelated.authority.credentialReadCache.invalidateAll();
    unrelatedGate.release();

    await expect(unaffected).resolves.toBeUndefined();
    expect(unrelated.upstreamRequests).toHaveLength(1);
    expect(unrelatedAudit).toHaveBeenCalledTimes(1);

    const locked = new BrokerCredentialHarness();
    const lockedGate = locked.holdNextUpstreamResponse();
    const lockedAudit = vi.spyOn(locked.authority.parts.brokerAudit, 'audit');
    const fenced = locked.execute();
    await locked.waitForUpstreamOrFailure(fenced, lockedGate.started);
    locked.authority.lockNow();
    lockedGate.release();

    await expect(fenced).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(locked.upstreamRequests).toHaveLength(1);
    expect(lockedAudit).toHaveBeenCalledTimes(1);
    expect(lockedAudit.mock.calls[0].slice(2)).toEqual([false, null]);

    const retiredProfile = new BrokerCredentialHarness();
    const profileGate = retiredProfile.holdNextUpstreamResponse();
    const profileAudit = vi.spyOn(retiredProfile.authority.parts.brokerAudit, 'audit');
    const profileFenced = retiredProfile.execute();
    await retiredProfile.waitForUpstreamOrFailure(profileFenced, profileGate.started);
    retiredProfile.authority.vaultRepositories.session.invalidate();
    profileGate.release();

    await expect(profileFenced).rejects.toThrow(/stale vault profile/i);
    expect(retiredProfile.upstreamRequests).toHaveLength(1);
    expect(profileAudit).toHaveBeenCalledTimes(1);
    expect(profileAudit.mock.calls[0].slice(2)).toEqual([false, null]);
  });

  // Story: Lock, relock, and account/profile switches clear every warm broker credential so a
  // later request cannot reuse bytes belonging to the prior unlocked lifetime or identity.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md safety rules and acceptance C5
  // Catches: the real broker path retaining a credential row or decrypted value across lifecycle boundaries
  it('starts a new broker cache lifetime after lock and clears it on profile switch', async() => {
    const locked = new BrokerCredentialHarness();
    await locked.execute();
    await locked.execute();
    expect(locked.database.acquisitions).toBe(1);
    expect(locked.decryptions).toBe(1);

    locked.authority.lockProfileSecrets('synthetic-profile');
    locked.installUnlockedKeys();
    await locked.execute();
    expect(locked.database.acquisitions).toBe(2);
    expect(locked.decryptions).toBe(2);

    const switched = new BrokerCredentialHarness();
    await switched.execute();
    expect(switched.authority.credentialReadCache.size).toBeGreaterThan(0);
    expect(() => switched.authority.assertProfileCurrent('replacement-profile', new ProfileGeneration(1)))
      .toThrow(/profile changed/i);
    expect(switched.authority.credentialReadCache.size).toBe(0);
  });

  // Story: Jonathon can disable memory caching as a rollback while model broker requests keep the
  // same credential injection and authorization behavior as the uncached path.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md safety rules and acceptance C8
  // Catches: the cache-off switch accidentally retaining model credentials or changing broker output
  it('uses the uncached broker path on every request when the rollback switch is off', async() => {
    const harness = new BrokerCredentialHarness(false);
    await harness.execute();
    await harness.execute();

    expect(harness.database.acquisitions).toBe(2);
    expect(harness.decryptions).toBe(2);
    expect(harness.authority.credentialReadCache.size).toBe(0);
    expect(harness.upstreamRequests).toHaveLength(2);
    expect(harness.upstreamRequests.map(request => request.headers['x-api-key'])).toEqual(['synthetic-model-secret', 'synthetic-model-secret']);
  });

  it('coalesces concurrent real repository reads and observes transactionally rotated credentials next call', async() => {
    // risk: credential integrity and availability — a burst must share one pool acquisition, and a rotation must not return a cached prior row.
    const harness = new BrokerCredentialHarness();
    const concurrent = await Promise.all(Array.from({ length: 40 }, () => harness.read()));
    expect(concurrent.every(item => item.ciphertext && item.id === ITEM_ID)).toBe(true);
    expect(harness.database.acquisitions).toBe(1);

    await harness.authority.runTransaction(client => harness.authority.itemRepository.updateIntegrationCiphertextIfRevision(
      [{ marker: 'synthetic-rotated' }, { marker: 'synthetic-key-2' }, ITEM_ID, '1'], client,
    ).then(() => undefined));

    const next = await harness.read();
    expect(next.ciphertext).toEqual({ marker: 'synthetic-rotated' });
    expect(harness.database.acquisitions).toBe(3);
  });

  it('discards an in-flight fill after invalidation and never serves a locked cache', async() => {
    // risk: credential custody — an older in-flight load cannot repopulate the cache, and lock must fail before any cached credential is consulted.
    const cache = new CredentialReadCache({ enabled: true, maxEntries: 4, ttlMs: 1000 });
    let finishOld!: (value: string) => void;
    let loads = 0;
    const oldLoad = cache.getOrLoad('synthetic-key', () => {
      loads++;
      return new Promise<string>(resolve => { finishOld = resolve; });
    });
    cache.invalidateAll();
    const fresh = await cache.getOrLoad('synthetic-key', async() => { loads++; return 'synthetic-new'; });
    finishOld('synthetic-old');
    await expect(oldLoad).resolves.toMatchObject({ value: 'synthetic-new' });
    expect(fresh.value).toBe('synthetic-new');
    expect(loads).toBe(2);

    const harness = new BrokerCredentialHarness();
    await harness.read();
    const acquisitionsBeforeLock = harness.database.acquisitions;
    harness.authority.lockNow();
    await expect(harness.read()).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(harness.database.acquisitions).toBe(acquisitionsBeforeLock);
    harness.installUnlockedKeys();
    await harness.read();
    expect(harness.database.acquisitions).toBe(acquisitionsBeforeLock + 1);
  });

  it('caps generation retries and returns an unstable value without caching it', async() => {
    // risk: availability and memory safety — repeated invalidation must not recurse forever or retain a result from a changing generation.
    const cache = new CredentialReadCache();
    let loads = 0;
    const unstable = await cache.getOrLoad('synthetic-unstable', async() => {
      loads++;
      if (loads <= 3) cache.invalidateAll();
      return { marker: `synthetic-${loads}` };
    });

    expect(loads).toBe(3);
    expect(unstable.value).toEqual({ marker: 'synthetic-3' });
    expect(cache.size).toBe(0);
    const stable = await cache.getOrLoad('synthetic-unstable', async() => ({ marker: 'synthetic-stable' }));
    expect(stable).toMatchObject({ value: { marker: 'synthetic-stable' }, cacheHit: false });
  });

  it('isolates cached rows from mutations by the miss caller and later hit callers', async() => {
    // risk: authorization — one request must not mutate the cached policy/row another request relies on.
    const cache = new CredentialReadCache();
    const original = { revision: 1, policy: { agents: ['synthetic-agent'] } };
    await cache.getOrLoad('synthetic-row', async() => original);
    original.policy.agents.push('synthetic-after-miss');

    const firstHit = await cache.getOrLoad('synthetic-row', async() => ({ revision: 0, policy: { agents: [] as string[] } }));
    firstHit.value.policy.agents.push('synthetic-after-hit');
    const secondHit = await cache.getOrLoad('synthetic-row', async() => ({ revision: 0, policy: { agents: [] } }));

    expect(secondHit.value).toEqual({ revision: 1, policy: { agents: ['synthetic-agent'] } });
    expect(secondHit.cacheHit).toBe(true);
  });

  it('sweeps expired entries when remembering a new row', async() => {
    // risk: memory safety — continuous cache fills must not keep expired rows resident until an unrelated read or size check.
    let now = 0;
    const cache = new CredentialReadCache({ ttlMs: 10, now: () => now });
    await cache.getOrLoad('synthetic-expired', async() => 'old');
    now = 11;
    await cache.getOrLoad('synthetic-live', async() => 'new');

    let expiredReloads = 0;
    await cache.getOrLoad('synthetic-expired', async() => { expiredReloads++; return 'reloaded'; });
    expect(expiredReloads).toBe(1);
    await expect(cache.getOrLoad('synthetic-live', async() => 'unexpected')).resolves.toMatchObject({
      value: 'new', cacheHit: true,
    });
  });

  it('invalidates after every transaction regardless of SQL wrapper or query shape', async() => {
    // risk: credential custody — comments, CTEs, alternate DML syntax, qualification, and pg QueryConfig must not leave a stale row cached.
    const harness = new BrokerCredentialHarness();
    const writes: Array<string | pg.QueryConfig> = [
      '/* leading comment */ UPDATE public.items SET ciphertext=$1 WHERE id=$2',
      'WITH changed AS (UPDATE items SET ciphertext=$1 WHERE id=$2 RETURNING id) SELECT id FROM changed',
      'MERGE INTO items AS target USING (VALUES ($1, $2)) AS source(ciphertext, id) ON target.id=source.id WHEN MATCHED THEN UPDATE SET ciphertext=source.ciphertext',
      '(UPDATE items SET ciphertext=$1 WHERE id=$2)',
      { text: 'UPDATE items SET ciphertext=$1 WHERE id=$2', values: [{ marker: 'synthetic-query-config' }, ITEM_ID] },
    ];

    for (const [index, statement] of writes.entries()) {
      await harness.read();
      const ciphertext = { marker: `synthetic-write-${index}` };
      await harness.authority.runTransaction(async client => {
        const query = typeof statement === 'string' ? statement : { ...statement, values: [ciphertext, ITEM_ID] };
        await client.query(query as never, [ciphertext, ITEM_ID]);
      });
      const acquisitionsBeforeRead = harness.database.acquisitions;
      const next = await harness.read();
      expect(next.ciphertext).toEqual(ciphertext);
      expect(harness.database.acquisitions).toBe(acquisitionsBeforeRead + 1);
    }
  });

  it('discards a cache fill that starts during an uncommitted QueryConfig write', async() => {
    // risk: credential integrity — a pre-commit snapshot cannot repopulate the cache across transaction commit.
    const harness = new BrokerCredentialHarness();
    const readGate = harness.database.holdNextItemRead();
    let signalTransactionReady!: () => void;
    let releaseCommit!: () => void;
    const transactionReady = new Promise<void>(resolve => { signalTransactionReady = resolve; });
    const commitGate = new Promise<void>(resolve => { releaseCommit = resolve; });
    let inFlightRead!: Promise<ItemRow>;

    const transaction = harness.authority.runTransaction(async client => {
      await client.query({
        text: '/* transaction write */ WITH changed AS (UPDATE public.items SET ciphertext=$1 WHERE id=$2 RETURNING id) SELECT id FROM changed',
        values: [{ marker: 'synthetic-committed' }, ITEM_ID],
      });
      inFlightRead = harness.read();
      await readGate.started;
      signalTransactionReady();
      await commitGate;
    });

    await transactionReady;
    releaseCommit();
    await transaction;
    readGate.release();

    await expect(inFlightRead).resolves.toMatchObject({ ciphertext: { marker: 'synthetic-committed' } });
    const next = await harness.read();
    expect(next.ciphertext).toEqual({ marker: 'synthetic-committed' });
    expect(harness.database.acquisitions).toBe(3);
  });

  it('invalidates a cached agent policy transactionally and records hit/miss on the existing timing line', async() => {
    // risk: authorization — a cached credential row must reflect a committed policy revocation on the next broker call.
    const harness = new BrokerCredentialHarness();
    const lines: string[] = [];
    const missTimeline = new CallTimeline('11111111-1111-4111-8111-111111111111', false, undefined, new VaultCallMetrics(), line => lines.push(line));
    await harness.read(null, missTimeline);
    missTimeline.finish(200);
    const miss = JSON.parse(lines.pop()!.replace('[VaultCallTiming] ', '')) as Record<string, unknown>;
    expect(miss.credentialCacheHit).toBe(0);
    expect(miss.credentialCacheMiss).toBe(1);
    expect(JSON.stringify(miss)).not.toContain('synthetic-original');

    const hitTimeline = new CallTimeline('22222222-2222-4222-8222-222222222222', false, undefined, new VaultCallMetrics(), line => lines.push(line));
    await harness.read(null, hitTimeline);
    hitTimeline.finish(200);
    const hit = JSON.parse(lines.pop()!.replace('[VaultCallTiming] ', '')) as Record<string, unknown>;
    expect(hit.credentialCacheHit).toBe(1);
    expect(hit.credentialCacheMiss).toBe(0);

    await harness.authority.runTransaction(client => harness.authority.itemRepository.updateIntegrationCiphertextAndPolicyIfRevision(
      [{ marker: 'synthetic-policy-update' }, { marker: 'synthetic-key-2' }, { mode: 'only_me', level: 'metadata', agents: [], sites: [] }, ITEM_ID, 1], client,
    ).then(() => undefined));
    await expect(harness.read('allowed.example')).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });

  it('does not return a cached credential after transactional revoke/delete', async() => {
    // risk: credential custody — a credential revoked in the vault is unavailable on the immediately following broker call.
    const harness = new BrokerCredentialHarness();
    await harness.read();
    await harness.authority.runTransaction(client => harness.authority.itemRepository.softDeleteOwnedIfRevision(
      [ITEM_ID, USER_ID, 1], client,
    ).then(() => undefined));
    await expect(harness.read()).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(harness.database.acquisitions).toBe(3);
  });

  it('does not retain results when the explicit disable switch is off and enforces bounded LRU expiry', async() => {
    // risk: rollback and memory safety — operators can bypass the cache, and process memory remains bounded by count and TTL.
    const harness = new BrokerCredentialHarness(false);
    await harness.read();
    await harness.read();
    expect(harness.database.acquisitions).toBe(2);

    let now = 0;
    const cache = new CredentialReadCache({ enabled: true, maxEntries: 2, ttlMs: 10, now: () => now });
    await cache.getOrLoad('a', async() => 'synthetic-a');
    await cache.getOrLoad('b', async() => 'synthetic-b');
    await cache.getOrLoad('a', async() => 'unexpected-a');
    await cache.getOrLoad('c', async() => 'synthetic-c');
    expect(cache.size).toBe(2);
    let reloads = 0;
    await cache.getOrLoad('b', async() => { reloads++; return 'synthetic-b2'; });
    expect(reloads).toBe(1);
    now = 11;
    await cache.getOrLoad('c', async() => { reloads++; return 'synthetic-c2'; });
    expect(reloads).toBe(2);
  });
  // Story: Jonathon can opt hot credential reads into one shared bounded load so request bursts do not multiply Vault reads
  // Asked: 2026-12-14 · Source: delegated Vault hot-cache foundation brief (job agent-job-1797313760416-45)
  // Catches: equivalent concurrent hot reads invoking the backing loader more than once or returning inconsistent rows
  it('shares one hot load across 50 equivalent concurrent callers', async() => {
    const cache = new CredentialReadCache();
    let release!: (value: { marker: string }) => void;
    const pending = new Promise<{ marker: string }>(resolve => { release = resolve; });
    let loads = 0;

    const callers = Array.from({ length: 50 }, () => cache.getOrLoadHot('synthetic-hot-burst', () => {
      loads++;
      return pending;
    }));
    await Promise.resolve();
    release({ marker: 'synthetic-shared' });

    const results = await Promise.all(callers);
    expect(loads).toBe(1);
    expect(results.every(result => result.status === 'loaded' && result.value.marker === 'synthetic-shared')).toBe(true);
    expect(results.filter(result => result.status === 'loaded' && result.cacheHit)).toHaveLength(49);
  });

  // Story: Jonathon can keep positive encrypted Vault rows hot until explicit invalidation so repeated AI access avoids the old short TTL
  // Asked: 2026-12-14 · Source: delegated Vault hot-cache foundation brief (job agent-job-1797313760416-45)
  // Catches: a positive hot row expiring on the legacy TTL and causing another backing read
  it('retains a positive hot row beyond the legacy TTL', async() => {
    let now = 0;
    const cache = new CredentialReadCache({ ttlMs: 5, now: () => now });
    let loads = 0;
    const loader = async() => ({ marker: `synthetic-${++loads}` });

    const initial = await cache.getOrLoadHot('synthetic-hot-row', loader);
    now = 60_000;
    const warm = await cache.getOrLoadHot('synthetic-hot-row', loader);

    expect(initial).toMatchObject({ status: 'loaded', value: { marker: 'synthetic-1' }, cacheHit: false });
    expect(warm).toMatchObject({ status: 'loaded', value: { marker: 'synthetic-1' }, cacheHit: true });
    expect(loads).toBe(1);
  });

  // Story: Jonathon can use the hot Vault cache without turning absent credentials or transient failures into persistent answers
  // Asked: 2026-12-14 · Source: delegated Vault hot-cache foundation brief (job agent-job-1797313760416-45)
  // Catches: a null result or rejected read being retained instead of allowing the next request to retry
  it('does not retain hot not-found results or loader rejections', async() => {
    const cache = new CredentialReadCache();
    let missingLoads = 0;
    await expect(cache.getOrLoadHot('synthetic-missing', async() => { missingLoads++; return null; }))
      .resolves.toMatchObject({ status: 'loaded', value: null, cacheHit: false });
    await expect(cache.getOrLoadHot('synthetic-missing', async() => { missingLoads++; return { marker: 'synthetic-found' }; }))
      .resolves.toMatchObject({ status: 'loaded', value: { marker: 'synthetic-found' }, cacheHit: false });
    expect(missingLoads).toBe(2);

    let rejectedLoads = 0;
    await expect(cache.getOrLoadHot('synthetic-rejection', async() => {
      rejectedLoads++;
      throw new Error('synthetic transient failure');
    })).rejects.toThrow('synthetic transient failure');
    await expect(cache.getOrLoadHot('synthetic-rejection', async() => {
      rejectedLoads++;
      return { marker: 'synthetic-recovered' };
    })).resolves.toMatchObject({ status: 'loaded', value: { marker: 'synthetic-recovered' }, cacheHit: false });
    expect(rejectedLoads).toBe(2);
  });

  // Story: Jonathon can clear hot Vault state during credential churn without a late load leaking a stale value
  // Asked: 2026-12-14 · Source: delegated Vault hot-cache foundation brief (job agent-job-1797313760416-45)
  // Catches: generation churn returning or retaining the final late value after the bounded retry budget is exhausted
  it('returns a value-free stale result when clear races every hot retry', async() => {
    const cache = new CredentialReadCache();
    const loads = Array.from({ length: 3 }, () => {
      let resolve!: (value: { marker: string }) => void;
      let started!: () => void;
      const startedPromise = new Promise<void>(done => { started = done; });
      const promise = new Promise<{ marker: string }>(done => { resolve = done; });
      return { promise, resolve, started, startedPromise };
    });
    let loadIndex = 0;
    const read = cache.getOrLoadHot('synthetic-churn', () => {
      const load = loads[loadIndex++];
      load.started();
      return load.promise;
    });

    for (const [index, load] of loads.entries()) {
      await load.startedPromise;
      cache.invalidateAll();
      load.resolve({ marker: `synthetic-late-${index}` });
    }

    await expect(read).resolves.toEqual({ status: 'stale', generation: 2 });
    expect(loadIndex).toBe(3);
    expect(cache.size).toBe(0);
  });

  // Story: Jonathon can disable the credential cache as a compatibility rollback without changing the hot-read API
  // Asked: 2026-12-14 · Source: delegated Vault hot-cache foundation brief (job agent-job-1797313760416-45)
  // Catches: the disabled path retaining a hot value or reporting a cache hit
  it('keeps getOrLoadHot uncached when the compatibility switch is off', async() => {
    const cache = new CredentialReadCache({ enabled: false });
    let loads = 0;
    const loader = async() => ({ marker: `synthetic-${++loads}` });

    await expect(cache.getOrLoadHot('synthetic-disabled', loader))
      .resolves.toMatchObject({ status: 'loaded', value: { marker: 'synthetic-1' }, cacheHit: false });
    await expect(cache.getOrLoadHot('synthetic-disabled', loader))
      .resolves.toMatchObject({ status: 'loaded', value: { marker: 'synthetic-2' }, cacheHit: false });
    expect(loads).toBe(2);
    expect(cache.size).toBe(0);
  });

});

const spyBroker = (harness: BrokerCredentialHarness) => ({
  prepares: vi.spyOn(harness.authority.parts.brokerRequests, 'prepareBrokerRequest'),
  useAudit: vi.spyOn(harness.authority.parts.brokerAudit, 'audit'),
  denialAudit: vi.spyOn(harness.authority.parts.brokerAudit, 'auditBrokerDenial'),
});

const syntheticRequestBody = (text: string) => Object.assign(Readable.from([Buffer.from(text)]), {
  headers: { 'content-length': String(Buffer.byteLength(text)) },
}) as unknown as IncomingMessage;

describe('broker pre-dispatch stale credential recovery', () => {
  // Story: Model launches keep working when an unrelated Vault write invalidates the credential cache
  // after a request was prepared but before anything was sent, without ever sending a stale credential.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C1, C3, C7
  // Catches: model calls failing with 409 stale_credential_cache under ordinary Vault write load
  it('re-prepares once when the prepared credential goes stale before dispatch and sends exactly once', async() => {
    const harness = new BrokerCredentialHarness();
    const brokerRequests = harness.authority.parts.brokerRequests;
    const prepare = brokerRequests.prepareBrokerRequest.bind(brokerRequests);
    const { prepares, useAudit, denialAudit } = spyBroker(harness);
    prepares.mockImplementationOnce(async(...args) => {
      const prepared = await prepare(...args);
      harness.authority.credentialReadCache.invalidateAll();
      return prepared;
    });

    await expect(harness.execute()).resolves.toBeUndefined();
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.upstreamRequests).toHaveLength(1);
    expect(harness.upstreamRequests[0].headers['x-api-key']).toBe('synthetic-model-secret');
    expect(useAudit).toHaveBeenCalledTimes(1);
    expect(denialAudit).not.toHaveBeenCalled();
  });

  // Story: Same as above, for an invalidation that lands while the upstream client waits to retry a failed connect.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3
  // Catches: a stale retry attempt failing the call instead of re-preparing once from fresh Vault state
  it('re-prepares once when the cache is invalidated during the connect-retry delay', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares, useAudit } = spyBroker(harness);
    harness.onUpstreamAttempt = ({ index, beforeAttempt }) => {
      if (index !== 0) return;
      beforeAttempt(); // first connect attempt passed the guard, then failed before TLS
      harness.authority.credentialReadCache.invalidateAll();
    };

    await expect(harness.execute()).resolves.toBeUndefined();
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.upstreamRequests).toHaveLength(1);
    expect(useAudit).toHaveBeenCalledTimes(1);
  });

  // Story: Stale credentials are never sent; a credential that keeps changing fails closed after one re-prepare.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3, C4
  // Catches: unbounded re-prepare loops, or a second stale failure being sent or left unaudited
  it('fails with 409 and a denial audit when the credential is stale again after the re-prepare', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares, useAudit, denialAudit } = spyBroker(harness);
    harness.onUpstreamAttempt = () => { harness.authority.credentialReadCache.invalidateAll(); };

    await expect(harness.execute()).rejects.toMatchObject({ code: 'stale_credential_cache', status: 409 });
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.upstreamRequests).toHaveLength(0);
    expect(useAudit).not.toHaveBeenCalled();
    expect(denialAudit).toHaveBeenCalledWith(expect.anything(), 'stale_credential_cache');
  });

  // Story: Lock and Vault profile switches fail closed; the stale recovery never re-prepares under new custody.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C5
  // Catches: a re-prepare after lock or profile switch sending a credential the caller no longer has custody of
  it('fails closed with no second prepare when the Vault locks or switches profile before the re-prepare', async() => {
    for (const [retire, failure] of [
      [(harness: BrokerCredentialHarness) => harness.authority.lockNow(), { code: 'vault_locked', status: 423 }],
      // A profile switch surfaces the existing stale-profile custody error, as the post-dispatch fence does.
      [(harness: BrokerCredentialHarness) => harness.authority.vaultRepositories.session.invalidate(), { message: 'Stale vault profile' }],
    ] as const) {
      const harness = new BrokerCredentialHarness();
      const { prepares } = spyBroker(harness);
      harness.onUpstreamAttempt = ({ beforeAttempt }) => {
        harness.authority.credentialReadCache.invalidateAll();
        try { beforeAttempt(); } finally { retire(harness); }
      };

      await expect(harness.execute()).rejects.toMatchObject(failure);
      expect(prepares).toHaveBeenCalledTimes(1);
      expect(harness.upstreamRequests).toHaveLength(0);
    }
  });

  // Story: Lowering a credential's AI Access takes effect on the very next agent read, even mid-call.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C6
  // Catches: the re-prepare reusing the pre-change policy and sending a credential the agent may no longer use
  it('re-evaluates AI Access on the re-prepare and denies with 403 when it was lowered', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares } = spyBroker(harness);
    harness.onUpstreamAttempt = ({ index }) => {
      if (index !== 0) return;
      harness.database.row = {
        ...harness.database.row,
        agent_policy: { mode: 'only_me', level: 'metadata', agents: [], sites: [] } as never,
        revision: 2,
      };
      harness.authority.credentialReadCache.invalidateAll();
    };

    await expect(harness.execute()).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.upstreamRequests).toHaveLength(0);
  });

  // Story: Locking the Vault during a cold model-credential fill stops every waiting launch; the bounded
  // managed reload never turns a lock into a successful read.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C5
  // Catches: the managed stale retry reloading under a locked Vault, or a pre-lock fill being cached
  it('fails every waiter of a cold fill with 423 when the Vault locks mid-fill and caches nothing', async() => {
    const harness = new BrokerCredentialHarness();
    const gate = harness.database.holdNextItemRead();
    const launches = [harness.execute(), harness.execute()];
    await gate.started;
    harness.authority.lockNow();
    gate.release();

    const settled = await Promise.allSettled(launches);
    expect(settled.map(outcome => outcome.status === 'rejected' && (outcome.reason as LocalVaultError).status)).toEqual([423, 423]);
    expect(harness.upstreamRequests).toHaveLength(0);
    const acquisitionsAfterLock = harness.database.acquisitions;
    harness.installUnlockedKeys();
    await harness.execute();
    expect(harness.database.acquisitions).toBe(acquisitionsAfterLock + 1);
    expect(harness.upstreamRequests).toHaveLength(1);
  });

  // Story: Launch telemetry reports a launch that waited on another launch's cold fill as joined, not as a warm hit.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C1 and C7 counters
  // Catches: joined cold-fill waiters inflating the warm-hit counter used to prove C1/C7
  it('records a joined cold-fill launch as joined on the call timing line', async() => {
    const harness = new BrokerCredentialHarness();
    const lines: string[] = [];
    const timeline = (id: string) => new CallTimeline(id, false, undefined, new VaultCallMetrics(), line => lines.push(line));
    const timelines = [timeline('33333333-3333-4333-8333-333333333333'), timeline('44444444-4444-4444-8444-444444444444')];
    const gate = harness.database.holdNextItemRead();
    const launches = timelines.map(entry => harness.authority.execute(
      harness.input, 'synthetic-broker', 'synthetic-broker-token-0000000000000000', entry,
    ));
    await gate.started;
    gate.release();
    await Promise.all(launches);
    for (const entry of timelines) entry.finish(200);

    const counters = lines.map(line => JSON.parse(line.replace('[VaultCallTiming] ', '')) as Record<string, number>)
      .map(line => [line.credentialCacheMiss, line.credentialCacheJoined, line.credentialCacheHit]);
    expect(counters).toEqual([[1, 0, 0], [0, 1, 0]]);
  });

  // Story: A credential that may already have left the Vault is never sent a second time.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3
  // Catches: re-preparing (and resending) after dispatch because some later error happens to be stale-coded
  it('does not re-prepare for a stale error raised after dispatch by anything but the pre-attempt guard', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares } = spyBroker(harness);
    harness.onUpstreamAttempt = ({ beforeAttempt }) => {
      beforeAttempt();
      harness.authority.credentialReadCache.invalidateAll();
      throw new LocalVaultError('stale_credential_cache', 409, 'Synthetic stale error after dispatch');
    };

    await expect(harness.execute()).rejects.toMatchObject({ code: 'stale_credential_cache', status: 409 });
    expect(prepares).toHaveBeenCalledTimes(1);
    expect(harness.upstreamAttempts).toBe(1);
  });

  // Story: A caller that hung up never triggers more Vault reads or upstream sends.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3
  // Catches: the stale recovery re-preparing for an aborted call
  it('does not re-prepare an aborted call', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares } = spyBroker(harness);
    const controller = new AbortController();
    harness.onUpstreamAttempt = () => {
      controller.abort(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
      harness.authority.credentialReadCache.invalidateAll();
    };

    await expect(harness.execute(controller.signal)).rejects.toBeDefined();
    expect(prepares).toHaveBeenCalledTimes(1);
    expect(harness.upstreamAttempts).toBe(1);
    expect(harness.upstreamRequests).toHaveLength(0);
  });

  // Story: Streamed model sessions recover from the same pre-dispatch invalidation and still finish.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C1, C3
  // Catches: streamed model calls failing with 409 under Vault write load, or the stream ending early
  it('re-prepares a stream once after a pre-dispatch stale and relays the full response', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares, useAudit } = spyBroker(harness);
    harness.onUpstreamAttempt = ({ index }) => { if (index === 0) harness.authority.credentialReadCache.invalidateAll(); };

    await expect(harness.executeStream()).resolves.toBe('data: synthetic-ok\n\n');
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.upstreamRequests).toHaveLength(1);
    expect(useAudit).toHaveBeenCalledTimes(1);
  });

  // Story: A streamed request body (a prompt or upload) reaches the provider exactly once across the recovery.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3
  // Catches: a re-prepare dropping, truncating, or duplicating the caller's request body
  it('forwards a streamed request body exactly once across the stream re-prepare', async() => {
    const harness = new BrokerCredentialHarness();
    const { prepares } = spyBroker(harness);
    harness.onUpstreamAttempt = ({ index }) => { if (index === 0) harness.authority.credentialReadCache.invalidateAll(); };

    await expect(harness.executeStream(syntheticRequestBody('{"synthetic":"prompt"}'))).resolves.toBe('data: synthetic-ok\n\n');
    expect(prepares).toHaveBeenCalledTimes(2);
    expect(harness.forwardedBodies).toEqual(['{"synthetic":"prompt"}']);
  });
});

const bearer = (field: string): BrokerExecuteRequest['injections'] => [{ target: 'header', name: 'authorization', field, scheme: 'Bearer' }];
const CHATGPT_ACCOUNT_HEADER = { target: 'header', name: 'chatgpt-account-id', field: 'chatgpt_account_id', scheme: 'raw' } as const;
const base64Json = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
// Synthetic ChatGPT token: carries the account claim, and no account id is stored beside it.
const SYNTHETIC_CODEX_TOKEN = `${ base64Json({ alg: 'none' }) }.${ base64Json({ [CHATGPT_AUTH_CLAIM]: { chatgpt_account_id: 'synthetic-chatgpt-account' } }) }.synthetic-signature`;

const provider = (
  integrationId: string, url: string, injections: BrokerExecuteRequest['injections'], properties: Record<string, string>,
): SyntheticModelProvider => ({ integrationId, url, injections, properties });

const AZURE_KEY: BrokerExecuteRequest['injections'] = [{ target: 'header', name: 'api-key', field: 'api_key', scheme: 'raw' }];
const AZURE_URL = 'https://synthetic.openai.azure.com/openai/deployments/synthetic/chat/completions?api-version=2024-10-21';

const timingLine = (line: string) => JSON.parse(line.replace('[VaultCallTiming] ', '')) as Record<string, number | null>;

async function launchTen(harness: BrokerCredentialHarness): Promise<Array<Record<string, number | null>>> {
  const lines: string[] = [];
  for (let launch = 0; launch < 10; launch++) {
    const timeline = new CallTimeline(`00000000-0000-4000-8000-${ String(launch).padStart(12, '0') }`, false, undefined, new VaultCallMetrics(), line => lines.push(line));
    await harness.authority.execute(harness.input, 'synthetic-broker', 'synthetic-broker-token-0000000000000000', timeline);
    timeline.finish(200);
  }
  return lines.map(timingLine);
}

const cacheCounters = (lines: Array<Record<string, number | null>>) => ({
  lookups: lines.filter(line => line.credentialLookupQueryMs !== null).length,
  hits: lines.reduce((sum, line) => sum + (line.credentialCacheHit ?? 0), 0),
  misses: lines.reduce((sum, line) => sum + (line.credentialCacheMiss ?? 0), 0),
});

describe('managed model credential cache for every model provider', () => {
  // Story: Every model provider an agent launches (Claude Code, Codex, Grok, OpenAI and API-key providers) reads
  // its session secret from the Vault database once per cache lifetime, not on every launch.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md, acceptance C1 ("Claude, Codex or another provider")
  // Catches: a provider silently left on the per-call read/decrypt path, or the cache injecting wrong headers
  it.each([
    ['claude-code OAuth', provider('claude-code', 'https://api.anthropic.com/v1/messages?beta=true', bearer('oauth_token'), { oauth_token: 'synthetic-claude-oauth' }),
      { authorization: 'Bearer synthetic-claude-oauth' }],
    ['codex ChatGPT', provider('codex', 'https://chatgpt.com/backend-api/codex/responses', [...bearer('access_token'), CHATGPT_ACCOUNT_HEADER], { access_token: SYNTHETIC_CODEX_TOKEN }),
      { authorization: `Bearer ${ SYNTHETIC_CODEX_TOKEN }`, 'chatgpt-account-id': 'synthetic-chatgpt-account' }],
    ['grok API key', provider('grok', 'https://api.x.ai/v1/chat/completions', bearer('api_key'), { api_key: 'synthetic-grok-key' }),
      { authorization: 'Bearer synthetic-grok-key' }],
    ['grok OAuth', provider('grok', 'https://cli-chat-proxy.grok.com/v1/responses', bearer('access_token'), { access_token: 'synthetic-grok-oauth' }),
      { authorization: 'Bearer synthetic-grok-oauth' }],
    ['openai API key', provider('openai', 'https://api.openai.com/v1/responses', bearer('api_key'), { api_key: 'synthetic-openai-key' }),
      { authorization: 'Bearer synthetic-openai-key' }],
    ['deepseek API key (OpenAI-compatible)', provider('deepseek', 'https://api.deepseek.com/chat/completions', bearer('api_key'), { api_key: 'synthetic-deepseek-key' }),
      { authorization: 'Bearer synthetic-deepseek-key' }],
    ['azure-openai bound to its stored resource_url', provider('azure-openai', AZURE_URL, AZURE_KEY, { api_key: 'synthetic-azure-key', resource_url: 'https://synthetic.openai.azure.com' }),
      { 'api-key': 'synthetic-azure-key' }],
  ])('%s: ten launches read and decrypt once and inject the right headers', async(_label, model, headers) => {
    const harness = new BrokerCredentialHarness(true, model);
    const counters = cacheCounters(await launchTen(harness));

    expect(counters).toEqual({ lookups: 1, hits: 9, misses: 1 });
    expect(harness.decryptions).toBe(1);
    expect(harness.upstreamRequests).toHaveLength(10);
    for (const request of harness.upstreamRequests) expect(request.headers).toMatchObject(headers);
  });

  // Story: A refreshed OAuth session is used on the very next launch after the refresh is saved.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md, acceptance C3
  // Catches: launches after a token refresh still sending the pre-refresh token from memory
  it('re-reads exactly once after an OAuth refresh is saved and sends the refreshed token', async() => {
    const model = provider('claude-code', 'https://api.anthropic.com/v1/messages?beta=true', bearer('oauth_token'), { oauth_token: 'synthetic-claude-oauth' });
    const harness = new BrokerCredentialHarness(true, model);
    for (let launch = 0; launch < 5; launch++) await harness.execute();
    await harness.authority.runTransaction(async client => {
      model.properties.oauth_token = 'synthetic-claude-oauth-refreshed';
      await client.query('UPDATE items SET ciphertext=$1 WHERE id=$2', [{ marker: 'synthetic-refreshed' }, ITEM_ID]);
    });
    const acquisitionsAfterRefresh = harness.database.acquisitions; // the refresh transaction holds its own client
    for (let launch = 0; launch < 5; launch++) await harness.execute();

    expect(harness.decryptions).toBe(2);
    expect(harness.database.acquisitions).toBe(acquisitionsAfterRefresh + 1);
    expect(harness.upstreamRequests.map(request => request.headers.authorization)).toEqual([
      ...Array(5).fill('Bearer synthetic-claude-oauth'),
      ...Array(5).fill('Bearer synthetic-claude-oauth-refreshed'),
    ]);
  });

  // Story: The cache only ever serves a credential to the exact provider destination and auth shape it was
  // stored for; anything else keeps today's uncached behaviour.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md safety rules; acceptance C8 (cache-off parity)
  // Catches: a cached credential reused for a different host, port, account, auth shape or header layout
  it.each([
    ['openai key sent to the Anthropic host', () => new BrokerCredentialHarness(true,
      provider('openai', 'https://api.anthropic.com/v1/messages', bearer('api_key'), { api_key: 'synthetic-openai-key' }))],
    ['grok API-key profile sent to the grok OAuth host', () => new BrokerCredentialHarness(true,
      provider('grok', 'https://cli-chat-proxy.grok.com/v1/responses', bearer('api_key'), { api_key: 'synthetic-grok-key' }))],
    ['credential scope and ref naming different accounts', () => {
      const harness = new BrokerCredentialHarness(true, provider('openai', 'https://api.openai.com/v1/responses', bearer('api_key'), { api_key: 'synthetic-openai-key' }));
      harness.input.ref.accountId = 'synthetic-other-account';
      return harness;
    }],
    ['ref carrying an extra key', () => {
      const harness = new BrokerCredentialHarness(true, provider('openai', 'https://api.openai.com/v1/responses', bearer('api_key'), { api_key: 'synthetic-openai-key' }));
      Object.assign(harness.input.ref, { itemId: ITEM_ID });
      return harness;
    }],
    ['an extra injection', () => new BrokerCredentialHarness(true, provider('openai', 'https://api.openai.com/v1/responses',
      [...bearer('api_key'), { target: 'header', name: 'x-synthetic-extra', field: 'api_key', scheme: 'raw' }], { api_key: 'synthetic-openai-key' }))],
    ['codex injections in reversed order', () => new BrokerCredentialHarness(true, provider('codex', 'https://chatgpt.com/backend-api/codex/responses',
      [CHATGPT_ACCOUNT_HEADER, ...bearer('access_token')], { access_token: SYNTHETIC_CODEX_TOKEN }))],
    ['a non-default port', () => new BrokerCredentialHarness(true,
      provider('openai', 'https://api.openai.com:8443/v1/responses', bearer('api_key'), { api_key: 'synthetic-openai-key' }))],
  ])('stays on the uncached path for %s', async(_label, build) => {
    const harness = build();
    const managedReads = vi.spyOn(harness.authority.credentialReadCache, 'getOrLoadManaged');
    await Promise.allSettled([harness.execute(), harness.execute()]);
    expect(managedReads).not.toHaveBeenCalled();
  });

  // Story: An Azure OpenAI key is only ever cached for the resource it is configured for.
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md safety rules; acceptance C1, C8
  // Catches: an Azure key cached and reused for a resource URL other than the account's stored one
  it('keeps azure-openai uncached when the request origin is not the stored resource_url', async() => {
    const mismatched = provider('azure-openai', AZURE_URL, AZURE_KEY,
      { api_key: 'synthetic-azure-key', resource_url: 'https://other-synthetic.openai.azure.com' });
    const launchThree = async(harness: BrokerCredentialHarness) => {
      const decryptsPerLaunch: number[] = [];
      const outcomes: string[] = [];
      for (let launch = 0; launch < 3; launch++) {
        const before = harness.decryptions;
        outcomes.push(await harness.execute().then(() => 'sent', error => String((error as LocalVaultError).code)));
        decryptsPerLaunch.push(harness.decryptions - before);
      }
      return { outcomes, decryptsPerLaunch };
    };

    const cached = await launchThree(new BrokerCredentialHarness(true, mismatched));
    const cacheOff = await launchThree(new BrokerCredentialHarness(false, mismatched));
    // Every launch decrypts again (nothing served from memory) and the result matches the cache-off path.
    expect(cached.decryptsPerLaunch.every(count => count >= 1)).toBe(true);
    expect(cached.outcomes).toEqual(cacheOff.outcomes);
  });
});
