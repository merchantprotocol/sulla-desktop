// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { TwilioVoiceBridgePortRegistry } from '@pkg/agent/tools/twilio/TwilioVoiceBridgePort';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import type {
  SemanticEndOfTurn,
  SpeechToText,
  TranscriptEvent,
  VadEvent,
} from '@pkg/main/voice/engine/VoiceEngines';
import {
  G711MulawCodec,
  SileroFrameBuffer,
} from '@pkg/main/voice/twilio/audio';
import {
  TwilioCallSessionController,
  TwilioChatTurnRunner,
  TwilioVoiceBridgeBootstrap,
  TwilioVoiceBridgeService,
  TwilioVoicePlaybackPacer,
  type TwilioCallVadPort,
  type TwilioChatAbortHandle,
  type TwilioChatBusMessage,
  type TwilioChatGraphHandle,
  type TwilioChatGraphState,
  type TwilioChatMessageBus,
  type TwilioPlaybackSessionPort,
  type TwilioPlaybackTimer,
  type TwilioPlaybackTtsPort,
  type TwilioTunnelSupervisorPort,
  type TwilioVoiceBridgeTwilioApi,
  type TwilioVoiceCallRuntime,
  type TwilioVoiceHttpServerPort,
  type TwilioVoiceRuntimeFactory,
} from '@pkg/main/voice/twilio/bridge';
import {
  TwilioNumberWebhookGuard,
  TwilioVoiceBridgeProviderRegistry,
  TwilioVoiceShutdownRegistry,
  type TwilioTunnelStartOptions,
  type TwilioTunnelUnexpectedExitInfo,
} from '@pkg/main/voice/twilio/lifecycle';
import {
  TwilioMediaStreamSession,
  TwilioVoiceHttpServer,
  type TwilioMediaStreamSessionHandlers,
} from '@pkg/main/voice/twilio/protocol';
import {
  TwilioVoiceDefaults,
  type TwilioStreamTokenBinding,
  type TwilioVoiceLogger,
} from '@pkg/main/voice/twilio/TwilioVoiceTypes';

const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const PHONE_SID = 'PN11111111111111111111111111111111';
const CALL_SID = 'CA11111111111111111111111111111111';
const CALL_SID_2 = 'CA22222222222222222222222222222222';
const STREAM_SID = 'MZ11111111111111111111111111111111';
const STREAM_SID_2 = 'MZ22222222222222222222222222222222';
const BUSINESS_NUMBER = '+15550100200';
const ALLOWED_CALLER = '+15550100100';
const ALLOWED_CALLER_2 = '+15550100101';
const OTHER_CALLER = '+15550100999';
const PUBLIC_ORIGIN = 'https://synthetic-bridge-loopback.trycloudflare.com';
const CANONICAL_FORWARD = TwilioVoiceDefaults.buildForwardTwimletUrl(ALLOWED_CALLER);

function buildSyntheticWav(sampleRate: number, durationMs: number, amplitude = 8000): Buffer {
  const sampleCount = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

function encodeMulawToneBase64(sampleCount8k: number, amplitude = 12_000): string {
  const codec = new G711MulawCodec();
  const pcm = new Int16Array(sampleCount8k);
  for (let i = 0; i < sampleCount8k; i++) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 8000) * amplitude);
  }
  return Buffer.from(codec.encode(pcm)).toString('base64');
}

function createFakeTimer() {
  let nextId = 1;
  const pending = new Map<number, { cb: () => void; ms: number }>();
  const timer: TwilioPlaybackTimer = {
    setTimeout: (cb, ms) => {
      const id = nextId++;
      pending.set(id, { cb, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      pending.delete(handle as unknown as number);
    },
  };

  return {
    timer,
    pendingCount: () => pending.size,
    flushNext: () => {
      const first = pending.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      pending.delete(id);
      entry.cb();
      return true;
    },
    flushAll: (maxSteps = 500) => {
      let ran = 0;
      while (pending.size > 0 && ran < maxSteps) {
        const first = pending.entries().next();
        if (first.done) break;
        const [id, entry] = first.value;
        pending.delete(id);
        entry.cb();
        ran += 1;
      }
      return ran;
    },
  };
}

class FakeMediaStreamSession {
  readonly sentMedia: string[] = [];
  readonly sentMarks: string[] = [];
  clearCount = 0;
  closed = false;
  closeCalls: Array<{ code: number; reason: string }> = [];
  handlers: TwilioMediaStreamSessionHandlers = {};

  private readonly sessionId: string;
  private readonly binding: TwilioStreamTokenBinding;
  private streamSid: string | null;

  constructor(options: {
    sessionId?: string;
    callSid?: string;
    streamSid?: string | null;
    direction?: 'inbound' | 'outbound';
    threadId?: string;
  } = {}) {
    this.sessionId = options.sessionId ?? 'session-1';
    this.streamSid = options.streamSid ?? STREAM_SID;
    this.binding = {
      callSid: options.callSid ?? CALL_SID,
      accountSid: ACCOUNT_SID,
      direction: options.direction ?? 'inbound',
      from: ALLOWED_CALLER,
      to: BUSINESS_NUMBER,
      ...(options.threadId ? { threadId: options.threadId } : {}),
      issuedAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000,
    };
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getStreamSid(): string | null {
    return this.streamSid;
  }

  getBinding(): TwilioStreamTokenBinding {
    return { ...this.binding };
  }

  isClosed(): boolean {
    return this.closed;
  }

  setHandlers(handlers: TwilioMediaStreamSessionHandlers): void {
    this.handlers = handlers;
  }

  sendMediaFrame(base64Mulaw: string): boolean {
    if (this.closed) return false;
    this.sentMedia.push(base64Mulaw);
    return true;
  }

  sendMark(name: string): boolean {
    if (this.closed) return false;
    this.sentMarks.push(name);
    return true;
  }

  sendClear(): boolean {
    if (this.closed) return false;
    this.clearCount += 1;
    return true;
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCalls.push({ code, reason });
  }

  asSession(): TwilioMediaStreamSession {
    return this as unknown as TwilioMediaStreamSession;
  }

  emitStart(streamSid = this.streamSid ?? STREAM_SID): void {
    this.streamSid = streamSid;
    this.handlers.onStart?.(
      {
        event: 'start',
        streamSid,
        start: {
          streamSid,
          accountSid: ACCOUNT_SID,
          callSid: this.binding.callSid,
        },
      },
      this.asSession(),
    );
  }

  emitMedia(payload: string, streamSid = this.streamSid ?? STREAM_SID): void {
    this.handlers.onMedia?.(
      {
        event: 'media',
        streamSid,
        media: { track: 'inbound', payload },
      },
      this.asSession(),
    );
  }

  emitMark(name: string, streamSid = this.streamSid ?? STREAM_SID): void {
    this.handlers.onMark?.(
      {
        event: 'mark',
        streamSid,
        mark: { name },
      },
      this.asSession(),
    );
  }

  emitStop(streamSid = this.streamSid ?? STREAM_SID): void {
    this.handlers.onStop?.(
      {
        event: 'stop',
        streamSid,
        stop: { accountSid: ACCOUNT_SID, callSid: this.binding.callSid },
      },
      this.asSession(),
    );
  }

  emitClose(code = 1006, reason = 'Socket dropped', streamSid = this.streamSid): void {
    this.closed = true;
    this.handlers.onClose?.(
      {
        sessionId: this.sessionId,
        streamSid,
        code,
        reason,
      },
      this.asSession(),
    );
  }
}

function sendLoopbackPost(port: number, reqPath: string, form: Record<string, string>): Promise<{ statusCode: number; body: string }> {
  const encoded = new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(encoded),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(encoded);
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const activeServices: TwilioVoiceBridgeService[] = [];
const activeSockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  for (const svc of activeServices.splice(0)) {
    try {
      await svc.stopBridge('test-cleanup');
    } catch {
      // ignore
    }
  }
  TwilioVoiceBridgePortRegistry.clear();
  TwilioVoiceBridgeProviderRegistry.clear();
  TwilioVoiceShutdownRegistry.unregister(TwilioVoiceBridgeService.SHUTDOWN_HANDLER_ID);
});

// ═════════════════════════════════════════════════════════════════════════════
// 1. TwilioVoicePlaybackPacer (Stories 5b, 6, 8b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 5b, 6 & 8b — TwilioVoicePlaybackPacer', () => {
  // Story: Sulla replies synthesize sequentially via Kokoro TTS, resample to 8 kHz mu-law, pace 20 ms frames with Twilio mark tracking, and keep isSpeaking true until mark echo
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: out-of-order synthesis, wrong mu-law frame size, missing mark tracking, or prematurely clearing isSpeaking before Twilio finishes playing audio
  it('synthesizes sentences sequentially, paces 20ms 160-byte mu-law frames with marks, and clears isSpeaking on mark echo', async () => {
    const fakeTimer = createFakeTimer();
    const sentFrames: string[] = [];
    const sentMarks: string[] = [];
    let clearCount = 0;

    const session: TwilioPlaybackSessionPort = {
      sendMediaFrame: (payload) => { sentFrames.push(payload); return true; },
      sendMark: (name) => { sentMarks.push(name); return true; },
      sendClear: () => { clearCount += 1; return true; },
      isClosed: () => false,
    };

    const synthOrder: string[] = [];
    let activeSynthCount = 0;
    let maxConcurrentSynth = 0;
    const wav40ms = buildSyntheticWav(24_000, 40); // 40ms -> 320 samples @ 8kHz -> 2 frames of 160 bytes

    const tts: TwilioPlaybackTtsPort = {
      synthesizeWav: vi.fn(async (text: string) => {
        activeSynthCount += 1;
        maxConcurrentSynth = Math.max(maxConcurrentSynth, activeSynthCount);
        synthOrder.push(text);
        await Promise.resolve();
        activeSynthCount -= 1;
        return wav40ms;
      }),
    };

    const pacer = new TwilioVoicePlaybackPacer({
      session,
      tts,
      timer: fakeTimer.timer,
      frameIntervalMs: 20,
    });

    const gen = pacer.getGeneration();
    expect(pacer.isSpeaking()).toBe(false);
    expect(pacer.enqueueSentence(gen, 'First sentence.')).toBe(true);
    expect(pacer.enqueueSentence(gen, 'Second sentence.')).toBe(true);
    expect(pacer.enqueueSentence(gen, '   ')).toBe(false);
    expect(pacer.enqueueSentence(gen + 1, 'Stale generation.')).toBe(false);
    expect(pacer.isSpeaking()).toBe(true);

    await pacer.waitForSynthesisIdle();
    expect(maxConcurrentSynth).toBe(1);
    expect(synthOrder).toEqual(['First sentence.', 'Second sentence.']);

    // Flush all 20ms paced frames and marks.
    fakeTimer.flushAll();
    expect(sentFrames.length).toBeGreaterThanOrEqual(4);
    for (const frameB64 of sentFrames) {
      expect(Buffer.from(frameB64, 'base64').byteLength).toBe(160);
    }
    expect(sentMarks).toHaveLength(2);
    expect(clearCount).toBe(0);

    // Still speaking until BOTH Twilio mark echoes arrive.
    expect(pacer.isSpeaking()).toBe(true);
    pacer.handleMark(sentMarks[0]);
    expect(pacer.isSpeaking()).toBe(true);
    pacer.handleMark('unknown-stale-mark');
    expect(pacer.isSpeaking()).toBe(true);
    pacer.handleMark(sentMarks[1]);
    expect(pacer.isSpeaking()).toBe(false);
  });

  // Story: When the caller interrupts mid-TTS, playback aborts Kokoro synthesis, cancels the VoiceEngineSession turn, sends Twilio clear immediately, and flushes queued utterances
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#6)
  // Catches: continuing to play stale TTS frames after barge-in, failing to send Twilio clear, or failing to abort in-flight Kokoro synthesis
  it('aborts in-flight TTS, calls cancelTurn(), sends Twilio clear, flushes queues, and plays next generation cleanly on barge-in', async () => {
    const fakeTimer = createFakeTimer();
    const sentFrames: string[] = [];
    const sentMarks: string[] = [];
    let clearCount = 0;

    const session: TwilioPlaybackSessionPort = {
      sendMediaFrame: (payload) => { sentFrames.push(payload); return true; },
      sendMark: (name) => { sentMarks.push(name); return true; },
      sendClear: () => { clearCount += 1; return true; },
      isClosed: () => false,
    };

    const voiceSession = { cancelTurn: vi.fn() };
    const ttsCancelTurn = vi.fn();
    let resolveFirstSynth!: (wav: Buffer | null) => void;
    let firstSignal!: AbortSignal;
    let callCount = 0;

    const tts: TwilioPlaybackTtsPort = {
      synthesizeWav: vi.fn((_text: string, signal: AbortSignal) => {
        callCount += 1;
        if (callCount === 1) {
          firstSignal = signal;
          return new Promise<Buffer | null>((resolve) => {
            resolveFirstSynth = resolve;
          });
        }
        return Promise.resolve(buildSyntheticWav(24_000, 20));
      }),
      cancelTurn: ttsCancelTurn,
    };

    const pacer = new TwilioVoicePlaybackPacer({
      session,
      tts,
      voiceSession,
      timer: fakeTimer.timer,
    });

    const gen0 = pacer.getGeneration();
    pacer.enqueueSentence(gen0, 'Sentence being synthesized when caller barges in.');
    pacer.enqueueSentence(gen0, 'Queued sentence that must be flushed.');

    // Wait a microtask so synthesizeWav is in-flight.
    await Promise.resolve();
    expect(firstSignal.aborted).toBe(false);

    // Caller barges in!
    const gen1 = pacer.interrupt();
    expect(gen1).toBe(gen0 + 1);
    expect(firstSignal.aborted).toBe(true);
    expect(voiceSession.cancelTurn).toHaveBeenCalledTimes(1);
    expect(ttsCancelTurn).toHaveBeenCalledTimes(1);
    expect(clearCount).toBe(1);
    expect(pacer.isSpeaking()).toBe(false);
    expect(pacer.getPendingSentenceCount()).toBe(0);
    expect(pacer.getPendingFrameCount()).toBe(0);

    // Late resolution of aborted gen0 WAV must NOT emit frames.
    resolveFirstSynth(buildSyntheticWav(24_000, 60));
    await pacer.waitForSynthesisIdle();
    fakeTimer.flushAll();
    expect(sentFrames).toHaveLength(0);
    expect(sentMarks).toHaveLength(0);

    // Stale gen0 enqueue rejected; gen1 enqueue succeeds cleanly.
    expect(pacer.enqueueSentence(gen0, 'Late gen0 sentence.')).toBe(false);
    expect(pacer.enqueueSentence(gen1, 'Fresh reply after barge-in.')).toBe(true);
    await pacer.waitForSynthesisIdle();
    fakeTimer.flushAll();
    expect(sentFrames.length).toBeGreaterThan(0);
    expect(sentMarks).toHaveLength(1);
    pacer.handleMark(sentMarks[0]);
    expect(pacer.isSpeaking()).toBe(false);

    // Dispose is idempotent and prevents any further playback.
    pacer.dispose();
    pacer.dispose();
    expect(pacer.enqueueSentence(pacer.getGeneration(), 'After dispose')).toBe(false);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. TwilioChatTurnRunner (Stories 4b, 5b, 8b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 4b, 5b & 8b — TwilioChatTurnRunner', () => {
  function createInMemoryBus(): TwilioChatMessageBus & {
    emit(channelId: string, message: TwilioChatBusMessage): void;
    disconnected: string[];
    activeChannels(): string[];
  } {
    const handlers = new Map<string, Set<(msg: TwilioChatBusMessage) => void>>();
    const disconnected: string[] = [];
    return {
      disconnected,
      activeChannels: () => [...handlers.keys()],
      onMessage(channelId, handler) {
        let set = handlers.get(channelId);
        if (!set) {
          set = new Set();
          handlers.set(channelId, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
          if (set?.size === 0) handlers.delete(channelId);
        };
      },
      disconnect(channelId) {
        disconnected.push(channelId);
        handlers.delete(channelId);
      },
      emit(channelId, message) {
        const set = handlers.get(channelId);
        if (!set) return;
        for (const h of set) h(message);
      },
    };
  }

  function createGraphState(overrides: Partial<TwilioChatGraphState['metadata']> = {}): TwilioChatGraphState {
    return {
      messages: [],
      metadata: {
        threadId: 'thread-existing',
        wsChannel: 'ui-desktop-channel',
        agentId: 'sulla-desktop',
        inputSource: 'text',
        desktopChatVisible: true,
        ...overrides,
      },
    };
  }

  // Story: Inbound phone speech executes a real Sulla chat turn preserving the thread owner agentId and routing TTS on a dedicated non-UI channel without Mac speaker echo or metadata leakage
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4, #5)
  // Catches: overwriting thread agentId with twilio-voice:*, leaking speak_dispatch to UI channel, double-speaking fallback after speak_dispatch, or leaving mutated metadata dirty after a turn
  it('preserves thread owner agentId, streams sanitized speak_dispatch on dedicated channel without double-speak, and restores metadata in finally', async () => {
    const bus = createInMemoryBus();
    const state = createGraphState({
      threadId: 'thread-42',
      wsChannel: 'desktop-ui-ws-1',
      agentId: 'custom-owner-agent',
      inputSource: 'keyboard',
      desktopChatVisible: true,
    });

    let observedOwnerAgentId = '';
    let observedWsChannel = '';
    let observedDesktopVisible: boolean | undefined;
    const emitted: string[] = [];

    const handle: TwilioChatGraphHandle = {
      state,
      graph: {
        execute: vi.fn(async (s: TwilioChatGraphState) => {
          observedWsChannel = s.metadata.wsChannel;
          observedDesktopVisible = s.metadata.desktopChatVisible;
          // Emit speak_dispatch on the dedicated twilio-voice channel with HTML + markdown + protocol tags.
          bus.emit(s.metadata.wsChannel, {
            type: 'speak_dispatch',
            data: {
              thread_id: 'thread-42',
              voiceTurnId: s.metadata.voiceTurnId,
              text: '<article><h2>**Weather** update</h2><p>It is sunny in Seattle.</p></article><AGENT_DONE>done</AGENT_DONE>',
            },
          });
          // Wrong thread_id and wrong voiceTurnId must be ignored.
          bus.emit(s.metadata.wsChannel, {
            type: 'speak_dispatch',
            data: { thread_id: 'other-thread', voiceTurnId: s.metadata.voiceTurnId, text: 'Wrong thread leak' },
          });
          bus.emit(s.metadata.wsChannel, {
            type: 'speak_dispatch',
            data: { thread_id: 'thread-42', voiceTurnId: 'stale-turn-id', text: 'Stale turn leak' },
          });
          // Also populate agent.response — must NOT be double-spoken because speak_dispatch already emitted.
          s.metadata.agent = { response: 'Duplicate fallback text that must not be spoken.' };
        }),
      },
    };

    const runner = new TwilioChatTurnRunner({
      graphProvider: {
        getExisting: () => handle,
        getOrCreate: vi.fn(),
      },
      ownerExecutor: {
        runAsOwner: async (_s, realAgentId, op) => {
          observedOwnerAgentId = realAgentId;
          return op();
        },
      },
      activeRunGuard: { isBusy: () => false },
      messageBus: bus,
      createTurnId: () => 'turn-001',
      now: () => 1_700_000_000_000,
    });

    const result = await runner.runTurn({
      threadId: 'thread-42',
      transcript: 'What is the weather today?',
      callSid: CALL_SID,
      onSentence: s => emitted.push(s),
    });

    expect(observedOwnerAgentId).toBe('custom-owner-agent');
    expect(observedWsChannel).toBe(`twilio-voice:${ CALL_SID }:turn-001`);
    expect(observedDesktopVisible).toBe(false);
    expect(emitted).toEqual(['Weather update It is sunny in Seattle.']);
    expect(result.emittedSentenceCount).toBe(1);
    expect(result.agentId).toBe('custom-owner-agent');
    expect(result.aborted).toBe(false);
    expect(result.finalSpokenText).not.toContain('<article>');
    expect(result.finalSpokenText).not.toContain('AGENT_DONE');
    expect(result.finalSpokenText).not.toContain('Duplicate fallback');

    // Original thread metadata MUST be restored cleanly after the turn.
    expect(state.metadata.wsChannel).toBe('desktop-ui-ws-1');
    expect(state.metadata.inputSource).toBe('keyboard');
    expect(state.metadata.desktopChatVisible).toBe(true);
    expect(state.metadata.voiceMode).toBeUndefined();
    expect(state.metadata.voiceTurnId).toBeUndefined();
    expect(state.metadata.options).toBeUndefined();
    expect(bus.disconnected).toContain(`twilio-voice:${ CALL_SID }:turn-001`);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ role: 'user', content: 'What is the weather today?' });
  });

  // Story: When a chat turn emits no speak_dispatch events, fallback extraction reads clean spoken text (unwrapping <overheard> only when nothing else exists) and restores metadata even on error/abort
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5, #8)
  // Catches: silent phone replies when a node skips speak_dispatch, reading raw HTML/citations aloud, or corrupting thread metadata when a turn throws or aborts
  it('extracts sanitized fallback reply (including <overheard> fallback), serializes concurrent turns, and restores metadata on abort/error', async () => {
    const bus = createInMemoryBus();
    const state = createGraphState({ threadId: 'thread-fallback', wsChannel: 'ui-main', agentId: 'sulla' });
    const prevAbort: TwilioChatAbortHandle = { abort: vi.fn() };
    state.metadata.options = { abort: prevAbort };

    const executionOrder: string[] = [];
    let callIdx = 0;

    const handle: TwilioChatGraphHandle = {
      state,
      graph: {
        execute: vi.fn(async (s: TwilioChatGraphState) => {
          callIdx += 1;
          const idx = callIdx;
          executionOrder.push(`start-${ idx }`);
          if (idx === 1) {
            s.messages.push({
              role: 'assistant',
              content: '<overheard>Checking your calendar now.</overheard><citations><source num="1" /></citations>',
            });
          } else if (idx === 2) {
            throw new Error('Synthetic LLM failure');
          }
          executionOrder.push(`end-${ idx }`);
        }),
      },
    };

    const runner = new TwilioChatTurnRunner({
      graphProvider: {
        getExisting: () => handle,
        getOrCreate: vi.fn(),
      },
      ownerExecutor: {
        runAsOwner: async (_s, _agentId, op) => op(),
      },
      activeRunGuard: { isBusy: () => false },
      messageBus: bus,
      createTurnId: () => `turn-${ callIdx + 1 }`,
    });

    const emitted: string[] = [];
    const firstPromise = runner.runTurn({
      threadId: 'thread-fallback',
      transcript: 'Check my calendar',
      callSid: CALL_SID,
      onSentence: s => emitted.push(s),
    });
    const secondPromise = runner.runTurn({
      threadId: 'thread-fallback',
      transcript: 'Trigger error turn',
      callSid: CALL_SID,
    });

    const first = await firstPromise;
    await expect(secondPromise).rejects.toThrow('Synthetic LLM failure');

    expect(executionOrder).toEqual(['start-1', 'end-1', 'start-2']);
    expect(emitted).toEqual(['Checking your calendar now.']);
    expect(first.finalSpokenText).toBe('Checking your calendar now.');

    // Even after turn 2 threw, metadata & original abort handle are restored cleanly.
    expect(state.metadata.wsChannel).toBe('ui-main');
    expect(state.metadata.options?.abort).toBe(prevAbort);
    expect(state.metadata.waitingForUser).toBe(true);
    expect(state.metadata.cycleComplete).toBe(true);

    // Pre-aborted turn returns cleanly without invoking graph.execute.
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await runner.runTurn({
      threadId: 'thread-fallback',
      transcript: 'Should not execute',
      callSid: CALL_SID,
      signal: ac.signal,
    });
    expect(abortedRes.aborted).toBe(true);
    expect(handle.graph.execute).toHaveBeenCalledTimes(2);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. TwilioCallSessionController (Stories 4b, 5b, 6, 8b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 4b, 5b, 6 & 8b — TwilioCallSessionController', () => {
  // Story: Inbound 8 kHz mu-law speech frames process serially through Silero VAD -> Smart Turn -> Whisper STT -> Sulla chat -> Kokoro TTS playback while filtering blank transcripts
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4, #5, #8)
  // Catches: concurrent VAD execution corrupting ONNX state, Smart Turn dropping incomplete utterances, blank Whisper tokens triggering agent turns, or missing outbound playback frames
  it('serializes VAD frames, handles Smart Turn grace/continuation, filters blank transcripts, and streams Sulla reply as mu-law frames', async () => {
    const fakeTimer = createFakeTimer();
    const session = new FakeMediaStreamSession({ sessionId: 'sess-e2e', callSid: CALL_SID, streamSid: STREAM_SID });

    let vadInFlight = 0;
    let maxConcurrentVad = 0;
    let vadFrameIdx = 0;

    // Frame plan:
    // 0: speech-start, 1: speech-end (Smart Turn returns incomplete -> grace timer holds it)
    // 2: speech-start (resumes before grace expires!), 3: speech-end (Smart Turn returns complete -> STT runs)
    // 4: speech-start, 5: speech-end (STT returns "[BLANK_AUDIO]" -> filtered, zero chat turns!)
    const vad: TwilioCallVadPort = {
      process: vi.fn(async (frame: Float32Array): Promise<VadEvent[]> => {
        expect(frame.length).toBe(SileroFrameBuffer.FRAME_SAMPLES);
        vadInFlight += 1;
        maxConcurrentVad = Math.max(maxConcurrentVad, vadInFlight);
        await Promise.resolve();
        vadInFlight -= 1;

        const idx = vadFrameIdx++;
        if (idx === 0 || idx === 2 || idx === 4) return [{ kind: 'speech-start', sequenceId: 1 }];
        if (idx === 1 || idx === 3 || idx === 5) return [{ kind: 'speech-end', sequenceId: 1 }];
        return [];
      }),
      reset: vi.fn(),
    };

    let eotCalls = 0;
    const semanticEndOfTurn: SemanticEndOfTurn = {
      classify: vi.fn(async () => {
        eotCalls += 1;
        if (eotCalls === 1) return { complete: false, probability: 0.2 };
        return { complete: true, probability: 0.95 };
      }),
    };

    let sttCalls = 0;
    const sttCapturedSamples: number[] = [];
    const stt: SpeechToText = {
      transcribe: vi.fn(async (audioStream: AsyncIterable<Float32Array>): Promise<TranscriptEvent[]> => {
        sttCalls += 1;
        let total = 0;
        for await (const chunk of audioStream) total += chunk.length;
        sttCapturedSamples.push(total);
        if (sttCalls === 1) {
          return [{ kind: 'final', text: 'Hey Sulla, what is on my schedule?', sequenceId: sttCalls }];
        }
        return [{ kind: 'final', text: '[BLANK_AUDIO] (silence) ...', sequenceId: sttCalls }];
      }),
    };

    const runTurnMock = vi.fn(async (input: { transcript: string; onSentence?: (s: string) => void }) => {
      input.onSentence?.('<p>You have **one meeting** at three PM.</p>');
      return {
        finalSpokenText: 'You have one meeting at three PM.',
        emittedSentenceCount: 1,
        agentId: 'sulla',
        aborted: false,
      };
    });

    const tts: TwilioPlaybackTtsPort = {
      synthesizeWav: vi.fn(async () => buildSyntheticWav(24_000, 40)),
    };

    const pacer = new TwilioVoicePlaybackPacer({
      session,
      tts,
      timer: fakeTimer.timer,
    });

    const controller = new TwilioCallSessionController({
      session: session.asSession(),
      vad,
      semanticEndOfTurn,
      stt,
      chatTurnRunner: { runTurn: runTurnMock },
      playbackPacer: pacer,
      threadId: 'thread-call-1',
      timer: fakeTimer.timer,
    });

    session.emitStart(STREAM_SID);

    // Each 256-sample 8 kHz mu-law payload upsamples to 512 16 kHz Float32 samples (exact 1 Silero frame).
    const speechFrame = encodeMulawToneBase64(256, 12_000);
    // Burst 4 frames concurrently — controller must strictly serialize VAD.
    session.emitMedia(speechFrame); // frame 0: speech-start
    session.emitMedia(speechFrame); // frame 1: speech-end -> Smart Turn incomplete
    session.emitMedia(speechFrame); // frame 2: speech-start -> resumes carried audio!
    session.emitMedia(speechFrame); // frame 3: speech-end -> Smart Turn complete -> STT + Chat + TTS

    await controller.flushInboundQueue();
    await controller.getActiveTurnPromise();
    await pacer.waitForSynthesisIdle();
    fakeTimer.flushAll();

    expect(maxConcurrentVad).toBe(1);
    expect(eotCalls).toBe(2);
    expect(sttCalls).toBe(1);
    // Carried utterance + continuation frames (must be strictly larger than a single 2-frame segment).
    expect(sttCapturedSamples[0]).toBeGreaterThanOrEqual(512 * 4);
    expect(runTurnMock).toHaveBeenCalledTimes(1);
    expect(runTurnMock.mock.calls[0][0]).toMatchObject({
      threadId: 'thread-call-1',
      transcript: 'Hey Sulla, what is on my schedule?',
      callSid: CALL_SID,
    });
    expect(tts.synthesizeWav).toHaveBeenCalledWith('You have one meeting at three PM.', expect.any(AbortSignal));
    expect(session.sentMedia.length).toBeGreaterThan(0);
    expect(session.sentMarks).toHaveLength(1);

    // Echo mark so bot finishes speaking, then send blank-transcript utterance.
    session.emitMark(session.sentMarks[0]);
    expect(pacer.isSpeaking()).toBe(false);

    session.emitMedia(speechFrame); // frame 4: speech-start
    session.emitMedia(speechFrame); // frame 5: speech-end -> "[BLANK_AUDIO]"
    await controller.flushInboundQueue();
    await controller.getActiveTurnPromise();

    expect(sttCalls).toBe(2);
    expect(runTurnMock).toHaveBeenCalledTimes(1); // Blank transcript did NOT trigger a second chat turn!

    controller.dispose('test-done');
    expect(controller.isDisposed()).toBe(true);
    expect(vad.reset).toHaveBeenCalledTimes(1);
  });

  // Story: Sustained caller speech mid-TTS triggers real-time barge-in (sending Twilio clear, calling cancelTurn, aborting the active chat turn, preserving pre-roll, and running the new turn cleanly) while ignoring quiet background noise
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#6)
  // Catches: false barge-in on low-RMS background noise, failing to send Twilio clear on real speech, losing caller's opening syllables, or running duplicate turns
  it('ignores quiet noise mid-TTS, triggers hysteresis barge-in on sustained speech, aborts turn 1, sends clear, and processes turn 2', async () => {
    const fakeTimer = createFakeTimer();
    const session = new FakeMediaStreamSession({ sessionId: 'sess-barge', callSid: CALL_SID, streamSid: STREAM_SID });
    const voiceSession = { cancelTurn: vi.fn() };

    let vadIndex = 0;
    // Frame 0: speech-start, 1: speech-end (Turn 1)
    // Frame 2: speech-start (quiet noise below RMS floor -> ignored)
    // Frame 3: speech-start (loud frame 1/2 -> hysteresis pending)
    // Frame 4: still speaking (loud frame 2/2 -> BARGE-IN triggered!)
    // Frame 5: speech-end (Turn 2 completes)
    const vad: TwilioCallVadPort = {
      process: vi.fn(async (): Promise<VadEvent[]> => {
        const i = vadIndex++;
        if (i === 0 || i === 2 || i === 3) return [{ kind: 'speech-start', sequenceId: 1 }];
        if (i === 1 || i === 5) return [{ kind: 'speech-end', sequenceId: 1 }];
        return [];
      }),
    };

    let sttCount = 0;
    const stt: SpeechToText = {
      transcribe: vi.fn(async (): Promise<TranscriptEvent[]> => {
        sttCount += 1;
        return [{ kind: 'final', text: sttCount === 1 ? 'Tell me a long story.' : 'Stop, tell me the time instead.', sequenceId: sttCount }];
      }),
    };

    let turn1Signal!: AbortSignal;
    let resolveTurn1!: () => void;
    const turnTranscripts: string[] = [];

    const runTurnMock = vi.fn(async (input: { transcript: string; signal?: AbortSignal; onSentence?: (s: string) => void }) => {
      turnTranscripts.push(input.transcript);
      if (turnTranscripts.length === 1) {
        turn1Signal = input.signal!;
        input.onSentence?.('Once upon a time in Seattle.');
        await new Promise<void>((resolve) => {
          resolveTurn1 = resolve;
          input.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { finalSpokenText: 'Once upon a time in Seattle.', emittedSentenceCount: 1, agentId: 'sulla', aborted: Boolean(input.signal?.aborted) };
      }
      input.onSentence?.('It is five PM.');
      return { finalSpokenText: 'It is five PM.', emittedSentenceCount: 1, agentId: 'sulla', aborted: false };
    });

    const tts: TwilioPlaybackTtsPort = {
      synthesizeWav: vi.fn(async () => buildSyntheticWav(24_000, 60)),
      cancelTurn: vi.fn(),
    };

    const pacer = new TwilioVoicePlaybackPacer({
      session,
      tts,
      voiceSession,
      timer: fakeTimer.timer,
    });

    const controller = new TwilioCallSessionController({
      session: session.asSession(),
      vad,
      stt,
      chatTurnRunner: { runTurn: runTurnMock },
      playbackPacer: pacer,
      voiceSession,
      threadId: 'thread-barge',
      bargeInMinSpeechFrames: 2,
      bargeInRmsFloor: 0.05,
      timer: fakeTimer.timer,
    });

    session.emitStart(STREAM_SID);

    const loudFrame = encodeMulawToneBase64(256, 12_000);
    const quietFrame = encodeMulawToneBase64(256, 100); // RMS << 0.05

    // Turn 1: caller speaks, Sulla starts speaking via Kokoro TTS.
    session.emitMedia(loudFrame); // 0
    session.emitMedia(loudFrame); // 1 -> launches Turn 1
    await controller.flushInboundQueue();
    await waitForCondition(() => pacer.isSpeaking() && session.sentMedia.length > 0);
    expect(session.clearCount).toBe(0);

    // Quiet noise frame must NOT trigger barge-in.
    session.emitMedia(quietFrame); // 2
    await controller.flushInboundQueue();
    expect(session.clearCount).toBe(0);
    expect(pacer.isSpeaking()).toBe(true);

    // Single loud frame (1 of 2 hysteresis frames) must NOT trigger barge-in yet.
    session.emitMedia(loudFrame); // 3
    await controller.flushInboundQueue();
    expect(session.clearCount).toBe(0);
    expect(pacer.isSpeaking()).toBe(true);

    // Second consecutive loud frame triggers real-time barge-in!
    session.emitMedia(loudFrame); // 4
    await controller.flushInboundQueue();
    expect(session.clearCount).toBe(1);
    expect(voiceSession.cancelTurn).toHaveBeenCalled();
    expect(tts.cancelTurn).toHaveBeenCalled();
    expect(turn1Signal.aborted).toBe(true);
    expect(pacer.isSpeaking()).toBe(false);

    // Finish Turn 2 utterance -> processes cleanly!
    session.emitMedia(loudFrame); // 5: speech-end
    await controller.flushInboundQueue();
    await controller.getActiveTurnPromise();
    await pacer.waitForSynthesisIdle();
    fakeTimer.flushAll();

    expect(turnTranscripts).toEqual([
      'Tell me a long story.',
      'Stop, tell me the time instead.',
    ]);
    expect(tts.synthesizeWav).toHaveBeenLastCalledWith('It is five PM.', expect.any(AbortSignal));

    resolveTurn1?.();
    controller.dispose('done');
  });

  // Story: Caller hangup (stop event), WebSocket drop mid-turn, and foreign streamSid frames abort active turns cleanly without duplicate turns or state leakage
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#8)
  // Catches: hanging active STT/chat turns after caller hangup, foreign streamSid closing an active session, or unbounded utterance memory growth
  it('enforces maxUtteranceSamples cap, ignores foreign streamSid, and aborts in-flight turn cleanly on hangup/close', async () => {
    const fakeTimer = createFakeTimer();
    const session = new FakeMediaStreamSession({ sessionId: 'sess-resilience', callSid: CALL_SID, streamSid: STREAM_SID });
    const onDisposed = vi.fn();

    let firstFrame = true;
    const vad: TwilioCallVadPort = {
      process: vi.fn(async (): Promise<VadEvent[]> => {
        if (firstFrame) {
          firstFrame = false;
          return [{ kind: 'speech-start', sequenceId: 1 }];
        }
        return [];
      }),
    };

    let capturedSignal!: AbortSignal;
    let sttSamples = 0;
    const stt: SpeechToText = {
      transcribe: vi.fn(async (stream: AsyncIterable<Float32Array>, _seq: number, signal: AbortSignal) => {
        capturedSignal = signal;
        for await (const chunk of stream) sttSamples += chunk.length;
        return new Promise<TranscriptEvent[]>((resolve) => {
          signal.addEventListener('abort', () => resolve([]), { once: true });
        });
      }),
    };

    const runTurnMock = vi.fn();
    const pacer = new TwilioVoicePlaybackPacer({
      session,
      tts: { synthesizeWav: vi.fn(async () => null) },
      timer: fakeTimer.timer,
    });

    const controller = new TwilioCallSessionController({
      session: session.asSession(),
      vad,
      stt,
      chatTurnRunner: { runTurn: runTurnMock },
      playbackPacer: pacer,
      threadId: 'thread-cap',
      maxUtteranceSamples: 1024, // 2 Silero frames
      timer: fakeTimer.timer,
      onDisposed,
    });

    session.emitStart(STREAM_SID);

    // Foreign streamSid stop must be ignored.
    session.emitStop('MZ99999999999999999999999999999999');
    expect(controller.isDisposed()).toBe(false);

    // Send 2 continuous frames without speech-end -> hits 1024-sample cap and forces finalization!
    const speechFrame = encodeMulawToneBase64(256, 10_000);
    session.emitMedia(speechFrame);
    session.emitMedia(speechFrame);
    await controller.flushInboundQueue();

    expect(stt.transcribe).toHaveBeenCalledTimes(1);
    expect(sttSamples).toBe(1024);
    expect(capturedSignal.aborted).toBe(false);

    // Caller hangs up mid-STT -> aborts turn immediately, disposes idempotently, zero chat turns run.
    session.emitStop(STREAM_SID);
    session.emitClose(1000, 'Normal closure', STREAM_SID);
    await controller.getActiveTurnPromise();

    expect(capturedSignal.aborted).toBe(true);
    expect(controller.isDisposed()).toBe(true);
    expect(runTurnMock).not.toHaveBeenCalled();
    expect(onDisposed).toHaveBeenCalledTimes(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. TwilioVoiceBridgeService & TwilioVoiceBridgeBootstrap (Stories 3, 4b, 5b, 6, 7b, 8b)
// ═════════════════════════════════════════════════════════════════════════════
describe('Epic F Story 3, 4b, 5b, 6, 7b & 8b — TwilioVoiceBridgeService & Bootstrap', () => {
  function createMockTwilioApi(overrides: Partial<TwilioVoiceBridgeTwilioApi> = {}) {
    const updateCalls: Array<{ input: Record<string, unknown>; caller: unknown }> = [];
    const makeCallInputs: Array<{ input: Record<string, unknown>; caller: unknown }> = [];
    let callSeq = 0;

    const api: TwilioVoiceBridgeTwilioApi = {
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [
          {
            accountId: 'acme',
            active: true,
            connected: true,
            usable: true,
            account_sid: ACCOUNT_SID,
            default_from_number: BUSINESS_NUMBER,
            voice_allowed_callers: [ALLOWED_CALLER],
            voice_forward_to: ALLOWED_CALLER,
          },
          {
            accountId: 'secondary',
            active: false,
            connected: true,
            usable: true,
            account_sid: 'AC22222222222222222222222222222222',
            default_from_number: '+15550100299',
            voice_allowed_callers: [ALLOWED_CALLER_2],
          },
        ],
      })),
      listNumbers: vi.fn(async (input) => ({
        incoming_phone_numbers: [
          {
            sid: PHONE_SID,
            account_sid: ACCOUNT_SID,
            phone_number: input.phoneNumber ?? BUSINESS_NUMBER,
          },
        ],
      })),
      updateNumber: vi.fn(async (input, caller) => {
        updateCalls.push({ input: { ...input }, caller });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? CANONICAL_FORWARD,
          voice_fallback_url: input.voiceFallbackUrl ?? CANONICAL_FORWARD,
        };
      }),
      makeCall: vi.fn(async (input, caller) => {
        makeCallInputs.push({ input: { ...input }, caller });
        callSeq += 1;
        return {
          sid: callSeq === 1 ? CALL_SID : CALL_SID_2,
          status: 'queued',
        };
      }),
      ...overrides,
    };

    return { api, updateCalls, makeCallInputs };
  }

  function createFakeTunnelFactory() {
    let starts = 0;
    let stops = 0;
    let running = false;
    let exitCallback: ((info: TwilioTunnelUnexpectedExitInfo) => void) | undefined;

    const createTunnel = (): TwilioTunnelSupervisorPort => ({
      start: vi.fn(async (_localPort: number, options?: TwilioTunnelStartOptions) => {
        starts += 1;
        running = true;
        exitCallback = options?.onUnexpectedExit;
        return { publicOrigin: PUBLIC_ORIGIN };
      }),
      stop: vi.fn(async () => {
        stops += 1;
        running = false;
      }),
      isRunning: () => running,
      getPublicOrigin: () => (running ? PUBLIC_ORIGIN : null),
    });

    return {
      createTunnel,
      getStarts: () => starts,
      getStops: () => stops,
      triggerUnexpectedExit: (info: TwilioTunnelUnexpectedExitInfo) => exitCallback?.(info),
    };
  }

  // Story: Starting an outbound two-way voice call ensures the bridge is live, dials the Vault-configured allowed caller over a real loopback Media Stream, transcribes caller speech, speaks Sulla's reply back, supports barge-in, handles a second clean call, and restores voiceUrl on stop
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2, #3, #4, #5, #6, #8)
  // Catches: broken end-to-end wiring between TwilioVoiceBridgeService, TwilioVoiceHttpServer, TwilioMediaStreamSession, TwilioCallSessionController, and TwilioVoicePlaybackPacer
  it('runs a full synthetic loopback two-way call (outbound webhook -> WS stream -> STT -> Chat -> Kokoro TTS -> barge-in -> clean 2nd call -> restore on stop)', async () => {
    const { api, updateCalls, makeCallInputs } = createMockTwilioApi();
    const tunnel = createFakeTunnelFactory();
    const restoreCaller = { id: 'fresh-restore-caller' };
    const createRestoreCaller = vi.fn(async () => restoreCaller);
    let boundPort = 0;

    let sessionRuntimesCreated = 0;
    let sessionRuntimesDisposed = 0;
    const chatTranscripts: string[] = [];

    const runtimeFactory: TwilioVoiceRuntimeFactory = {
      checkModelsReady: vi.fn(async () => ({ silero: true, smartTurn: true, whisper: true, kokoro: true })),
      createSessionRuntime: vi.fn((): TwilioVoiceCallRuntime => {
        sessionRuntimesCreated += 1;
        let frameCounter = 0;
        let turnNum = 0;
        return {
          vad: {
            process: vi.fn(async (): Promise<VadEvent[]> => {
              const i = frameCounter++;
              if (i === 0) return [{ kind: 'speech-start', sequenceId: 1 }];
              if (i === 1) return [{ kind: 'speech-end', sequenceId: 1 }];
              return [];
            }),
            reset: vi.fn(),
          },
          stt: {
            transcribe: vi.fn(async (): Promise<TranscriptEvent[]> => {
              turnNum += 1;
              return [{ kind: 'final', text: `Caller turn ${ sessionRuntimesCreated }-${ turnNum }`, sequenceId: turnNum }];
            }),
          },
          tts: {
            synthesizeWav: vi.fn(async () => buildSyntheticWav(24_000, 40)),
          },
          chatTurnRunner: {
            runTurn: vi.fn(async (input) => {
              chatTranscripts.push(input.transcript);
              input.onSentence?.('Hello Test User, loud and clear.');
              return {
                finalSpokenText: 'Hello Test User, loud and clear.',
                emittedSentenceCount: 1,
                agentId: 'sulla',
                aborted: false,
              };
            }),
          },
          dispose: vi.fn(() => {
            sessionRuntimesDisposed += 1;
          }),
        };
      }),
    };

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory,
      createRestoreCaller,
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: (opts) => {
        const real = new TwilioVoiceHttpServer(opts);
        const origStart = real.start.bind(real);
        real.start = async () => {
          const addr = await origStart();
          boundPort = addr.port;
          return addr;
        };
        return real;
      },
    });
    activeServices.push(service);

    // 1. Outbound call auto-starts bridge, pins Vault-configured single caller, and dials from Vault default_from_number.
    const caller = { id: 'tool-caller' };
    const call1 = await service.startVoiceCall({ threadId: 'thread-live-1' }, caller);
    expect(call1).toEqual({
      ok: true,
      callSid: CALL_SID,
      status: 'queued',
      from: BUSINESS_NUMBER,
      to: ALLOWED_CALLER,
      threadId: 'thread-live-1',
      bridgeAutoStarted: true,
    });
    expect(tunnel.getStarts()).toBe(1);
    expect(service.getStatus()).toMatchObject({
      running: true,
      state: 'running',
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallerE164: ALLOWED_CALLER,
      voiceFallbackVerified: true,
      publicHost: 'synthetic-bridge-loopback.trycloudflare.com',
      modelsReady: { silero: true, smartTurn: true, whisper: true, kokoro: true },
    });

    // Status snapshot must NEVER leak raw webhookToken, outboundNonce, or voiceUrl.
    const outboundUrl = String(makeCallInputs[0].input.url);
    const parsedOutbound = new URL(outboundUrl);
    const statusJson = JSON.stringify(service.getStatus());
    expect(statusJson).not.toContain(parsedOutbound.pathname);

    // 2. Twilio POSTs to outbound webhook -> returns <Connect><Stream url="wss://.../twilio/voice/stream/<token>"/>
    const twimlResp = await sendLoopbackPost(boundPort, parsedOutbound.pathname, {
      AccountSid: ACCOUNT_SID,
      CallSid: CALL_SID,
      Direction: 'outbound-api',
      From: BUSINESS_NUMBER,
      To: ALLOWED_CALLER,
    });
    expect(twimlResp.statusCode).toBe(200);
    const streamMatch = twimlResp.body.match(/url="wss:\/\/[^/]+(\/twilio\/voice\/stream\/[^"]+)"/);
    expect(streamMatch).not.toBeNull();
    const streamPath = streamMatch![1];

    // 3. Connect real loopback WebSocket client as Twilio Media Streams.
    const ws = new WebSocket(`ws://127.0.0.1:${ boundPort }${ streamPath }`);
    activeSockets.push(ws);
    const receivedEvents: Array<Record<string, unknown>> = [];
    ws.on('message', raw => receivedEvents.push(JSON.parse(String(raw))));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.send(JSON.stringify({
      event: 'start',
      streamSid: STREAM_SID,
      start: { streamSid: STREAM_SID, accountSid: ACCOUNT_SID, callSid: CALL_SID },
    }));
    const speechFrame = encodeMulawToneBase64(256, 12_000);
    ws.send(JSON.stringify({ event: 'media', streamSid: STREAM_SID, media: { track: 'inbound', payload: speechFrame } }));
    ws.send(JSON.stringify({ event: 'media', streamSid: STREAM_SID, media: { track: 'inbound', payload: speechFrame } }));

    // Wait for Sulla reply mu-law media frames + mark back over WebSocket.
    await waitForCondition(() => receivedEvents.some(e => e.event === 'media') && receivedEvents.some(e => e.event === 'mark'));
    expect(chatTranscripts).toEqual(['Caller turn 1-1']);
    expect(service.getStatus().activeCallsCount).toBe(1);
    expect(service.getStatus().activeCallSid).toBe(CALL_SID);
    expect(service.getStatus().activeCallDirection).toBe('outbound');

    // Hang up Call 1 cleanly.
    ws.send(JSON.stringify({ event: 'stop', streamSid: STREAM_SID, stop: { accountSid: ACCOUNT_SID, callSid: CALL_SID } }));
    await waitForCondition(() => service.getStatus().activeCallsCount === 0);
    expect(sessionRuntimesDisposed).toBe(1);

    // 4. Subsequent Call 2 works cleanly on the still-running bridge without re-starting tunnel.
    const call2 = await service.startVoiceCall({ threadId: 'thread-live-2' }, caller);
    expect(call2.callSid).toBe(CALL_SID_2);
    expect(call2.bridgeAutoStarted).toBe(false);
    expect(tunnel.getStarts()).toBe(1);

    // 5. Stop bridge -> restores voiceUrl via fresh restore caller & stops tunnel.
    const stopRes = await service.stopBridge('unit-test-stop');
    expect(stopRes).toMatchObject({
      ok: true,
      wasRunning: true,
      voiceUrlRestored: true,
      tunnelStopped: true,
    });
    expect(createRestoreCaller).toHaveBeenCalledTimes(1);
    expect(updateCalls[updateCalls.length - 1].caller).toBe(restoreCaller);
    expect(updateCalls[updateCalls.length - 1].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceUrl: CANONICAL_FORWARD,
      voiceFallbackUrl: CANONICAL_FORWARD,
    });
    expect(tunnel.getStops()).toBe(1);
  });

  // Story: Outbound voice calls enforce strict Vault-driven destination pinning, reject invalid/unapproved numbers before starting the bridge, serialize double start/stop, and recover cleanly from unexpected tunnel exit
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#3, #7, #8) & Epic F Option B
  // Catches: dialing unauthorized numbers, double-start spawning two cloudflared tunnels, double-stop throwing, or failing to restore webhook when cloudflared dies
  it('enforces outbound destination pinning before start, deduplicates double start/stop, and restores webhook on unexpected tunnel exit', async () => {
    const { api, updateCalls } = createMockTwilioApi();
    const tunnel = createFakeTunnelFactory();
    const restoreCaller = { id: 'restore-on-crash' };
    const logs: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
    const logger: TwilioVoiceLogger = {
      info: (msg, data) => logs.push({ level: 'info', msg, data }),
      warn: (msg, data) => logs.push({ level: 'warn', msg, data }),
      error: (msg, data) => logs.push({ level: 'error', msg, data }),
    };

    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_210 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/secretWebhookTok123`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/secretWebhookTok123/${ nonce }`,
      isRunning: () => true,
    };

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => restoreCaller),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
      logger,
    });
    activeServices.push(service);

    // Unapproved outbound destinations rejected BEFORE starting bridge/tunnel (403, no phone numbers echoed).
    await expect(service.startVoiceCall({ to: OTHER_CALLER }, { id: 'c' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service.startVoiceCall({ to: 'not-a-phone' }, { id: 'c' }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(tunnel.getStarts()).toBe(0);
    expect(service.getStatus().running).toBe(false);

    // Concurrent double startBridge() spawns exactly ONE tunnel and is idempotent.
    const [s1, s2] = await Promise.all([
      service.startBridge({ threadId: 't-1', authTokenForSignature: 'super-secret-auth-token-999' }, { id: 'c' }),
      service.startBridge({ threadId: 't-2' }, { id: 'c' }),
    ]);
    expect(s1.running).toBe(true);
    expect(s2.running).toBe(true);
    expect(s2.boundThreadId).toBe('t-2');
    expect(tunnel.getStarts()).toBe(1);

    // Conflicting accountId while running fails closed; policy override arguments fail closed with HTTP 403.
    await expect(service.startBridge({ accountId: 'secondary' }, { id: 'c' }))
      .rejects.toThrow(/already running with a different configuration/i);
    await expect(service.startBridge({ allowedCallerE164: OTHER_CALLER }, { id: 'c' }))
      .rejects.toMatchObject({ statusCode: 403 });

    // Mismatched `from` number fails closed.
    await expect(service.startVoiceCall({ from: '+15550100888' }, { id: 'c' }))
      .rejects.toThrow(/does not match the armed bridge phone number/i);

    // Logs never contain authTokenForSignature or webhook path token.
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain('super-secret-auth-token-999');
    expect(serializedLogs).not.toContain('secretWebhookTok123');

    // Unexpected cloudflared exit degrades bridge and restores voiceUrl immediately.
    tunnel.triggerUnexpectedExit({ code: 1, signal: null, reason: 'cloudflared crashed' });
    await waitForCondition(() => service.getStatus().state === 'degraded');
    expect(updateCalls[updateCalls.length - 1].caller).toBe(restoreCaller);
    expect(updateCalls[updateCalls.length - 1].input.voiceUrl).toBe(CANONICAL_FORWARD);

    // Double stopBridge() is strictly idempotent.
    const stop1 = await service.stopBridge('first-stop');
    expect(stop1.wasRunning).toBe(true);
    expect(stop1.voiceUrlRestored).toBe(true);
    const stop2 = await service.stopBridge('second-stop');
    expect(stop2).toEqual({
      ok: true,
      wasRunning: false,
      voiceUrlRestored: false,
      tunnelStopped: true,
      activeCallsClosed: 0,
    });
  });

  // Story: Rapid Media Streams reconnect supersedes an older initializing or active session without the older session's late close clobbering the new call
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#8)
  // Catches: stale session close disposing a freshly reconnected call or leaking runtime resources on rapid reconnect
  it('isolates rapid reconnects so a superseded session never clobbers the newer active call', async () => {
    const { api } = createMockTwilioApi();
    const tunnel = createFakeTunnelFactory();
    let onConnected!: (session: TwilioMediaStreamSession) => void;

    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_211 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok1`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok1/${ nonce }`,
      isRunning: () => true,
    };

    let resolveFirstRuntime!: (rt: TwilioVoiceCallRuntime) => void;
    const disposedRuntimes: string[] = [];
    let runtimeSeq = 0;

    const makeRuntime = (label: string): TwilioVoiceCallRuntime => ({
      vad: { process: vi.fn(async () => []) },
      stt: { transcribe: vi.fn(async () => []) },
      tts: { synthesizeWav: vi.fn(async () => null) },
      chatTurnRunner: { runTurn: vi.fn(async () => ({ finalSpokenText: '', emittedSentenceCount: 0, agentId: 'sulla', aborted: false })) },
      dispose: vi.fn(() => { disposedRuntimes.push(label); }),
    });

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: {
        createSessionRuntime: vi.fn(() => {
          runtimeSeq += 1;
          if (runtimeSeq === 1) {
            return new Promise<TwilioVoiceCallRuntime>((resolve) => {
              resolveFirstRuntime = resolve;
            });
          }
          return makeRuntime('rt-2');
        }),
      },
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: (opts) => {
        onConnected = opts.onSessionConnected;
        return fakeHttpServer;
      },
    });
    activeServices.push(service);

    await service.startBridge({}, { id: 'c' });

    const sess1 = new FakeMediaStreamSession({ sessionId: 'sess-old', callSid: CALL_SID, streamSid: STREAM_SID });
    const sess2 = new FakeMediaStreamSession({ sessionId: 'sess-new', callSid: CALL_SID_2, streamSid: STREAM_SID_2 });

    // Connect sess1 (runtime init still pending), then immediately reconnect sess2!
    onConnected(sess1.asSession());
    onConnected(sess2.asSession());
    sess2.emitStart(STREAM_SID_2);

    await waitForCondition(() => service.getStatus().activeCallSid === CALL_SID_2);

    // Now sess1's slow runtime finally resolves — it must immediately dispose rt-1 and close sess1 without touching sess2.
    resolveFirstRuntime(makeRuntime('rt-1'));
    await waitForCondition(() => disposedRuntimes.includes('rt-1'));

    expect(sess1.closed).toBe(true);
    expect(sess2.closed).toBe(false);
    expect(service.getStatus().activeCallSid).toBe(CALL_SID_2);
    expect(service.getStatus().activeCallsCount).toBe(1);

    // Late close from sess1 must NOT clear sess2.
    sess1.emitClose(1001, 'Superseded');
    expect(service.getStatus().activeCallSid).toBe(CALL_SID_2);
    expect(service.getStatus().activeCallsCount).toBe(1);
  });

  // Story: TwilioVoiceBridgeBootstrap installs idempotently into both registries and wires shutdown restoration with a fresh broker context on Desktop quit
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#2)
  // Catches: duplicate bridge instances on double install, missing port registration for CLI tools, or quit shutdown failing to mint a fresh broker context
  it('installs TwilioVoiceBridgeBootstrap idempotently and restores voiceUrl via TwilioVoiceShutdownRegistry on quit', async () => {
    const { api, updateCalls } = createMockTwilioApi();
    const shutdownRegistry = new TwilioVoiceShutdownRegistry();
    const portRegistry = new TwilioVoiceBridgePortRegistry();
    const providerRegistry = new TwilioVoiceBridgeProviderRegistry();

    const issuedBrokerRequests: Array<Record<string, unknown>> = [];
    const brokerProvider = {
      requireConfiguredCredentialBroker: vi.fn() as any,
      issueLocalBrokerContext: vi.fn(async (req: Record<string, unknown>) => {
        issuedBrokerRequests.push(req);
        return {
          v: 1,
          iss: 'sulla-desktop',
          aud: 'sulla-tools',
          iat: Math.floor(Date.now() / 1_000),
          exp: Math.floor(Date.now() / 1_000) + 60,
          sub: '01234567-89ab-4000-a000-0123456789ab',
          agent_id: String(req.agentId),
          pod_id: String(req.podId),
          thread_id: 'twilio-restore',
          request_id: 'req-restore',
          jti: 'jti-restore',
          scopes: ['twilio/*'],
          credential_scope: req.credentialScope as ToolExecutionContext['credential_scope'],
        } as ToolExecutionContext;
      }),
    };

    const bootstrap = new TwilioVoiceBridgeBootstrap({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      brokerProvider,
      shutdownRegistry,
      portRegistry,
      providerRegistry,
      restoreTimeoutMs: 2_000,
    });

    const svc1 = bootstrap.install();
    const svc2 = bootstrap.install();
    expect(svc1).toBe(svc2);
    expect(portRegistry.get()).toBe(svc1);
    expect(providerRegistry.getProvider()).toBe(svc1);

    // Override tunnel/server creation on a forceReinstall instance wired to real shutdownRegistry.
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_212 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-quit`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-quit/${ nonce }`,
      isRunning: () => true,
    };

    const quitService = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: async (accountId, signal) => {
        const execution = await brokerProvider.issueLocalBrokerContext({
          agentId: 'twilio-voice-bridge',
          podId: 'desktop-main',
          credentialScope: { integration_id: 'twilio', ...(accountId ? { account_id: accountId } : {}) },
          signal,
        });
        return { execution, signal, toolName: 'update_number' };
      },
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
      shutdownRegistry,
    });
    activeServices.push(quitService);

    await quitService.startBridge({}, { id: 'original-session-caller' });
    expect(quitService.getStatus().running).toBe(true);

    // Simulate Desktop before-quit / SullaShutdown calling TwilioVoiceShutdownRegistry.shutdownAll().
    await shutdownRegistry.shutdownAll(2_000);
    expect(quitService.getStatus().running).toBe(false);
    expect(issuedBrokerRequests).toHaveLength(1);
    expect(issuedBrokerRequests[0]).toMatchObject({
      agentId: 'twilio-voice-bridge',
      podId: 'desktop-main',
      credentialScope: { integration_id: 'twilio', account_id: 'acme' },
    });
    expect(updateCalls[updateCalls.length - 1].input.voiceUrl).toBe(CANONICAL_FORWARD);
  });

  // ── Epic F Option B: Vault-driven policy, immutability, multi-caller, Case B redirect/reject/restore ──
  // Story: Bridge fails closed 400 when voice_allowed_callers or phoneNumberE164/default_from_number is unset, enforces multi-caller pinning without echoing phone numbers, and rejects agent policy overrides with HTTP 403
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: starting the bridge with no Vault allow-list, accepting agent policy override fields, echoing phone numbers in errors, or failing to resolve explicit phoneNumberE164 when default_from_number is omitted
  it('enforces Vault fail-closed 400 when voice_allowed_callers or phone number is missing, multi-caller outbound rules, and HTTP 403 defense-in-depth policy immutability', async () => {
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_215 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-optb`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-optb/${ nonce }`,
      isRunning: () => true,
    };

    // 1. Missing voice_allowed_callers -> fails closed 400 on both startBridge and startVoiceCall without starting tunnel.
    const unsetApi = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
        }],
      })),
    });
    const unsetService = new TwilioVoiceBridgeService({
      twilioApi: unsetApi.api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(unsetService);

    await expect(unsetService.startBridge({}, { id: 'c' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(unsetService.startVoiceCall({ to: ALLOWED_CALLER }, { id: 'c' })).rejects.toMatchObject({ statusCode: 400 });
    expect(tunnel.getStarts()).toBe(0);

    // 2. Missing default_from_number AND omitted phoneNumberE164 -> fails closed 400; explicit phoneNumberE164 succeeds!
    const noFromApi = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          voice_allowed_callers: [ALLOWED_CALLER],
        }],
      })),
    });
    const noFromService = new TwilioVoiceBridgeService({
      twilioApi: noFromApi.api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(noFromService);

    await expect(noFromService.startBridge({}, { id: 'c' })).rejects.toMatchObject({ statusCode: 400 });
    expect(tunnel.getStarts()).toBe(0);
    const startedExplicit = await noFromService.startBridge({ phoneNumberE164: BUSINESS_NUMBER }, { id: 'c' });
    expect(startedExplicit.running).toBe(true);
    expect(startedExplicit.phoneNumberE164).toBe(BUSINESS_NUMBER);
    await noFromService.stopBridge('done');

    // 3. Defense-in-depth HTTP 403 for EVERY forbidden policy override key in BOTH startBridge() and startVoiceCall().
    const multiApi = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
          voice_allowed_callers: [ALLOWED_CALLER, ALLOWED_CALLER_2],
        }],
      })),
    });
    const multiService = new TwilioVoiceBridgeService({
      twilioApi: multiApi.api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(multiService);

    const forbiddenOverrides: Array<Record<string, unknown>> = [
      { allowedCallerE164: OTHER_CALLER },
      { allowedCallersE164: [OTHER_CALLER] },
      { allowedCallers: [OTHER_CALLER] },
      { voiceAllowedCallers: OTHER_CALLER },
      { voice_allowed_callers: OTHER_CALLER },
      { forwardToE164: OTHER_CALLER },
      { voiceForwardTo: OTHER_CALLER },
      { voice_forward_to: OTHER_CALLER },
    ];
    for (const override of forbiddenOverrides) {
      await expect(multiService.startBridge(override as never, { id: 'c' }))
        .rejects.toMatchObject({ statusCode: 403 });
      await expect(multiService.startVoiceCall({ to: ALLOWED_CALLER, ...override } as never, { id: 'c' }))
        .rejects.toMatchObject({ statusCode: 403 });
    }

    // 4. Multi-caller outbound rules: omitting `to` fails 400 (no phone numbers echoed), non-member fails 403 (no phone numbers echoed), member succeeds.
    let multiOmitErr: Error & { statusCode?: number } | undefined;
    try {
      await multiService.startVoiceCall({}, { id: 'c' });
    } catch (e) {
      multiOmitErr = e as Error & { statusCode?: number };
    }
    expect(multiOmitErr?.statusCode).toBe(400);
    expect(multiOmitErr?.message).not.toContain(ALLOWED_CALLER);
    expect(multiOmitErr?.message).not.toContain(ALLOWED_CALLER_2);

    let multiForbiddenErr: Error & { statusCode?: number } | undefined;
    try {
      await multiService.startVoiceCall({ to: OTHER_CALLER }, { id: 'c' });
    } catch (e) {
      multiForbiddenErr = e as Error & { statusCode?: number };
    }
    expect(multiForbiddenErr?.statusCode).toBe(403);
    expect(multiForbiddenErr?.message).not.toContain(OTHER_CALLER);
    expect(multiForbiddenErr?.message).not.toContain(ALLOWED_CALLER);

    const callToSecond = await multiService.startVoiceCall({ to: ALLOWED_CALLER_2 }, { id: 'c' });
    expect(callToSecond).toMatchObject({ ok: true, to: ALLOWED_CALLER_2, from: BUSINESS_NUMBER });
    expect(multiService.getStatus().allowedCallersE164).toEqual([ALLOWED_CALLER, ALLOWED_CALLER_2]);
    expect(multiService.getStatus().allowedCallerE164).toBeUndefined();
  });

  // Story: When voice_forward_to is blank (Case B), the bridge redirects non-allowed callers to pre-existing non-tunnel voiceUrl via <Redirect> (or rejects via <Say><Hangup/> when absent) and restores pre-existing webhooks verbatim on stop
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: losing a customer's existing IVR/webhook when voice_forward_to is blank, or failing to clear stale tunnel URLs on stop
  it('Case B (voice_forward_to blank) end-to-end: <Redirect> + verbatim restore when pre-existing webhook exists, and <Say><Hangup/> + clear stale tunnel URL when absent', async () => {
    const tunnel = createFakeTunnelFactory();
    let boundPort = 0;

    // B1: Pre-existing non-tunnel voiceUrl (GET) + voiceFallbackUrl (POST).
    const b1 = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
          voice_allowed_callers: [ALLOWED_CALLER, ALLOWED_CALLER_2],
        }],
      })),
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://pbx.example.test/ivr',
          voice_method: 'GET',
          voice_fallback_url: 'https://pbx.example.test/fallback',
          voice_fallback_method: 'POST',
        }],
      })),
      updateNumber: vi.fn(async (input, caller) => {
        b1.updateCalls.push({ input: { ...input }, caller });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? 'https://pbx.example.test/ivr',
          voice_fallback_url: input.voiceFallbackUrl ?? 'https://pbx.example.test/fallback',
        };
      }),
    });

    let liveInboundPath = '';
    const svc1 = new TwilioVoiceBridgeService({
      twilioApi: b1.api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore-b1' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: (opts) => {
        const real = new TwilioVoiceHttpServer(opts);
        const origStart = real.start.bind(real);
        real.start = async () => {
          const addr = await origStart();
          boundPort = addr.port;
          return addr;
        };
        const origGetInbound = real.getInboundWebhookUrl.bind(real);
        real.getInboundWebhookUrl = () => {
          const url = origGetInbound();
          liveInboundPath = new URL(url).pathname;
          return url;
        };
        return real;
      },
    });
    activeServices.push(svc1);

    await svc1.startBridge({}, { id: 'c' });

    // Non-allowed caller gets <Redirect method="GET">https://pbx.example.test/ivr</Redirect>.
    const redirectResp = await sendLoopbackPost(boundPort, liveInboundPath, {
      AccountSid: ACCOUNT_SID,
      CallSid: CALL_SID,
      Direction: 'inbound',
      From: OTHER_CALLER,
      To: BUSINESS_NUMBER,
    });
    expect(redirectResp.statusCode).toBe(200);
    expect(redirectResp.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="GET">https://pbx.example.test/ivr</Redirect></Response>',
    );

    // Second allowed caller gets <Connect><Stream>.
    const allowed2Resp = await sendLoopbackPost(boundPort, liveInboundPath, {
      AccountSid: ACCOUNT_SID,
      CallSid: CALL_SID_2,
      Direction: 'inbound',
      From: ALLOWED_CALLER_2,
      To: BUSINESS_NUMBER,
    });
    expect(allowed2Resp.statusCode).toBe(200);
    expect(allowed2Resp.body).toContain('<Connect><Stream');

    // Stop restores BOTH voiceUrl and voiceFallbackUrl verbatim!
    const stop1 = await svc1.stopBridge('done-b1');
    expect(stop1.voiceUrlRestored).toBe(true);
    expect(b1.updateCalls[b1.updateCalls.length - 1].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceUrl: 'https://pbx.example.test/ivr',
      voiceMethod: 'GET',
      voiceFallbackUrl: 'https://pbx.example.test/fallback',
      voiceFallbackMethod: 'POST',
    });

    // B2: Stale *.trycloudflare.com voiceUrl and no voice_forward_to -> non-allowed caller gets <Say><Hangup/> and stop clears stale tunnel URLs to "".
    const b2 = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
          voice_allowed_callers: [ALLOWED_CALLER],
        }],
      })),
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://stale.trycloudflare.com/twilio/voice/inbound/old',
          voice_fallback_url: 'https://stale.trycloudflare.com/fallback',
        }],
      })),
      updateNumber: vi.fn(async (input, caller) => {
        b2.updateCalls.push({ input: { ...input }, caller });
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? '',
          voice_fallback_url: input.voiceFallbackUrl ?? '',
        };
      }),
    });

    const svc2 = new TwilioVoiceBridgeService({
      twilioApi: b2.api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore-b2' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: (opts) => {
        const real = new TwilioVoiceHttpServer(opts);
        const origStart = real.start.bind(real);
        real.start = async () => {
          const addr = await origStart();
          boundPort = addr.port;
          return addr;
        };
        const origGetInbound = real.getInboundWebhookUrl.bind(real);
        real.getInboundWebhookUrl = () => {
          const url = origGetInbound();
          liveInboundPath = new URL(url).pathname;
          return url;
        };
        return real;
      },
    });
    activeServices.push(svc2);

    const status2 = await svc2.startBridge({}, { id: 'c' });
    expect(status2.voiceFallbackVerified).toBe(false);

    const rejectResp = await sendLoopbackPost(boundPort, liveInboundPath, {
      AccountSid: ACCOUNT_SID,
      CallSid: CALL_SID,
      Direction: 'inbound',
      From: OTHER_CALLER,
      To: BUSINESS_NUMBER,
    });
    expect(rejectResp.statusCode).toBe(200);
    expect(rejectResp.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>This line is not configured to accept calls from your number.</Say><Hangup/></Response>',
    );

    const stop2 = await svc2.stopBridge('done-b2');
    expect(stop2.voiceUrlRestored).toBe(true);
    expect(b2.updateCalls[b2.updateCalls.length - 1].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceUrl: '',
      voiceFallbackUrl: '',
    });
  });

  // ── Honest Wave 2 Bug Probes (WAVE2-BUG-3) ─────────────────────────────────
  // Story: Stopping the voice bridge clears cached caller pinning handles so subsequent outbound calls enforce the latest Vault voice_allowed_callers policy and cannot dial a revoked caller
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#3, #7, #8) & Epic F Option B
  // Catches: clearRuntimeHandles() failing to clear allowedCallersE164 on stopBridge(), leaving stale caller pinning that dials a caller removed from Vault
  it('resets allowedCallersE164 pinning on stopBridge() so subsequent outbound calls enforce updated Vault policy', async () => {
    let vaultAllowedCallers = [ALLOWED_CALLER_2];
    const { api } = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
          voice_allowed_callers: vaultAllowedCallers,
        }],
      })),
    });
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_213 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-pin`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-pin/${ nonce }`,
      isRunning: () => true,
    };

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(service);

    // Start bridge with Vault policy allowing ALLOWED_CALLER_2, then stop it cleanly.
    await service.startBridge({}, { id: 'c1' });
    await service.stopBridge('done-with-old-policy');
    expect(service.getStatus().running).toBe(false);
    expect(service.getStatus().allowedCallersE164).toBeUndefined();

    // Owner updates Vault voice_allowed_callers to ALLOWED_CALLER only.
    vaultAllowedCallers = [ALLOWED_CALLER];

    // After stop, outbound destination pinning MUST re-read Vault and reject the removed ALLOWED_CALLER_2!
    await expect(service.startVoiceCall({ to: ALLOWED_CALLER_2 }, { id: 'c2' }))
      .rejects.toMatchObject({ statusCode: 403 });

    const callRes = await service.startVoiceCall({ to: ALLOWED_CALLER }, { id: 'c2' });
    expect(callRes.ok).toBe(true);
    expect(callRes.to).toBe(ALLOWED_CALLER);
  });

  // Story: Outbound voice calls on an already-running bridge reject mismatched accountId before calling Twilio make_call
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#3, #7)
  // Catches: startVoiceCall() dialing via a different Twilio accountId whose AccountSid mismatches the running bridge's securityGuard (causing a paid call that fails 403 on answer)
  it('rejects startVoiceCall() when accountId mismatches the already-running bridge account', async () => {
    const { api, makeCallInputs } = createMockTwilioApi();
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_214 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-acct`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-acct/${ nonce }`,
      isRunning: () => true,
    };

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(service);

    await service.startBridge({ accountId: 'acme' }, { id: 'c1' });

    await expect(service.startVoiceCall({ accountId: 'secondary' }, { id: 'c1' }))
      .rejects.toThrow(/account/i);
    expect(makeCallInputs).toHaveLength(0);
  });

  // ── Epic F Option B Opus Review Fixes (SF-1, SF-2, SF-3) ───────────────────
  // Story: If armVoiceWebhook throws mid-arm after Step 1 mutated voiceFallbackUrl, startBridge rolls back by invoking restoreNumberWebhook to restore pre-existing webhooks cleanly
  // Asked: 2026-12-18 · Source: Epic F Option B Opus Review Fix SF-1 (PR #4310)
  // Catches: leaving a partially mutated voiceFallbackUrl stranded on the Twilio number when Step 2 (arming voiceUrl) throws during startBridge
  it('SF-1: rolls back via restoreNumberWebhook when armVoiceWebhook throws mid-arm after Step 1 mutated voiceFallbackUrl', async () => {
    const tunnel = createFakeTunnelFactory();
    const stopHttpServer = vi.fn(async () => undefined);
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_216 })),
      stop: stopHttpServer,
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-sf1`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-sf1/${ nonce }`,
      isRunning: () => true,
    };

    const updateCalls: Array<{ input: Record<string, unknown>; caller: unknown }> = [];
    let updateAttempt = 0;
    const { api } = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: 'acme',
        accounts: [{
          accountId: 'acme',
          active: true,
          connected: true,
          usable: true,
          account_sid: ACCOUNT_SID,
          default_from_number: BUSINESS_NUMBER,
          voice_allowed_callers: [ALLOWED_CALLER],
        }],
      })),
      listNumbers: vi.fn(async () => ({
        incoming_phone_numbers: [{
          sid: PHONE_SID,
          account_sid: ACCOUNT_SID,
          phone_number: BUSINESS_NUMBER,
          voice_url: 'https://pbx.example.test/ivr',
          voice_method: 'GET',
          voice_fallback_url: '',
        }],
      })),
      updateNumber: vi.fn(async (input, caller) => {
        updateAttempt += 1;
        updateCalls.push({ input: { ...input }, caller });
        if (updateAttempt === 1) {
          // Step 1 succeeds: temporarily sets voiceFallbackUrl to pre-existing voiceUrl.
          return {
            sid: input.phoneNumberSid,
            voice_url: 'https://pbx.example.test/ivr',
            voice_fallback_url: input.voiceFallbackUrl,
          };
        }
        if (updateAttempt === 2) {
          // Step 2 fails mid-arm while pointing voiceUrl at the live tunnel!
          throw new Error('Twilio 500 mid-arm failure');
        }
        // Step 3: rollback restoreNumberWebhook restores pre-existing voiceUrl and clears voiceFallbackUrl.
        return {
          sid: input.phoneNumberSid,
          voice_url: input.voiceUrl ?? '',
          voice_fallback_url: input.voiceFallbackUrl ?? '',
        };
      }),
    });

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(service);

    await expect(service.startBridge({}, { id: 'session-caller' }))
      .rejects.toThrow(/Failed to arm voiceUrl/);

    // Verify exact 3-call sequence: Step 1 (mutate fallback) -> Step 2 (failed arm) -> Step 3 (catch rollback restore).
    expect(updateCalls).toHaveLength(3);
    expect(updateCalls[0].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceFallbackUrl: 'https://pbx.example.test/ivr',
      voiceFallbackMethod: 'GET',
    });
    expect(updateCalls[1].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceUrl: `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-sf1`,
      voiceMethod: 'POST',
    });
    expect(updateCalls[2].input).toMatchObject({
      phoneNumberSid: PHONE_SID,
      voiceUrl: 'https://pbx.example.test/ivr',
      voiceMethod: 'GET',
      voiceFallbackUrl: '',
      voiceFallbackMethod: 'POST',
    });
    expect(service.getStatus().running).toBe(false);
    expect(stopHttpServer).toHaveBeenCalledTimes(1);
    expect(tunnel.getStops()).toBe(1);
  });

  // Story: When multiple Twilio accounts exist with no explicit accountId, activeAccountId, or active: true flag, startBridge and startVoiceCall fail closed with HTTP 400
  // Asked: 2026-12-18 · Source: Epic F Option B Opus Review Fix SF-2 (PR #4310)
  // Catches: silently selecting accounts[0] or the first usable account and modifying/dialing the wrong Twilio workspace
  it('SF-2: fails closed with HTTP 400 in startBridge and startVoiceCall when multiple Twilio accounts exist without accountId, activeAccountId, or active: true', async () => {
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_217 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-sf2`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-sf2/${ nonce }`,
      isRunning: () => true,
    };

    const { api, updateCalls, makeCallInputs } = createMockTwilioApi({
      getConfig: vi.fn(async () => ({
        activeAccountId: undefined,
        accounts: [
          {
            accountId: 'workspace-a',
            active: false,
            connected: true,
            usable: true,
            account_sid: ACCOUNT_SID,
            default_from_number: BUSINESS_NUMBER,
            voice_allowed_callers: [ALLOWED_CALLER],
          },
          {
            accountId: 'workspace-b',
            active: false,
            connected: true,
            usable: true,
            account_sid: 'AC22222222222222222222222222222222',
            default_from_number: '+15550100201',
            voice_allowed_callers: [ALLOWED_CALLER_2],
          },
        ],
      })),
    });

    const service = new TwilioVoiceBridgeService({
      twilioApi: api,
      runtimeFactory: { createSessionRuntime: vi.fn() },
      createRestoreCaller: vi.fn(async () => ({ id: 'restore' })),
      createTunnelSupervisor: tunnel.createTunnel,
      createHttpServer: () => fakeHttpServer,
    });
    activeServices.push(service);

    await expect(service.startBridge({}, { id: 'c' }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(service.startVoiceCall({ to: ALLOWED_CALLER }, { id: 'c' }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(tunnel.getStarts()).toBe(0);
    expect(updateCalls).toHaveLength(0);
    expect(makeCallInputs).toHaveLength(0);

    // Explicit accountId still succeeds cleanly when multiple accounts exist.
    const started = await service.startBridge({ accountId: 'workspace-a' }, { id: 'c' });
    expect(started.running).toBe(true);
    expect(started.accountId).toBe('workspace-a');
    await service.stopBridge('done-sf2');
  });

  // Story: startBridge fails closed with HTTP 400 when Vault voice_allowed_callers exceeds 25 entries or contains empty comma segments
  // Asked: 2026-12-18 · Source: Epic F Option B Opus Review Fix SF-3 (PR #4310)
  // Catches: TwilioVoiceBridgeService silently ignoring empty comma segments or accepting >25 callers out of parity with TwilioCredentialFormat
  it('SF-3: fails closed with HTTP 400 on >25 voice_allowed_callers or empty comma segments without echoing phone numbers', async () => {
    const tunnel = createFakeTunnelFactory();
    const fakeHttpServer: TwilioVoiceHttpServerPort = {
      start: vi.fn(async () => ({ host: '127.0.0.1', port: 43_218 })),
      stop: vi.fn(async () => undefined),
      setCanonicalPublicOrigin: vi.fn(),
      getCanonicalPublicHost: () => 'synthetic-bridge-loopback.trycloudflare.com',
      getInboundWebhookUrl: () => `${ PUBLIC_ORIGIN }/twilio/voice/inbound/tok-sf3`,
      getOutboundWebhookUrl: nonce => `${ PUBLIC_ORIGIN }/twilio/voice/outbound/tok-sf3/${ nonce }`,
      isRunning: () => true,
    };

    const twentySixCallers = Array.from(
      { length: 26 },
      (_, idx) => `+15550100${ String(idx + 1).padStart(3, '0') }`,
    );

    const invalidCases: Array<{ label: string; value: string | string[] }> = [
      { label: '26-callers-array', value: twentySixCallers },
      { label: '26-callers-csv', value: twentySixCallers.join(',') },
      { label: 'double-comma-segment', value: '+15550100100,,+15550100101' },
      { label: 'trailing-comma', value: '+15550100100,' },
      { label: 'leading-comma', value: ',+15550100100' },
      { label: 'empty-array-entry', value: ['+15550100100', '   '] },
    ];

    for (const testCase of invalidCases) {
      const { api } = createMockTwilioApi({
        getConfig: vi.fn(async () => ({
          activeAccountId: 'acme',
          accounts: [{
            accountId: 'acme',
            active: true,
            connected: true,
            usable: true,
            account_sid: ACCOUNT_SID,
            default_from_number: BUSINESS_NUMBER,
            voice_allowed_callers: testCase.value as never,
          }],
        })),
      });

      const service = new TwilioVoiceBridgeService({
        twilioApi: api,
        runtimeFactory: { createSessionRuntime: vi.fn() },
        createTunnelSupervisor: tunnel.createTunnel,
        createHttpServer: () => fakeHttpServer,
      });
      activeServices.push(service);

      let caught: (Error & { statusCode?: number }) | undefined;
      try {
        await service.startBridge({}, { id: 'c' });
      } catch (err) {
        caught = err as Error & { statusCode?: number };
      }
      expect(caught?.statusCode, testCase.label).toBe(400);
      expect(caught?.message, `${ testCase.label } redaction`).not.toContain('+15550100100');
      expect(caught?.message, `${ testCase.label } redaction`).not.toContain('+15550100001');
    }

    expect(tunnel.getStarts()).toBe(0);
  });
});
