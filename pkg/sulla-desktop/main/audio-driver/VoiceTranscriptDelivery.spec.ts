// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceTranscriptDelivery, type VoiceTranscriptTarget } from './VoiceTranscriptDelivery';

type IpcListener = (...args: any[]) => void;
type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;
type ExecFileOptions = { timeout?: number };

const fixture = vi.hoisted(() => {
  const listeners = new Map<string, IpcListener[]>();
  const ipcRenderer = {
    on(channel: string, listener: IpcListener) {
      const current = listeners.get(channel) ?? [];
      current.push(listener);
      listeners.set(channel, current);
      return this;
    },
    removeListener(channel: string, listener: IpcListener) {
      listeners.set(channel, (listeners.get(channel) ?? []).filter(candidate => candidate !== listener));
      return this;
    },
    emit(channel: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(channel) ?? [])]) listener(...args);
      return true;
    },
    send: vi.fn(),
    invoke: vi.fn(),
  };

  return {
    ipcRenderer,
    listeners,
    execFile: vi.fn(),
    accrue: vi.fn(),
    callbacks: [] as ExecFileCallback[],
    timeouts: [] as Array<number | undefined>,
    startOptions: [] as Array<{ mode: string; manualTurn?: boolean }>,
    targets: [] as Array<{ send: ReturnType<typeof vi.fn> }>,
    responseDelayMs: 0,
    transcript: 'Please capture the full synthetic phrase.',
  };
});

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: fixture.ipcRenderer }));
vi.mock('child_process', () => ({ execFile: fixture.execFile }));
vi.mock('./model/logger', () => ({
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('./model/whisper', () => ({
  getStatus:   () => ({ binaryPath: 'whisper-fixture', models: ['base.en'], modelsPath: '/fixture/models' }),
  isAvailable: () => true,
  modelPath:   () => process.execPath,
}));
vi.mock('../../agent/database/models/MeterableUsageModel', () => ({
  MeterableUsageModel: { accrue: fixture.accrue },
}));

function renderer(destroyed = false): VoiceTranscriptTarget & { send: ReturnType<typeof vi.fn> } {
  return { isDestroyed: () => destroyed, send: vi.fn() };
}

describe('VoiceTranscriptDelivery', () => {
  // risk: transcript privacy across chat tabs
  it('sends Whisper partials only to the tab renderer that started transcription', () => {
    const ownerWindow = renderer();
    const chatTab = renderer();
    const unrelatedTab = renderer();
    const event = { event_type: 'transcript_partial', text: 'Here is the live transcript.' } as const;
    const delivery = new VoiceTranscriptDelivery(chatTab);

    delivery.deliver(event);

    expect(chatTab.send).toHaveBeenCalledWith('gateway-transcript', event);
    expect(ownerWindow.send).not.toHaveBeenCalled();
    expect(unrelatedTab.send).not.toHaveBeenCalled();
  });

  it('drops a final event if its originating tab renderer has been destroyed', () => {
    const chatTab = renderer(true);
    const event = { event_type: 'transcript_turn', text: 'finish this turn' } as const;
    const delivery = new VoiceTranscriptDelivery(chatTab);

    delivery.deliver(event);

    expect(chatTab.send).not.toHaveBeenCalled();
  });
});

type ChatControllerClass = typeof import('../../pages/chat/controller/ChatController').ChatController;
type VoiceSessionAdapterClass = typeof import('../../pages/chat/services/VoiceSessionAdapter').VoiceSessionAdapter;
type WhisperTranscribeService = typeof import('./service/whisper-transcribe');

interface ChatHarness {
  controller: InstanceType<ChatControllerClass>;
  adapter: InstanceType<VoiceSessionAdapterClass>;
  controllerSend: { mock: { calls: unknown[][] } };
  sendHandler: ReturnType<typeof vi.fn>;
}

describe('VoiceSessionAdapter transcript delivery integration', () => {
  let ChatController: ChatControllerClass;
  let VoiceSessionAdapter: VoiceSessionAdapterClass;
  let whisper: WhisperTranscribeService;
  let chats: ChatHarness[];

  beforeEach(async() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T16:16:00.000Z'));

    fixture.listeners.clear();
    fixture.execFile.mockReset();
    fixture.accrue.mockReset().mockImplementation(() => Promise.resolve());
    fixture.callbacks.length = 0;
    fixture.timeouts.length = 0;
    fixture.startOptions.length = 0;
    fixture.targets.length = 0;
    fixture.responseDelayMs = 0;
    fixture.transcript = 'Please capture the full synthetic phrase.';
    fixture.execFile.mockImplementation((...args: unknown[]) => {
      fixture.timeouts.push((args[2] as ExecFileOptions).timeout);
      const callback = args[3] as ExecFileCallback;
      fixture.callbacks.push(callback);
      if (fixture.responseDelayMs > 0) {
        setTimeout(() => callback(null, fixture.transcript, ''), fixture.responseDelayMs);
      } else callback(null, fixture.transcript, '');
    });

    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);

    const [controllerModule, adapterModule, whisperModule] = await Promise.all([
      import('../../pages/chat/controller/ChatController'),
      import('../../pages/chat/services/VoiceSessionAdapter'),
      import('./service/whisper-transcribe'),
    ]);
    ChatController = controllerModule.ChatController;
    VoiceSessionAdapter = adapterModule.VoiceSessionAdapter;
    whisper = whisperModule;

    fixture.ipcRenderer.invoke.mockImplementation(async(channel: string, ...args: unknown[]) => {
      if (channel === 'audio-driver:start-mic') return { ok: true };
      if (channel === 'audio-driver:stop-mic') return { ok: true };
      if (channel === 'audio-driver:transcribe-start') {
        const options = args[0] as { mode: 'conversation' | 'secretary'; manualTurn?: boolean };
        fixture.startOptions.push(options);
        const target = {
          isDestroyed: () => false,
          send: vi.fn((ipcChannel: string, ...eventArgs: unknown[]) => fixture.ipcRenderer.emit(ipcChannel, {}, ...eventArgs)),
        };
        fixture.targets.push(target);
        const delivery = new VoiceTranscriptDelivery(target);
        return {
          ok: whisper.start({
            mode: options.mode,
            manualTurn: options.manualTurn,
            onTranscript: event => delivery.deliver(event),
          }),
          provider: 'whisper',
        };
      }
      if (channel === 'audio-driver:transcribe-finish') {
        await whisper.finish();
        return { ok: true };
      }
      if (channel === 'audio-driver:transcribe-stop') {
        whisper.stop();
        return { ok: true };
      }
      return { ok: true };
    });

    chats = [];
  });

  afterEach(() => {
    for (const chat of chats) {
      chat.adapter.dispose();
      chat.controller.dispose();
    }
    whisper.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createChat(isActive: boolean): ChatHarness {
    const sendHandler = vi.fn();
    const controller = new ChatController({ sendHandler });
    const controllerSend = vi.spyOn(controller, 'send');
    const adapter = new VoiceSessionAdapter(controller, { isActive: () => isActive });
    const chat = { controller, adapter, controllerSend, sendHandler };
    chats.push(chat);
    return chat;
  }

  async function flushMicrotasks(): Promise<void> {
    for (let index = 0; index < 8; index++) await Promise.resolve();
  }

  async function armPtt(chat: ChatHarness): Promise<void> {
    chat.controller.voiceCommand('ptt-arm');
    await flushMicrotasks();
    expect(whisper.isActive()).toBe(true);
  }

  function speechPcm(): Buffer {
    const pcm = Buffer.alloc(32_000);
    for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(1000, offset);
    return pcm;
  }

  // risk: delayed speech must still reach exactly the chat that captured it, without leaking across chats
  it('sends a delayed PTT release once to its backgrounded origin chat only', async() => {
    fixture.responseDelayMs = 25_000;
    const origin = createChat(false); // backgrounded, but it owns the live voice session
    const second = createChat(true);

    await armPtt(origin);
    origin.controller.voiceCommand('ptt-activate');
    await vi.advanceTimersByTimeAsync(501);
    whisper.feedMic(speechPcm());

    origin.controller.voiceCommand('ptt-end');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(180);
    await flushMicrotasks();

    expect(fixture.startOptions).toEqual([{ mode: 'conversation', manualTurn: true }]);
    expect(fixture.timeouts).toEqual([90_000]);
    expect(origin.controllerSend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(origin.controllerSend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await flushMicrotasks();

    expect(fixture.targets).toHaveLength(1);
    expect(fixture.targets[0].send).toHaveBeenCalledTimes(2);
    expect(fixture.targets[0].send.mock.calls.map(call => (call[1] as { event_type: string }).event_type))
      .toEqual(['transcript_turn', 'utterance_end']);
    expect(origin.controllerSend).toHaveBeenCalledTimes(1);
    expect(origin.sendHandler).toHaveBeenCalledTimes(1);
    expect(origin.sendHandler).toHaveBeenCalledWith(
      fixture.transcript,
      [],
      expect.objectContaining({ inputSource: 'voice' }),
    );
    expect(second.controllerSend).not.toHaveBeenCalled();
    expect(second.sendHandler).not.toHaveBeenCalled();
  });

  // risk: an accidental key tap must not become an empty user message
  it('does not send a transcript for a PTT tap', async() => {
    const origin = createChat(true);
    await armPtt(origin);

    origin.controller.voiceCommand('ptt-end');
    await flushMicrotasks();

    expect(origin.controllerSend).not.toHaveBeenCalled();
    expect(origin.sendHandler).not.toHaveBeenCalled();
  });

  // risk: cancelling a captured utterance must discard it before controller.send
  it('does not send captured audio after PTT cancel', async() => {
    const origin = createChat(true);
    await armPtt(origin);
    origin.controller.voiceCommand('ptt-activate');
    whisper.feedMic(speechPcm());

    origin.controller.voiceCommand('ptt-cancel');
    await flushMicrotasks();

    expect(origin.controllerSend).not.toHaveBeenCalled();
    expect(origin.sendHandler).not.toHaveBeenCalled();
  });

  // risk: silence must not fabricate a user turn on PTT release
  it('does not send a silent PTT hold', async() => {
    const origin = createChat(true);
    await armPtt(origin);
    origin.controller.voiceCommand('ptt-activate');
    await vi.advanceTimersByTimeAsync(501);

    origin.controller.voiceCommand('ptt-end');
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(180);
    await flushMicrotasks();

    expect(fixture.callbacks).toHaveLength(0);
    expect(origin.controllerSend).not.toHaveBeenCalled();
    expect(origin.sendHandler).not.toHaveBeenCalled();
  });

  // risk: graceful PTT finalization must not alter hands-free turn delivery
  it('keeps hands-free capture sending after stop', async() => {
    const origin = createChat(true);
    await origin.adapter.start();
    whisper.feedMic(speechPcm());

    const stopping = origin.adapter.stop(true);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(180);
    await stopping;

    expect(fixture.startOptions).toEqual([{ mode: 'conversation', manualTurn: false }]);
    expect(origin.controllerSend).toHaveBeenCalledTimes(1);
    expect(origin.sendHandler).toHaveBeenCalledTimes(1);
    expect(origin.sendHandler).toHaveBeenCalledWith(
      fixture.transcript,
      [],
      expect.objectContaining({ inputSource: 'voice' }),
    );
  });
});
