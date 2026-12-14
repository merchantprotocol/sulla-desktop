<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';

import {
  COMPACT_MEMORY_MAX_CHARS,
  COMPACT_MEMORY_MAX_LINES,
  DEFAULT_COMPACT_MEMORY_PATH,
  DEFAULT_MEMORY_SYSTEM_MODE,
  MEMORY_SYSTEM_COMPACT_PATH_SETTING,
  MEMORY_SYSTEM_IPC,
  MEMORY_SYSTEM_MODE_SETTING,
  MEMORY_SYSTEM_SKIP_WORKERS_SETTING,
  MemorySystemPolicy,
  type MemorySystemMode,
  type MemorySystemStatus,
} from '@pkg/agent/memory/MemorySystemPolicy';
import { useSullaSetting } from '@pkg/composables/preferences/useSullaSetting';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

interface ModeOption {
  id:          MemorySystemMode;
  title:       string;
  badge?:      string;
  description: string;
}

const MODE_OPTIONS: ModeOption[] = [
  {
    id:          'files-only',
    title:       'Files & Run Sheets',
    badge:       'Dev-focused',
    description: 'No automatic memory recall, per-turn background writers, or Dreamer passes. Uses repo AGENTS.md and Sulla Files (RUN-SHEET.md, TASKS.md, PROGRESS.md).',
  },
  {
    id:          'compact-file',
    title:       'Compact Markdown Index',
    badge:       '2026 standard',
    description: `Loads one human-editable Markdown file (capped at ${ COMPACT_MEMORY_MAX_LINES } lines / ${ COMPACT_MEMORY_MAX_CHARS.toLocaleString() } chars) into top-level chats only. Never injected into delegated workers; zero per-turn writer calls.`,
  },
  {
    id:          'v7-subject-memory',
    title:       'Sulla v7 Subject Memory',
    description: 'Autonomous Postgres subject memory with per-turn writer passes, hourly Dreamer consolidation, and semantic recall.',
  },
];

const modeSetting = useSullaSetting<MemorySystemMode>(MEMORY_SYSTEM_MODE_SETTING, DEFAULT_MEMORY_SYSTEM_MODE, 'string');
const skipWorkersSetting = useSullaSetting<boolean>(MEMORY_SYSTEM_SKIP_WORKERS_SETTING, false, 'boolean');
const compactPathSetting = useSullaSetting<string>(MEMORY_SYSTEM_COMPACT_PATH_SETTING, DEFAULT_COMPACT_MEMORY_PATH, 'string');

const status = ref<MemorySystemStatus | null>(null);
const statusError = ref('');
const creatingFile = ref(false);
const notice = ref('');

const activeMode = computed<MemorySystemMode>(() => MemorySystemPolicy.normalizeMode(modeSetting.value.value));

const compactFileSummary = computed(() => {
  if (!status.value) return '';
  if (!status.value.compactFileExists) {
    return `Not created yet (${ status.value.compactPath } in Sulla Files). Top-level chats skip injection until this file has content.`;
  }
  const base = `Active · ${ status.value.compactFileLines } lines / ${ status.value.compactFileChars.toLocaleString() } chars`;
  return status.value.compactFileTruncated
    ? `${ base } (truncated at ${ COMPACT_MEMORY_MAX_LINES } lines / ${ COMPACT_MEMORY_MAX_CHARS.toLocaleString() } chars)`
    : base;
});

const v7EmbedderSummary = computed(() => {
  if (!status.value) return '';
  return status.value.v7EmbedderAvailable
    ? `Local embedder (${ status.value.v7EmbedderModel }): Ready.`
    : `Local embedder (${ status.value.v7EmbedderModel }): Not installed — semantic recall currently returns 0 chars.`;
});

async function refreshStatus() {
  statusError.value = '';
  try {
    status.value = await ipcRenderer.invoke(MEMORY_SYSTEM_IPC.status);
  } catch (err) {
    statusError.value = err instanceof Error ? err.message : String(err);
  }
}

async function selectMode(next: MemorySystemMode) {
  notice.value = '';
  await modeSetting.save(next);
  await refreshStatus();
}

async function toggleSkipWorkers(next: boolean) {
  notice.value = '';
  await skipWorkersSetting.save(next);
  await refreshStatus();
}

async function saveCompactPath(event: Event) {
  notice.value = '';
  const safe = MemorySystemPolicy.normalizeCompactPath((event.target as HTMLInputElement).value);
  await compactPathSetting.save(safe);
  await refreshStatus();
}

async function createStarterFile() {
  creatingFile.value = true;
  notice.value = '';
  statusError.value = '';
  try {
    const res = await ipcRenderer.invoke(MEMORY_SYSTEM_IPC.ensureCompactFile) as { created: boolean; resolvedPath: string };
    notice.value = res.created
      ? `Created starter file at ${ res.resolvedPath }.`
      : `File already exists at ${ res.resolvedPath }.`;
    await refreshStatus();
  } catch (err) {
    statusError.value = err instanceof Error ? err.message : String(err);
  } finally {
    creatingFile.value = false;
  }
}

onMounted(() => {
  void refreshStatus();
});
</script>

<template>
  <PrefCard
    title="Memory system"
    subtitle="Choose how Sulla remembers context across sessions. Switching modes takes effect on the next turn and never deletes stored data."
  >
    <div
      class="ms-modes"
      role="radiogroup"
      aria-label="Memory system mode"
    >
      <label
        v-for="opt in MODE_OPTIONS"
        :key="opt.id"
        class="ms-opt"
        :class="{ active: activeMode === opt.id }"
      >
        <input
          type="radio"
          name="memory-system-mode"
          :value="opt.id"
          :checked="activeMode === opt.id"
          @change="selectMode(opt.id)"
        >
        <span class="ms-opt-body">
          <span class="ms-opt-head">
            <b>{{ opt.title }}</b>
            <span
              v-if="opt.badge"
              class="ms-badge"
            >{{ opt.badge }}</span>
          </span>
          <small>{{ opt.description }}</small>
        </span>
      </label>
    </div>

    <template v-if="activeMode === 'compact-file'">
      <PrefRow
        title="Markdown index path"
        subtitle="Relative path inside Sulla Files."
      >
        <input
          class="inp"
          aria-label="Compact memory file path"
          :value="compactPathSetting.value.value"
          @change="saveCompactPath"
        >
      </PrefRow>
      <PrefRow
        title="Index file status"
        :subtitle="compactFileSummary || 'Checking Sulla Files…'"
      >
        <button
          v-if="status && !status.compactFileExists"
          type="button"
          class="btn sm"
          :disabled="creatingFile"
          @click="createStarterFile"
        >
          {{ creatingFile ? 'Creating…' : 'Create starter file' }}
        </button>
      </PrefRow>
    </template>

    <template v-if="activeMode === 'v7-subject-memory'">
      <PrefRow
        title="Skip on delegated workers"
        subtitle="Keep coding specialists (builder, quick-fixer, advisor, QA) free of automatic memory recall and background writers."
      >
        <PrefToggle
          :model-value="skipWorkersSetting.value.value"
          label="Skip v7 memory on delegated workers"
          @update:model-value="toggleSkipWorkers"
        />
      </PrefRow>
      <PrefRow
        v-if="status"
        title="Semantic recall status"
        :subtitle="v7EmbedderSummary"
      >
        <span
          class="ms-pill"
          :class="status.v7EmbedderAvailable ? 'ok' : 'warn'"
        >{{ status.v7EmbedderAvailable ? 'Ready' : 'Embedder missing' }}</span>
      </PrefRow>
    </template>

    <p
      v-if="notice"
      class="ms-note ok"
    >
      {{ notice }}
    </p>
    <p
      v-if="modeSetting.error.value || skipWorkersSetting.error.value || compactPathSetting.error.value || statusError"
      class="ms-note err"
    >
      {{ modeSetting.error.value || skipWorkersSetting.error.value || compactPathSetting.error.value || statusError }}
    </p>
  </PrefCard>
</template>

<style scoped>
.ms-modes {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
}

.ms-opt {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}

.ms-opt.active {
  border-color: var(--accent, #58a6ff);
  background: rgba(88, 166, 255, 0.08);
}

.ms-opt input {
  margin-top: 3px;
}

.ms-opt-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.ms-opt-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ms-opt-body small {
  opacity: 0.78;
  line-height: 1.4;
}

.ms-badge,
.ms-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
}

.ms-badge {
  background: rgba(88, 166, 255, 0.16);
  color: var(--accent, #58a6ff);
}

.ms-pill.ok {
  background: rgba(46, 160, 67, 0.18);
  color: #3fb950;
}

.ms-pill.warn {
  background: rgba(210, 153, 34, 0.18);
  color: #d29922;
}

.ms-note {
  margin: 0 16px 12px;
  font-size: 12px;
}

.ms-note.ok {
  color: #3fb950;
}

.ms-note.err {
  color: #f85149;
}
</style>
