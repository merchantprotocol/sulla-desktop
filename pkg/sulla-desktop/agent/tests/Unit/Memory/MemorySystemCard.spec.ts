// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  invoke:   vi.fn(),
  settings: new Map<string, any>(),
  saves:    [] as Array<{ key: string; value: unknown }>,
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: f.invoke,
  },
}));

vi.mock('@pkg/composables/preferences/useSullaSetting', () => ({
  useSullaSetting: (key: string, fallback: unknown) => {
    const value = ref(f.settings.has(key) ? f.settings.get(key) : fallback);
    const error = ref('');
    return {
      value,
      error,
      reload: vi.fn(async () => {}),
      save:   vi.fn(async (next: unknown) => {
        value.value = next;
        f.settings.set(key, next);
        f.saves.push({ key, value: next });
      }),
    };
  },
}));

import {
  MEMORY_SYSTEM_IPC,
  MEMORY_SYSTEM_MODE_SETTING,
  MEMORY_SYSTEM_SKIP_WORKERS_SETTING,
} from '@pkg/agent/memory/MemorySystemPolicy';
import MemorySystemCard from '@pkg/components/settings/sections/MemorySystemCard.vue';

const mounted: ReturnType<typeof mount>[] = [];

beforeEach(() => {
  f.settings.clear();
  f.saves.length = 0;
  f.invoke.mockReset();
  f.invoke.mockImplementation(async (channel: string) => {
    if (channel === MEMORY_SYSTEM_IPC.status) {
      return {
        mode:                    f.settings.get(MEMORY_SYSTEM_MODE_SETTING) ?? 'v7-subject-memory',
        skipWorkers:             f.settings.get(MEMORY_SYSTEM_SKIP_WORKERS_SETTING) ?? false,
        compactPath:             'Memory/MEMORY.md',
        compactFileResolvedPath: '/Users/test/sulla/files/Memory/MEMORY.md',
        compactFileExists:       false,
        compactFileChars:        0,
        compactFileLines:        0,
        compactFileTruncated:    false,
        v7EmbedderAvailable:     false,
        v7EmbedderModel:         'potion-retrieval-32M',
      };
    }
    if (channel === MEMORY_SYSTEM_IPC.ensureCompactFile) {
      return { created: true, resolvedPath: '/Users/test/sulla/files/Memory/MEMORY.md' };
    }
    return null;
  });
});

afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
  document.body.innerHTML = '';
});

describe('MemorySystemCard in Preferences', () => {
  it('displays all 3 memory modes and honest embedder status under v7', async () => {
    const wrapper = mount(MemorySystemCard, { attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();

    expect(wrapper.text()).toContain('Files & Run Sheets');
    expect(wrapper.text()).toContain('Compact Markdown Index');
    expect(wrapper.text()).toContain('Sulla v7 Subject Memory');
    expect(wrapper.text()).toContain('Embedder missing');
    expect(wrapper.text()).toContain('potion-retrieval-32M');
  });

  it('switches to compact-file, allows creating a starter file, and switches cleanly to files-only', async () => {
    const wrapper = mount(MemorySystemCard, { attachTo: document.body });
    mounted.push(wrapper);
    await flushPromises();

    await wrapper.get('input[value="compact-file"]').setValue(true);
    await flushPromises();
    expect(f.saves.at(-1)).toEqual({ key: MEMORY_SYSTEM_MODE_SETTING, value: 'compact-file' });
    expect(wrapper.text()).toContain('Create starter file');

    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(f.invoke).toHaveBeenCalledWith(MEMORY_SYSTEM_IPC.ensureCompactFile);
    expect(wrapper.text()).toContain('Created starter file');

    await wrapper.get('input[value="files-only"]').setValue(true);
    await flushPromises();
    expect(f.saves.at(-1)).toEqual({ key: MEMORY_SYSTEM_MODE_SETTING, value: 'files-only' });
    expect(wrapper.text()).not.toContain('Create starter file');
    expect(wrapper.text()).not.toContain('Embedder missing');
  });
});
