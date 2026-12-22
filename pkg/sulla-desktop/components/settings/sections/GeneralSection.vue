<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';

import { useEngineSettings } from '@pkg/composables/preferences/useEngineSettings';
import type { TrainingLogsFolderReport } from '@pkg/agent/services/TrainingLogsFolderStatus';
import type { RichUpdateState } from '@pkg/main/update/UpdateManager';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const { get, set, isLocked } = useEngineSettings();
const update = ref<RichUpdateState | null>(null);

const updatesLine = computed(() => {
  const state = update.value;

  if (!state) {
    return '';
  }
  if (state.updateAvailable && state.availableVersion) {
    return `Sulla Desktop ${ state.availableVersion } is available. You have ${ state.currentVersion }.`;
  }
  if (state.phase === 'checking') {
    return 'Checking for updates…';
  }
  if (state.phase === 'error' && state.error) {
    return `The last check failed: ${ state.error }`;
  }

  return `You have Sulla Desktop ${ state.currentVersion }, the latest version.`;
});

function onState(_event: unknown, state: RichUpdateState) {
  update.value = state;
}

function checkNow() {
  // A manual check opens the Updates window, which shows progress and release notes.
  ipcRenderer.send('updater:check', 'manual');
}

const trainingLogsEnabled = computed(() => get<boolean>('application.trainingLogs.enabled') === true);
const trainingLogsDirectory = computed(() => get<string>('application.trainingLogs.directory') ?? '');
const trainingLogsFolder = ref<TrainingLogsFolderReport | null>(null);
const trainingLogsFolderError = ref('');

async function checkTrainingLogsFolder() {
  try {
    trainingLogsFolder.value = await ipcRenderer.invoke('training-logs:folder-status', trainingLogsDirectory.value);
  } catch {
    // The status line is advisory; if the check itself fails, show nothing.
    trainingLogsFolder.value = null;
  }
}

async function chooseTrainingLogsFolder() {
  trainingLogsFolderError.value = '';
  try {
    const picked = await ipcRenderer.invoke('training-logs:choose-folder');

    if (picked) {
      await set('application.trainingLogs.directory', picked);
    }
  } catch (err) {
    trainingLogsFolderError.value = `Sulla could not open the folder picker: ${ err instanceof Error ? err.message : String(err) }`;
  }
}

watch([trainingLogsEnabled, trainingLogsDirectory], () => checkTrainingLogsFolder());

onMounted(async() => {
  void checkTrainingLogsFolder();
  ipcRenderer.on('updater:state', onState);
  update.value = await ipcRenderer.invoke('updater:get-state').catch(() => null);
});
onBeforeUnmount(() => ipcRenderer.removeListener('updater:state', onState));
</script>

<template>
  <div>
    <div class="ph">
      <div>
        <h1>General</h1>
        <p>How Sulla starts, closes and stays up to date.</p>
      </div>
    </div>

    <PrefCard title="Startup">
      <PrefRow title="Open Sulla when you log in">
        <PrefToggle
          :model-value="get('application.autoStart')"
          :disabled="isLocked('application.autoStart')"
          label="Open Sulla when you log in"
          @update:model-value="set('application.autoStart', $event)"
        />
      </PrefRow>
      <PrefRow
        title="Start hidden in the background"
        subtitle="Sulla opens without showing a window."
      >
        <PrefToggle
          :model-value="get('application.startInBackground')"
          :disabled="isLocked('application.startInBackground')"
          label="Start hidden in the background"
          @update:model-value="set('application.startInBackground', $event)"
        />
      </PrefRow>
    </PrefCard>

    <PrefCard title="Window">
      <PrefRow
        title="Quit Sulla when the main window closes"
        subtitle="Otherwise Sulla keeps running from the menu bar."
      >
        <PrefToggle
          :model-value="get('application.window.quitOnClose')"
          :disabled="isLocked('application.window.quitOnClose')"
          label="Quit Sulla when the main window closes"
          @update:model-value="set('application.window.quitOnClose', $event)"
        />
      </PrefRow>
      <PrefRow title="Show the menu bar icon">
        <PrefToggle
          :model-value="!get('application.hideNotificationIcon')"
          :disabled="isLocked('application.hideNotificationIcon')"
          label="Show the menu bar icon"
          @update:model-value="set('application.hideNotificationIcon', !$event)"
        />
      </PrefRow>
    </PrefCard>

    <PrefCard title="Training logs">
      <PrefRow
        title="Training logs"
        subtitle="Save a copy of every agent conversation as training data. Conversation history is always kept in the database."
      >
        <PrefToggle
          :model-value="trainingLogsEnabled"
          :disabled="isLocked('application.trainingLogs.enabled')"
          label="Training logs"
          @update:model-value="set('application.trainingLogs.enabled', $event)"
        />
      </PrefRow>
      <PrefRow
        title="Folder"
        :subtitle="trainingLogsFolder?.directory ?? (trainingLogsDirectory || '~/sulla/logs')"
      >
        <button
          v-if="trainingLogsDirectory"
          type="button"
          class="link"
          :disabled="isLocked('application.trainingLogs.directory')"
          @click="set('application.trainingLogs.directory', '')"
        >
          Use default
        </button>
        <button
          type="button"
          class="btn sm"
          :disabled="isLocked('application.trainingLogs.directory')"
          @click="chooseTrainingLogsFolder"
        >
          Choose…
        </button>
      </PrefRow>
      <p
        v-if="trainingLogsEnabled && trainingLogsFolder && trainingLogsFolder.status !== 'ok'"
        class="note badc"
        aria-live="polite"
      >
        This folder is missing or can’t be written. No training logs are being saved.
      </p>
      <p
        v-if="trainingLogsFolderError"
        class="note badc"
      >
        {{ trainingLogsFolderError }}
      </p>
    </PrefCard>

    <PrefCard
      title="Updates"
      :subtitle="updatesLine"
    >
      <template #actions>
        <button
          type="button"
          class="btn sm"
          :disabled="update?.phase === 'checking' || update?.phase === 'downloading'"
          @click="checkNow"
        >
          Check now
        </button>
      </template>
      <PrefRow title="Check for updates automatically">
        <PrefToggle
          :model-value="get('application.updater.enabled')"
          :disabled="isLocked('application.updater.enabled')"
          label="Check for updates automatically"
          @update:model-value="set('application.updater.enabled', $event)"
        />
      </PrefRow>
      <PrefRow title="Install updates automatically and restart">
        <PrefToggle
          :model-value="get('application.updater.autoInstall')"
          :disabled="isLocked('application.updater.autoInstall')"
          label="Install updates automatically and restart"
          @update:model-value="set('application.updater.autoInstall', $event)"
        />
      </PrefRow>
      <PrefRow
        title="Release notes"
        :subtitle="`See what changed in ${ update?.availableVersion || update?.currentVersion || 'this version' }.`"
      >
        <button
          type="button"
          class="link"
          @click="checkNow"
        >
          Open
        </button>
      </PrefRow>
    </PrefCard>
  </div>
</template>
