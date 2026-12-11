// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
/// <reference path="../../../../typings/shims-vue.d.ts" />

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import TypingBubble from '@pkg/pages/chat/components/transcript/TypingBubble.vue';
import TurnWaiting from '@pkg/pages/chat/components/transcript/TurnWaiting.vue';
import { NO_RESPONSE_AFTER_MS, waitingLabel, waitingOn } from '@pkg/pages/chat/messages/waitingStatus';

const user = (id: string, createdAt: number) => ({ id, kind: 'user', createdAt, text: id }) as any;
const sulla = (id: string, createdAt: number) => ({ id, kind: 'sulla', createdAt, text: 'hi' }) as any;

afterEach(() => { vi.useRealTimers() });

describe('a sent message never looks like it vanished', () => {
  // risk: the user sent a message, the chat ran, and nothing at all was shown
  it('shows a stalled turn and its last tool even after an interim reply', async() => {
    const bubble = mount(TypingBubble, { props: {
      state: { kind: 'stalled', shouldRender: true, bubbleVisible: true, waitingFallbackVisible: false,
        toolName: 'read_file', agents: [], retryAvailable: false, errorMessage: null,
        stalledPhase: 'tool', lastActivityAt: Date.now() - 180_000 },
      canStop: true,
    } });
    expect(bubble.get('[role="status"]').text()).toContain('No progress on read_file · 3m');
    await bubble.get('button[aria-label="Stop run"]').trigger('click');
    expect(bubble.emitted('stop')).toHaveLength(1);
    bubble.unmount();
  });

  it('uses plain-English bottleneck labels and a live quiet duration for each stalled phase', () => {
    const now = Date.now();
    const copy = (stalledPhase: string | null, quietMs: number, toolName: string | null = null) => {
      const bubble = mount(TypingBubble, { props: { state: {
        kind: 'stalled', shouldRender: true, bubbleVisible: true, waitingFallbackVisible: false,
        toolName, agents: [], retryAvailable: false, errorMessage: null,
        stalledPhase, lastActivityAt: now - quietMs,
      } } });
      const text = bubble.get('[role="status"]').text();
      bubble.unmount();
      return text;
    };

    expect(copy('tool', 180_000, 'read_file')).toContain('No progress on read_file · 3m');
    expect(copy('thinking', 125_000)).toContain('Waiting on model response · 2m');
    expect(copy('streaming', 61_000)).toContain('Response stalled · 1m');
    expect(copy('remote', 120_000)).toContain('Waiting on remote run · 2m');
    expect(copy(null, 180_000)).toContain('No progress for 3m');
  });

  it('offers Check status, conditional Stop, and Retry recovery actions', async() => {
    const bubble = mount(TypingBubble, { props: { state: {
      kind: 'stalled', shouldRender: true, bubbleVisible: true, waitingFallbackVisible: false,
      toolName: null, agents: [], retryAvailable: true, errorMessage: null,
      stalledPhase: 'thinking', lastActivityAt: Date.now() - 120_000,
    }, canStop: true, canCheckStatus: true, checkingStatus: false } });

    await bubble.get('button[aria-label="Check status"]').trigger('click');
    await bubble.get('button[aria-label="Stop run"]').trigger('click');
    await bubble.get('button[aria-label="Retry run"]').trigger('click');
    expect(bubble.emitted('check-status')).toHaveLength(1);
    expect(bubble.emitted('stop')).toHaveLength(1);
    expect(bubble.emitted('retry')).toHaveLength(1);
    expect(bubble.get('button[aria-label="Check status"]').classes()).toContain('typing-indicator__action');
    expect(bubble.get('button[aria-label="Retry run"]').attributes('title')).toBe('Stop current run and resend your last message');
    expect(bubble.get('button[aria-label="Retry run"]').classes()).toContain('typing-indicator__action--retry');
    expect(bubble.get('button[aria-label="Stop run"]').attributes('title')).toBe('Stop this run');
    await bubble.setProps({ checkingStatus: true, canStop: false });
    expect(bubble.get('button[aria-label="Check status"]').attributes('disabled')).toBeDefined();
    expect(bubble.find('button[aria-label="Stop run"]').exists()).toBe(false);
    expect(bubble.get('button[aria-label="Check status"]').text()).toContain('Checking');
    bubble.unmount();
  });

  it('updates the rendered quiet duration while the stalled bubble remains mounted', async() => {
    vi.useFakeTimers();
    const start = 1_800_000_000_000;
    vi.setSystemTime(start);
    const bubble = mount(TypingBubble, { props: { state: {
      kind: 'stalled', shouldRender: true, bubbleVisible: true, waitingFallbackVisible: false,
      toolName: null, agents: [], retryAvailable: false, errorMessage: null,
      stalledPhase: 'thinking', lastActivityAt: start - 60_000,
    } } });

    expect(bubble.get('[role="status"]').text()).toContain('· 1m');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bubble.get('[role="status"]').text()).toContain('· 2m');
    bubble.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Break-it 5: the elapsed-quiet ticker never survives the stalled row.
  it('clears the elapsed quiet interval when leaving stalled and on unmount', async() => {
    vi.useFakeTimers();
    const state = (kind: 'stalled' | 'running') => ({
      kind, shouldRender: true, bubbleVisible: kind === 'stalled', waitingFallbackVisible: false,
      toolName: null, agents: [], retryAvailable: false, errorMessage: null,
      stalledPhase: kind === 'stalled' ? 'thinking' : null, lastActivityAt: Date.now() - 120_000,
    });
    const bubble = mount(TypingBubble, { props: { state: state('stalled') } });
    expect(vi.getTimerCount()).toBe(1);
    await bubble.setProps({ state: state('running') });
    expect(vi.getTimerCount()).toBe(0);
    await bubble.setProps({ state: state('stalled') });
    expect(vi.getTimerCount()).toBe(1);
    bubble.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the wait while running with nothing from Sulla after the message', () => {
    expect(waitingOn([sulla('a', 1), user('b', 2)], true)?.message.id).toBe('b');
  });

  it('ends the wait as soon as Sulla shows anything, and when the run stops', () => {
    expect(waitingOn([user('b', 2), sulla('c', 3)], true)).toBeNull();
    expect(waitingOn([user('b', 2)], false)).toBeNull();
  });

  it('times the wait from the first unanswered message, not a queued follow-up', () => {
    expect(waitingOn([sulla('a', 1), user('b', 100), user('c', 500)], true)).toMatchObject({ since: 100, message: { id: 'c' } });
  });

  it('switches from "working" to "no response" at the threshold', () => {
    expect(waitingLabel(12_000)).toEqual({ text: 'Sulla is working… 0:12', stalled: false });
    expect(waitingLabel(NO_RESPONSE_AFTER_MS)).toEqual({ text: 'No response from Sulla for 1:00', stalled: true });
  });

  it('offers Stop and resend only once Sulla has gone quiet', async() => {
    vi.useFakeTimers();
    const start = Date.now();
    const w = mount(TurnWaiting, { props: { since: start, canResend: true } });
    expect(w.text()).toContain('Sulla is working');
    expect(w.findAll('button')).toHaveLength(0);

    vi.advanceTimersByTime(NO_RESPONSE_AFTER_MS + 1000);
    await w.vm.$nextTick();
    expect(w.text()).toContain('No response from Sulla');
    await w.findAll('button')[1].trigger('click');
    expect(w.emitted('resend')).toHaveLength(1);
    w.unmount();
  });
});
