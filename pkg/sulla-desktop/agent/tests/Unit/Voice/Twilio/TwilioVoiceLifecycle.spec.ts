// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));

import { TwilioClient, type TwilioCaller } from '@pkg/agent/integrations/twilio/TwilioClient';
import { twilioToolManifests } from '@pkg/agent/tools/twilio/manifests';
import {
  TwilioVoiceBridgePortRegistry,
  type TwilioVoiceBridgePort,
} from '@pkg/agent/tools/twilio/TwilioVoiceBridgePort';
import { LocalVaultBrokerClient } from '@pkg/vault-broker';
import { OrtInferenceClient } from '@pkg/main/voice/inference/OrtInferenceClient';
import {
  TwilioNumberWebhookGuard,
  TwilioTunnelSupervisor,
  TwilioVoiceBridgeProviderRegistry,
  TwilioVoiceShutdownRegistry,
  type TwilioNumberApiAdapter,
} from '@pkg/main/voice/twilio/lifecycle';
import { TwilioVoiceDefaults } from '@pkg/main/voice/twilio/TwilioVoiceTypes';

const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const PHONE_SID = 'PN55555555555555555555555555555555';
const BUSINESS_NUMBER = '+15550100200';
const FORWARD_TO_NUMBER = '+15550100100';
const DYNAMIC_FORWARD_URL = TwilioVoiceDefaults.buildForwardTwimletUrl(FORWARD_TO_NUMBER);
const LIVE_INBOUND_URL = 'https://synthetic-tunnel.trycloudflare.com/twilio/voice/inbound/secretPathToken9876543210';

class FakeChildProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  pid: number;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killedSignals: (NodeJS.Signals | number | undefined)[] = [];
  autoExitOnSigterm: boolean;

  constructor(pid = 4242, autoExitOnSigterm = true) {
    super();
    this.pid = pid;
    this.autoExitOnSigterm = autoExitOnSigterm;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    if (signal === 'SIGTERM' && this.autoExitOnSigterm) {
      this.simulateExit(null, 'SIGTERM');
    } else if (signal === 'SIGKILL') {
      this.simulateExit(null, 'SIGKILL');
    }
    return true;
  }

  simulateExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
  }
}

afterEach(() => {
  TwilioVoiceBridgePortRegistry.clear();
  TwilioVoiceBridgeProviderRegistry.clear();
});

describe('Epic F Option B — TwilioVoiceDefaults dynamic forward Twimlet builder', () => {
  // Story: Voice defaults contain zero hardcoded personal phone numbers and build dynamic forward Twimlet URLs strictly from validated E.164 inputs
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: hardcoded personal phone defaults re-entering product code or malformed E.164/timeout producing broken Twimlet URLs
  it('builds dynamic forward Twimlet URLs from E.164 numbers, rejects invalid inputs, and exposes no hardcoded phone defaults', () => {
    expect('DEFAULT_ALLOWED_CALLER_E164' in TwilioVoiceDefaults).toBe(false);
    expect('DEFAULT_BUSINESS_NUMBER_E164' in TwilioVoiceDefaults).toBe(false);

    expect(TwilioVoiceDefaults.buildForwardTwimletUrl('+15550100100')).toBe(
      'https://twimlets.com/forward?PhoneNumber=%2B15550100100&Timeout=30',
    );
    expect(TwilioVoiceDefaults.buildForwardTwimletUrl('+15550100101', 45)).toBe(
      'https://twimlets.com/forward?PhoneNumber=%2B15550100101&Timeout=45',
    );

    expect(() => TwilioVoiceDefaults.buildForwardTwimletUrl('5550100100')).toThrow(/E\.164/);
    expect(() => TwilioVoiceDefaults.buildForwardTwimletUrl('+15550100100', 0)).toThrow(/timeoutSeconds/);
    expect(() => TwilioVoiceDefaults.buildForwardTwimletUrl('+15550100100', 601)).toThrow(/timeoutSeconds/);
    expect(() => TwilioVoiceDefaults.buildForwardTwimletUrl('+15550100100', 15.5)).toThrow(/timeoutSeconds/);
  });
});

describe('Epic F Story 2 & 8a — TwilioNumberWebhookGuard', () => {
  // Story: When voice_forward_to is configured (Case A), starting the bridge verifies the dynamic forward Twimlet voiceFallbackUrl (GET) BEFORE arming voiceUrl, and stopping restores pre-existing non-tunnel voiceUrl or dynamic forward Twimlet via a fresh caller
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2) & Epic F Option B
  // Catches: pointing voiceUrl at a tunnel without a verified forward fallback, using wrong HTTP method, or failing to restore voiceUrl cleanly on stop/quit
  it('Case A (voice_forward_to configured): verifies dynamic forward Twimlet (GET) before arming voiceUrl and restores with a fresh caller', async () => {
    const updateCalls: Array<{ input: Record<string, unknown>; caller: unknown }> = [];
    const api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [
          {
            sid: PHONE_SID,
            account_sid: ACCOUNT_SID,
            phone_number: BUSINESS_NUMBER,
            voice_url: 'https://stale-old.trycloudflare.com/twilio/voice/inbound/oldtok',
            voice_method: 'POST',
            voice_fallback_url: '',
            voice_fallback_method: 'POST',
          },
        ],
      })),
      updateNumber: vi.fn(async (input, caller) => {
        updateCalls.push({ input: { ...input }, caller });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? DYNAMIC_FORWARD_URL,
          voice_fallback_url: input.voiceFallbackUrl ?? DYNAMIC_FORWARD_URL,
        };
      }),
    };

    const freshRestoreCaller = { id: 'fresh-restore-caller' };
    const createRestoreCaller = vi.fn(async () => freshRestoreCaller);
    const guard = new TwilioNumberWebhookGuard({
      twilioApi: api,
      createRestoreCaller,
      forwardToE164: FORWARD_TO_NUMBER,
    });

    const originalCaller = { id: 'session-caller' };
    const resolved = await guard.resolvePhoneNumberSid({
      accountId: 'acc-1',
      phoneNumberE164: BUSINESS_NUMBER,
      caller: originalCaller,
    });
    expect(resolved).toEqual({
      phoneNumberSid: PHONE_SID,
      accountSid: ACCOUNT_SID,
      phoneNumber: BUSINESS_NUMBER,
      existingWebhook: {
        nonTunnelVoiceMethod: 'POST',
        nonTunnelVoiceFallbackMethod: 'POST',
        hadStaleTunnelVoiceUrl: true,
        hadStaleTunnelFallbackUrl: false,
      },
    });

    const armed = await guard.armVoiceWebhook({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: originalCaller,
    });
    expect(armed).toEqual({ phoneNumberSid: PHONE_SID, voiceFallbackVerified: true });

    // Strict two-step order: step 1 sets ONLY voiceFallbackUrl (GET); step 2 sets voiceUrl AFTER fallback verification.
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[0].input).toEqual({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      voiceFallbackUrl: DYNAMIC_FORWARD_URL,
      voiceFallbackMethod: 'GET',
    });
    expect(updateCalls[0].input.voiceUrl).toBeUndefined();
    expect(updateCalls[1].input.voiceUrl).toBe(LIVE_INBOUND_URL);
    expect(updateCalls[1].input.voiceFallbackUrl).toBe(DYNAMIC_FORWARD_URL);
    expect(updateCalls[1].input.voiceFallbackMethod).toBe('GET');

    // Restore mints a fresh caller (ignoring stale session caller) and restores stale/blank URLs to dynamic forward Twimlet (GET).
    const restored = await guard.restoreNumberWebhook({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      caller: originalCaller,
      reason: 'desktop-shutdown',
    });
    expect(restored).toEqual({ restored: true });
    expect(createRestoreCaller).toHaveBeenCalledTimes(1);
    expect(updateCalls[2].caller).toBe(freshRestoreCaller);
    expect(updateCalls[2].input).toEqual({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      voiceUrl: DYNAMIC_FORWARD_URL,
      voiceMethod: 'GET',
      voiceFallbackUrl: DYNAMIC_FORWARD_URL,
      voiceFallbackMethod: 'GET',
    });

    // When a pre-existing non-tunnel voiceUrl was captured in Case A, restore preserves that non-tunnel voiceUrl verbatim!
    const preExistingRestore = await guard.restoreNumberWebhook({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      caller: originalCaller,
      existingWebhook: {
        nonTunnelVoiceUrl: 'https://pbx.example.test/voice',
        nonTunnelVoiceMethod: 'POST',
        nonTunnelVoiceFallbackMethod: 'POST',
        hadStaleTunnelVoiceUrl: false,
        hadStaleTunnelFallbackUrl: false,
      },
    });
    expect(preExistingRestore).toEqual({ restored: true });
    expect(updateCalls[3].input).toEqual({
      accountId: 'acc-1',
      phoneNumberSid: PHONE_SID,
      voiceUrl: 'https://pbx.example.test/voice',
      voiceMethod: 'POST',
      voiceFallbackUrl: DYNAMIC_FORWARD_URL,
      voiceFallbackMethod: 'GET',
    });
  });

  // Story: When voice_forward_to is blank (Case B), the webhook guard snapshots pre-existing non-tunnel webhooks, preserves them safely, clears stale tunnel URLs to "", and restores verbatim on stop/quit
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: overwriting an existing business webhook when voice_forward_to is blank, leaving stale trycloudflare URLs armed on stop, or failing to temporarily backstop voiceFallbackUrl with pre-existing voiceUrl
  it('Case B (voice_forward_to blank): preserves existing non-tunnel webhooks verbatim and clears stale tunnel URLs to empty string on restore', async () => {
    // Subcase B1: Both non-tunnel voiceUrl and voiceFallbackUrl exist -> fallback preserved untouched, both restored verbatim.
    const b1Updates: Array<Record<string, unknown>> = [];
    const b1Api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://pbx.example.test/inbound',
          voice_method: 'GET',
          voice_fallback_url: 'https://pbx.example.test/fallback',
          voice_fallback_method: 'POST',
        }],
      })),
      updateNumber: vi.fn(async (input) => {
        b1Updates.push({ ...input });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? 'https://pbx.example.test/inbound',
          voice_fallback_url: input.voiceFallbackUrl ?? 'https://pbx.example.test/fallback',
        };
      }),
    };
    const b1Guard = new TwilioNumberWebhookGuard({ twilioApi: b1Api });
    const b1Resolved = await b1Guard.resolvePhoneNumberSid({ phoneNumberE164: BUSINESS_NUMBER, caller: {} });
    expect(b1Resolved.existingWebhook).toEqual({
      nonTunnelVoiceUrl: 'https://pbx.example.test/inbound',
      nonTunnelVoiceMethod: 'GET',
      nonTunnelVoiceFallbackUrl: 'https://pbx.example.test/fallback',
      nonTunnelVoiceFallbackMethod: 'POST',
      hadStaleTunnelVoiceUrl: false,
      hadStaleTunnelFallbackUrl: false,
    });

    const b1Armed = await b1Guard.armVoiceWebhook({
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: {},
    });
    expect(b1Armed).toEqual({ phoneNumberSid: PHONE_SID, voiceFallbackVerified: true });
    expect(b1Updates).toHaveLength(1);
    expect(b1Updates[0]).toEqual({
      accountId: undefined,
      phoneNumberSid: PHONE_SID,
      voiceUrl: LIVE_INBOUND_URL,
      voiceMethod: 'POST',
    });

    const b1Restored = await b1Guard.restoreNumberWebhook({ phoneNumberSid: PHONE_SID, caller: {} });
    expect(b1Restored).toEqual({ restored: true });
    expect(b1Updates[1]).toEqual({
      accountId: undefined,
      phoneNumberSid: PHONE_SID,
      voiceUrl: 'https://pbx.example.test/inbound',
      voiceMethod: 'GET',
      voiceFallbackUrl: 'https://pbx.example.test/fallback',
      voiceFallbackMethod: 'POST',
    });

    // Subcase B2: Pre-existing non-tunnel voiceUrl with blank fallback -> temporarily verifies it as voiceFallbackUrl, then restores voiceUrl and clears fallback to "".
    const b2Updates: Array<Record<string, unknown>> = [];
    const b2Api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://pbx.example.test/only-voice',
          voice_method: 'GET',
          voice_fallback_url: '',
        }],
      })),
      updateNumber: vi.fn(async (input) => {
        b2Updates.push({ ...input });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? '',
          voice_fallback_url: input.voiceFallbackUrl ?? '',
        };
      }),
    };
    const b2Guard = new TwilioNumberWebhookGuard({ twilioApi: b2Api });
    await b2Guard.resolvePhoneNumberSid({ phoneNumberE164: BUSINESS_NUMBER, caller: {} });
    const b2Armed = await b2Guard.armVoiceWebhook({
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: {},
    });
    expect(b2Armed).toEqual({ phoneNumberSid: PHONE_SID, voiceFallbackVerified: true });
    expect(b2Updates).toHaveLength(2);
    expect(b2Updates[0]).toMatchObject({
      voiceFallbackUrl: 'https://pbx.example.test/only-voice',
      voiceFallbackMethod: 'GET',
    });
    expect(b2Updates[1]).toMatchObject({ voiceUrl: LIVE_INBOUND_URL, voiceMethod: 'POST' });

    const b2Restored = await b2Guard.restoreNumberWebhook({ phoneNumberSid: PHONE_SID, caller: {} });
    expect(b2Restored).toEqual({ restored: true });
    expect(b2Updates[2]).toMatchObject({
      voiceUrl: 'https://pbx.example.test/only-voice',
      voiceMethod: 'GET',
      voiceFallbackUrl: '',
      voiceFallbackMethod: 'POST',
    });

    // Subcase B3: Stale *.trycloudflare.com URLs with no voice_forward_to -> arms voiceUrl (voiceFallbackVerified: false) and clears stale tunnel URLs to "" on restore.
    const b3Updates: Array<Record<string, unknown>> = [];
    const b3Api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://old-tunnel.trycloudflare.com/twilio/voice/inbound/stale1',
          voice_fallback_url: 'https://old-tunnel.trycloudflare.com/fallback',
        }],
      })),
      updateNumber: vi.fn(async (input) => {
        b3Updates.push({ ...input });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? '',
          voice_fallback_url: input.voiceFallbackUrl ?? '',
        };
      }),
    };
    const b3Guard = new TwilioNumberWebhookGuard({ twilioApi: b3Api });
    const b3Resolved = await b3Guard.resolvePhoneNumberSid({ phoneNumberE164: BUSINESS_NUMBER, caller: {} });
    expect(b3Resolved.existingWebhook.hadStaleTunnelVoiceUrl).toBe(true);
    expect(b3Resolved.existingWebhook.hadStaleTunnelFallbackUrl).toBe(true);
    expect(b3Resolved.existingWebhook.nonTunnelVoiceUrl).toBeUndefined();

    const b3Armed = await b3Guard.armVoiceWebhook({
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: {},
    });
    expect(b3Armed).toEqual({ phoneNumberSid: PHONE_SID, voiceFallbackVerified: false });
    expect(b3Updates).toHaveLength(1);

    const b3Restored = await b3Guard.restoreNumberWebhook({ phoneNumberSid: PHONE_SID, caller: {} });
    expect(b3Restored).toEqual({ restored: true });
    expect(b3Updates[1]).toMatchObject({
      voiceUrl: '',
      voiceFallbackUrl: '',
    });
  });

  // Story: Business forwarding is never put at risk when fallback verification fails, canonical URL is a tunnel, or restore times out/fails
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #8)
  // Catches: arming voiceUrl when Twilio does not echo voice_fallback_url, accepting trycloudflare as fallback, or crashing shutdown on restore timeout
  it('refuses to arm voiceUrl when fallback verification fails, rejects tunnel fallback URLs, and never throws from restoreToForwardUrl', async () => {
    const updateNumber = vi.fn(async () => ({
      sid: PHONE_SID,
      voice_fallback_url: 'https://wrong.example.com/fallback',
    }));
    const api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [
          { sid: PHONE_SID, phone_number: BUSINESS_NUMBER },
          { sid: 'PN66666666666666666666666666666666', phone_number: BUSINESS_NUMBER },
        ],
      })),
      updateNumber,
    };

    // Rejects trycloudflare, /twilio/voice/... webhook paths, or http:// canonicalForwardUrl.
    expect(() => new TwilioNumberWebhookGuard({
      twilioApi: api,
      canonicalForwardUrl: 'https://ephemeral.trycloudflare.com/forward',
    })).toThrow(/trycloudflare/);
    expect(() => new TwilioNumberWebhookGuard({
      twilioApi: api,
      canonicalForwardUrl: 'https://example.test/twilio/voice/inbound/tok',
    })).toThrow(/Twilio voice bridge webhook/);
    expect(() => new TwilioNumberWebhookGuard({
      twilioApi: api,
      canonicalForwardUrl: 'http://twimlets.com/forward',
    })).toThrow(/https:/);

    const guard = new TwilioNumberWebhookGuard({
      twilioApi: api,
      forwardToE164: FORWARD_TO_NUMBER,
      restoreTimeoutMs: 40,
    });

    // Refuses ambiguous duplicate phone number records.
    await expect(guard.resolvePhoneNumberSid({ phoneNumberE164: BUSINESS_NUMBER, caller: {} })).rejects.toThrow(/Multiple/);

    // Refuses step 2 (setting voiceUrl) when step 1 did not verify voice_fallback_url.
    await expect(guard.armVoiceWebhook({
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: {},
    })).rejects.toThrow(/Refusing to arm voiceUrl/);
    expect(updateNumber).toHaveBeenCalledTimes(1);

    // Restore timeout resolves to { restored: false } without throwing or causing unhandled rejection.
    const hangingApi: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(),
      updateNumber: vi.fn(() => new Promise(() => undefined)),
    };
    const timeoutGuard = new TwilioNumberWebhookGuard({
      twilioApi: hangingApi,
      forwardToE164: FORWARD_TO_NUMBER,
      restoreTimeoutMs: 30,
    });
    const timedOutResult = await timeoutGuard.restoreToForwardUrl({
      phoneNumberSid: PHONE_SID,
      caller: {},
    });
    expect(timedOutResult.restored).toBe(false);
    expect(timedOutResult.error).toMatch(/Timed out/);
  });

  // Story: Errors thrown while arming voiceUrl never leak the live inbound webhook path token, even when percent-encoded in form bodies
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: Twilio or broker error messages echoing percent-encoded VoiceUrl=... exposing the secret webhook path token
  it('redacts percent-encoded liveInboundWebhookUrl from armVoiceWebhook error messages', async () => {
    let callCount = 0;
    const api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(),
      updateNumber: vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          return { sid: PHONE_SID, voice_fallback_url: DYNAMIC_FORWARD_URL };
        }
        throw new Error(`Twilio 400 rejected VoiceUrl=${ encodeURIComponent(LIVE_INBOUND_URL) }`);
      }),
    };

    const guard = new TwilioNumberWebhookGuard({ twilioApi: api, forwardToE164: FORWARD_TO_NUMBER });
    let caughtMessage = '';
    try {
      await guard.armVoiceWebhook({
        phoneNumberSid: PHONE_SID,
        liveInboundWebhookUrl: LIVE_INBOUND_URL,
        caller: {},
      });
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }

    expect(caughtMessage).toContain('Failed to arm voiceUrl');
    expect(caughtMessage).not.toContain('secretPathToken9876543210');
  });

  // Story: Trailing FQDN dots on trycloudflare.com URLs are classified as tunnel URLs (rejected for fallback and treated as stale) and Case B3 arming immediately clears stale tunnel voiceFallbackUrl to ""
  // Asked: 2026-12-18 · Source: Epic F Option B Opus Review Fix SF-4 (PR #4310)
  // Catches: trailing-dot FQDN bypass (`https://abc.trycloudflare.com./hook`) evading tunnel detection, or Case B3 leaving a dead tunnel URL in voiceFallbackUrl until bridge stop
  it('SF-4: classifies trailing-dot trycloudflare FQDN URLs as tunnel URLs and clears voiceFallbackUrl="" during Case B3 arming', async () => {
    const updates: Array<Record<string, unknown>> = [];
    const api: TwilioNumberApiAdapter = {
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://abc.trycloudflare.com./hook',
          voice_fallback_url: 'https://abc.trycloudflare.com./fallback',
        }],
      })),
      updateNumber: vi.fn(async (input) => {
        updates.push({ ...input });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? '',
          voice_fallback_url: input.voiceFallbackUrl ?? '',
        };
      }),
    };

    // Trailing-dot trycloudflare URLs are rejected as canonicalForwardUrl.
    expect(() => new TwilioNumberWebhookGuard({
      twilioApi: api,
      canonicalForwardUrl: 'https://abc.trycloudflare.com./hook',
    })).toThrow(/trycloudflare/);
    expect(() => new TwilioNumberWebhookGuard({
      twilioApi: api,
      canonicalForwardUrl: 'https://trycloudflare.com./hook',
    })).toThrow(/trycloudflare/);

    // resolvePhoneNumberSid classifies trailing-dot trycloudflare voice_url and voice_fallback_url as stale tunnel URLs.
    const guard = new TwilioNumberWebhookGuard({ twilioApi: api });
    const resolved = await guard.resolvePhoneNumberSid({ phoneNumberE164: BUSINESS_NUMBER, caller: {} });
    expect(resolved.existingWebhook.hadStaleTunnelVoiceUrl).toBe(true);
    expect(resolved.existingWebhook.hadStaleTunnelFallbackUrl).toBe(true);
    expect(resolved.existingWebhook.nonTunnelVoiceUrl).toBeUndefined();
    expect(resolved.existingWebhook.nonTunnelVoiceFallbackUrl).toBeUndefined();

    // Case B3 arming immediately clears stale tunnel voiceFallbackUrl to '' instead of leaving it armed.
    const armed = await guard.armVoiceWebhook({
      phoneNumberSid: PHONE_SID,
      liveInboundWebhookUrl: LIVE_INBOUND_URL,
      caller: {},
    });
    expect(armed).toEqual({ phoneNumberSid: PHONE_SID, voiceFallbackVerified: false });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toEqual({
      accountId: undefined,
      phoneNumberSid: PHONE_SID,
      voiceUrl: LIVE_INBOUND_URL,
      voiceMethod: 'POST',
      voiceFallbackUrl: '',
    });
  });
});

describe('Epic F Story 2 — TwilioClient & manifests voiceFallbackUrl support', () => {
  // Story: TwilioClient.update_number sends VoiceFallbackUrl and VoiceFallbackMethod to Twilio so the webhook guard can arm fail-safe forwarding
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2)
  // Catches: TwilioClient silently dropping voiceFallbackUrl/voiceFallbackMethod or missing manifest parameters
  it('sends VoiceFallbackUrl and uppercased VoiceFallbackMethod on update_number and exposes both on number manifests', async () => {
    const executedRequests: Array<{ url: string; body?: unknown }> = [];
    const broker = new LocalVaultBrokerClient(
      'https://127.0.0.1',
      { serviceId: 'synthetic-desktop', serviceToken: 'synthetic-token' },
      async () => Response.json({ ok: true }),
    );
    vi.spyOn(broker, 'integrationMetadataForAgent').mockResolvedValue({
      integrationId: 'twilio',
      activeAccountId: 'twilio-acc-1',
      accounts: [{
        accountId: 'twilio-acc-1',
        label: 'Acme',
        connected: true,
        credentialRequired: true,
        active: true,
        revision: 1,
        properties: {
          account_sid: ACCOUNT_SID,
          friendly_name: 'Acme',
          default_from: BUSINESS_NUMBER,
          region: 'us1',
          has_api_key: 'true',
          has_auth_token: 'true',
          usable: 'true',
        },
      }],
    });
    vi.spyOn(broker, 'execute').mockImplementation(async (req) => {
      executedRequests.push({ url: req.url, body: req.body });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          sid: PHONE_SID,
          voice_fallback_url: DYNAMIC_FORWARD_URL,
          voice_fallback_method: 'GET',
        },
      };
    });

    const trustedExecution = {
      sub: '01234567-89ab-4000-a000-0123456789ab',
      agent_id: 'synthetic-agent',
      pod_id: 'synthetic-pod',
      exp: Number.MAX_SAFE_INTEGER,
      thread_id: 'synthetic-thread',
      request_id: 'synthetic-request',
      jti: 'synthetic-jti',
      job_id: 'synthetic-job',
      scopes: ['twilio/*'],
      credential_scope: { integration_id: 'twilio' },
    } as NonNullable<TwilioCaller['execution']>;

    const client = new TwilioClient({
      broker,
      context: async (caller, accountId) => ({
        ...(caller.execution ?? trustedExecution),
        credential_scope: {
          integration_id: 'twilio',
          ...(accountId ? { account_id: accountId } : {}),
        },
      }),
    });
    const caller: TwilioCaller = { execution: trustedExecution };

    await client.named('update_number', {
      accountId: 'twilio-acc-1',
      phoneNumberSid: PHONE_SID,
      voiceFallbackUrl: DYNAMIC_FORWARD_URL,
      voiceFallbackMethod: 'get',
    }, caller);

    expect(executedRequests).toHaveLength(1);
    const body = executedRequests[0].body as Record<string, string> | string | undefined;
    if (typeof body === 'string') {
      const sentParams = new URLSearchParams(body);
      expect(sentParams.get('VoiceFallbackUrl')).toBe(DYNAMIC_FORWARD_URL);
      expect(sentParams.get('VoiceFallbackMethod')).toBe('GET');
    } else {
      expect(body).toEqual(expect.objectContaining({
        VoiceFallbackUrl: DYNAMIC_FORWARD_URL,
        VoiceFallbackMethod: 'GET',
      }));
    }

    // Allows clearing voiceFallbackUrl via empty string.
    await client.named('update_number', {
      accountId: 'twilio-acc-1',
      phoneNumberSid: PHONE_SID,
      voiceFallbackUrl: '',
    }, caller);
    expect(executedRequests).toHaveLength(2);
    const clearBody = executedRequests[1].body as Record<string, string> | string | undefined;
    if (typeof clearBody === 'string') {
      expect(new URLSearchParams(clearBody).get('VoiceFallbackUrl')).toBe('');
    } else {
      expect(clearBody).toEqual(expect.objectContaining({ VoiceFallbackUrl: '' }));
    }

    // Invalid fallback method is rejected before calling broker.
    await expect(client.named('update_number', {
      accountId: 'twilio-acc-1',
      phoneNumberSid: PHONE_SID,
      voiceFallbackMethod: 'DELETE',
    }, caller)).rejects.toThrow(/voiceFallbackMethod/);

    // Manifests for update_number and buy_number declare voiceFallbackUrl & voiceFallbackMethod.
    const updateManifest = twilioToolManifests.find(m => m.name === 'twilio_update_number');
    const buyManifest = twilioToolManifests.find(m => m.name === 'twilio_buy_number');
    expect(updateManifest?.schemaDef.voiceFallbackUrl).toBeDefined();
    expect(updateManifest?.schemaDef.voiceFallbackMethod).toBeDefined();
    expect(buyManifest?.schemaDef.voiceFallbackUrl).toBeDefined();
    expect(buyManifest?.schemaDef.voiceFallbackMethod).toBeDefined();
  });
});

describe('Epic F Story 2 & 8a — TwilioTunnelSupervisor', () => {
  // Story: cloudflared launches against loopback, reports its trycloudflare origin, detects unexpected exits, and terminates cleanly with SIGTERM->SIGKILL fallback
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #8)
  // Catches: orphaned cloudflared processes, missed unexpected crashes, or failed startup cleanup
  it('starts cloudflared, handles unexpected exits, escalates SIGTERM to SIGKILL on stubborn exit, and keeps stop() idempotent', async () => {
    const spawned: FakeChildProcess[] = [];
    const spawnProcess = vi.fn((_bin: string, _args: readonly string[]) => {
      const proc = new FakeChildProcess(5000 + spawned.length, spawned.length === 0);
      spawned.push(proc);
      queueMicrotask(() => {
        proc.stderr.write('INF |  https://demo-voice-bridge.trycloudflare.com  |\n');
      });
      return proc as unknown as ChildProcess;
    });

    const supervisor = new TwilioTunnelSupervisor({
      ensureBinary: async () => '/usr/local/bin/cloudflared',
      spawnProcess: spawnProcess as never,
      startupTimeoutMs: 500,
      killGraceMs: 30,
    });

    const unexpectedExits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
    const started = await supervisor.start(19443, {
      onUnexpectedExit: info => unexpectedExits.push({ code: info.code, signal: info.signal }),
    });
    expect(started).toEqual({ publicOrigin: 'https://demo-voice-bridge.trycloudflare.com', pid: 5000 });
    expect(supervisor.isRunning()).toBe(true);
    expect(spawnProcess).toHaveBeenCalledWith(
      '/usr/local/bin/cloudflared',
      ['tunnel', '--url', 'http://127.0.0.1:19443', '--no-autoupdate'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    // Double start while running rejects without spawning a second process.
    await expect(supervisor.start(19443)).rejects.toThrow(/already starting or running/);
    expect(spawned).toHaveLength(1);

    // Unexpected child exit notifies callback and clears state.
    spawned[0].simulateExit(1, null);
    expect(unexpectedExits).toEqual([{ code: 1, signal: null }]);
    expect(supervisor.isRunning()).toBe(false);
    expect(supervisor.getPublicOrigin()).toBeNull();

    // Restart with a stubborn child that ignores SIGTERM -> stop() escalates to SIGKILL.
    await supervisor.start(19444);
    expect(spawned).toHaveLength(2);
    await supervisor.stop();
    await supervisor.stop(); // idempotent double stop
    expect(spawned[1].killedSignals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(supervisor.isRunning()).toBe(false);
  });

  // Story: Stopping the tunnel while cloudflared binary resolution is still in flight must never spawn an orphaned cloudflared process afterward
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #8)
  // Catches: stop() clearing this.stopping before ensureBinary() resolves, causing start() to spawn an unmanaged cloudflared process after stop() finished
  it('cancels startup cleanly without spawning cloudflared if stop() completes while ensureBinary() is pending', async () => {
    let resolveBinary!: (path: string) => void;
    const ensureBinary = vi.fn(() => new Promise<string>((resolve) => {
      resolveBinary = resolve;
    }));
    const spawnProcess = vi.fn(() => new FakeChildProcess(9999) as unknown as ChildProcess);

    const supervisor = new TwilioTunnelSupervisor({
      ensureBinary,
      spawnProcess: spawnProcess as never,
      startupTimeoutMs: 500,
    });

    const startPromise = supervisor.start(19500);
    // Prevent Node unhandledRejection warning before we assert rejection below.
    startPromise.catch(() => undefined);

    // Stop is called while ensureBinary() is still pending.
    await supervisor.stop();

    // Now ensureBinary() resolves — start() must reject and NEVER spawn cloudflared.
    resolveBinary('/usr/local/bin/cloudflared');
    await expect(startPromise).rejects.toThrow(/cancelled|stopped|aborted/i);
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(supervisor.isRunning()).toBe(false);
  });
});

describe('Epic F Story 2 & 8a — Shutdown Registry, ORT Dispose & Bridge Registries', () => {
  // Story: Desktop shutdown runs all voice teardown handlers in parallel within a bounded timeout without crashing when one fails
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #8)
  // Catches: one failing or hanging teardown handler blocking Desktop quit or stranding other cleanup hooks
  it('executes shutdown handlers in parallel, isolates failures, respects timeout, and protects replacement registrations', async () => {
    const registry = new TwilioVoiceShutdownRegistry();
    const order: string[] = [];

    const unregFirst = registry.register('bridge', async () => { order.push('old'); });
    registry.register('bridge', async () => { order.push('new'); });
    // Calling old unregister must NOT remove the newer handler registered under the same id.
    unregFirst();
    registry.register('failing', async () => { throw new Error('boom'); });

    const summary = await registry.shutdownAll(500);
    expect(summary).toEqual({ total: 2, succeeded: 1, failed: 1, timedOut: false });
    expect(order).toEqual(['new']);
    expect(registry.size).toBe(0);

    // Hanging handler triggers timedOut=true and still clears registry.
    registry.register('hanging', () => new Promise(() => undefined));
    const timedOut = await registry.shutdownAll(25);
    expect(timedOut).toEqual({ total: 1, succeeded: 0, failed: 0, timedOut: true });
    expect(registry.size).toBe(0);
  });

  // Story: Disposing the ORT voice inference client kills its forked utility process cleanly and rejects in-flight and future requests
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #8)
  // Catches: orphaned ONNX worker processes or hanging promises after voice bridge shutdown
  it('disposes OrtInferenceClient idempotently, rejects pending/future infer() calls, and kills the utility process once', async () => {
    const kill = vi.fn();
    const child = { postMessage: vi.fn(), on: vi.fn(), kill };
    const spawn = vi.fn(() => child);
    const client = new OrtInferenceClient('/synthetic/voiceInferenceProcess.js', 5_000, 3, 1, spawn);

    const pending = client.infer({
      operation: 'vad-chunk',
      modelPath: '/synthetic/silero.onnx',
      audio: new Float32Array(512),
    });

    client.dispose();
    client.dispose(); // idempotent second call

    await expect(pending).rejects.toThrow('OrtInferenceClient disposed');
    expect(kill).toHaveBeenCalledTimes(1);

    await expect(client.infer({
      operation: 'vad-chunk',
      modelPath: '/synthetic/silero.onnx',
      audio: new Float32Array(512),
    })).rejects.toThrow('OrtInferenceClient disposed');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // Story: Decoupled bridge registries bind and clear Desktop main providers for agent CLI tools cleanly
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2)
  // Catches: stale bridge port/provider references persisting across restart or clear
  it('registers, retrieves, and clears TwilioVoiceBridgePortRegistry and TwilioVoiceBridgeProviderRegistry cleanly', () => {
    const fakePort: TwilioVoiceBridgePort = {
      startBridge: vi.fn(),
      stopBridge: vi.fn(),
      getStatus: vi.fn(),
      startVoiceCall: vi.fn(),
    };

    expect(TwilioVoiceBridgePortRegistry.get()).toBeNull();
    TwilioVoiceBridgePortRegistry.register(fakePort);
    expect(TwilioVoiceBridgePortRegistry.get()).toBe(fakePort);
    TwilioVoiceBridgePortRegistry.clear();
    expect(TwilioVoiceBridgePortRegistry.get()).toBeNull();

    const fakeProvider = { name: 'synthetic-provider' };
    expect(TwilioVoiceBridgeProviderRegistry.getProvider()).toBeNull();
    TwilioVoiceBridgeProviderRegistry.setProvider(fakeProvider);
    expect(TwilioVoiceBridgeProviderRegistry.getProvider()).toBe(fakeProvider);
    TwilioVoiceBridgeProviderRegistry.clear();
    expect(TwilioVoiceBridgeProviderRegistry.getProvider()).toBeNull();
  });
});
