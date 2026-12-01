// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// A send waited on requestAnimationFrame before its IPC call, so a hidden or
// unpainted window held the message for 53 s and 330 s on a slower iMac. The
// send must let the bubble paint when frames arrive, and never wait on paint.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { PaintOrTimeoutGate } from '@pkg/pages/chat/services/PaintOrTimeoutGate';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn().mockResolvedValue({ connected: true, loading: false }), send: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

/** A frame source that only paints when the test says so. */
class ManualFrames {
  private readonly callbacks = new Map<number, () => void>();
  private next = 1;
  readonly cancelled: number[] = [];
  request = (callback: () => void): number => { const handle = this.next++; this.callbacks.set(handle, callback); return handle };
  cancel = (handle: number): void => { this.cancelled.push(handle); this.callbacks.delete(handle) };
  paint(): void { const pending = [...this.callbacks.values()]; this.callbacks.clear(); pending.forEach(callback => callback()) }
}

let frames: ManualFrames;

async function sendingAdapter() {
  const { PersonaAdapter } = await import('@pkg/pages/chat/services/PersonaAdapter');
  const adapter = Object.create(PersonaAdapter.prototype) as any;
  const backendSend = vi.fn().mockResolvedValue('sent_fresh');
  adapter.supportOptions = {};
  adapter.paintGate = new PaintOrTimeoutGate();
  adapter.optimisticSendFeedback = { show: (text: string) => ({ id: 'user_optimistic', text }) };
  adapter.optimisticUserMessages = new Map();
  adapter.voiceAgentRouting = { resolve: () => undefined };
  adapter.ci = { query: ref(''), messages: ref([]), threadId: ref('thread-1'), send: backendSend };
  adapter.controller = { thread: ref({ id: 'thread-1' }), model: ref({ id: '' }), messages: ref([]), setBackendThreadId: () => {} };
  adapter.loadPersistentArtifacts = () => Promise.resolve();

  return { adapter, backendSend };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  frames = new ManualFrames();
  vi.stubGlobal('requestAnimationFrame', frames.request);
  vi.stubGlobal('cancelAnimationFrame', frames.cancel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('chat send paint gate', () => {
  // risk: message delivery — a window that never paints must not hold the send.
  it('sends within the timeout when no animation frame ever arrives', async() => {
    const { adapter, backendSend } = await sendingAdapter();

    const sending = adapter.send('hello', []);
    await vi.advanceTimersByTimeAsync(PaintOrTimeoutGate.DEFAULT_TIMEOUT_MS - 1);
    expect(backendSend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await sending;

    expect(backendSend).toHaveBeenCalledTimes(1);
    expect(frames.cancelled).toHaveLength(1);
  });

  // risk: send feedback — a painting window still shows the bubble before the IPC send starts.
  it('waits for the frame when the window paints first, then sends without a leftover timer', async() => {
    const { adapter, backendSend } = await sendingAdapter();

    const sending = adapter.send('hello', []);
    await vi.advanceTimersByTimeAsync(10);
    expect(backendSend).not.toHaveBeenCalled();
    frames.paint();
    await sending;

    expect(backendSend).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(frames.cancelled).toHaveLength(0);
  });
});
