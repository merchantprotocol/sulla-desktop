// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('vue', async(importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>();
  return { ...actual, onMounted: vi.fn(), onUnmounted: vi.fn(), watch: vi.fn() };
});

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn() } }));

import { useSettings } from './useSettings';

describe('useSettings capture quality', () => {
  // Story: Jonathon gets at least 1080p camera quality on a fresh Capture Studio install
  // Asked: 2026-12-10 · Source: CAPTURE-QUALITY-BRIEF.md A4; design update removes 720p migration
  // Catches: a fresh settings model silently reverting the camera default to 720p or lower
  it('starts a fresh settings model at 1080p camera quality', () => {
    const settings = useSettings();
    expect(settings.cameraQuality.value).toBe('1080p');
  });
});
