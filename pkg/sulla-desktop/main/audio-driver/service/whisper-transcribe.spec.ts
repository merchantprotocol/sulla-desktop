// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeechChunkGate } from '../../voice/inference/SpeechChunkGate';

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
type ExecFileOptions = { timeout?: number };

const fixture = vi.hoisted(() => ({
  execFile:  vi.fn(),
  accrue:    vi.fn(),
  callbacks: [] as unknown[],
  timeouts:  [] as Array<number | undefined>,
  wavs:      [] as unknown[],
}));

vi.mock('child_process', () => ({ execFile: fixture.execFile }));
vi.mock('../model/logger', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../model/whisper', () => ({
  getStatus:    () => ({ binaryPath: 'whisper-fixture', models: ['base.en'], modelsPath: '/fixture/models' }),
  isAvailable:  () => true,
  modelPath:    () => process.execPath,
}));
vi.mock('../../../agent/database/models/MeterableUsageModel', () => ({
  MeterableUsageModel: { accrue: fixture.accrue },
}));

function recordExecFileCall(args: unknown[]): void {
  fixture.timeouts.push((args[2] as ExecFileOptions).timeout);
  fixture.callbacks.push(args[3]);
}

function completeExecFile(index: number, text: string): void {
  const callback = fixture.callbacks[index] as ExecFileCallback;

  callback(null, text, '');
}

function speechPcm(amplitude = 1000): Buffer {
  const pcm = Buffer.alloc(32_000);

  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(amplitude, offset);
  return pcm;
}

describe('whisper transcription turn lifecycle', () => {
  let service: typeof import('./whisper-transcribe');

  beforeEach(async() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T16:16:00.000Z'));
    fixture.execFile.mockReset();
    fixture.accrue.mockReset();
    fixture.accrue.mockImplementation(() => Promise.resolve());
    fixture.callbacks.length = 0;
    fixture.timeouts.length = 0;
    fixture.wavs.length = 0;
    fixture.execFile.mockImplementation((...args: unknown[]) => recordExecFileCall(args));
    vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: unknown[]) => {
      fixture.wavs.push(Buffer.from(args[1] as Buffer));
    });
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
    service = await import('./whisper-transcribe');
  });

  afterEach(() => {
    service.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // risk: transcript loss when a cold local Whisper run needs more than the 20s turn deadline
  it('waits for the cold authoritative pass and emits exactly one final turn', async() => {
    const events: Array<{ event_type: string; text: string }> = [];

    fixture.execFile.mockImplementation((...args: unknown[]) => {
      recordExecFileCall(args);
      setTimeout(() => (args[3] as ExecFileCallback)(null, 'The final words are here.', ''), 25_000);
    });

    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => events.push(event) })).toBe(true);
    service.feedMic(speechPcm());
    const finishing = service.finish();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(service.isActive()).toBe(true);
    expect(events).toEqual([]);
    expect(fixture.timeouts).toEqual([90_000]);

    await vi.advanceTimersByTimeAsync(5_000);
    await finishing;

    expect(events.map(event => event.event_type)).toEqual(['transcript_turn', 'utterance_end']);
    expect(events[0].text).toBe('The final words are here.');
    expect(service.isActive()).toBe(false);
  });

  // risk: stale transcript delivered into the next chat turn after a rapid hold
  it('does not route a superseded final pass to the replacement session', async() => {
    const firstEvents: Array<{ event_type: string; text: string }> = [];
    const nextEvents: Array<{ event_type: string; text: string }> = [];

    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => firstEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm());
    const firstFinish = service.finish();

    expect(fixture.callbacks).toHaveLength(1);
    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => nextEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm());
    const nextFinish = service.finish();

    completeExecFile(0, 'superseded words');
    await vi.advanceTimersByTimeAsync(25);
    expect(fixture.callbacks).toHaveLength(2);
    completeExecFile(1, 'next hold words');
    await Promise.all([firstFinish, nextFinish]);

    expect(firstEvents).toEqual([]);
    expect(nextEvents.map(event => event.event_type)).toEqual(['transcript_turn', 'utterance_end']);
    expect(nextEvents[0].text).toBe('next hold words');
    expect(service.isActive()).toBe(false);
  });

  // risk: a delayed VAD decision must not carry previous-hold audio into a new turn
  it('discards a late chunk-gate decision after a replacement hold', async() => {
    const firstEvents: Array<{ event_type: string; text: string }> = [];
    const nextEvents: Array<{ event_type: string; text: string }> = [];
    let admitLateChunk: ((allowed: boolean) => void) | undefined;
    const shouldTranscribe = vi.fn(() => new Promise<boolean>(resolve => { admitLateChunk = resolve; }));
    const gate = {
      reset: vi.fn(),
      shouldTranscribe,
      takePreroll: vi.fn(() => null),
    } as unknown as SpeechChunkGate;

    service.configureSpeechChunkGate(gate);
    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => firstEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm(1000));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(shouldTranscribe).toHaveBeenCalledTimes(1);
    const firstFinish = service.finish();

    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => nextEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm(2000));
    const nextFinish = service.finish();
    completeExecFile(0, 'replacement words');
    await nextFinish;

    admitLateChunk?.(true);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(25);
    await firstFinish;

    expect(firstEvents).toEqual([]);
    expect(nextEvents.map(event => event.event_type)).toEqual(['transcript_turn', 'utterance_end']);
    expect(fixture.callbacks).toHaveLength(1);
    expect((fixture.wavs[0] as Buffer).subarray(44).readInt16LE(0)).toBe(2000);
  });

  // risk: cancelled audio must not be emitted after the caller has stopped the session
  it('drops a late provider result after cancel', async() => {
    const cancelledEvents: Array<{ event_type: string; text: string }> = [];
    const replacementEvents: Array<{ event_type: string; text: string }> = [];

    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => cancelledEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm());
    const finishing = service.finish();

    service.stop();
    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript: event => replacementEvents.push(event) })).toBe(true);
    service.feedMic(speechPcm(2000));
    completeExecFile(0, 'cancelled words');
    await finishing;

    expect(cancelledEvents).toEqual([]);
    expect(replacementEvents).toEqual([]);
    expect(service.isActive()).toBe(true);
    expect(service.getStats().micBytesReceived).toBe(32_000);
  });

  // risk: taps and silence must not become empty or fabricated user messages
  it('ends empty and silent holds without emitting a transcript', async() => {
    const events: Array<{ event_type: string; text: string }> = [];
    const onTranscript = (event: { event_type: string; text: string }) => events.push(event);

    fixture.execFile.mockImplementation((...args: unknown[]) => {
      recordExecFileCall(args);
      (args[3] as ExecFileCallback)(null, 'fabricated noise transcript', '');
    });

    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript })).toBe(true);
    await service.finish();
    expect(service.start({ mode: 'conversation', manualTurn: true, onTranscript })).toBe(true);
    service.feedMic(Buffer.alloc(32_000));
    await service.finish();

    expect(events.map(event => event.event_type)).toEqual(['utterance_end', 'utterance_end']);
    expect(fixture.callbacks).toHaveLength(0);
  });

  // risk: hands-free speech must retain silence-triggered end-of-turn behavior
  it('keeps hands-free silence finalization intact', async() => {
    const events: Array<{ event_type: string; text: string }> = [];

    fixture.execFile.mockImplementation((...args: unknown[]) => {
      recordExecFileCall(args);
      (args[3] as ExecFileCallback)(null, fixture.callbacks.length === 1 ? 'partial words' : 'complete words', '');
    });

    expect(service.start({ mode: 'conversation', onTranscript: event => events.push(event) })).toBe(true);
    service.feedMic(speechPcm());
    await vi.advanceTimersByTimeAsync(1_250);

    expect(events.map(event => event.event_type)).toEqual(['transcript_partial', 'transcript_turn', 'utterance_end']);
    expect(events[1].text).toBe('complete words');
  });
});
