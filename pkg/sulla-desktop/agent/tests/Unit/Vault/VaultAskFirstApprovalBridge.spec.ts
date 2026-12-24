// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

const wsBusMock = vi.hoisted(() => ({
  connect:   vi.fn(),
  onMessage: vi.fn(() => () => {}),
  send:      vi.fn(async() => true),
}));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => wsBusMock,
}));

const dbMock = vi.hoisted(() => ({
  query: vi.fn(async() => []),
  // The transcript runtime (#3985) subscribes to Postgres availability when the logger starts.
  isConnected: () => false,
  onAvailable: () => () => undefined,
}));
vi.mock('../../../database/PostgresClient', () => ({
  postgresClient: dbMock,
}));

import { DecisionService } from '../../../services/DecisionService';
import { HumanWaitAwareDeadline } from '../../../services/HumanWaitAwareDeadline';
import { VaultAskFirstApprovalBridge, type VaultApprovalClientPort } from '../../../services/VaultAskFirstApprovalBridge';
import type { VaultAskFirstExecutionOptions, VaultAskFirstExecutor } from '../../../services/VaultAskFirstApprovalTypes';
import { BrokerSlackApiTransport } from '../../../integrations/slack/BrokerSlackApiTransport';
import { VaultRequestWorker } from '../../../tools/integrations/vault_request';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { ChatCompletionsServer } from '../../../../main/chatCompletionsServer';
import { getMCPServerHost } from '../../../../main/MCPServerHost';
import {
  configuredVaultBrokerProvider,
  LocalVaultApprovalClient,
  LocalVaultBrokerClient,
  VaultApprovalRequiredError,
  VaultBrokerError,
  type BrokerExecuteRequest,
  type BrokerExecuteResponse,
} from '../../../../vault-broker';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import type { Request, Response as ExpressResponse } from 'express';

const TRUSTED_CTX: ToolExecutionContext = {
  v:          1,
  iss:        'sulla-desktop',
  aud:        'sulla-tools',
  iat:        1_700_000_000,
  exp:        Number.MAX_SAFE_INTEGER,
  sub:        '01234567-89ab-4000-a000-0123456789ab',
  agent_id:   'synthetic-agent',
  pod_id:     'desktop-main',
  thread_id:  'thread-askfirst-1',
  job_id:     'job-askfirst-1',
  request_id: 'req-askfirst-1',
  jti:        'jti-askfirst-1',
  scopes:     ['twilio/*', 'slack/*', 'vault/*'],
};

const SYNTHETIC_TWILIO_REQ: BrokerExecuteRequest = {
  claims: {
    sub:        TRUSTED_CTX.sub,
    agent_id:   TRUSTED_CTX.agent_id!,
    pod_id:     TRUSTED_CTX.pod_id!,
    thread_id:  TRUSTED_CTX.thread_id,
    credential_scope: { integration_id: 'twilio', account_id: 'alpha' },
  },
  operation:    'twilio.api',
  ref:          { integrationId: 'twilio', accountId: 'alpha' },
  url:          'https://api.twilio.com/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json',
  method:       'POST',
  headers:      {},
  body:         { To: '+15559990000', From: '+15551110001', Body: 'Hello' },
  injections:   [],
  responseType: 'json',
  twilio:       { action: 'send_message' },
};

function makeDecisionServiceFixture() {
  let stored: DecisionRecord | undefined;
  const deliveredCards: unknown[] = [];
  const subscriberEvents: DecisionRecord[] = [];
  const decisions = {
    insert: vi.fn(async(record: DecisionRecord) => { stored = record }),
    settle: vi.fn(async(_id: string, status: DecisionRecord['status'], record: DecisionRecord) => {
      if (!stored || stored.status !== 'pending') return false;
      stored = { ...record, status };
      return true;
    }),
    expireUnavailableApprovals: vi.fn(async() => []),
  };
  const pendingDecisions = {
    ancestry:          vi.fn(async() => [] as string[]),
    findById:          vi.fn(async() => stored),
    taskForThread:     vi.fn(async() => null),
    expireOpenDecisions: vi.fn(async() => [] as DecisionRecord[]),
  };
  const cardWriter = {
    deliver:  vi.fn(async(card: unknown) => { deliveredCards.push(card); return true }),
    backfill: vi.fn(async() => []),
    replay:   vi.fn(async() => []),
  };
  const service = new DecisionService(undefined, {
    decisions:        decisions as any,
    pendingDecisions: pendingDecisions as any,
    cardTargets:      { resolve: vi.fn(async(record: DecisionRecord) => ({ threadId: record.conversationId, channel: record.channel })) } as any,
    cardWriter:       cardWriter as any,
    escalation:       { start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined) } as any,
  });
  service.subscribe(record => subscriberEvents.push(record));
  return { service, decisions, pendingDecisions, cardWriter, deliveredCards, subscriberEvents, get stored() { return stored } };
}

function makeFakeTimers(initialNow = 1_000_000) {
  let now = initialNow;
  let nextId = 1;
  const scheduled = new Map<number, { fireAt: number; fn: () => void }>();
  const timers = {
    set: (cb: () => void, ms: number) => {
      const id = nextId++;
      scheduled.set(id, { fireAt: now + ms, fn: cb });
      return id;
    },
    clear: (handle: unknown) => { scheduled.delete(handle as number) },
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, entry] of [...scheduled.entries()]) {
      if (entry.fireAt <= now) {
        scheduled.delete(id);
        entry.fn();
      }
    }
  };
  return { clock: () => now, timers, advance };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VaultAskFirstApprovalBridge + DecisionService + HumanWaitAwareDeadline', () => {
  // Story: Vault askFirst 428 opens one Decide approval card in both chat and Decide, pauses HumanWaitAwareDeadline during >30s wait, mints one-time approvalId on Approve, and returns the real result
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, Break-it Charter)
  // Catches: failing to open a Decide card on 428, killing a call during >30s human wait, executing twice on double-click Approve, or failing to retry with minted approvalId
  it('opens one Decide card visible to chat and Decide, pauses deadline for >30s human wait, deduplicates double-click Approve, and returns the approved result', async() => {
    const ds = makeDecisionServiceFixture();
    const fakeClock = makeFakeTimers();
    const humanWaitStarted = vi.fn();
    const deadline = new HumanWaitAwareDeadline(30_000, fakeClock.clock, fakeClock.timers, { humanWaitStarted });
    const approve = vi.fn(async(operationId: string) => ({
      approvalId: `minted-for-${ operationId }`,
      expiresAt:  Date.now() + 120_000,
    }));
    const bridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => ds.service,
      approvalClient: () => ({ approve }),
    });

    const attempts: Array<string | undefined> = [];
    const execution = bridge.executeWithApproval({
      conversationId:   'thread-askfirst-1',
      channel:          'sulla-desktop',
      toolName:         'twilio_send_message',
      integrationLabel: 'Twilio',
      humanWaitScope:   deadline,
      safeDetails:      { to: '+15559990000', from: '+15551110001' },
      execute:          async(approvalId) => {
        attempts.push(approvalId);
        if (!approvalId) {
          throw new VaultApprovalRequiredError('op-digest-abc123', SYNTHETIC_TWILIO_REQ, 'Approval required', {
            integrationId:    'twilio',
            accountId:        'alpha',
            host:             'api.twilio.com',
            method:           'POST',
            path:             '/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json',
            query:            '',
            requesterAgentId: 'synthetic-agent',
            jobId:            'job-askfirst-1',
            threadId:         'thread-askfirst-1',
            action:           'send_message',
            summary:          'Twilio send_message on account alpha',
            changes:          { to: '+15559990000', from: '+15551110001' },
          });
        }
        return { status: 200, headers: {}, body: { sid: 'SM11111111111111111111111111111111', approvedBy: approvalId } };
      },
    });

    // Wait for the Decide record to be created and delivered.
    await vi.waitFor(() => expect(ds.stored?.status).toBe('pending'));

    // Card is delivered to BOTH chat thread (cardWriter.deliver) and Decide subscribers.
    expect(ds.deliveredCards).toHaveLength(1);
    expect(ds.subscriberEvents.some(ev => ev.id === ds.stored!.id && ev.status === 'pending')).toBe(true);
    expect(ds.stored).toMatchObject({
      kind:           'approval',
      conversationId: 'thread-askfirst-1',
      channel:        'sulla-desktop',
      toolName:       'twilio_send_message',
      title:          'Approve Twilio action (alpha)',
      approvalPresentation: {
        origin:  { kind: 'vault_ask_first' },
        reason:  expect.stringContaining('synthetic-agent'),
        command: expect.stringContaining('POST https://api.twilio.com/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json'),
      },
      payload: expect.objectContaining({
        vaultAskFirst: true,
        operationId:   'op-digest-abc123',
        integrationId: 'twilio',
        accountId:     'alpha',
      }),
    });
    expect(humanWaitStarted).toHaveBeenCalledOnce();

    // Simulate >30s human think time (45s): HumanWaitAwareDeadline is paused so signal does NOT abort!
    fakeClock.advance(45_000);
    expect(deadline.signal.aborted).toBe(false);

    // Double-click Approve (e.g. Decide page + chat card): first settles, second is ignored, upstream executes ONCE.
    const firstResolve = await ds.service.resolve(
      { id: ds.stored!.id, conversationId: 'thread-askfirst-1', action: 'approved' },
      { kind: 'human' },
    );
    const secondResolve = await ds.service.resolve(
      { id: ds.stored!.id, conversationId: 'thread-askfirst-1', action: 'approved' },
      { kind: 'human' },
    );
    expect(firstResolve.settled).toBe(true);
    expect(secondResolve.settled).toBe(false);

    const response = await execution;
    expect(response).toEqual({
      status:  200,
      headers: {},
      body:    { sid: 'SM11111111111111111111111111111111', approvedBy: 'minted-for-op-digest-abc123' },
    });
    expect(approve).toHaveBeenCalledExactlyOnceWith('op-digest-abc123');
    expect(attempts).toEqual([undefined, 'minted-for-op-digest-abc123']);
    expect(ds.stored?.status).toBe('approved');
    deadline.dispose();
  });

  // Story: Aborting a caller's signal cancels VaultAskFirstApprovalBridge.approve() and LocalVaultApprovalClient.approve() immediately while preserving the 30s Vault HTTP timeout
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8)
  // Catches: hung Vault /v1/broker/approve calls outliving a cancelled relay caller or dropping the 30s default HTTP timeout
  it('forwards caller signal into approvalClient.approve() and composes LocalVaultApprovalClient abort with 30s timeout', async() => {
    const ds = makeDecisionServiceFixture();
    const caller = new AbortController();
    let seenApproveSignal: AbortSignal | undefined;
    let rejectApproveOnAbort!: () => void;
    const approve = vi.fn((_operationId: string, signal?: AbortSignal) => {
      seenApproveSignal = signal;
      return new Promise<{ approvalId: string; expiresAt: number }>((_resolve, reject) => {
        const fail = () => reject(new DOMException('Aborted', 'AbortError'));
        rejectApproveOnAbort = fail;
        if (signal?.aborted) fail();
        else signal?.addEventListener('abort', fail, { once: true });
      });
    });
    const bridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => ds.service,
      approvalClient: () => ({ approve }),
    });

    const attempts: Array<string | undefined> = [];
    const execution = bridge.executeWithApproval({
      conversationId: 'thread-abort-approve',
      channel:        'sulla-desktop',
      signal:         caller.signal,
      execute:        async(approvalId) => {
        attempts.push(approvalId);
        if (!approvalId) throw new VaultApprovalRequiredError('op-abort-mint', SYNTHETIC_TWILIO_REQ);
        return { status: 200, headers: {}, body: { shouldNotRun: true } };
      },
    });

    await vi.waitFor(() => expect(ds.stored?.status).toBe('pending'));
    await ds.service.resolve({ id: ds.stored!.id, conversationId: 'thread-abort-approve', action: 'approved' }, { kind: 'human' });
    await vi.waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    expect(seenApproveSignal).toBe(caller.signal);

    caller.abort();
    await expect(execution).rejects.toMatchObject({
      name:   'VaultBrokerError',
      code:   'approval_expired',
      status: 403,
    });
    expect(attempts).toEqual([undefined]);
    expect(rejectApproveOnAbort).toBeTypeOf('function');

    // LocalVaultApprovalClient composes caller signal with its 30s Vault HTTP timeout.
    const transportSignals: Array<AbortSignal | undefined> = [];
    const client = new LocalVaultApprovalClient(
      'https://127.0.0.1:30119',
      { serviceId: 'desktop-test', serviceToken: 'synthetic-token' },
      async(_input, init) => {
        transportSignals.push(init?.signal ?? undefined);
        if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return new Response(JSON.stringify({ approvalId: 'mint-1', expiresAt: Date.now() + 60_000 }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
    );

    // Without caller signal, a non-aborted 30s timeout AbortSignal is still attached.
    await expect(client.approve('op-no-signal')).resolves.toMatchObject({ approvalId: 'mint-1' });
    expect(transportSignals[0]).toBeInstanceOf(AbortSignal);
    expect(transportSignals[0]?.aborted).toBe(false);

    // With caller signal, aborting the caller immediately aborts the composed transport signal.
    const liveCaller = new AbortController();
    let inFlightSignal: AbortSignal | undefined;
    const blockingClient = new LocalVaultApprovalClient(
      'https://127.0.0.1:30119',
      { serviceId: 'desktop-test', serviceToken: 'synthetic-token' },
      (_input, init) => new Promise((_resolve, reject) => {
        inFlightSignal = init?.signal ?? undefined;
        inFlightSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    );
    const pendingApprove = blockingClient.approve('op-with-signal', liveCaller.signal);
    await vi.waitFor(() => expect(inFlightSignal).toBeInstanceOf(AbortSignal));
    expect(inFlightSignal?.aborted).toBe(false);
    liveCaller.abort();
    expect(inFlightSignal?.aborted).toBe(true);
    await expect(pendingApprove).rejects.toThrow(/Aborted/);
  });

  // Story: Concurrent duplicate Vault askFirst 428 challenges with the same operationId coalesce to one Decide card, pause every coalesced waiter's HumanWaitAwareDeadline, and execute upstream once
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, TWILIO-R2-MF-6)
  // Catches: duplicate Decide cards, double upstream writes, or a second coalesced caller timing out at 30s during human wait
  it('coalesces concurrent calls sharing the same operationId into one Decide card and pauses humanWaitScope for coalesced waiters (TWILIO-R2-MF-6)', async() => {
    const ds = makeDecisionServiceFixture();
    const fakeClock = makeFakeTimers();
    const firstDeadline = new HumanWaitAwareDeadline(30_000, fakeClock.clock, fakeClock.timers);
    const secondDeadline = new HumanWaitAwareDeadline(30_000, fakeClock.clock, fakeClock.timers);
    const approve = vi.fn(async() => ({ approvalId: 'single-mint-1', expiresAt: Date.now() + 120_000 }));
    const bridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => ds.service,
      approvalClient: () => ({ approve }),
    });

    let retryExecutions = 0;
    const makeOpts = (humanWaitScope: HumanWaitAwareDeadline): VaultAskFirstExecutionOptions => ({
      conversationId: 'thread-dedup',
      channel:        'sulla-desktop',
      humanWaitScope,
      execute:        async(approvalId) => {
        if (!approvalId) throw new VaultApprovalRequiredError('same-op-digest', SYNTHETIC_TWILIO_REQ);
        retryExecutions++;
        return { status: 200, headers: {}, body: { executedOnce: true } };
      },
    });

    const p1 = bridge.executeWithApproval(makeOpts(firstDeadline));
    const p2 = bridge.executeWithApproval(makeOpts(secondDeadline));
    await vi.waitFor(() => expect(ds.stored?.status).toBe('pending'));
    expect(ds.decisions.insert).toHaveBeenCalledOnce();

    // Advance 45s (>30s): BOTH original and coalesced waiters remain un-aborted during human wait.
    fakeClock.advance(45_000);
    expect(firstDeadline.signal.aborted).toBe(false);
    expect(secondDeadline.signal.aborted).toBe(false);

    await ds.service.resolve({ id: ds.stored!.id, conversationId: 'thread-dedup', action: 'approved' }, { kind: 'human' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(approve).toHaveBeenCalledOnce();
    expect(retryExecutions).toBe(1);
    firstDeadline.dispose();
    secondDeadline.dispose();
  });

  // Story: Vault approvalClient.approve errors map approval_not_pending to 403 approval_expired, preserve 423 vault_locked, and map other 4xx to sanitized 403 approval_rejected
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, TWILIO-R2-MF-6)
  // Catches: leaking raw 409/4xx Vault approve failures, losing 423 vault_locked semantics, or leaking secrets in approval_rejected messages
  it('maps approve() errors cleanly: approval_not_pending -> 403 approval_expired, vault_locked -> 423, other 4xx -> sanitized 403 approval_rejected (TWILIO-R2-MF-6)', async() => {
    const fakeKeySid = `${ 'SK' }${ 'ef'.repeat(16) }`;
    const runWithApproveError = async(err: Error) => {
      const ds = makeDecisionServiceFixture();
      const bridge = new VaultAskFirstApprovalBridge({
        decisionPort:   () => ds.service,
        approvalClient: () => ({ approve: vi.fn(async() => { throw err }) }),
      });
      const promise = bridge.executeWithApproval({
        conversationId: 'thread-approve-err',
        execute:        async() => { throw new VaultApprovalRequiredError('op-approve-err', SYNTHETIC_TWILIO_REQ) },
      });
      await vi.waitFor(() => expect(ds.stored?.status).toBe('pending'));
      await ds.service.resolve({ id: ds.stored!.id, conversationId: 'thread-approve-err', action: 'approved' }, { kind: 'human' });
      return promise;
    };

    await expect(runWithApproveError(new VaultBrokerError('approval_not_pending', 'Pending op expired', 409)))
      .rejects.toMatchObject({ code: 'approval_expired', status: 403 });

    await expect(runWithApproveError(new VaultBrokerError('vault_locked', 'Unlock Vault first', 423)))
      .rejects.toMatchObject({ code: 'vault_locked', status: 423 });

    let rejectedErr: VaultBrokerError | undefined;
    try {
      await runWithApproveError(new VaultBrokerError('approval_mismatch', `Digest mismatch ${ fakeKeySid }`, 400));
    } catch (error) {
      rejectedErr = error as VaultBrokerError;
    }
    expect(rejectedErr).toMatchObject({ code: 'approval_rejected', status: 403 });
    expect(rejectedErr?.message).not.toContain(fakeKeySid);
  });

  // Story: Denying, expiring, cancelling, or missing runtime/thread context for a Vault askFirst card fails closed with zero approvals and zero upstream retries
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8, Break-it Charter)
  // Catches: executing upstream after Deny/Expire/Cancel, looping on a rejected retry token, or opening cards without a thread or approval client
  it('fails closed on Deny, Expire, Cancel, missing thread/client, and rejected retry without calling approve or upstream retry', async() => {
    // 1. Human Deny.
    const denyDs = makeDecisionServiceFixture();
    const denyApprove = vi.fn<VaultApprovalClientPort['approve']>();
    const denyBridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => denyDs.service,
      approvalClient: () => ({ approve: denyApprove }),
    });
    let denyRetryCount = 0;
    const denyPromise = denyBridge.executeWithApproval({
      conversationId: 'thread-deny',
      execute:        async(approvalId) => {
        if (!approvalId) throw new VaultApprovalRequiredError('op-deny', SYNTHETIC_TWILIO_REQ);
        denyRetryCount++;
        return { status: 200, headers: {}, body: {} };
      },
    });
    await vi.waitFor(() => expect(denyDs.stored?.status).toBe('pending'));
    await denyDs.service.resolve({ id: denyDs.stored!.id, conversationId: 'thread-deny', action: 'denied' }, { kind: 'human' });
    await expect(denyPromise).rejects.toMatchObject({ code: 'approval_denied', status: 403 });
    expect(denyApprove).not.toHaveBeenCalled();
    expect(denyRetryCount).toBe(0);
    expect(denyDs.stored?.status).toBe('denied');

    // 2. Decision expired.
    const expApprove = vi.fn<VaultApprovalClientPort['approve']>();
    const expBridge = new VaultAskFirstApprovalBridge({
      decisionPort: () => ({
        requiresApproval: async() => false,
        request:          async() => ({
          record: { id: 'dec-exp', status: 'expired' } as DecisionRecord,
          result: Promise.resolve({ status: 'expired', answers: [] }),
        }),
      }),
      approvalClient: () => ({ approve: expApprove }),
    });
    await expect(expBridge.executeWithApproval({
      conversationId: 'thread-exp',
      execute:        async(approvalId) => {
        if (!approvalId) throw new VaultApprovalRequiredError('op-exp', SYNTHETIC_TWILIO_REQ);
        return { status: 200, headers: {}, body: {} };
      },
    })).rejects.toMatchObject({ code: 'approval_expired', status: 403 });
    expect(expApprove).not.toHaveBeenCalled();

    // 3. Caller signal aborted before wait completes.
    const abortController = new AbortController();
    const cancelApprove = vi.fn<VaultApprovalClientPort['approve']>();
    const cancelBridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => denyDs.service,
      approvalClient: () => ({ approve: cancelApprove }),
    });
    abortController.abort();
    await expect(cancelBridge.executeWithApproval({
      conversationId: 'thread-cancel',
      signal:         abortController.signal,
      execute:        async() => { throw new VaultApprovalRequiredError('op-cancel', SYNTHETIC_TWILIO_REQ) },
    })).rejects.toMatchObject({ code: 'approval_expired', status: 403 });
    expect(cancelApprove).not.toHaveBeenCalled();

    // 4. Missing conversationId or missing approvalClient -> 403 approval_unavailable.
    await expect(cancelBridge.executeWithApproval({
      execute: async() => { throw new VaultApprovalRequiredError('op-no-thread', SYNTHETIC_TWILIO_REQ) },
    })).rejects.toMatchObject({ code: 'approval_unavailable', status: 403 });

    const noClientBridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => denyDs.service,
      approvalClient: () => null,
    });
    await expect(noClientBridge.executeWithApproval({
      conversationId: 'thread-no-client',
      execute:        async() => { throw new VaultApprovalRequiredError('op-no-client', SYNTHETIC_TWILIO_REQ) },
    })).rejects.toMatchObject({ code: 'approval_unavailable', status: 403 });

    // 5. Second 428 on approved retry (tampered/expired token) fails closed with 403 approval_rejected without opening a second card.
    const rejectDs = makeDecisionServiceFixture();
    const rejectBridge = new VaultAskFirstApprovalBridge({
      decisionPort:   () => rejectDs.service,
      approvalClient: () => ({ approve: vi.fn(async() => ({ approvalId: 'burned-token', expiresAt: Date.now() + 60_000 })) }),
    });
    const rejectPromise = rejectBridge.executeWithApproval({
      conversationId: 'thread-reject',
      execute:        async() => { throw new VaultApprovalRequiredError('op-tampered', SYNTHETIC_TWILIO_REQ) },
    });
    await vi.waitFor(() => expect(rejectDs.stored?.status).toBe('pending'));
    await rejectDs.service.resolve({ id: rejectDs.stored!.id, conversationId: 'thread-reject', action: 'approved' }, { kind: 'human' });
    await expect(rejectPromise).rejects.toMatchObject({ code: 'approval_rejected', status: 403 });
    expect(rejectDs.decisions.insert).toHaveBeenCalledOnce();
  });

  // Story: VaultAskFirstApprovalBridge scrubs all secret-like values, Basic/Bearer headers, SK SIDs, and sensitive query/detail keys before rendering a Decide card
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criteria 2, 8, Break-it Charter)
  // Catches: leaking api_key_secret, auth_token, Basic/Bearer tokens, SK key SIDs, or Slack xoxb tokens into Decide cards
  it('scrubs secrets, Basic/Bearer headers, SK SIDs, and sensitive parameter keys from Decide card title, reason, command, and payload', async() => {
    const fakeKeySid = `${ 'SK' }${ 'ab'.repeat(16) }`;
    const fakeBasic = Buffer.from(`${ fakeKeySid }:SyntheticSecretValue999`).toString('base64');
    const fakeSlack = 'xoxb-synthetic-1234567890-secret';
    const capturedRequests: unknown[] = [];

    const bridge = new VaultAskFirstApprovalBridge({
      decisionPort: () => ({
        requiresApproval: async() => false,
        request:          async(req) => {
          capturedRequests.push(req);
          return {
            record: { id: 'dec-scrub', status: 'denied' } as DecisionRecord,
            result: Promise.resolve({ status: 'denied', answers: [] }),
          };
        },
      }),
      approvalClient: () => ({ approve: vi.fn() }),
    });

    await expect(bridge.executeWithApproval({
      conversationId: 'thread-scrub',
      safeDetails:    {
        to:             '+15559990000',
        api_key_secret: 'MUST_DROP_KEY_SECRET',
        auth_token:     'MUST_DROP_AUTH_TOKEN',
        note:           `Authorization: Basic ${ fakeBasic } Bearer supersecret ${ fakeKeySid } ${ fakeSlack } password=hunter2`,
      },
      fallbackRequest: {
        method: 'POST',
        url:    `https://api.twilio.com/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json?token=SECRET_QUERY_TOKEN&PageSize=5`,
        ref:    { integrationId: 'twilio', accountId: 'alpha' },
      },
      execute: async() => {
        throw new VaultApprovalRequiredError('op-scrub', {
          ...SYNTHETIC_TWILIO_REQ,
          url: `https://api.twilio.com/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json?token=SECRET_QUERY_TOKEN&PageSize=5`,
        }, 'Approval required', {
          integrationId:    'twilio',
          accountId:        'alpha',
          host:             'api.twilio.com',
          method:           'POST',
          path:             '/2010-04-01/Accounts/AC11111111111111111111111111111111/Messages.json',
          query:            'token=SECRET_QUERY_TOKEN&PageSize=5',
          requesterAgentId: 'synthetic-agent',
          jobId:            null,
          threadId:         'thread-scrub',
          action:           'send_message',
          summary:          `Call with ${ fakeKeySid } and Bearer leaky-bearer-token`,
          changes:          { to: '+15559990000', secret_key: 'MUST_DROP_CHANGE' },
        });
      },
    })).rejects.toMatchObject({ code: 'approval_denied', status: 403 });

    expect(capturedRequests).toHaveLength(1);
    const serialized = JSON.stringify(capturedRequests[0]);
    for (const leaked of [
      fakeKeySid,
      fakeBasic,
      fakeSlack,
      'MUST_DROP_KEY_SECRET',
      'MUST_DROP_AUTH_TOKEN',
      'MUST_DROP_CHANGE',
      'SECRET_QUERY_TOKEN',
      'leaky-bearer-token',
      'supersecret',
      'hunter2',
    ]) {
      expect(serialized, `must not leak ${ leaked }`).not.toContain(leaked);
    }
    expect(serialized).toContain('+15559990000');
    expect(serialized).toContain('PageSize=5');
  });
});

describe('VaultAskFirstApprovalBridge wiring across VaultRequestWorker, BrokerSlackApiTransport, and /v1/proxy', () => {
  // Story: VaultRequestWorker (vault_request) and BrokerSlackApiTransport route askFirst 428 through VaultAskFirstApprovalBridge and retry with the minted approvalId
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8)
  // Catches: vault_request or Slack broker transport bypassing VaultAskFirstApprovalBridge on askFirst: true items
  it('wires VaultAskFirstApprovalBridge into VaultRequestWorker and BrokerSlackApiTransport', async() => {
    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      requiresApproval: async() => false,
      request:          async() => { throw new Error('unexpected direct decision') },
    });

    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1',
      { serviceId: 'synthetic-desktop', serviceToken: 'synthetic-token' },
      async() => Response.json({ status: 200, headers: {}, body: { ok: true } }),
    );
    const listItemsSpy = vi.spyOn(broker, 'listItems').mockResolvedValue({
      items: [{ id: 'item-ask-1', name: 'My API Key', type: 'apiKey', hosts: ['api.example.invalid'], rules: [] }],
    });
    const executedBrokerRequests: BrokerExecuteRequest[] = [];
    vi.spyOn(broker, 'execute').mockImplementation(async(req) => {
      executedBrokerRequests.push(req);
      if (!req.approvalId) {
        throw new VaultApprovalRequiredError('op-wired-1', req);
      }
      return { status: 200, headers: {}, body: { ok: true, approved: req.approvalId } };
    });
    vi.spyOn(configuredVaultBrokerProvider, 'requireConfiguredCredentialBroker').mockReturnValue(broker);

    const bridgeCalls: VaultAskFirstExecutionOptions[] = [];
    const bridge: VaultAskFirstExecutor = {
      executeWithApproval: async(options) => {
        bridgeCalls.push(options);
        try {
          return await options.execute(undefined);
        } catch (err) {
          if (err instanceof VaultApprovalRequiredError) {
            return options.execute(`approved-${ err.operationId }`);
          }
          throw err;
        }
      },
    };

    try {
      // 1. VaultRequestWorker retries with approvalId via bridge.
      const worker = new VaultRequestWorker(bridge);
      worker.name = 'vault_request';
      worker.schemaDef = {
        item:    { type: 'string', description: 'Item id' },
        method:  { type: 'enum', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
        url:     { type: 'string', description: 'Destination URL' },
        headers: { type: 'object', optional: true },
        body:    { type: 'any', optional: true },
      };
      worker.executionContext = { ...TRUSTED_CTX, credential_scope: undefined };
      worker.setState({ metadata: { threadId: 'thread-vault-req', wsChannel: 'sulla-desktop' } } as any);
      const vaultRes = await worker.call({
        item:   'item-ask-1',
        method: 'POST',
        url:    'https://api.example.invalid/v1/resource',
        body:   { name: 'synthetic' },
      });
      expect(vaultRes.success).toBe(true);
      expect(JSON.parse(vaultRes.result as string)).toMatchObject({ status: 200, body: { ok: true, approved: 'approved-op-wired-1' } });
      expect(listItemsSpy).toHaveBeenCalledOnce();
      expect(executedBrokerRequests.map(r => r.approvalId)).toEqual([undefined, 'approved-op-wired-1']);

      // 2. BrokerSlackApiTransport retries with approvalId via bridge.
      executedBrokerRequests.length = 0;
      const slackTransport = new BrokerSlackApiTransport(
        { requireConfiguredCredentialBroker: () => broker },
        () => ({ getAccounts: async() => [{ account_id: 'team-a', credentialRequired: true }] as any }),
        bridge,
      );
      const slackRes = await slackTransport.call({
        accountId:        'team-a',
        method:           'chat.postMessage',
        body:             { channel: 'C1', text: 'hello' },
        executionContext: {
          ...TRUSTED_CTX,
          credential_scope: { integration_id: 'slack', account_id: 'team-a' },
        },
      });
      expect(slackRes).toEqual({ status: 200, body: { ok: true, approved: 'approved-op-wired-1' } });
      expect(executedBrokerRequests.map(r => r.approvalId)).toEqual([undefined, 'approved-op-wired-1']);
      expect(bridgeCalls[1]).toMatchObject({
        conversationId:   TRUSTED_CTX.thread_id,
        toolName:         'slack_api',
        integrationLabel: 'Slack',
      });
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });

  // Story: ChatCompletionsServer /v1/proxy/:accountId/:slug routes non-Twilio brokered requests through VaultAskFirstApprovalBridge
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 8)
  // Catches: /v1/proxy failing directly with 428 instead of opening a Decide card and retrying on Approve
  it('wires VaultAskFirstApprovalBridge into ChatCompletionsServer /v1/proxy/:accountId/:slug', async() => {
    const executed: BrokerExecuteRequest[] = [];
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1',
      { serviceId: 'synthetic-desktop', serviceToken: 'synthetic-token' },
      async() => Response.json({ status: 200, headers: {}, body: { ok: true } }),
    );
    vi.spyOn(broker, 'execute').mockImplementation(async(req) => {
      executed.push(req);
      if (!req.approvalId) throw new VaultApprovalRequiredError('op-proxy-slack', req);
      return { status: 200, headers: {}, body: { ok: true, ts: '1700000000.1' } };
    });
    vi.spyOn(configuredVaultBrokerProvider, 'getConfiguredCredentialBroker').mockReturnValue(broker);
    vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue({
      ...TRUSTED_CTX,
      credential_scope: { integration_id: 'slack', account_id: 'team-a' },
    });

    const bridgeExecute = vi.fn(async(options: VaultAskFirstExecutionOptions): Promise<BrokerExecuteResponse> => {
      try {
        return await options.execute(undefined);
      } catch (err) {
        if (err instanceof VaultApprovalRequiredError) {
          return options.execute(`minted-${ err.operationId }`);
        }
        throw err;
      }
    });

    const server = new ChatCompletionsServer(undefined, undefined, { executeWithApproval: bridgeExecute });
    const proxyHandler = server['app'].router.stack.find((layer: { route?: { path?: string } }) =>
      layer.route?.path === '/v1/proxy/:accountId/:slug')?.route?.stack[0]?.handle;
    if (!proxyHandler) throw new Error('Proxy route not registered');

    const { getIntegrationService } = await import('../../../services/IntegrationService');
    const integrationSvc = getIntegrationService();
    vi.spyOn(integrationSvc, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(integrationSvc, 'getIntegrationValue').mockResolvedValue({ value: 'https://slack.com/api' } as any);
    vi.spyOn(integrationSvc, 'getAccounts').mockResolvedValue([{ account_id: 'team-a' }] as any);

    // The generic proxy now requires an authenticated caller: a live container tool session.
    // Thread and channel for the approval card come from that verified session, not from x-sulla-* headers.
    const sessionToken = 'synthetic-proxy-session-token';
    const liveSession = {
      clerk:            'ordinary',
      id:               sessionToken,
      clerkGeneration:  'gen-1',
      state:            { metadata: { wsChannel: 'sulla-desktop' } },
      createdAt:        Date.now(),
      lastUsedAt:       Date.now(),
      expiresAt:        Date.now() + 60_000,
      ttlMs:            60_000,
      executionContext: {
        ...TRUSTED_CTX,
        thread_id: 'thread-proxy-1',
        exp:       Math.floor(Date.now() / 1000) + 600,
        scopes:    ['*'],
      },
    };
    vi.spyOn(getMCPServerHost(), 'getToolSession').mockImplementation(
      (token: string) => (token === sessionToken ? liveSession as any : null),
    );

    const response = new EventEmitter() as unknown as ExpressResponse & { statusCode?: number; jsonBody?: unknown };
    Object.assign(response, {
      writableEnded: false,
      status:        vi.fn((code: number) => { Object.assign(response, { statusCode: code }); return response }),
      json:          vi.fn((payload: unknown) => { Object.assign(response, { writableEnded: true, jsonBody: payload }); return response }),
    });
    const reqHeaders: Record<string, string> = {
      authorization: `Bearer ${ sessionToken }`,
    };
    const req = {
      path:    '/v1/proxy/team-a/slack',
      params:  { accountId: 'team-a', slug: 'slack' },
      body:    { method: 'POST', path: '/chat.postMessage', body: { channel: 'C1', text: 'hi' } },
      headers: reqHeaders,
      header:  (name: string) => reqHeaders[name.toLowerCase()],
    } as unknown as Request;

    await proxyHandler(req, response, () => {});
    expect(bridgeExecute).toHaveBeenCalledOnce();
    expect(bridgeExecute.mock.calls[0][0]).toMatchObject({
      conversationId:   'thread-proxy-1',
      channel:          'sulla-desktop',
      toolName:         'proxy_slack',
      integrationLabel: 'slack',
    });
    expect(executed.map(r => r.approvalId)).toEqual([undefined, 'minted-op-proxy-slack']);
    expect(response.statusCode).toBe(200);
    expect(response.jsonBody).toEqual({ success: true, status: 200, result: { ok: true, ts: '1700000000.1' } });
  });
});

describe('relayToolTunnel Twilio execution guard, on_server & wsChannel propagation (TWILIO-R2-MF-2)', () => {
  // Story: relayToolTunnel enforces RelayTwilioExecutionGuard for remote (on_server: true) and local-tunnel (on_server: false) Twilio calls using out-of-band localToolSession, strips smuggled ctx.tool_session_id, attaches humanWaitScope, and preserves 403/429 details
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Criterion 9, TWILIO-R2-MF-2)
  // Catches: relayed Twilio calls bypassing TwilioToolSessionResolver, accepting smuggled ctx.tool_session_id or spoofed remote iss on local tunnel, leaking localToolSession on cloud tunnel, or dropping humanWaitScope / wsChannel / 429 Retry-After details
  it('enforces out-of-band localToolSession on local tunnel, discards it on cloud tunnel, strips smuggled ctx.tool_session_id, and propagates humanWaitScope, wsChannel & 429 details', async() => {
    const prevUrl = process.env.SULLA_RELAY_URL;
    const prevToken = process.env.SULLA_RELAY_DEVICE_TOKEN;
    process.env.SULLA_RELAY_URL = 'https://relay.example.invalid';
    process.env.SULLA_RELAY_DEVICE_TOKEN = 'synthetic-device-token';

    const capturedExecutes: Array<(ctx: any, category: string, toolName: string, args: unknown, signal: AbortSignal, context?: any) => Promise<unknown>> = [];
    const createdTools: any[] = [];
    let nextInvokeResult: any = null;
    const bindForwardedSpy = vi.fn(async(worker: any, _name: string, _sessionId: unknown, ctx: any) => {
      worker.bindTwilioCaller({ execution: ctx });
      return undefined;
    });

    vi.resetModules();
    try {
      vi.doMock('@pkg/runtime/relayTunnelClient', () => ({
        RelayToolTunnel: class FakeRelayToolTunnel {
          constructor(options: { execute: (typeof capturedExecutes)[number] }) { capturedExecutes.push(options.execute) }
          start() {}
          stop() {}
        },
      }));
      vi.doMock('@pkg/agent/tools', () => ({
        toolRegistry: {
          resolveRegisteredName: vi.fn(() => 'twilio_list_numbers'),
          getExecutionTarget:    vi.fn(() => 'desktop-local'),
          getOperationTypes:     vi.fn(() => ['read']),
          createTool:            vi.fn(async() => {
            const tool: any = {
              name:             'twilio_list_numbers',
              metadata:         { category: 'twilio' },
              boundCaller:      undefined,
              humanWaitScope:   undefined,
              bindTwilioCaller: vi.fn(function(this: any, caller: unknown) { this.boundCaller = caller }),
              invoke:           vi.fn(async(_args: unknown, state: unknown) => {
                if (nextInvokeResult) {
                  const res = nextInvokeResult;
                  nextInvokeResult = null;
                  return res;
                }
                return { success: true, result: { numbers: [], state } };
              }),
            };
            createdTools.push(tool);
            return tool;
          }),
        },
      }));
      vi.doMock('@pkg/agent/services/GraphRegistry', () => ({
        GraphRegistry: {
          get: (threadId: string) => threadId === 'thread-with-channel'
            ? { state: { metadata: { wsChannel: 'mobile-relay', threadId } } }
            : null,
        },
      }));
      vi.doMock('@pkg/agent/services/AgentContainerRuntimeRegistry', () => ({
        containerRuntimeForForwardedExecution: () => undefined,
        withAgentContainerRuntime:             (_r: unknown, run: () => unknown) => run(),
      }));
      vi.doMock('@pkg/main/deviceIdentity', () => ({ getDesktopDeviceId: async() => 'device-1' }));
      vi.doMock('@pkg/main/sullaCloudAuth', () => ({ getCurrentUserId: async() => TRUSTED_CTX.sub }));
      vi.doMock('@pkg/main/TwilioToolSessionResolver', () => ({
        TWILIO_CONTAINER_DENIAL:   'twilio_container_isolation_unavailable',
        TwilioToolSessionResolver: class FakeTwilioToolSessionResolver {
          bindForwarded = bindForwardedSpy;
        },
      }));
      vi.doMock('@pkg/main/MCPServerHost', () => ({ getMCPServerHost: () => ({}) }));
      vi.doMock('@pkg/main/chatCompletionsServer', () => ({
        getChatCompletionsServer: () => ({ getApiToken: () => 'synthetic-local-api-token' }),
      }));
      vi.doMock('@pkg/vault-broker', () => ({
        usesContainerVaultAuthority:   () => false,
        configuredVaultBrokerProvider: { getLocalVaultPrincipalId: async() => TRUSTED_CTX.sub },
      }));

      const {
        startRelayToolTunnel,
        stopRelayToolTunnel,
        startLocalToolTunnel,
        stopLocalToolTunnel,
      } = await import('../../../../main/relayToolTunnel');
      const fakeScope = { whileWaitingOnHuman: <T>(work: Promise<T>) => work };
      try {
        // 1. Cloud relay tunnel stamps on_server: true, UNCONDITIONALLY discards localToolSession, attaches humanWaitScope, and propagates wsChannel.
        startRelayToolTunnel();
        const remoteExecute = capturedExecutes[0];
        expect(remoteExecute).toBeDefined();
        const remoteRes = await remoteExecute!(
          { ...TRUSTED_CTX, iss: 'sulla-server', thread_id: 'thread-with-channel', scopes: ['twilio/*'] },
          'twilio',
          'list_numbers',
          { accountId: 'alpha' },
          new AbortController().signal,
          { localToolSession: 'attacker-local-session', humanWaitScope: fakeScope },
        ) as { success: boolean; result: { state: { metadata: { wsChannel?: string } } } };
        expect(remoteRes.success).toBe(true);
        expect(remoteRes.result.state.metadata.wsChannel).toBe('mobile-relay');
        expect(createdTools[0].humanWaitScope).toBe(fakeScope);
        expect(bindForwardedSpy).toHaveBeenCalledTimes(1);
        expect(bindForwardedSpy.mock.calls[0]?.[2]).toBeUndefined();
        expect(bindForwardedSpy.mock.calls[0]?.[3]).toMatchObject({ iss: 'sulla-server', on_server: true });
        expect(createdTools[0].boundCaller).toMatchObject({ execution: expect.objectContaining({ on_server: true }) });

        // 2. Local tunnel stamps on_server: false and fails closed with 403 details when out-of-band localToolSession is missing.
        await startLocalToolTunnel();
        const localExecute = capturedExecutes[1];
        expect(localExecute).toBeDefined();
        const missingSessionRes = await localExecute!(
          { ...TRUSTED_CTX, iss: 'sulla-desktop', scopes: ['twilio/*'] },
          'twilio',
          'list_numbers',
          { accountId: 'alpha' },
          new AbortController().signal,
        );
        expect(missingSessionRes).toMatchObject({
          success: false,
          error:   { code: 'twilio_container_isolation_unavailable', details: { httpStatus: 403 } },
        });
        expect(bindForwardedSpy).toHaveBeenCalledTimes(1);
        expect(createdTools[1].invoke).not.toHaveBeenCalled();

        // 3. Smuggled ctx.tool_session_id WITHOUT out-of-band localToolSession MUST fail closed with 403.
        const smuggledOnlyRes = await localExecute!(
          { ...TRUSTED_CTX, iss: 'sulla-desktop', tool_session_id: 'smuggled-session-123', scopes: ['twilio/*'] },
          'twilio',
          'list_numbers',
          { accountId: 'alpha' },
          new AbortController().signal,
        );
        expect(smuggledOnlyRes).toMatchObject({
          success: false,
          error:   { code: 'twilio_container_isolation_unavailable', details: { httpStatus: 403 } },
        });
        expect(bindForwardedSpy).toHaveBeenCalledTimes(1);

        // 4. Local tunnel with spoofed remote issuer (sulla-server / sulla-cloud) MUST fail closed with 403 even if localToolSession is supplied.
        for (const spoofedIss of ['sulla-server', 'sulla-cloud'] as const) {
          const spoofedRes = await localExecute!(
            { ...TRUSTED_CTX, iss: spoofedIss, scopes: ['twilio/*'] },
            'twilio',
            'list_numbers',
            { accountId: 'alpha' },
            new AbortController().signal,
            { localToolSession: 'verified-session-123', humanWaitScope: fakeScope },
          );
          expect(spoofedRes).toMatchObject({
            success: false,
            error:   { code: 'twilio_container_isolation_unavailable', details: { httpStatus: 403 } },
          });
        }
        expect(bindForwardedSpy).toHaveBeenCalledTimes(1);

        // 5. Local tunnel with verified out-of-band localToolSession passes it to bindForwarded, strips any smuggled ctx.tool_session_id, and attaches humanWaitScope.
        const validLocalRes = await localExecute!(
          { ...TRUSTED_CTX, iss: 'sulla-desktop', tool_session_id: 'smuggled-must-strip', scopes: ['twilio/*'] },
          'twilio',
          'list_numbers',
          { accountId: 'alpha' },
          new AbortController().signal,
          { localToolSession: 'verified-session-123', humanWaitScope: fakeScope },
        ) as { success: boolean; result: { state: { toolExecutionContext?: Record<string, unknown> } } };
        expect(validLocalRes.success).toBe(true);
        expect(bindForwardedSpy).toHaveBeenCalledTimes(2);
        expect(bindForwardedSpy.mock.calls[1]?.[2]).toBe('verified-session-123');
        expect(bindForwardedSpy.mock.calls[1]?.[3]).toMatchObject({ iss: 'sulla-desktop', on_server: false });
        expect('tool_session_id' in (bindForwardedSpy.mock.calls[1]?.[3] ?? {})).toBe(false);
        expect('tool_session_id' in (validLocalRes.result.state.toolExecutionContext ?? {})).toBe(false);
        expect(createdTools.at(-1).humanWaitScope).toBe(fakeScope);

        // 6. Rate-limited Twilio tool failure preserves HTTP 429 & Retry-After in error.details.
        nextInvokeResult = { success: false, status: 429, retryAfter: '19', error: 'Twilio rate limited' };
        const rateLimitedRes = await localExecute!(
          { ...TRUSTED_CTX, iss: 'sulla-desktop', scopes: ['twilio/*'] },
          'twilio',
          'list_numbers',
          { accountId: 'alpha' },
          new AbortController().signal,
          { localToolSession: 'verified-session-123', humanWaitScope: fakeScope },
        );
        expect(rateLimitedRes).toMatchObject({
          success: false,
          error:   { code: 'twilio_rate_limited', details: { httpStatus: 429, retryAfter: '19' } },
        });
      } finally {
        stopRelayToolTunnel();
        stopLocalToolTunnel();
      }
    } finally {
      if (prevUrl === undefined) delete process.env.SULLA_RELAY_URL;
      else process.env.SULLA_RELAY_URL = prevUrl;
      if (prevToken === undefined) delete process.env.SULLA_RELAY_DEVICE_TOKEN;
      else process.env.SULLA_RELAY_DEVICE_TOKEN = prevToken;
      vi.resetModules();
      vi.doUnmock('@pkg/runtime/relayTunnelClient');
      vi.doUnmock('@pkg/agent/tools');
      vi.doUnmock('@pkg/agent/services/GraphRegistry');
      vi.doUnmock('@pkg/agent/services/AgentContainerRuntimeRegistry');
      vi.doUnmock('@pkg/main/deviceIdentity');
      vi.doUnmock('@pkg/main/sullaCloudAuth');
      vi.doUnmock('@pkg/main/TwilioToolSessionResolver');
      vi.doUnmock('@pkg/main/MCPServerHost');
      vi.doUnmock('@pkg/main/chatCompletionsServer');
      vi.doUnmock('@pkg/vault-broker');
    }
  });
});
