// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it, vi } from 'vitest';
import { TranscriptScrollReleaseSaver } from './TranscriptScrollReleaseSaver';

// Story: Jonathon’s scroll position survives a hidden or closed chat tab.
// Asked: 2026-12-10 · Source: wake-load epic W3/F3 brief
// Catches: relying only on Vue unmount when released webContents never unmounts the transcript.
it('saves on pagehide, beforeunload, and visibility-hidden', () => {
  const windowListeners = new Map<string, () => void>();
  const documentListeners = new Map<string, () => void>();
  const win = { addEventListener: (type: string, fn: () => void) => windowListeners.set(type, fn), removeEventListener: vi.fn() } as any;
  const doc = { visibilityState: 'visible', addEventListener: (type: string, fn: () => void) => documentListeners.set(type, fn), removeEventListener: vi.fn() } as any;
  const save = vi.fn();
  const saver = new TranscriptScrollReleaseSaver(save, win, doc);
  saver.attach();
  windowListeners.get('pagehide')!();
  windowListeners.get('beforeunload')!();
  documentListeners.get('visibilitychange')!();
  expect(save).toHaveBeenCalledTimes(2);
  doc.visibilityState = 'hidden';
  documentListeners.get('visibilitychange')!();
  expect(save).toHaveBeenCalledTimes(3);
});
