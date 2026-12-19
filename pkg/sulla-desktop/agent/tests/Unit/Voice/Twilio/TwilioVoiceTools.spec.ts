// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TwilioClient, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import {
  TWILIO_DEADLINE_MS,
  TWILIO_EXTENDED_DEADLINE_MS,
  TwilioEndpoints,
} from '@pkg/agent/integrations/twilio/TwilioEndpoints';
import { TwilioError } from '@pkg/agent/integrations/twilio/TwilioError';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { twilioToolManifests } from '@pkg/agent/tools/twilio/manifests';
import {
  TwilioVoiceBridgePortRegistry,
  type TwilioVoiceBridgePort,
  type TwilioVoiceBridgePortCallStartOptions,
  type TwilioVoiceBridgePortStartOptions,
  type TwilioVoiceBridgePortStatus,
  type TwilioVoiceBridgePortStopResult,
} from '@pkg/agent/tools/twilio/TwilioVoiceBridgePort';
import {
  TwilioVoiceToolHandler,
  TwilioVoiceBridgeUnavailableError,
} from '@pkg/agent/tools/twilio/TwilioVoiceToolHandler';
import { TwilioWorker } from '@pkg/agent/tools/twilio/TwilioWorker';
import { VaultBrokerError } from '@pkg/vault-broker';

const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const CALL_SID = 'CA11111111111111111111111111111111';
const FAKE_KEY_SID = `SK${ 'ab'.repeat(16) }`;
const BUSINESS_NUMBER = '+15550100200';
const SYNTHETIC_DEST_A = '+15550100100';
const SYNTHETIC_DEST_B = '+15550100199';

function makeValidExecutionContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const nowSec = Math.floor(Date.now() / 1_000);
  return {
    v: 1,
    iss: 'sulla-desktop',
    aud: 'sulla-tools',
    iat: nowSec - 10,
    exp: nowSec + 300,
    sub: '01234567-89ab-4000-a000-0123456789ab',
    agent_id: 'sulla-desktop',
    pod_id: 'desktop-main',
    thread_id: 'thread-from-caller',
    request_id: 'req-voice-1',
    jti: 'jti-voice-1',
    scopes: ['twilio/*'],
    credential_scope: { integration_id: 'twilio' },
    ...overrides,
  };
}

function makeFakeBridgePort(overrides: Partial<TwilioVoiceBridgePort> = {}): {
  port: TwilioVoiceBridgePort;
  startCalls: Array<{ options: TwilioVoiceBridgePortStartOptions; caller: unknown }>;
  stopCalls: Array<string | undefined>;
  callStartCalls: Array<{ options: TwilioVoiceBridgePortCallStartOptions; caller: unknown }>;
} {
  const startCalls: Array<{ options: TwilioVoiceBridgePortStartOptions; caller: unknown }> = [];
  const stopCalls: Array<string | undefined> = [];
  const callStartCalls: Array<{ options: TwilioVoiceBridgePortCallStartOptions; caller: unknown }> = [];

  const defaultStatus: TwilioVoiceBridgePortStatus = {
    running: true,
    state: 'running',
    accountId: 'acme',
    accountSid: ACCOUNT_SID,
    phoneNumberE164: BUSINESS_NUMBER,
    forwardToE164: SYNTHETIC_DEST_A,
    boundThreadId: 'thread-from-caller',
    publicHost: 'synthetic-tunnel.trycloudflare.com',
    voiceFallbackVerified: true,
    activeCallsCount: 0,
  };

  const defaultStop: TwilioVoiceBridgePortStopResult = {
    ok: true,
    wasRunning: true,
    voiceUrlRestored: true,
    tunnelStopped: true,
    activeCallsClosed: 0,
  };

  const port: TwilioVoiceBridgePort = {
    startBridge: vi.fn(async (options, caller) => {
      startCalls.push({ options, caller });
      return { ...defaultStatus, ...(options.threadId ? { boundThreadId: options.threadId } : {}) };
    }),
    stopBridge: vi.fn(async (reason) => {
      stopCalls.push(reason);
      return defaultStop;
    }),
    getStatus: vi.fn(() => defaultStatus),
    startVoiceCall: vi.fn(async (options, caller) => {
      callStartCalls.push({ options, caller });
      return {
        ok: true,
        callSid: CALL_SID,
        status: 'queued',
        from: options.from ?? BUSINESS_NUMBER,
        to: options.to ?? SYNTHETIC_DEST_A,
        threadId: options.threadId ?? 'thread-from-caller',
        bridgeAutoStarted: false,
      };
    }),
    ...overrides,
  };

  return { port, startCalls, stopCalls, callStartCalls };
}

function makeTwilioWorker(
  toolName: string,
  client: TwilioClient,
  voiceHandler: TwilioVoiceToolHandler,
  caller?: TwilioCaller,
): TwilioWorker {
  const manifest = twilioToolManifests.find(m => m.name === toolName);
  if (!manifest) {
    throw new Error(`Missing manifest for ${ toolName }`);
  }
  const worker = new TwilioWorker(() => client, voiceHandler);
  worker.name = manifest.name;
  worker.description = manifest.description;
  worker.schemaDef = manifest.schemaDef;
  if (caller) {
    worker.bindTwilioCaller(caller);
  }
  return worker;
}

afterEach(() => {
  TwilioVoiceBridgePortRegistry.clear();
});

// ═════════════════════════════════════════════════════════════════════════════
// 1. Manifests, 60s Deadlines & Decoupled Port Registry (Story F)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story F — Voice tool manifests, 60s deadlines, and decoupled port', () => {
  // Story: The four live voice tools and interactive make_call options are declared in Twilio manifests with 60s extended deadlines for bridge/call startup
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/BRIEF.md & ACCEPTANCE.md (#3)
  // Catches: missing voice tool manifests, wrong 30s deadline causing cloudflared startup timeouts, or missing mode="interactive" schema on twilio_make_call
  it('declares all 4 voice tools and interactive make_call schema with 60s deadlines on start_voice_bridge and start_voice_call', () => {
    const endpoints = new TwilioEndpoints();
    expect(TwilioEndpoints.deadlineMsFor('start_voice_bridge')).toBe(TWILIO_EXTENDED_DEADLINE_MS);
    expect(TwilioEndpoints.deadlineMsFor('twilio_start_voice_bridge')).toBe(TWILIO_EXTENDED_DEADLINE_MS);
    expect(TwilioEndpoints.deadlineMsFor('start_voice_call')).toBe(TWILIO_EXTENDED_DEADLINE_MS);
    expect(TwilioEndpoints.deadlineMsFor('twilio_start_voice_call')).toBe(TWILIO_EXTENDED_DEADLINE_MS);
    expect(endpoints.deadlineMsFor('stop_voice_bridge')).toBe(TWILIO_DEADLINE_MS);
    expect(endpoints.deadlineMsFor('voice_bridge_status')).toBe(TWILIO_DEADLINE_MS);

    const byName = new Map(twilioToolManifests.map(m => [m.name, m]));
    expect(byName.get('twilio_start_voice_bridge')).toMatchObject({
      category: 'twilio',
      executionTarget: 'desktop-local',
      relayable: true,
      sideEffect: 'write',
      deadlineMs: TWILIO_EXTENDED_DEADLINE_MS,
    });
    expect(byName.get('twilio_stop_voice_bridge')).toMatchObject({
      category: 'twilio',
      executionTarget: 'desktop-local',
      relayable: true,
      sideEffect: 'write',
      deadlineMs: TWILIO_DEADLINE_MS,
    });
    expect(byName.get('twilio_voice_bridge_status')).toMatchObject({
      category: 'twilio',
      executionTarget: 'desktop-local',
      relayable: true,
      sideEffect: 'read',
      deadlineMs: TWILIO_DEADLINE_MS,
    });
    expect(byName.get('twilio_start_voice_call')).toMatchObject({
      category: 'twilio',
      executionTarget: 'desktop-local',
      relayable: true,
      sideEffect: 'irreversible',
      deadlineMs: TWILIO_EXTENDED_DEADLINE_MS,
    });

    expect(byName.get('twilio_start_voice_bridge')?.schemaDef).not.toHaveProperty('allowedCallerE164');
    expect(byName.get('twilio_start_voice_bridge')?.schemaDef).not.toHaveProperty('allowedCallersE164');
    expect(byName.get('twilio_start_voice_bridge')?.schemaDef).not.toHaveProperty('voice_allowed_callers');
    expect(byName.get('twilio_start_voice_bridge')?.schemaDef).not.toHaveProperty('forwardToE164');
    expect(byName.get('twilio_start_voice_bridge')?.schemaDef).not.toHaveProperty('voice_forward_to');

    // Story (2026-12-19 · Remove Allowed-Callers Restriction): start_voice_call requires destination `to`.
    const startVoiceCallSchema = byName.get('twilio_start_voice_call')!.schemaDef;
    expect(startVoiceCallSchema.to).toMatchObject({ type: 'string' });
    expect(startVoiceCallSchema.to.optional).toBeFalsy();

    const makeCall = byName.get('twilio_make_call')!;
    expect(makeCall.schemaDef.mode).toMatchObject({
      type: 'enum',
      enum: ['one_way', 'interactive'],
      optional: true,
    });
    expect(makeCall.schemaDef.threadId).toMatchObject({ type: 'string', optional: true });
    expect(makeCall.schemaDef.agentId).toMatchObject({ type: 'string', optional: true });
  });

  // Story: Voice CLI tools fail closed with 503 when the Desktop live voice bridge port has not been registered, even before validating call arguments
  // Asked: 2026-12-19 · Source: Feature Brief: Remove Allowed-Callers Restriction from Twilio Live Two-Way Voice
  // Catches: null dereference crashes, silent success, or returning 400 instead of 503 when Desktop main did not register TwilioVoiceBridgePort
  it('fails closed with 503 TwilioVoiceBridgeUnavailableError when no bridge port is registered (before validating to)', async () => {
    expect(TwilioVoiceBridgePortRegistry.get()).toBeNull();
    const handler = new TwilioVoiceToolHandler();
    const caller: TwilioCaller = { execution: makeValidExecutionContext() };

    for (const action of ['start_voice_bridge', 'stop_voice_bridge', 'voice_bridge_status', 'start_voice_call']) {
      await expect(handler.execute(action, {}, caller))
        .rejects.toBeInstanceOf(TwilioVoiceBridgeUnavailableError);
      await expect(handler.execute(action, {}, caller))
        .rejects.toMatchObject({ status: 503 });
    }

    await expect(handler.execute('start_voice_call', { to: 'not-e164' }, caller))
      .rejects.toMatchObject({ status: 503 });
    await expect(handler.execute('make_call', { mode: 'interactive' }, caller))
      .rejects.toMatchObject({ status: 503 });
    await expect(handler.execute('make_call', { mode: 'interactive', to: SYNTHETIC_DEST_B }, caller))
      .rejects.toMatchObject({ status: 503 });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. TwilioVoiceToolHandler Routing, Validation & Redaction (Stories 3, 7b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 3 & 7b — TwilioVoiceToolHandler routing, validation, and secret redaction', () => {
  // Story: TwilioVoiceToolHandler dials any valid E.164 destination via start_voice_call and interactive make_call, requires valid E.164 to with HTTP 400 fail-fast, and blocks conflicting one-way TwiML params
  // Asked: 2026-12-19 · Source: Feature Brief: Remove Allowed-Callers Restriction from Twilio Live Two-Way Voice
  // Catches: allow-list regressions blocking arbitrary valid E.164 destinations, omitting E.164 validation on missing/blank/invalid to, routing one-way make_call to the voice bridge, or accepting out-of-range timeouts
  it('routes interactive make_call and voice actions for any valid E.164 destination, inherits caller thread_id, and rejects missing/invalid to or conflicting inputs with 400', async () => {
    const { port, startCalls, stopCalls, callStartCalls } = makeFakeBridgePort();
    const handler = new TwilioVoiceToolHandler(() => port);
    const caller: TwilioCaller = { execution: makeValidExecutionContext({ thread_id: 'thread-auto-99' }) };

    // Action classification.
    expect(handler.handlesAction('twilio_start_voice_bridge', {})).toBe(true);
    expect(handler.handlesAction('make_call', { mode: ' INTERACTIVE ' })).toBe(true);
    expect(handler.handlesAction('make_call', { mode: 'one_way' })).toBe(false);
    expect(handler.handlesAction('make_call', {})).toBe(false);
    expect(handler.handlesAction('list_calls', {})).toBe(false);

    // start_voice_bridge inherits thread_id from caller execution when omitted.
    await handler.execute('twilio_start_voice_bridge', { accountId: 'acme', accountSid: ACCOUNT_SID }, caller);
    expect(startCalls[0].options).toMatchObject({
      accountId: 'acme',
      accountSid: ACCOUNT_SID,
      threadId: 'thread-auto-99',
    });

    // stop_voice_bridge passes optional reason.
    await handler.execute('stop_voice_bridge', { reason: 'done talking' }, caller);
    expect(stopCalls).toEqual(['done talking']);

    // start_voice_call accepts any valid E.164 destination with explicit timeoutSeconds & threadId.
    await handler.execute('start_voice_call', { to: SYNTHETIC_DEST_B, threadId: 'explicit-thread', timeoutSeconds: 45 }, caller);
    expect(callStartCalls[0].options).toMatchObject({
      to: SYNTHETIC_DEST_B,
      threadId: 'explicit-thread',
      timeoutSeconds: 45,
    });

    // make_call mode:"interactive" accepts any valid E.164 destination, maps `timeout` -> `timeoutSeconds`, and inherits caller thread_id.
    await handler.execute('make_call', { mode: 'interactive', to: SYNTHETIC_DEST_A, timeout: 30 }, caller);
    expect(callStartCalls[1].options).toMatchObject({
      to: SYNTHETIC_DEST_A,
      threadId: 'thread-auto-99',
      timeoutSeconds: 30,
    });

    // Conflicting one-way params on interactive make_call must fail 400.
    for (const conflict of [
      { mode: 'interactive', to: SYNTHETIC_DEST_A, url: 'https://example.invalid/twiml' },
      { mode: 'interactive', to: SYNTHETIC_DEST_A, twiml: '<Response><Say>Hi</Say></Response>' },
      { mode: 'interactive', to: SYNTHETIC_DEST_A, applicationSid: 'AP11111111111111111111111111111111' },
    ]) {
      await expect(handler.execute('make_call', conflict, caller))
        .rejects.toMatchObject({ status: 400 });
    }

    // Missing, blank, or invalid E.164 `to` fails fast with HTTP 400 for both start_voice_call and interactive make_call.
    for (const invalidToInput of [
      {},
      { to: '' },
      { to: '   ' },
      { to: '5550100100' },
      { to: '+05550100100' },
      { to: 'not-a-phone' },
    ]) {
      await expect(handler.execute('start_voice_call', invalidToInput, caller))
        .rejects.toMatchObject({ status: 400 });
      await expect(handler.execute('make_call', { mode: 'interactive', ...invalidToInput }, caller))
        .rejects.toMatchObject({ status: 400 });
    }

    // Invalid accountId, accountSid, and timeout bounds fail 400.
    await expect(handler.execute('start_voice_bridge', { accountId: '../bad' }, caller))
      .rejects.toMatchObject({ status: 400 });
    await expect(handler.execute('start_voice_bridge', { accountSid: 'ACshort' }, caller))
      .rejects.toMatchObject({ status: 400 });
    await expect(handler.execute('start_voice_call', { to: SYNTHETIC_DEST_A, timeoutSeconds: 0 }, caller))
      .rejects.toMatchObject({ status: 400 });
    await expect(handler.execute('start_voice_call', { to: SYNTHETIC_DEST_A, timeoutSeconds: 601 }, caller))
      .rejects.toMatchObject({ status: 400 });
    await expect(handler.execute('make_call', { mode: 'one_way', to: SYNTHETIC_DEST_A }, caller))
      .rejects.toMatchObject({ status: 400 });
    expect(callStartCalls).toHaveLength(2);
  });

  // Story: Agents cannot override owner-only Vault voice_forward_to settings through CLI tool arguments
  // Asked: 2026-12-19 · Source: Feature Brief: Remove Allowed-Callers Restriction from Twilio Live Two-Way Voice
  // Catches: an agent hijacking forwarding destination via start_voice_bridge, start_voice_call, or interactive make_call arguments
  it('rejects all forbidden forwarding policy override fields with HTTP 403 across start_voice_bridge, start_voice_call, and interactive make_call without echoing phone numbers', async () => {
    const { port, startCalls, callStartCalls } = makeFakeBridgePort();
    const handler = new TwilioVoiceToolHandler(() => port);
    const caller: TwilioCaller = { execution: makeValidExecutionContext() };

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { forwardToE164: SYNTHETIC_DEST_B },
      { voiceForwardTo: SYNTHETIC_DEST_B },
      { voice_forward_to: SYNTHETIC_DEST_B },
    ];

    for (const override of forbiddenPayloads) {
      for (const [action, base] of [
        ['start_voice_bridge', {}],
        ['start_voice_call', { to: SYNTHETIC_DEST_A }],
        ['make_call', { mode: 'interactive', to: SYNTHETIC_DEST_A }],
      ] as const) {
        let caught: TwilioError | undefined;
        try {
          await handler.execute(action, { ...base, ...override }, caller);
        } catch (err) {
          caught = err as TwilioError;
        }
        expect(caught, `${ action } with ${ Object.keys(override).join(',') }`).toBeInstanceOf(TwilioError);
        expect(caught?.status).toBe(403);
        expect(caught?.message).not.toContain(SYNTHETIC_DEST_B);
        expect(caught?.message).not.toContain(SYNTHETIC_DEST_A);
      }
    }

    expect(startCalls).toHaveLength(0);
    expect(callStartCalls).toHaveLength(0);
  });

  // Story: CLI voice tool outputs and mapped errors strip sensitive keys and redact webhook/stream/outbound tokens, Authorization headers, and API key SIDs
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: leaking voiceUrl, webhookToken, streamToken, outboundNonce, authToken, or SK key SIDs into agent-visible tool results or errors
  it('strips sensitive fields from outputs and redacts voice tokens and secrets in mapped errors', () => {
    const rawOutput = {
      running: true,
      publicHost: 'safe.trycloudflare.com',
      voiceUrl: 'https://safe.trycloudflare.com/twilio/voice/inbound/secretWebhook999',
      webhook_token: 'secretWebhook999',
      streamToken: 'secretStream888',
      outboundNonce: 'secretNonce777',
      auth_token: 'secretAuth666',
      apiKeySecret: 'secretKey555',
      'x-twilio-signature': 'sig12345',
      lastError: 'Failed GET https://safe.trycloudflare.com/twilio/voice/outbound/tokA/nonceB with Authorization: Bearer secretBearerToken',
      nested: {
        note: 'Stream wss://safe.trycloudflare.com/twilio/voice/stream/streamTokZ dropped',
        voice_url: 'https://safe.trycloudflare.com/twilio/voice/inbound/nestedTok',
      },
    };

    const sanitized = TwilioVoiceToolHandler.sanitizeOutput(rawOutput) as Record<string, unknown>;
    const serialized = JSON.stringify(sanitized);

    expect(sanitized.running).toBe(true);
    expect(sanitized.publicHost).toBe('safe.trycloudflare.com');
    expect(sanitized.voiceUrl).toBeUndefined();
    expect(sanitized.webhook_token).toBeUndefined();
    expect(sanitized.streamToken).toBeUndefined();
    expect(sanitized.outboundNonce).toBeUndefined();
    expect(sanitized.auth_token).toBeUndefined();
    expect(sanitized.apiKeySecret).toBeUndefined();
    expect(sanitized['x-twilio-signature']).toBeUndefined();

    for (const leaked of [
      'secretWebhook999',
      'secretStream888',
      'secretNonce777',
      'secretAuth666',
      'secretKey555',
      'sig12345',
      'tokA',
      'nonceB',
      'secretBearerToken',
      'streamTokZ',
      'nestedTok',
    ]) {
      expect(serialized).not.toContain(leaked);
    }

    // Error mapping preserves VaultBrokerError status + Retry-After and redacts SK SIDs + voice path tokens.
    const rateLimited = TwilioVoiceToolHandler.mapFailure(
      new VaultBrokerError('rate_limited', `429 for ${ FAKE_KEY_SID } /twilio/voice/inbound/secretErrTok`, 429, undefined, true, '22'),
    );
    expect(rateLimited).toBeInstanceOf(TwilioError);
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.retryAfter).toBe('22');
    expect(rateLimited.message).not.toContain(FAKE_KEY_SID);
    expect(rateLimited.message).not.toContain('secretErrTok');

    const statusErr = TwilioVoiceToolHandler.mapFailure(
      Object.assign(new Error(`Rejected /twilio/voice/outbound/tok1/nonce2 auth_token=superSecret ${ FAKE_KEY_SID }`), { status: 403 }),
    );
    expect(statusErr.status).toBe(403);
    expect(statusErr.message).not.toContain('tok1');
    expect(statusErr.message).not.toContain('nonce2');
    expect(statusErr.message).not.toContain('superSecret');
    expect(statusErr.message).not.toContain(FAKE_KEY_SID);
  });

  // ── Honest Wave 2 Bug Probe (WAVE2-BUG-2) ──────────────────────────────────
  // Story: CLI voice tool error and output redaction must also redact JSON-encoded Authorization headers and percent-encoded voice webhook URLs
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: leaking Basic/Bearer credentials inside serialized JSON headers (`{"authorization":"Basic ..."}`) or percent-encoded `/twilio/voice/inbound/<token>` paths in upstream error strings
  it('redacts JSON-encoded Authorization header credentials and percent-encoded voice webhook URLs in sanitizeErrorMessage() and sanitizeOutput()', () => {
    const jsonHeaderLeak = '{"authorization":"Basic dXNlcjpzZWNyZXQ=","x-twilio-signature":"sig999"}';
    const pctEncodedUrlLeak = 'Upstream rejected https%3A%2F%2Fsafe.trycloudflare.com%2Ftwilio%2Fvoice%2Finbound%2FsecretPathToken9876543210';

    const cleanedErr = TwilioVoiceToolHandler.sanitizeErrorMessage(`${ jsonHeaderLeak } ${ pctEncodedUrlLeak }`);
    expect(cleanedErr).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(cleanedErr).not.toContain('sig999');
    expect(cleanedErr).not.toContain('secretPathToken9876543210');

    const cleanedOut = JSON.stringify(TwilioVoiceToolHandler.sanitizeOutput({
      lastError: jsonHeaderLeak,
      warning: pctEncodedUrlLeak,
    }));
    expect(cleanedOut).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(cleanedOut).not.toContain('secretPathToken9876543210');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. TwilioWorker Dispatch & Vault Session Fencing (Stories 3, 7b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 3 & 7b — TwilioWorker dispatch and Vault session fencing', () => {
  // Story: TwilioWorker routes voice bridge tools and interactive make_call through TwilioVoiceToolHandler while routing one-way make_call through TwilioClient and forwarding combined AbortSignals
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#3, #7)
  // Catches: voice tools accidentally hitting TwilioClient.named(), one-way make_call hijacked by voice handler, or dropped AbortSignal/Retry-After propagation
  it('dispatches voice tools and interactive make_call through TwilioVoiceToolHandler while keeping one-way make_call on TwilioClient', async () => {
    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });

    try {
      const clientNamed = vi.fn(async () => ({ sid: CALL_SID, mode: 'one-way-rest' }));
      const fakeClient = { named: clientNamed } as unknown as TwilioClient;
      const { port, callStartCalls } = makeFakeBridgePort();
      const handler = new TwilioVoiceToolHandler(() => port);

      const callerAbort = new AbortController();
      const approvalAbort = new AbortController();
      const caller: TwilioCaller = {
        execution: makeValidExecutionContext(),
        signal: callerAbort.signal,
      };

      // Interactive make_call routes to voice bridge, NOT TwilioClient.named().
      const interactiveWorker = makeTwilioWorker('twilio_make_call', fakeClient, handler, caller);
      interactiveWorker.approvalSignal = approvalAbort.signal;
      const interactiveRes = await interactiveWorker.call({ mode: 'interactive', to: SYNTHETIC_DEST_B });
      expect(interactiveRes.success).toBe(true);
      expect(clientNamed).not.toHaveBeenCalled();
      expect(callStartCalls).toHaveLength(1);
      expect(callStartCalls[0].options.to).toBe(SYNTHETIC_DEST_B);
      const passedCaller = callStartCalls[0].caller as TwilioCaller;
      expect(passedCaller.signal?.aborted).toBe(false);
      callerAbort.abort();
      expect(passedCaller.signal?.aborted).toBe(true);

      // One-way make_call routes to TwilioClient.named(), NOT voice bridge.
      const oneWayWorker = makeTwilioWorker('twilio_make_call', fakeClient, handler, {
        execution: makeValidExecutionContext(),
      });
      const oneWayRes = await oneWayWorker.call({
        mode: 'one_way',
        to: SYNTHETIC_DEST_A,
        twiml: '<Response><Say>Ping</Say></Response>',
      });
      expect(oneWayRes.success).toBe(true);
      expect(clientNamed).toHaveBeenCalledTimes(1);
      expect(callStartCalls).toHaveLength(1);

      // Missing bridge port surfaces 503 failure cleanly through TwilioWorker.
      const unavailableWorker = makeTwilioWorker(
        'twilio_voice_bridge_status',
        fakeClient,
        new TwilioVoiceToolHandler(() => null),
        { execution: makeValidExecutionContext() },
      );
      const unavailableRes = await unavailableWorker.call({});
      expect(unavailableRes.success).toBe(false);
      expect((unavailableRes as { status?: number }).status).toBe(503);
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });

  // ── Honest Wave 2 Bug Probe (WAVE2-BUG-1) ──────────────────────────────────
  // Story: TwilioWorker + TwilioVoiceToolHandler must enforce Vault session fencing (reject missing, expired, foreign-scoped, or revalidation-denied callers with 403) on ALL voice bridge tools including voice_bridge_status, stop_voice_bridge, and already-running start_voice_bridge
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: unbound, expired, revoked, or non-Twilio-scoped callers bypassing Vault session fencing to read bridge status, kill an active phone call via stop_voice_bridge, or hijack boundThreadId on a running bridge
  it('enforces Vault session fencing (403 on missing, expired, foreign-scoped, or revoked caller) for voice_bridge_status, stop_voice_bridge, and start_voice_bridge', async () => {
    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });

    try {
      const fakeClient = { named: vi.fn() } as unknown as TwilioClient;
      const { port, stopCalls, startCalls } = makeFakeBridgePort();
      const handler = new TwilioVoiceToolHandler(() => port);

      // 1. Unbound TwilioWorker (no execution context) MUST be rejected with 403.
      const unboundStatus = makeTwilioWorker('twilio_voice_bridge_status', fakeClient, handler);
      const unboundStatusRes = await unboundStatus.call({});
      expect(unboundStatusRes.success).toBe(false);
      expect((unboundStatusRes as { status?: number }).status).toBe(403);

      // 2. Foreign-integration credential_scope (e.g. github) MUST NOT be able to stop an active Twilio call!
      const foreignStop = makeTwilioWorker('twilio_stop_voice_bridge', fakeClient, handler, {
        execution: makeValidExecutionContext({
          credential_scope: { integration_id: 'github' },
        }),
      });
      const foreignStopRes = await foreignStop.call({ reason: 'unauthorized-stop' });
      expect(foreignStopRes.success).toBe(false);
      expect((foreignStopRes as { status?: number }).status).toBe(403);
      expect(stopCalls).toHaveLength(0);

      // 3. Expired execution context MUST be rejected with 403.
      const expiredStop = makeTwilioWorker('twilio_stop_voice_bridge', fakeClient, handler, {
        execution: makeValidExecutionContext({
          exp: Math.floor(Date.now() / 1_000) - 60,
        }),
      });
      const expiredStopRes = await expiredStop.call({});
      expect(expiredStopRes.success).toBe(false);
      expect((expiredStopRes as { status?: number }).status).toBe(403);
      expect(stopCalls).toHaveLength(0);

      // 4. Revoked session (caller.revalidate throws 403) MUST be rejected BEFORE mutating a running bridge!
      const revokedStart = makeTwilioWorker('twilio_start_voice_bridge', fakeClient, handler, {
        execution: makeValidExecutionContext(),
        revalidate: async () => {
          throw new TwilioError(403, 'The Twilio session authorization expired.');
        },
      });
      const revokedStartRes = await revokedStart.call({ threadId: 'hijacked-thread' });
      expect(revokedStartRes.success).toBe(false);
      expect((revokedStartRes as { status?: number }).status).toBe(403);
      expect(startCalls).toHaveLength(0);
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });

  // Story: Invoking TwilioWorker.call() through real manifest schemas with undeclared forwarding policy override keys (direct, JSON string, or nested input wrapper) fails closed with HTTP 403 and never invokes the voice bridge
  // Asked: 2026-12-19 · Source: Feature Brief: Remove Allowed-Callers Restriction from Twilio Live Two-Way Voice
  // Catches: BaseTool.parseInput() silently stripping undeclared forwarding override keys so TwilioVoiceToolHandler never sees them and proceeds to start the bridge or place a call
  it('MF-1: rejects undeclared forwarding override keys with HTTP 403 through real TwilioWorker.call() for direct objects, JSON strings, and nested input wrappers', async () => {
    const savedDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      request: () => Promise.reject(new Error('unexpected approval request')),
      requiresApproval: () => Promise.resolve(false),
    });

    try {
      const clientNamed = vi.fn();
      const fakeClient = { named: clientNamed } as unknown as TwilioClient;
      const { port, startCalls, callStartCalls } = makeFakeBridgePort();
      const handler = new TwilioVoiceToolHandler(() => port);
      const caller: TwilioCaller = { execution: makeValidExecutionContext() };

      const forbiddenKeys = [
        'forwardToE164',
        'voiceForwardTo',
        'voice_forward_to',
      ] as const;

      const targets: Array<{ toolName: string; baseInput: Record<string, unknown> }> = [
        { toolName: 'twilio_start_voice_bridge', baseInput: {} },
        { toolName: 'twilio_start_voice_call', baseInput: { to: SYNTHETIC_DEST_A } },
        { toolName: 'twilio_make_call', baseInput: { mode: 'interactive', to: SYNTHETIC_DEST_A } },
      ];

      for (const { toolName, baseInput } of targets) {
        const worker = makeTwilioWorker(toolName, fakeClient, handler, caller);
        for (const key of forbiddenKeys) {
          const payloadObj = { ...baseInput, [key]: SYNTHETIC_DEST_B };
          const shapes: Array<{ label: string; raw: unknown }> = [
            { label: 'direct-object', raw: payloadObj },
            { label: 'json-string', raw: JSON.stringify(payloadObj) },
            { label: 'nested-input-object', raw: { input: payloadObj } },
            { label: 'nested-input-json-string', raw: JSON.stringify({ input: payloadObj }) },
          ];

          for (const { label, raw } of shapes) {
            const res = await worker.call(raw);
            expect(res.success, `${ toolName } ${ key } (${ label })`).toBe(false);
            expect((res as { status?: number }).status, `${ toolName } ${ key } (${ label }) status`).toBe(403);
            expect(String(res.result ?? ''), `${ toolName } ${ key } (${ label }) redaction`).not.toContain(SYNTHETIC_DEST_B);
          }
        }
      }

      expect(port.startBridge).not.toHaveBeenCalled();
      expect(port.startVoiceCall).not.toHaveBeenCalled();
      expect(startCalls).toHaveLength(0);
      expect(callStartCalls).toHaveLength(0);
      expect(clientNamed).not.toHaveBeenCalled();
    } finally {
      toolDecisionPort.register(savedDecisionPort);
    }
  });
});
