// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment node

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConversationMessageRecord } from '@pkg/agent/database/models/ConversationMessagesModel';
import Logging from '@pkg/utils/logging';

type CloudRequestOptions = {
  headers?:      Record<string, string>;
  body?:         BodyInit | null;
  responseType?: 'json' | 'text';
};

const mocks = vi.hoisted(() => ({
  userDataDir: '',
  cloudRequest: vi.fn(async (
    _method: string,
    _path: string,
    _options?: CloudRequestOptions,
  ): Promise<Response> => new Response(JSON.stringify({ data: { conversations: [] } }), {
    status:  200,
    headers: { 'Content-Type': 'application/json' },
  })),
  getCloudPreferences: vi.fn(async () => ({
    enabled:       true,
    conversations: true,
    remoteAccess:  false,
  })),
  getDesktopDeviceId: vi.fn(async () => 'desktop-device-1'),
  historyGetRecent:   vi.fn(async () => [] as Array<{ id: string; title?: string }>),
  messagesList:       vi.fn(async (_convId?: string) => [] as ConversationMessageRecord[]),
  messagesAppend:     vi.fn(async () => {}),
  messagesAppendMany: vi.fn(async () => {}),
  queryOne:           vi.fn(async () => null),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => mocks.userDataDir),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString:         vi.fn((plaintext: string) => Buffer.from(plaintext, 'utf8')),
    decryptString:         vi.fn((encrypted: Buffer) => encrypted.toString('utf8')),
  },
}));

vi.mock('@pkg/utils/logging', () => {
  const channel = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { default: new Proxy({}, { get: () => channel }) };
});

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:           vi.fn(async () => []),
    queryOne:        mocks.queryOne,
    queryAll:        vi.fn(async () => []),
    queryWithResult: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  },
}));

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    getRecent: mocks.historyGetRecent,
  },
}));

vi.mock('@pkg/agent/database/models/ConversationMessagesModel', () => ({
  ConversationMessagesModel: {
    list:       mocks.messagesList,
    append:     mocks.messagesAppend,
    appendMany: mocks.messagesAppendMany,
  },
}));

vi.mock('../../../../main/cloud/cloudFetch', () => ({
  cloudRequest: mocks.cloudRequest,
}));

vi.mock('../../../../main/cloud/cloudSettings', () => ({
  getCloudPreferences: mocks.getCloudPreferences,
}));

vi.mock('../../../../main/deviceIdentity', () => ({
  getDesktopDeviceId: mocks.getDesktopDeviceId,
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMessage(overrides: Partial<ConversationMessageRecord> = {}): ConversationMessageRecord {
  return {
    id:              'msg-1',
    conversation_id: 'conv-1',
    seq:             '2',
    role:            'user',
    content:         'Hello from Desktop',
    tool_calls:      null,
    tool_call_id:    null,
    tool_name:       null,
    tool_result:     null,
    parts:           null,
    model:           null,
    status:          'complete',
    routed_to:       null,
    source:          'desktop',
    contractor_id:   null,
    meta:            {},
    created_at:      '2026-12-18T12:00:00.000Z',
    updated_at:      '2026-12-18T12:00:00.000Z',
    deleted_at:      null,
    kind:            'user',
    tags:            [],
    ...overrides,
  };
}

describe('ConversationSyncServiceImpl polling & pending cloud-results guard (Story C1)', () => {
  let ConversationSyncServiceImpl: typeof import('../../../../main/cloud/conversationSync/service').ConversationSyncServiceImpl;
  let testPublicJwk: JsonWebKey;
  let service: InstanceType<typeof import('../../../../main/cloud/conversationSync/service').ConversationSyncServiceImpl> | null = null;
  let tempDir = '';

  beforeAll(async () => {
    const mod = await import('../../../../main/cloud/conversationSync/service');
    ConversationSyncServiceImpl = mod.ConversationSyncServiceImpl;
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    testPublicJwk = pair.publicKey.export({ format: 'jwk' }) as JsonWebKey;
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-conv-sync-test-'));
    mocks.userDataDir = tempDir;
    vi.clearAllMocks();
    mocks.getCloudPreferences.mockResolvedValue({
      enabled:       true,
      conversations: true,
      remoteAccess:  false,
    });
    mocks.historyGetRecent.mockResolvedValue([]);
    mocks.messagesList.mockResolvedValue([]);
    mocks.cloudRequest.mockImplementation(async () => jsonResponse({ data: { conversations: [] } }));
    service = new ConversationSyncServiceImpl();
  });

  afterEach(() => {
    service?.stop();
    service = null;
    vi.useRealTimers();
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  // risk: excessive cloud API traffic — periodic sync must run every 120s instead of the old 30s interval
  it('polls every 120_000 ms (not 30_000 ms) and stops cleanly on stop()', async () => {
    vi.useFakeTimers();

    service!.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(1);
    expect(mocks.cloudRequest).toHaveBeenNthCalledWith(1, 'GET', '/cloud-chat-links?includeCounts=0');

    // Old 30s interval must NOT trigger a sync
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(1);

    // Still 1 sync at 119_999 ms
    await vi.advanceTimersByTimeAsync(89_999);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(1);

    // 2nd sync fires at exactly 120_000 ms
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(2);
    expect(mocks.cloudRequest).toHaveBeenNthCalledWith(2, 'GET', '/cloud-chat-links?includeCounts=0');

    service!.stop();
    await vi.advanceTimersByTimeAsync(240_000);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(2);
  });

  // risk: cloud API cost & UI contract — background sync and bulk delete pass includeCounts=0, while on-demand getLink keeps plain /cloud-chat-links
  it('uses ?includeCounts=0 in runSync() and deleteAllCloudCopies() while getLink() stays on /cloud-chat-links', async () => {
    const linkRow = {
      id:                        'link-1',
      remote_conversation_id:    'conv-1',
      privacy_mode:              'encrypted_bodies',
      upload_cursor:             0,
      has_pending_cloud_results: 0,
    };

    mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
      if (method === 'GET' && (reqPath === '/cloud-chat-links' || reqPath === '/cloud-chat-links?includeCounts=0')) {
        return jsonResponse({ data: { conversations: [linkRow] } });
      }
      if (method === 'DELETE' && reqPath === '/cloud-chat-links/link-1?deleteCloudCopy=true') {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ data: {} });
    });

    await service!.syncNow();
    expect(mocks.cloudRequest).toHaveBeenCalledWith('GET', '/cloud-chat-links?includeCounts=0');

    mocks.cloudRequest.mockClear();
    const found = await service!.getLink('conv-1');
    expect(found).toEqual(linkRow);
    expect(mocks.cloudRequest).toHaveBeenCalledTimes(1);
    expect(mocks.cloudRequest).toHaveBeenCalledWith('GET', '/cloud-chat-links');

    mocks.cloudRequest.mockClear();
    await service!.deleteAllCloudCopies();
    expect(mocks.cloudRequest).toHaveBeenNthCalledWith(1, 'GET', '/cloud-chat-links?includeCounts=0');
    expect(mocks.cloudRequest).toHaveBeenNthCalledWith(2, 'DELETE', '/cloud-chat-links/link-1?deleteCloudCopy=true');
  });

  // risk: cloud API cost & message delivery — explicit 0/false skips GET cloud-results while still uploading pending local deltas
  it.each([0, false])(
    'skips GET /cloud-results when has_pending_cloud_results is %s while still uploading local deltas',
    async (pendingFlag) => {
      // Seed conversation encryption key through the public API so pullCloudResults would otherwise execute
      service!.wrapKey('conv-1', testPublicJwk);

      mocks.messagesList.mockResolvedValue([makeMessage({ id: 'msg-local-1', seq: '2', content: 'Local reply' })]);
      mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
        if (method === 'GET' && reqPath === '/cloud-chat-links?includeCounts=0') {
          return jsonResponse({
            data: {
              conversations: [
                {
                  id:                        'link-1',
                  remote_conversation_id:    'conv-1',
                  privacy_mode:              'encrypted_bodies',
                  upload_cursor:             1,
                  has_pending_cloud_results: pendingFlag,
                },
              ],
            },
          });
        }
        if (method === 'POST' && reqPath === '/cloud-chat-links/link-1/deltas') {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ data: { results: [] } });
      });

      await service!.syncNow();

      const cloudResultsCalls = mocks.cloudRequest.mock.calls.filter(
        ([method, reqPath]) => method === 'GET' && reqPath === '/cloud-chat-links/link-1/cloud-results',
      );
      expect(cloudResultsCalls).toHaveLength(0);

      // Story: Conversation cloud sync reads only messages newer than its upload cursor
      // Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A13
      // Catches: every sync re-reading the whole conversation and recreating the database load that stalled chats
      expect(mocks.messagesList).toHaveBeenCalledWith('conv-1', {
        limit:          250,
        afterSeq:       '1',
        includeDeleted: true,
      });

      const deltaCalls = mocks.cloudRequest.mock.calls.filter(
        ([method, reqPath]) => method === 'POST' && reqPath === '/cloud-chat-links/link-1/deltas',
      );
      expect(deltaCalls).toHaveLength(1);
      const postedBody = JSON.parse(String(deltaCalls[0][2]?.body)) as {
        items: Array<{ id: string; cursor: number; role: string; ciphertext?: string; nonce?: string; keyVersion?: number }>;
      };
      expect(postedBody.items).toHaveLength(1);
      expect(postedBody.items[0]).toMatchObject({
        id:         'msg-local-1',
        cursor:     2,
        role:       'user',
        keyVersion: 1,
      });
      expect(postedBody.items[0].ciphertext).toBeTruthy();
      expect(postedBody.items[0].nonce).toBeTruthy();
    },
  );

  // risk: backwards compatibility & message delivery — 1, true, undefined, and null must still pull cloud-results
  it.each([
    { label: '1', hasPending: 1 as number | boolean | null | undefined },
    { label: 'true', hasPending: true as number | boolean | null | undefined },
    { label: 'undefined (legacy server)', hasPending: undefined as number | boolean | null | undefined },
    { label: 'null', hasPending: null as number | boolean | null | undefined },
  ])(
    'pulls GET /cloud-results when has_pending_cloud_results is $label',
    async ({ hasPending }) => {
      service!.wrapKey('conv-1', testPublicJwk);

      mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
        if (method === 'GET' && reqPath === '/cloud-chat-links?includeCounts=0') {
          const link: Record<string, unknown> = {
            id:                     'link-1',
            remote_conversation_id: 'conv-1',
            privacy_mode:           'encrypted_bodies',
            upload_cursor:          0,
          };
          if (hasPending !== undefined) link.has_pending_cloud_results = hasPending;
          return jsonResponse({ data: { conversations: [link] } });
        }
        if (method === 'GET' && reqPath === '/cloud-chat-links/link-1/cloud-results') {
          return jsonResponse({ data: { results: [] } });
        }
        return jsonResponse({ ok: true });
      });

      await service!.syncNow();

      const cloudResultsCalls = mocks.cloudRequest.mock.calls.filter(
        ([method, reqPath]) => method === 'GET' && reqPath === '/cloud-chat-links/link-1/cloud-results',
      );
      expect(cloudResultsCalls).toHaveLength(1);
    },
  );

  // risk: privacy mode boundary — metadata_only links never pull encrypted cloud-results even when has_pending_cloud_results is 1
  it('does not pull cloud-results for metadata_only links even when has_pending_cloud_results is 1, and still uploads metadata-only deltas', async () => {
    service!.wrapKey('conv-1', testPublicJwk);
    mocks.messagesList.mockResolvedValue([makeMessage({ id: 'msg-meta-1', seq: '3', content: 'Sensitive body' })]);
    mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
      if (method === 'GET' && reqPath === '/cloud-chat-links?includeCounts=0') {
        return jsonResponse({
          data: {
            conversations: [
              {
                id:                        'link-meta',
                remote_conversation_id:    'conv-1',
                privacy_mode:              'metadata_only',
                upload_cursor:             1,
                has_pending_cloud_results: 1,
              },
            ],
          },
        });
      }
      return jsonResponse({ ok: true });
    });

    await service!.syncNow();

    expect(mocks.cloudRequest.mock.calls.some(
      ([method, reqPath]) => method === 'GET' && reqPath === '/cloud-chat-links/link-meta/cloud-results',
    )).toBe(false);

    const deltaCalls = mocks.cloudRequest.mock.calls.filter(
      ([method, reqPath]) => method === 'POST' && reqPath === '/cloud-chat-links/link-meta/deltas',
    );
    expect(deltaCalls).toHaveLength(1);
    const postedBody = JSON.parse(String(deltaCalls[0][2]?.body)) as {
      items: Array<{ id: string; cursor: number; ciphertext?: string }>;
    };
    expect(postedBody.items).toHaveLength(1);
    expect(postedBody.items[0].id).toBe('msg-meta-1');
    expect(postedBody.items[0].ciphertext).toBeUndefined();
  });
});

describe('ConversationSyncServiceImpl aggregated skip logging', () => {
  let ConversationSyncServiceImpl: typeof import('../../../../main/cloud/conversationSync/service').ConversationSyncServiceImpl;
  let testPublicJwk: JsonWebKey;
  let service: InstanceType<typeof import('../../../../main/cloud/conversationSync/service').ConversationSyncServiceImpl> | null = null;
  let tempDir = '';

  beforeAll(async () => {
    const mod = await import('../../../../main/cloud/conversationSync/service');
    ConversationSyncServiceImpl = mod.ConversationSyncServiceImpl;
    const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    testPublicJwk = pair.publicKey.export({ format: 'jwk' }) as JsonWebKey;
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-conv-sync-skip-test-'));
    mocks.userDataDir = tempDir;
    vi.clearAllMocks();
    mocks.getCloudPreferences.mockResolvedValue({
      enabled:       true,
      conversations: true,
      remoteAccess:  false,
    });
    mocks.historyGetRecent.mockResolvedValue([]);
    mocks.messagesList.mockResolvedValue([]);
    mocks.cloudRequest.mockImplementation(async () => jsonResponse({ data: { conversations: [] } }));
    service = new ConversationSyncServiceImpl();
  });

  afterEach(() => {
    service?.stop();
    service = null;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = '';
    }
  });

  function mockLinks(links: Array<{ id: string; remote_conversation_id: string }>) {
    mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
      if (method === 'GET' && reqPath === '/cloud-chat-links?includeCounts=0') {
        return jsonResponse({
          data: {
            conversations: links.map(link => ({
              ...link,
              privacy_mode:              'encrypted_bodies',
              upload_cursor:             0,
              has_pending_cloud_results: 0,
            })),
          },
        });
      }
      return jsonResponse({ ok: true });
    });
  }

  // risk: repeated invalid_id warnings rotate background.log during polling
  it('aggregates repeated invalid_id skips per link and suppresses identical subsequent sweeps', async () => {
    service!.wrapKey('conv-1', testPublicJwk);
    mockLinks([{ id: 'link-1', remote_conversation_id: 'conv-1' }]);
    mocks.messagesList.mockResolvedValue([
      makeMessage({ id: 'ws_streaming_%5B1%5D', seq: '2', conversation_id: 'conv-1' }),
      makeMessage({ id: 'agent-tab-snapshot-agent-job-1#0-abc', seq: '3', conversation_id: 'conv-1' }),
    ]);

    await service!.syncNow();
    await service!.syncNow();

    const warn = vi.mocked(Logging.background.warn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[ConversationSync] skipped 2 message(s) for link-1 (invalid_id=2)');
  });

  // risk: suppressing logs forever would hide newly introduced invalid messages or regression after clearing
  it('re-logs once when the skipped summary changes and resets after clearing', async () => {
    service!.wrapKey('conv-1', testPublicJwk);
    mockLinks([{ id: 'link-1', remote_conversation_id: 'conv-1' }]);
    const warn = vi.mocked(Logging.background.warn);

    mocks.messagesList.mockResolvedValue([
      makeMessage({ id: 'ws_streaming_%5B1%5D', seq: '2', conversation_id: 'conv-1' }),
    ]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith('[ConversationSync] skipped 1 message(s) for link-1 (invalid_id=1)');

    mocks.messagesList.mockResolvedValue([
      makeMessage({ id: 'ws_streaming_%5B1%5D', seq: '2', conversation_id: 'conv-1' }),
      makeMessage({ id: 'agent-tab-snapshot-agent-job-1#0-abc', seq: '3', conversation_id: 'conv-1' }),
    ]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith('[ConversationSync] skipped 2 message(s) for link-1 (invalid_id=2)');

    mocks.messagesList.mockResolvedValue([]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(2);

    mocks.messagesList.mockResolvedValue([
      makeMessage({ id: 'ws_streaming_%5B1%5D', seq: '2', conversation_id: 'conv-1' }),
      makeMessage({ id: 'agent-tab-snapshot-agent-job-1#0-abc', seq: '3', conversation_id: 'conv-1' }),
    ]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith('[ConversationSync] skipped 2 message(s) for link-1 (invalid_id=2)');
  });

  // risk: unbounded per-link cache or cross-link interference when links come and go
  it('tracks links independently and prunes links no longer returned by Cloud', async () => {
    service!.wrapKey('conv-1', testPublicJwk);
    service!.wrapKey('conv-2', testPublicJwk);
    const warn = vi.mocked(Logging.background.warn);

    mocks.messagesList.mockImplementation(async (convId?: string) => [
      makeMessage({ id: `ws_streaming_%5B${ convId ?? '' }%5D`, seq: '2', conversation_id: convId ?? '' }),
    ]);

    mockLinks([
      { id: 'link-1', remote_conversation_id: 'conv-1' },
      { id: 'link-2', remote_conversation_id: 'conv-2' },
    ]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith('[ConversationSync] skipped 1 message(s) for link-1 (invalid_id=1)');
    expect(warn).toHaveBeenCalledWith('[ConversationSync] skipped 1 message(s) for link-2 (invalid_id=1)');

    mockLinks([{ id: 'link-2', remote_conversation_id: 'conv-2' }]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(2);

    mockLinks([
      { id: 'link-1', remote_conversation_id: 'conv-1' },
      { id: 'link-2', remote_conversation_id: 'conv-2' },
    ]);
    await service!.syncNow();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenLastCalledWith('[ConversationSync] skipped 1 message(s) for link-1 (invalid_id=1)');
  });

  // risk: cloud-side 400 rejection warnings must remain per-message for diagnosability
  it('preserves per-message cloud 400 rejection warnings in pushDeltas()', async () => {
    service!.wrapKey('conv-1', testPublicJwk);
    mocks.messagesList.mockResolvedValue([makeMessage({ id: 'msg-1', seq: '2', conversation_id: 'conv-1' })]);
    mocks.cloudRequest.mockImplementation(async (method: string, reqPath: string) => {
      if (method === 'GET' && reqPath === '/cloud-chat-links?includeCounts=0') {
        return jsonResponse({
          data: {
            conversations: [
              {
                id:                        'link-1',
                remote_conversation_id:    'conv-1',
                privacy_mode:              'encrypted_bodies',
                upload_cursor:             0,
                has_pending_cloud_results: 0,
              },
            ],
          },
        });
      }
      if (method === 'POST' && reqPath === '/cloud-chat-links/link-1/deltas') {
        return jsonResponse({ error: 'invalid_payload', index: 0 }, 400);
      }
      return jsonResponse({ ok: true });
    });

    await service!.syncNow();

    const warn = vi.mocked(Logging.background.warn);
    expect(warn).toHaveBeenCalledWith('[ConversationSync] skipped message msg-1 (invalid_payload)');
  });
});
