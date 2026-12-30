<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="capture-studio-app">
    <!-- Loading screen -->
    <div
      v-if="loading"
      class="loading-screen"
    >
      <div class="loading-content">
        <svg
          class="loading-icon"
          width="48"
          height="48"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
        >
          <circle
            cx="12"
            cy="12"
            r="10"
          />
          <circle
            cx="12"
            cy="12"
            r="3"
            fill="currentColor"
          />
        </svg>
        <h2>Capture Studio</h2>
        <p class="loading-msg">
          {{ loadingMessage }}
        </p>
        <div class="loading-bar">
          <div class="loading-bar-fill" />
        </div>
      </div>
    </div>

    <div
      v-show="!loading"
      class="canvas"
      :class="canvasClass"
    >
      <CaptureCanvas
        ref="captureCanvasRef"
        :screen-stream="primaryStream"
        :current-layout="currentLayout"
        :primary-source="primarySource"
        :audio-only-sources="audioOnlySources"
        :audio-only-source-id="audioOnlySourceId"
        :paused-sources="pausedSources"
        :channels="splitChannels"
        @show-screen-menu="showScreenContextMenu"
        @show-camera-menu="showCameraContextMenu"
        @show-audio-menu="showAudioContextMenu"
        @toggle-pause="toggleSourcePause"
        @remove-source="removeSource"
      />

      <CaptureWatchView
        v-if="currentLayout === 'sidebyside'"
        :watch-sources="watchSources"
        :screen-source-options="watchScreenSourceOptions"
        :camera-device-options="watchCameraDeviceOptions"
        :audio-input-options="watchAudioInputOptions"
        :active-window-tracking="activeWindowTracking"
        :mic-quality-mode="micQualityMode"
        :mic-quality-modes="MIC_QUALITY_MODES"
        :system-audio-mode="systemAudioMode"
        :recording="recording"
        @show-screen-menu="showScreenContextMenu"
        @show-camera-menu="showCameraContextMenu"
        @show-audio-menu="showAudioContextMenu"
        @toggle-pause="toggleSourcePause"
        @remove-source="removeSource"
        @add-source="addPopupOpen = true"
        @screen-source-change="changeWatchScreenSource"
        @camera-device-change="changeWatchCameraDevice"
        @mic-device-change="changeWatchMicDevice"
        @quality-change="changeWatchQuality"
        @focus-tracking-change="setFocusTracking"
        @camera-effect-change="changeWatchCameraEffect"
        @mic-quality-change="setMicQualityMode"
        @system-audio-toggle="toggleWatchSystemAudio"
        @refresh-screen-sources="watchDeviceCatalog.refreshScreenSources()"
        @refresh-camera-devices="watchDeviceCatalog.refreshCameraDevices()"
        @refresh-audio-devices="watchDeviceCatalog.refreshAudioDevices()"
      />

      <TeleprompterLayout
        ref="teleprompterRef"
        :current-layout="currentLayout"
        :prompter-window-open="prompterEnabled"
        @toggle-prompter="togglePrompter"
        @close="selectLayout('pip')"
      />

      <CameraBubble
        :camera-stream="pipStream"
        :recording="recording"
        :camera-shape="cameraShape"
        :current-layout="currentLayout"
        :pip-source="pipSource"
        :paused-sources="pausedSources"
        @toggle-pause="toggleSourcePause"
        @remove-source="removeSource"
        @update:camera-shape="cameraShape = $event"
        @swap="swapAssignments"
        @show-screen-menu="showScreenContextMenu"
        @show-camera-menu="showCameraContextMenu"
      />

      <LayoutBar
        :current-layout="currentLayout"
        :layouts="layouts"
        @select-layout="selectLayout"
      />

      <!-- Info badges -->
      <div class="info-badges">
        <div class="info-badge">
          <div
            class="dot"
            :class="systemAudioMode !== 'none' ? 'green' : 'off'"
          />
          Speaker audio
        </div>
        <div
          v-if="recording"
          class="info-badge"
        >
          <div
            class="dot"
            style="background: var(--record-red); animation: blink 1s ease-in-out infinite;"
          />
          REC {{ timerDisplay }}
        </div>
        <div
          v-if="activeSourceCount > 0"
          class="info-badge"
        >
          {{ activeSourceCount }} source{{ activeSourceCount !== 1 ? 's' : '' }}
        </div>
      </div>

      <FloatingControls
        :sources="sources"
        :builtin-sources="builtinSources"
        :custom-sources="customSources"
        :recording="recording"
        :timer-display="timerDisplay"
        :prompter-enabled="prompterEnabled"
        :tracks-open="tracksOpen"
        :current-layout="currentLayout"
        :assign="assign"
        :icon-map="iconMap"
        @toggle-src="toggleSrc"
        @source-menu="showSourceContextMenu"
        @toggle-prompter="togglePrompter"
        @toggle-tracks="tracksOpen = !tracksOpen"
        @screenshot="doScreenshot"
        @toggle-record="toggleRecord"
        @add-source="addPopupOpen = true"
      />
    </div>

    <div
      v-if="setupOpen"
      class="record-setup-backdrop"
    >
      <section class="record-setup">
        <header><div><h2>{{ watchAreaTargetSourceId ? 'Select screen area' : 'Record screen' }}</h2><p>{{ watchAreaTargetSourceId ? 'Choose the display and drag the region for this stream.' : 'Choose what to capture.' }}</p></div><button @click="cancelSetup">×</button></header>
        <div v-if="!watchAreaTargetSourceId" class="setup-modes">
          <button :class="{ active: setupMode === 'display' }" @click="selectSetupMode('display')">Display</button>
          <button :class="{ active: setupMode === 'window' }" @click="selectSetupMode('window')">Window</button>
          <button :class="{ active: setupMode === 'area' }" @click="selectSetupMode('area')">Selected area</button>
        </div>
        <div class="setup-sources">
          <button
            v-for="source in visibleSetupSources"
            :key="source.id"
            :class="{ active: setupSourceId === source.id }"
            @click="setupSourceId = source.id"
          ><img :src="source.thumbnailDataUrl"><span>{{ source.name }}</span></button>
        </div>
        <div
          v-if="setupMode === 'area' && selectedSetupSource"
          ref="areaPickerRef"
          class="area-picker"
          @pointerdown="beginAreaSelection"
          @pointermove="moveAreaSelection"
          @pointerup="endAreaSelection"
        >
          <img :src="selectedSetupSource.thumbnailDataUrl" draggable="false">
          <div class="area-shade" />
          <div class="area-selection" :style="areaSelectionStyle" />
        </div>
        <div v-if="!watchAreaTargetSourceId" class="setup-options">
          <button :class="{ active: setupMic }" @click="setupMic = !setupMic">Mic {{ setupMic ? 'on' : 'off' }}</button>
          <button :class="{ active: setupCamera }" @click="setupCamera = !setupCamera">Camera {{ setupCamera ? 'on' : 'off' }}</button>
        </div>
        <footer><button class="setup-cancel" @click="cancelSetup">Cancel</button><button class="setup-record" :disabled="setupStarting || !setupSourceId" @click="startSetupRecording">{{ setupStarting ? (watchAreaTargetSourceId ? 'Applying…' : 'Starting…') : watchAreaTargetSourceId ? 'Apply area' : 'Record' }}</button></footer>
      </section>
    </div>

    <div v-if="closeConfirmationOpen" class="record-setup-backdrop capture-close-backdrop">
      <section class="record-setup capture-close-dialog" role="alertdialog" aria-modal="true" aria-labelledby="capture-close-title">
        <h2 id="capture-close-title">Close Capture Studio?</h2>
        <p>Closing Capture Studio will stop all its audio and video streams. Close anyway?</p>
        <p v-if="recording">The recording will be stopped and saved before Capture Studio closes.</p>
        <p v-if="closeError" role="alert" class="capture-close-error">{{ closeError }}</p>
        <footer>
          <button type="button" class="setup-cancel" :disabled="closingCapture" autofocus @click="keepCaptureOpen">Keep open</button>
          <button type="button" class="setup-record" :disabled="closingCapture" @click="stopCaptureAndClose">Stop streams and close</button>
        </footer>
      </section>
    </div>

    <TrackPanel
      :sources="sources"
      :tracks-open="tracksOpen"
      :recording="recording"
      :waveform-data="waveformData"
      :color-map="colorMap"
      :icon-map="iconMap"
      :disk-display="totalDiskDisplay"
      :paused-sources="pausedSources"
      @toggle-src="toggleSrc"
      @remove-source="removeSource"
      @toggle-pause="toggleSourcePause"
    />

    <AddSourceDialog
      :visible="addPopupOpen"
      :device-options="deviceOptions"
      @close="addPopupOpen = false"
      @add-source="confirmAdd"
    />

    <ContextMenu
      :visible="ctxMenu.visible"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :title="ctxMenu.title"
      :items="cameraContextItems"
      @close="ctxMenu.visible = false"
    />

    <!-- Disk space warning -->
    <div
      v-if="diskSpace.isLow.value && recording"
      class="info-badge"
      style="position: fixed; bottom: 70px; left: 50%; transform: translateX(-50%); z-index: 50; background: rgba(227, 179, 65, 0.15); border-color: var(--status-warning); color: var(--status-warning);"
    >
      <div
        class="dot"
        style="background: var(--status-warning);"
      />
      Low disk space: {{ diskSpace.availableGB.value }} remaining
    </div>

    <!-- Status message toast -->
    <div
      v-if="statusMessage"
      class="status-toast"
    >
      {{ statusMessage }}
    </div>

    <!-- Recording saved toast (top-right) -->
    <div
      v-if="lastSessionDir && !recording && !playbackOpen"
      class="recording-toast"
    >
      <div class="recording-toast-content">
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--status-success)"
          stroke-width="2"
        ><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" /></svg>
        <div class="recording-toast-text">
          <span class="recording-toast-title">Recording saved</span>
          <span class="recording-toast-sub">{{ timerDisplay }} captured</span>
        </div>
        <button
          class="playback-btn"
          @click="startInlinePlayback"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          ><polygon points="5 3 19 12 5 21 5 3" /></svg>
          Play
        </button>
        <button
          class="playback-btn"
          @click="openSessionFolder"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          ><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
          Folder
        </button>
        <button
          class="playback-btn dismiss"
          @click="lastSessionDir = ''"
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          ><line
            x1="18"
            y1="6"
            x2="6"
            y2="18"
          /><line
            x1="6"
            y1="6"
            x2="18"
            y2="18"
          /></svg>
        </button>
      </div>
    </div>

    <!-- Tile-based playback overlay -->
    <div
      v-if="playbackOpen"
      class="playback-overlay"
    >
      <div class="playback-header">
        <div class="playback-header-leading">
          <button
            class="playback-action-btn playback-back-btn"
            aria-label="Back to Capture Studio"
            title="Back to Capture Studio"
            @click="closePlayback"
          >
            ← Back
          </button>
          <span class="playback-title">Session Playback</span>
        </div>
        <div class="playback-header-actions">
          <button
            class="playback-action-btn"
            @click="playAllStreams"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            ><polygon points="5 3 19 12 5 21 5 3" /></svg>
            Play All
          </button>
          <button
            class="playback-action-btn"
            @click="pauseAllStreams"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            ><rect
              x="6"
              y="4"
              width="4"
              height="16"
            /><rect
              x="14"
              y="4"
              width="4"
              height="16"
            /></svg>
            Pause All
          </button>
          <button
            class="playback-close-btn"
            @click="closePlayback"
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
            ><line
              x1="18"
              y1="6"
              x2="6"
              y2="18"
            /><line
              x1="6"
              y1="6"
              x2="18"
              y2="18"
            /></svg>
          </button>
        </div>
      </div>
      <div class="playback-grid">
        <PlaybackTile
          v-for="stream in playbackStreams"
          :key="stream.id"
          :stream="stream"
          :label="tileName(stream)"
          :color="tileColor(stream.type)"
          :paused="isPlaybackPaused(stream.id)"
          @media="setPlaybackMedia"
          @toggle="togglePlayback"
          @close="removePlaybackStream"
          @context-menu="showPlaybackContextMenu"
          @play="setPlaybackPaused($event, false)"
          @pause="setPlaybackPaused($event, true)"
        />
      </div>
    </div>

    <!-- Flash overlay -->
    <div
      class="flash-overlay"
      :class="{ flash: flashActive }"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';

import AddSourceDialog from './capture-studio/AddSourceDialog.vue';
import CameraBubble from './capture-studio/CameraBubble.vue';
import CaptureCanvas from './capture-studio/CaptureCanvas.vue';
import CaptureWatchView from './capture-studio/CaptureWatchView.vue';
import ContextMenu from './capture-studio/ContextMenu.vue';
import { CameraEffectsMenu } from './capture-studio/effects/CameraEffectsMenu';
import FloatingControls from './capture-studio/FloatingControls.vue';
import LayoutBar from './capture-studio/LayoutBar.vue';
import TeleprompterLayout from './capture-studio/TeleprompterLayout.vue';
import TrackPanel from './capture-studio/TrackPanel.vue';
import PlaybackTile from './capture-studio/PlaybackTile.vue';
import { useAgentBridge } from './capture-studio/composables/useAgentBridge';
import { useAudioDriver } from './capture-studio/composables/useAudioDriver';
import { useDiskSpace } from './capture-studio/composables/useDiskSpace';
import { useInputEventTracker } from './capture-studio/composables/useInputEventTracker';
import { useMediaSources, QUALITY_PRESETS, type CropRegion, type QualityPreset, type ScreenSource } from './capture-studio/composables/useMediaSources';
import { listAudioDevices } from './capture-studio/composables/useMicCapture';
import { useMicRecording, type MicQualityMode } from './capture-studio/composables/useMicRecording';
import { CaptureSessionLifecycle } from './capture-studio/effects/CaptureSessionLifecycle';
import { CapturePipAssignmentPolicy } from './capture-studio/services/CapturePipAssignmentPolicy';
import { CapturePipSlotPicker, type CapturePipSlot } from './capture-studio/services/CapturePipSlotPicker';
import { CaptureSourceTileReplacer } from './capture-studio/services/CaptureSourceTileReplacer';
import { CaptureWatchDeviceCatalog } from './capture-studio/services/CaptureWatchDeviceCatalog';
import { CaptureWatchSourceProjector, type CaptureWatchDeviceOption } from './capture-studio/services/CaptureWatchSourceProjector';
import { CaptureSourceStartup } from './capture-studio/services/CaptureSourceStartup';
import { CaptureSourceController } from './capture-studio/services/CaptureSourceController';
import { CaptureWatchDefaultSourceStartup } from './capture-studio/services/CaptureWatchDefaultSourceStartup';
import { CaptureContextMenuRouter } from './capture-studio/services/CaptureContextMenuRouter';
import { PlaybackTileController } from './capture-studio/services/PlaybackTileController';
import { registerBrowserTabCloseGuard } from '@pkg/composables/useBrowserTabs';
import { useRecorder } from './capture-studio/composables/useRecorder';
import { useSettings } from './capture-studio/composables/useSettings';
import { useSpeakerCapture } from './capture-studio/composables/useSpeakerCapture';
import { useRmsWaveform, useAnalyserWaveform, levelToPercent } from './capture-studio/composables/useWaveform';
import { CaptureSessionManifestWriter, CaptureSessionRepository } from './capture-studio/services/CaptureSessionRepository';
import paths from '@pkg/utils/paths';


// ─── Context menu for source switching ───
import type { CtxMenuItem } from './capture-studio/ContextMenuItem';

const { ipcRenderer } = require('electron');
const { shell } = require('electron');
const sessionFs = require('fs');
const sessionPath = require('path');
const props = defineProps<{ tabId?: string }>();

// ─── Composables ───
const audioDriver = useAudioDriver();
const mediaSources = useMediaSources();
const sessionRepository = new CaptureSessionRepository(
  sessionPath.join(paths.sullaHome, 'captures'),
  new CaptureSessionManifestWriter(sessionFs, sessionPath),
  sessionFs,
  sessionPath,
  undefined,
  process.pid,
);
const recorder = useRecorder({ manageUnmount: false, sessionRepository });
const inputTracker = useInputEventTracker(recorder.logEvent);
const settings = useSettings();
const diskSpace = useDiskSpace();
const speakerCapture = useSpeakerCapture({ manageUnmount: false });
const micRecording = useMicRecording();

// Loading state
const loading = ref(true);
const loadingMessage = ref('Initializing Capture Studio...');

// ─── State ───
const recording = ref(false);
const captureLifecycle = new CaptureSessionLifecycle();
const closeConfirmationOpen = ref(false);
const closeError = ref('');
const closingCapture = ref(false);
let pendingCloseDecision: ((allow: boolean) => void) | null = null;
let pendingCloseRequest: Promise<boolean> | null = null;
let unregisterCaptureCloseGuard: (() => void) | null = null;
let windowCloseRequestIds: string[] = [];
// All entry points (UI, setup and RPC) share the parent teardown barrier.
const sourceStartup = new CaptureSourceStartup(captureLifecycle);
sourceStartup.protectMediaSources(mediaSources);
const screenTileReplacer = new CaptureSourceTileReplacer(
  (tileId, deviceId, crop) => mediaSources.acquireScreenForSource(tileId, deviceId, crop),
  () => { if (!captureLifecycle.isClosing) updateStreamAssignments(); },
  () => recording.value || captureLifecycle.hasPendingAcquisitions || captureLifecycle.isClosing,
);
// Mic, BlackHole and native loopback starts go through the same barrier.
const audioOwnership = sourceStartup.protectAudio(audioDriver, speakerCapture);
const tracksOpen = ref(false);
const currentLayout = ref('pip');
const cameraShape = ref('circle');
const prompterEnabled = ref(false);
const flashActive = ref(false);
const addPopupOpen = ref(false);
const statusMessage = ref('');
const lastSessionDir = ref('');
const setupOpen = ref(false);
const setupStarting = ref(false);
const setupMode = ref<'display' | 'window' | 'area'>('display');
const setupSources = ref<ScreenSource[]>([]);
const setupSourceId = ref('');
const setupMic = ref(true);
const setupCamera = ref(false);
const watchAreaTargetSourceId = ref('');
const areaPickerRef = ref<HTMLElement | null>(null);
const areaRegion = reactive<CropRegion>({ x: 0.15, y: 0.15, width: 0.7, height: 0.7 });
let areaStart: { x:number; y:number } | null = null;
interface PlaybackStream {
  id:          string;
  type:        string;
  filename:    string;
  format:      string;
  startOffset: number;
  filePath:    string;
  isVideo:     boolean;
}
const playbackOpen = ref(false);
const playbackStreams = ref<PlaybackStream[]>([]);
const playbackRefs = ref<Record<string, HTMLMediaElement | null>>({});
const playbackPaused = reactive<Record<string, boolean>>({});
const playbackTileController = new PlaybackTileController(
  id => playbackRefs.value[id], removePlaybackTile,
  id => playbackPaused[id] ?? playbackRefs.value[id]?.paused ?? true,
  (id, paused) => { playbackPaused[id] = paused; },
);
let sourceCounter = 0;
const pausedSources = reactive<Record<string, boolean>>({});
const sourceRemovals = new Map<string, Promise<void>>();

function toggleSourcePause(id: string): void {
  const source = sources.find(candidate => candidate.id === id);
  if (!source || !source.on) return;
  const paused = !pausedSources[id];
  if (source.type === 'screen') {
    const stream = mediaSources.screenStreams[id];
    stream?.getTracks().forEach(track => { track.enabled = !paused; });
  } else if (source.type === 'camera') {
    const stream = mediaSources.cameraStreams[id];
    stream?.getTracks().forEach(track => { track.enabled = !paused; });
  } else if (source.type === 'mic') {
    micRecording.setPaused(paused);
  } else if (source.type === 'system') {
    speakerCapture.setPaused(paused);
  }
  pausedSources[id] = paused;
}

const assign = reactive({ primary: 'screen', pip: 'cam' });
const pipAssignmentPolicy = new CapturePipAssignmentPolicy();
const pipSlotPicker = new CapturePipSlotPicker();

interface Source {
  id:      string;
  type:    string;
  name:    string;
  color:   string;
  status:  string;
  builtin: boolean;
  on:      boolean;
  isVideo: boolean;
  errorReason?: string;
}

const sources = reactive<Source[]>([
  { id: 'screen', type: 'screen', name: 'Screen', color: 'screen', status: '—', builtin: true, on: false, isVideo: true },
  { id: 'cam', type: 'camera', name: 'Camera', color: 'cam', status: '—', builtin: true, on: false, isVideo: true },
  { id: 'mic', type: 'mic', name: 'Microphone', color: 'mic', status: '—', builtin: true, on: false, isVideo: false },
  { id: 'system', type: 'system', name: 'System Audio', color: 'sys', status: '—', builtin: true, on: false, isVideo: false },
]);
const sourceController = new CaptureSourceController({
  startSource: (sourceId, action) => sourceStartup.startSource(sourceId, action),
  isClosing: () => captureLifecycle.isClosing,
  assertCameraMutable: sourceId => mediaSources.assertCameraMutable(sourceId),
  acquireSource: async(source, options) => {
    const studioSource = sources.find(candidate => candidate.id === source.id);
    if (!studioSource) return;
    if (studioSource.type === 'screen') {
      await mediaSources.acquireScreenForSource(studioSource.id, deviceIdMap[studioSource.name]);
      console.log('[CaptureStudio] Screen acquired, stream:', mediaSources.screenStream.value ? 'active' : 'null', 'tracks:', mediaSources.screenStream.value?.getVideoTracks().length);
      if (!captureLifecycle.isClosing) updateStreamAssignments();
    } else if (studioSource.type === 'camera') {
      await mediaSources.acquireCameraForSource(studioSource.id, options.useSystemDefault ? undefined : deviceIdMap[studioSource.name]);
      const stream = mediaSources.cameraStreams[studioSource.id];
      console.log('[CaptureStudio] Camera acquired:', studioSource.id, stream ? 'active' : 'null', 'tracks:', stream?.getVideoTracks().length);
      if (!captureLifecycle.isClosing) updateStreamAssignments();
    } else if (studioSource.type === 'mic') {
      await audioOwnership.acquireMic(['webm-opus', 'pcm-s16le'], () => captureLifecycle.isClosing);
    } else if (studioSource.type === 'system') {
      await enableSystemAudio();
    }
  },
  releaseSource: async(source) => {
    const studioSource = sources.find(candidate => candidate.id === source.id);
    if (!studioSource) return;
    if (studioSource.type === 'screen') {
      mediaSources.releaseScreen(studioSource.id);
    } else if (studioSource.type === 'camera') {
      await mediaSources.releaseCamera(studioSource.id);
    } else if (studioSource.type === 'mic') {
      await audioOwnership.releaseMic();
    } else if (studioSource.type === 'system') {
      await disableSystemAudio();
    }
  },
  setStatusMessage: message => { statusMessage.value = message; },
  afterSourceChange: () => {
    autoAssign();
    updateStreamAssignments();
    console.log('[CaptureStudio] After autoAssign:', {
      layout: currentLayout.value,
      primary: assign.primary,
      pip: assign.pip,
      videoSources: videoSources.value.map(source => source.id),
      screenStream: mediaSources.screenStream.value ? 'active' : 'null',
      cameraStream: mediaSources.cameraStream.value ? 'active' : 'null',
      primaryStream: primaryStream.value ? 'active' : 'null',
    });
  },
  reportFailure: (source, error) => console.error(`[CaptureStudio] Failed to acquire ${source.type}:`, error instanceof Error ? error.message : error),
});
const defaultSourceStartup = new CaptureWatchDefaultSourceStartup({
  sources,
  ensureSourceOn: (source, options) => {
    const studioSource = sources.find(candidate => candidate.id === source.id);
    return studioSource ? sourceController.ensureSourceOn(studioSource, options) : Promise.resolve();
  },
});
const selectedScreenSourceIds = reactive<Record<string, string>>({});
const selectedScreenAreas = reactive<Record<string, boolean>>({});
const contextMenuRouter = new CaptureContextMenuRouter();

const builtinSources = computed(() => sources.filter(s => s.builtin));
const customSources = computed(() => sources.filter(s => !s.builtin));
const visibleSetupSources = computed(() => setupSources.value.filter(source => setupMode.value === 'window' ? source.id.startsWith('window:') : source.id.startsWith('screen:')));
const selectedSetupSource = computed(() => setupSources.value.find(source => source.id === setupSourceId.value));
const areaSelectionStyle = computed(() => ({ left: `${ areaRegion.x * 100 }%`, top: `${ areaRegion.y * 100 }%`, width: `${ areaRegion.width * 100 }%`, height: `${ areaRegion.height * 100 }%` }));

const colorMap: Record<string, string> = { screen: 'screen', camera: 'cam', mic: 'mic', system: 'sys' };

// ── Mic quality mode ──
const MIC_QUALITY_MODES = [
  { id: 'raw', label: 'Studio Quality — Raw (ASMR)' },
  { id: 'noise-reduction', label: 'Studio Quality — Voice' },
  { id: 'voice-compressed', label: 'Studio Quality — Voice + Compression' },
  { id: 'streaming', label: 'Compressed — Streaming' },
  { id: 'streaming-voice', label: 'Compressed — Voice' },
] as const;
const micQualityMode = ref('raw');
const QUALITY_PRESET_IDS: readonly QualityPreset[] = ['auto', '480p', '720p', '1080p', '4k', 'highest'];

function isQualityPreset(value: string): value is QualityPreset {
  return QUALITY_PRESET_IDS.includes(value as QualityPreset);
}

// ── Active window tracking (records full screen + logs window bounds) ──
const activeWindowTracking = ref(false);

const iconMap: Record<string, string> = {
  screen: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
  camera: '<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>',
  mic:    '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/>',
  system: '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>',
};

const deviceOptions: Record<string, string[]> = {
  screen: ['Entire Screen', 'Custom Region...', 'Screen 1 — Built-in Retina', 'Screen 2 — S27E590', 'VS Code', 'Chrome', 'Slack', 'Terminal'],
  camera: ['FaceTime HD Camera', 'Continuity Camera — iPhone', 'Logitech C920'],
  mic:    ['MacBook Microphone', 'AirPods Pro', 'Blue Yeti', 'Rode NT-USB'],
  system: ['System Audio (Audio Driver)'],
};

// Map device labels → real browser deviceIds (populated during enumeration)
const deviceIdMap = reactive<Record<string, string>>({});
const watchScreenSourceOptions = ref<CaptureWatchDeviceOption[]>([]);
const watchCameraDeviceOptions = ref<CaptureWatchDeviceOption[]>([]);
const watchAudioInputOptions = ref<CaptureWatchDeviceOption[]>([]);
const watchTrackFiles = ref<Record<string, string>>({});
const effectsMenuRevision = ref(0);
const watchDeviceCatalog = new CaptureWatchDeviceCatalog({
  listScreenSources: mediaSources.listScreenSources,
  listVideoDevices: mediaSources.listVideoDevices,
  listAudioDevices,
  setupSources,
  screenOptions: watchScreenSourceOptions,
  cameraOptions: watchCameraDeviceOptions,
  audioOptions: watchAudioInputOptions,
  deviceIdMap,
});

const layouts = [
  { id: 'pip', tip: 'PiP', icon: '<rect x="2" y="2" width="20" height="20" rx="2"/><circle cx="7" cy="17" r="3"/>' },
  { id: 'sidebyside', tip: 'Watch', icon: '<rect x="2" y="2" width="20" height="20" rx="2"/><path d="M8 2v20M8 8h14"/>' },
  { id: 'screenonly', tip: 'Screen Only', icon: '<rect x="2" y="2" width="20" height="20" rx="2"/>' },
  { id: 'camonly', tip: 'Camera Only', icon: '<circle cx="12" cy="12" r="10"/>' },
  { id: 'teleprompter', tip: 'Teleprompter', icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>' },
];

// ─── Computed ───
const canvasClass = computed(() => {
  if (currentLayout.value === 'pip') return '';
  return 'layout-' + currentLayout.value;
});

const videoSources = computed(() => sources.filter(s => s.isVideo && s.on));
const splitChannels = computed(() => sources.filter(source => source.on).map(source => ({
  id: source.id,
  type: source.type,
  name: source.name,
  stream: source.type === 'screen' ? mediaSources.screenStreams[source.id] || (source.id === 'screen' ? mediaSources.screenStream.value : null)
    : source.type === 'camera' ? mediaSources.cameraStreams[source.id] || (source.id === 'cam' ? mediaSources.cameraStream.value : null) : null,
  level: source.type === 'mic' ? (pausedSources[source.id] ? 0 : audioDriver.micLevel.value)
    : source.type === 'system' ? (pausedSources[source.id] ? 0 : (speakerCapture.level.value || audioDriver.speakerLevel.value)) : 0,
})));

const primarySource = computed(() => sources.find(s => s.id === assign.primary && s.on) || null);
const pipSource = computed(() => sources.find(s => s.id === assign.pip && s.on) || null);

const activeSourceCount = computed(() => sources.filter(s => s.on).length);

// Slot refs follow source assignments as well as published stream replacements.
const primaryStream = ref<MediaStream | null>(null);
const pipStream = ref<MediaStream | null>(null);

// Both preview slots and recorder read the same published camera output.
watch([primarySource, pipSource, mediaSources.screenStreams, mediaSources.screenStream, mediaSources.cameraStreams, mediaSources.cameraStream],
  () => updateStreamAssignments(), { flush: 'sync' });

function updateStreamAssignments() {
  const primary = primarySource.value;
  if (!primary) {
    primaryStream.value = null;
  } else if (primary.type === 'screen') {
    primaryStream.value = mediaSources.screenStreams[primary.id] || (primary.id === 'screen' ? mediaSources.screenStream.value : null);
  } else if (primary.type === 'camera') {
    primaryStream.value = mediaSources.cameraStreams[primary.id] || (primary.id === 'cam' ? mediaSources.cameraStream.value : null);
  } else {
    primaryStream.value = null;
  }

  const pip = pipSource.value;
  if (!pip) {
    pipStream.value = null;
  } else if (pip.type === 'screen') {
    pipStream.value = mediaSources.screenStreams[pip.id] || (pip.id === 'screen' ? mediaSources.screenStream.value : null);
  } else if (pip.type === 'camera') {
    pipStream.value = mediaSources.cameraStreams[pip.id] || (pip.id === 'cam' ? mediaSources.cameraStream.value : null);
  } else {
    pipStream.value = null;
  }
}

const totalDiskDisplay = computed(() => {
  const total = recorder.bytesWritten.value + speakerCapture.bytesWritten.value + micRecording.bytesWritten.value;
  if (total === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(total) / Math.log(k));
  return parseFloat((total / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
});

const audioOnlySources = computed(() => {
  return sources.filter(s => !s.isVideo && s.on).map(s => s.name).join(' + ') || 'No sources';
});
const audioOnlySourceId = computed(() => sources.find(source => source.on && source.type === 'mic')?.id
  || sources.find(source => source.on && source.type === 'system')?.id
  || 'mic');

const timerDisplay = computed(() => {
  const secs = recorder.elapsedSeconds.value;
  const m = String(Math.floor(secs / 60)).padStart(2, '0');
  const s = String(secs % 60).padStart(2, '0');
  return m + ':' + s;
});

// ─── Template refs for child components ───
const teleprompterRef = ref<InstanceType<typeof TeleprompterLayout> | null>(null);
const captureCanvasRef = ref<InstanceType<typeof CaptureCanvas> | null>(null);

// ─── Floating teleprompter window ───

async function togglePrompter() {
  prompterEnabled.value = !prompterEnabled.value;

  if (prompterEnabled.value) {
    await ipcRenderer.invoke('teleprompter:open');
    // Send full state to the floating window
    syncPrompterFull();
  } else {
    await ipcRenderer.invoke('teleprompter:close');
  }
}

/** Send everything — script, position, style — to the floating window. */
function syncPrompterFull() {
  const tp = teleprompterRef.value;
  if (!tp) return;

  const rawWords = tp.tpWords?.value || tp.tpWords || [];
  const words = [...rawWords]; // unwrap reactive Proxy to plain array
  const currentIndex = Number(tp.tpCurrentIndex?.value ?? tp.tpCurrentIndex ?? 0);
  const fontSize = Number(tp.tpFontSize?.value ?? tp.tpFontSize ?? 28);
  const highlightColor = String(tp.tpHighlightColor?.value ?? tp.tpHighlightColor ?? '#58a6ff');

  if (words.length > 0) {
    ipcRenderer.invoke('teleprompter:set-script', { words, currentIndex });
  }
  ipcRenderer.invoke('teleprompter:set-style', { fontSize, highlightColor });
}

// Position sync removed — the main process (teleprompterTracking.ts)
// broadcasts position updates directly to the float window.

function syncPrompterStyle(style: { fontSize: number; highlightColor: string }) {
  if (prompterEnabled.value) {
    ipcRenderer.invoke('teleprompter:set-style', { fontSize: Number(style.fontSize), highlightColor: String(style.highlightColor) });
  }
}

function syncPrompterScriptChange(data: { words: string[]; currentIndex: number }) {
  if (prompterEnabled.value) {
    ipcRenderer.invoke('teleprompter:set-script', { words: [...data.words], currentIndex: Number(data.currentIndex) });
  }
}

// ─── Auto-assign: pick best layout when sources change ───
function autoAssign() {
  const vids = videoSources.value;

  if (!vids.find(s => s.id === assign.primary)) {
    assign.primary = vids[0]?.id || '';
  }

  if (!vids.find(s => s.id === assign.pip) || assign.pip === assign.primary) {
    assign.pip = vids.find(s => s.id !== assign.primary)?.id || '';
  }

  if (vids.length === 0) {
    currentLayout.value = 'audioonly';
  } else if (vids.length === 1) {
    assign.primary = vids[0].id;
    assign.pip = '';
    if (currentLayout.value === 'audioonly') {
      currentLayout.value = 'screenonly';
    }
  } else if (currentLayout.value === 'audioonly') {
    currentLayout.value = 'pip';
  } else if (currentLayout.value === 'screenonly' || currentLayout.value === 'camonly') {
    if (vids.length >= 2) currentLayout.value = 'pip';
  }

  pipAssignmentPolicy.apply(assign, vids, currentLayout.value);
}

function readManifestTrackFiles(sessionDir: string): Record<string, string> {
  const filePath = require('path').join(sessionDir, 'manifest.json');
  const fs = require('fs');
  if (!sessionDir || !fs.existsSync(filePath)) return {};
  try {
    const manifest = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return Object.fromEntries((Array.isArray(manifest.streams) ? manifest.streams : [])
      .filter((stream: any) => typeof stream?.id === 'string' && typeof stream?.filename === 'string')
      .map((stream: any) => [stream.id, stream.filename]));
  } catch (error: any) {
    console.warn('[CaptureStudio] Could not read Watch track filenames:', error.message);
    return {};
  }
}

// The badge used to track only the BlackHole fallback, so it read "off" whenever native
// loopback was the one capturing system audio.
const systemAudioMode = computed<'native' | 'blackhole' | 'none'>(() => {
  const stream = speakerCapture.nativeStream.value;

  if (stream && stream.active && stream.getAudioTracks().some(track => track.readyState === 'live')) return 'native';

  return audioDriver.speakerRunning.value ? 'blackhole' : 'none';
});

function hasNativeSystemAudio(): boolean {
  const stream = speakerCapture.nativeStream.value;
  return !!stream && stream.active && stream.getAudioTracks().some(track => track.readyState === 'live');
}

async function enableSystemAudio(): Promise<void> {
  if (hasNativeSystemAudio()) return;

  const native = await speakerCapture.acquireNative(() => captureLifecycle.isClosing);
  if (captureLifecycle.isClosing || native) return;

  // BlackHole/CoreAudio is intentionally fallback-only. It remains useful on
  // older Electron/macOS combinations where native loopback is unavailable.
  await audioOwnership.acquireSpeaker();
  if (!audioDriver.speakerRunning.value) {
    throw new Error('Native loopback and BlackHole fallback are both unavailable');
  }
}

async function disableSystemAudio(): Promise<void> {
  speakerCapture.releaseNative();
  if (speakerCapture.mode.value === 'blackhole') await speakerCapture.stop();
  await audioOwnership.releaseSpeaker();
}

// ─── Source toggles (wired to real capture) ───
function toggleSrc(src: Source, options: { useSystemDefault?: boolean } = {}) {
  return sourceController.toggleSource(src, options);
}

// ─── Layout selection ───
async function selectLayout(layout: string) {
  const vids = videoSources.value;

  if (layout === 'camonly') {
    const cam = vids.find(s => s.type === 'camera') || vids[0];
    if (cam) {
      // Keep the other slot distinct when promoting the secondary camera.
      if (assign.pip === cam.id) assign.pip = assign.primary;
      assign.primary = cam.id;
    }
  }

  if (layout === 'sidebyside' && !assign.pip) {
    assign.pip = vids.find(s => s.id !== assign.primary)?.id || '';
  }

  currentLayout.value = layout;

  if (layout === 'teleprompter') {
    await teleprompterRef.value?.activate();
    // Auto-open the floating teleprompter window
    if (!prompterEnabled.value) {
      prompterEnabled.value = true;
      ipcRenderer.invoke('teleprompter:open').then(() => syncPrompterFull());
    }
  } else {
    teleprompterRef.value?.deactivate();
  }
}

// ─── Swap primary and pip ───
function swapAssignments() {
  if (assign.primary && assign.pip) {
    const tmp = assign.primary;
    assign.primary = assign.pip;
    assign.pip = tmp;
  }
}

// ─── Record (wired to disk writer) ───
let _stoppingFromCritical = false; // guard against infinite recursion from disk critical callback

function selectSetupMode(mode:'display'|'window'|'area') {
  setupMode.value = mode;
  const first = visibleSetupSources.value[0];
  if (!visibleSetupSources.value.some(source => source.id === setupSourceId.value)) setupSourceId.value = first?.id || '';
}

function areaPoint(event:PointerEvent):{ x:number; y:number } | null {
  const element = areaPickerRef.value;
  if (!element) return null;
  const bounds = element.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)),
  };
}

function beginAreaSelection(event:PointerEvent) {
  const point = areaPoint(event);
  if (!point) return;
  areaStart = point;
  areaPickerRef.value?.setPointerCapture(event.pointerId);
  Object.assign(areaRegion, { x: point.x, y: point.y, width: 0, height: 0 });
}

function moveAreaSelection(event:PointerEvent) {
  if (!areaStart) return;
  const point = areaPoint(event);
  if (!point) return;
  Object.assign(areaRegion, {
    x: Math.min(areaStart.x, point.x), y: Math.min(areaStart.y, point.y),
    width: Math.abs(point.x - areaStart.x), height: Math.abs(point.y - areaStart.y),
  });
}

function endAreaSelection(event:PointerEvent) {
  moveAreaSelection(event);
  areaStart = null;
}

async function openRecordSetup(params:Record<string, unknown>) {
  while (loading.value) await new Promise(resolve => setTimeout(resolve, 50));
  setupMic.value = params.mic !== false;
  setupCamera.value = params.camera === true;
  setupSources.value = await mediaSources.listScreenSources();
  selectSetupMode('display');
  setupOpen.value = true;
}

async function setSetupSource(type:'mic'|'camera', enabled:boolean) {
  const source = sources.find(candidate => candidate.type === type);
  if (source && source.on !== enabled) await toggleSrc(source);
}

async function startSetupRecording() {
  if (!setupSourceId.value || setupStarting.value) return;
  if (watchAreaTargetSourceId.value && recording.value) {
    statusMessage.value = 'Stop recording before changing the selected screen area';
    return;
  }
  setupStarting.value = true;
  try {
    const crop = setupMode.value === 'area' ? { ...areaRegion } : undefined;
    if (crop && (crop.width < 0.01 || crop.height < 0.01)) throw new Error('Drag to select an area first');
    if (watchAreaTargetSourceId.value) {
      const sourceId = watchAreaTargetSourceId.value;
      const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'screen');
      const selectedDisplay = setupSources.value.find(candidate => candidate.id === setupSourceId.value);
      if (!source || !selectedDisplay || !crop) throw new Error('Choose a display and drag to select an area first');
      await selectScreenSource(source, selectedDisplay, crop, true);
      if (captureLifecycle.isClosing) return;
      setupOpen.value = false;
      watchAreaTargetSourceId.value = '';
      return;
    }
    await mediaSources.acquireScreen(setupSourceId.value, crop);
    const screenSource = sources.find(source => source.type === 'screen');
    if (screenSource) screenSource.on = true;
    await setSetupSource('mic', setupMic.value);
    await setSetupSource('camera', setupCamera.value);
    autoAssign();
    updateStreamAssignments();
    setupOpen.value = false;
    await toggleRecord();
  } catch (error:any) {
    statusMessage.value = error?.message || 'Could not start recording';
    setTimeout(() => { statusMessage.value = '' }, 5000);
  } finally {
    setupStarting.value = false;
  }
}

async function toggleRecord() {
  return captureLifecycle.run(async() => {
  if (captureLifecycle.isClosing) return;
  if (!recording.value) {
    statusMessage.value = 'Preparing interrupted recordings…';
    try {
      await ipcRenderer.invoke('capture-studio:await-session-recovery');
      statusMessage.value = '';
    } catch (error) {
      statusMessage.value = `Capture Studio could not finish recording recovery: ${ error instanceof Error ? error.message : String(error) }`;
      setTimeout(() => { statusMessage.value = '' }, 8000);
      return;
    }

    // Check disk space before starting
    const spaceCheck = diskSpace.checkBeforeRecording();
    if (!spaceCheck.ok) {
      statusMessage.value = spaceCheck.message;
      setTimeout(() => { statusMessage.value = '' }, 5000);
      return;
    }

    // Lock camera lifecycle before asynchronous recorder/audio startup.
    try {
      await mediaSources.beginAllCameraRecordings();
      if (captureLifecycle.isClosing) { mediaSources.endAllCameraRecordings(); return; }
    }
    catch (error: any) { statusMessage.value = error.message; return; }

    // Gather active streams for recording — check stream.active not just existence
    const streams: { id: string; type: 'screen' | 'camera' | 'mic' | 'system-audio'; stream: MediaStream; quality?: QualityPreset }[] = [];

    // Mic recording is handled by useMicRecording via the controller's
    // mic-pcm-socket (PCM) or mic-socket (WebM). Not a MediaRecorder stream.

    // Screen — video only, no mic audio muxed in
    for (const source of sources.filter(candidate => candidate.type === 'screen' && candidate.on)) {
      const screenVal = mediaSources.screenStreams[source.id] || (source.id === 'screen' ? mediaSources.screenStream.value : null);
      if (screenVal?.active) streams.push({ id: source.id, type: 'screen', stream: screenVal, quality: mediaSources.screenQuality.value });
    }

    // Camera — video only, no mic audio muxed in
    for (const source of sources.filter(candidate => candidate.type === 'camera' && candidate.on)) {
      const camVal = mediaSources.cameraStreams[source.id] || (source.id === 'cam' ? mediaSources.cameraStream.value : null);
      if (camVal?.active) streams.push({ id: source.id, type: 'camera', stream: camVal, quality: mediaSources.cameraQualities[source.id] || mediaSources.cameraQuality.value });
    }

    const systemAudioVal = speakerCapture.nativeStream.value;
    if (systemAudioVal?.active) {
      streams.push({ id: 'speaker', type: 'system-audio', stream: systemAudioVal });
    }

    if (streams.length === 0 && !audioDriver.micRunning.value && !audioDriver.speakerRunning.value) {
      mediaSources.endAllCameraRecordings();
      statusMessage.value = 'Enable at least one source to record';
      setTimeout(() => { statusMessage.value = '' }, 3000);
      return;
    }

    let sessionId: string;
    try {
      sessionId = recorder.startSession(streams);
    } catch (e: any) {
      mediaSources.endAllCameraRecordings();
      console.error('[CaptureStudio] Failed to start recording session:', e.message || e);
      statusMessage.value = 'Failed to start recording: ' + (e.message || 'unknown error');
      setTimeout(() => { statusMessage.value = '' }, 5000);
      return;
    }

    if (!sessionId) {
      mediaSources.endAllCameraRecordings();
      statusMessage.value = recorder.error.value || 'Failed to start recording';
      setTimeout(() => { statusMessage.value = '' }, 5000);
      return;
    }
    watchTrackFiles.value = {};

    try {
      // Native loopback is already a MediaRecorder stream above. The legacy
      // audio-driver socket is used only when native capture was unavailable.
      if (!hasNativeSystemAudio() && audioDriver.speakerRunning.value) {
        const path = require('path');
        const speakerPath = path.join(recorder.getSessionDir(), 'speaker.wav');
        const started = await speakerCapture.start(speakerPath);
        if (!started) throw new Error('BlackHole speaker stream did not start');
        recorder.registerExternalStream({
          id:              'speaker',
          type:            'system-audio',
          filename:        'speaker.wav',
          format:          'wav',
          getBytesWritten: () => speakerCapture.bytesWritten.value,
        });
      }

      // Start mic recording via controller socket if mic is running.
      if (audioDriver.micRunning.value) {
        const path = require('path');
        // The recorder uses PCM for every selected mode so a pause never drops
        // arbitrary WebM clusters. The persisted quality preference is unchanged.
        const ext = 'wav';
        const micPath = path.join(recorder.getSessionDir(), `mic.${ ext }`);
        const started = await micRecording.start(micPath, micQualityMode.value as MicQualityMode);
        if (!started) throw new Error('Microphone stream did not start');
        recorder.registerExternalStream({
          id:              'mic',
          type:            'mic',
          filename:        `mic.${ ext }`,
          format:          ext,
          getBytesWritten: () => micRecording.bytesWritten.value,
        });
      }
    } catch (e: any) {
      console.error('[CaptureStudio] Failed to attach audio stream:', e.message || e);
      await Promise.all([micRecording.stop(), speakerCapture.mode.value === 'blackhole' ? speakerCapture.stop() : Promise.resolve('')])
        .catch(stopError => console.warn('[CaptureStudio] Audio cleanup failed after recording start error:', stopError));
      let finalizationError: unknown;
      try { await recorder.stopSession() }
      catch (stopError) { finalizationError = stopError }
      mediaSources.endAllCameraRecordings();
      statusMessage.value = finalizationError
        ? `Failed to start recording audio, and the temporary session could not be finalized: ${ finalizationError instanceof Error ? finalizationError.message : String(finalizationError) }`
        : `Failed to start recording audio: ${ e.message || 'unknown error' }`;
      setTimeout(() => { statusMessage.value = '' }, 5000);
      return;
    }

    if (captureLifecycle.isClosing) {
      try { await recorder.stopSession() }
      catch (error) {
        statusMessage.value = `Could not finalize the recording while closing. Its temporary session is preserved for recovery. ${ error instanceof Error ? error.message : String(error) }`;
      } finally { mediaSources.endAllCameraRecordings() }
      return;
    }
    recording.value = true;

    // Start event tracking (mouse clicks, keystrokes, window focus)
    inputTracker.startTracking();

    // Start disk space monitoring
    diskSpace.startMonitoring(() => {
      // Critical: auto-stop recording — guard against infinite recursion
      if (_stoppingFromCritical) return;
      _stoppingFromCritical = true;
      console.warn('[CaptureStudio] Critical disk space — stopping recording');
      toggleRecord().finally(() => { _stoppingFromCritical = false });
    });
  } else {
    // Stop event tracking + mic/speaker capture
    inputTracker.stopTracking();
    const stopErrors: string[] = [];
    try { await micRecording.stop() }
    catch (error) { stopErrors.push(`microphone: ${ error instanceof Error ? error.message : String(error) }`) }
    if (speakerCapture.mode.value === 'blackhole') {
      try { await speakerCapture.stop() }
      catch (error) { stopErrors.push(`speaker: ${ error instanceof Error ? error.message : String(error) }`) }
    }
    let sessionStopped = false;
    try {
      await recorder.stopSession();
      sessionStopped = true;
    } catch (error) {
      stopErrors.push(`recording finalization: ${ error instanceof Error ? error.message : String(error) }`);
    } finally {
      mediaSources.endAllCameraRecordings();
      recording.value = false;
      diskSpace.stopMonitoring();
    }

    if (!sessionStopped) {
      statusMessage.value = `Could not finalize the recording. Its temporary session is preserved for recovery. ${ stopErrors.join('; ') }`;
      setTimeout(() => { statusMessage.value = '' }, 8000);
      return;
    }

    // The recorder atomically moves its completed session out of .in-progress.
    const capturedSessionDir = recorder.getSessionDir();
    lastSessionDir.value = capturedSessionDir;
    watchTrackFiles.value = readManifestTrackFiles(capturedSessionDir);
    statusMessage.value = stopErrors.length
      ? `Recording saved, but one or more sources reported a stop error: ${ stopErrors.join('; ') }`
      : 'Recording saved';
    setTimeout(() => { statusMessage.value = '' }, 5000);
  }
  });
}

// ─── Screenshot ───
// ─── Playback ───
const TILE_COLORS: Record<string, string> = {
  screen:         '#58a6ff',
  camera:         '#5096b3',
  mic:            '#3fb950',
  'system-audio': '#e3b341',
};

function tileColor(type: string): string {
  return TILE_COLORS[type] || '#8b949e';
}

function tileName(stream: PlaybackStream): string {
  const names: Record<string, string> = {
    screen:         'Screen',
    camera:         'Camera',
    mic:            'Microphone',
    'system-audio': 'System Audio',
  };
  return names[stream.type] || stream.id;
}

function startInlinePlayback() {
  if (!lastSessionDir.value) return;
  const fs = require('fs');
  const path = require('path');

  try {
    const manifestPath = path.join(lastSessionDir.value, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      const files = fs.readdirSync(lastSessionDir.value);
      const mediaFiles = files.filter((f: string) => f.endsWith('.webm') || f.endsWith('.mp4') || f.endsWith('.wav'));
      playbackStreams.value = mediaFiles.map((f: string) => {
        const isVideo = f.startsWith('screen') || f.startsWith('camera');
        const type = f.startsWith('screen') ? 'screen' : f.startsWith('camera') ? 'camera' : f.startsWith('mic') ? 'mic' : 'system-audio';
        return {
          id:          f.replace(/\.\w+$/, ''),
          type,
          filename:    f,
          format:      f.endsWith('.wav') ? 'wav' : f.endsWith('.mp4') ? 'mp4' : 'webm',
          startOffset: 0,
          filePath:    path.join(lastSessionDir.value, f),
          isVideo,
        };
      });
    } else {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      playbackStreams.value = manifest.streams
        .filter((s: any) => s.bytes > 0)
        .map((s: any) => ({
          id:          s.id,
          type:        s.type,
          filename:    s.filename,
          format:      s.format,
          startOffset: Number(s.startOffset) || 0,
          filePath:    path.join(lastSessionDir.value, s.filename),
          isVideo:     s.type === 'screen' || s.type === 'camera',
        }));

    }

    if (playbackStreams.value.length > 0) {
      playbackOpen.value = true;
      playbackRefs.value = {};
      console.log('[CaptureStudio] Tile playback opened with', playbackStreams.value.length, 'streams');
    }
  } catch (e: any) {
    console.error('[CaptureStudio] Failed to open playback:', e.message);
  }
}

function playAllStreams() {
  const syncOffset = Math.max(0, ...playbackStreams.value.map(stream => stream.startOffset));
  Object.values(playbackRefs.value).forEach(el => {
    if (el) {
      const stream = playbackStreams.value.find(candidate => playbackRefs.value[candidate.id] === el);
      el.currentTime = stream ? Math.max(0, syncOffset - stream.startOffset) / 1000 : 0;
      el.play();
    }
  });
}

function pauseAllStreams() {
  Object.values(playbackRefs.value).forEach(el => {
    if (el) el.pause();
  });
}

function closePlayback() {
  pauseAllStreams();
  playbackOpen.value = false;
  playbackStreams.value = [];
  playbackRefs.value = {};
  Object.keys(playbackPaused).forEach(id => delete playbackPaused[id]);
}

function isPlaybackPaused(id: string): boolean { return playbackTileController.isPaused(id); }
function togglePlayback(id: string): void { playbackTileController.toggle(id); }
function removePlaybackStream(id: string): void { playbackTileController.close(id); }
function setPlaybackMedia(id: string, element: HTMLMediaElement | null): void {
  if (element) playbackRefs.value[id] = element;
  else delete playbackRefs.value[id];
}
function setPlaybackPaused(id: string, paused: boolean): void { playbackPaused[id] = paused; }
function removePlaybackTile(id: string): void {
  playbackStreams.value = playbackStreams.value.filter(stream => stream.id !== id);
  delete playbackRefs.value[id];
  delete playbackPaused[id];
  if (!playbackStreams.value.length) playbackOpen.value = false;
}
function showPlaybackContextMenu(event: MouseEvent, id: string): void {
  ctxMenu.title = tileName(playbackStreams.value.find(stream => stream.id === id)!);
  ctxMenu.items = [
    { id: 'playback-toggle', label: isPlaybackPaused(id) ? 'Resume' : 'Pause', action: () => togglePlayback(id) },
    { id: 'playback-close-source', label: 'Close tile', action: () => removePlaybackStream(id) },
  ];
  ctxMenu.x = event.clientX; ctxMenu.y = event.clientY; ctxMenu.visible = true;
}

function openSessionFolder() {
  if (!lastSessionDir.value) return;
  shell.openPath(lastSessionDir.value);
}

function doScreenshot() {
  flashActive.value = true;
  setTimeout(() => { flashActive.value = false }, 120);
}

// ─── Add source (from dialog) ───
async function confirmAdd(payload: { type: string; deviceId: string; label: string }) {
  sourceCounter++;
  const id = 'custom_' + sourceCounter;
  const isVideo = payload.type === 'screen' || payload.type === 'camera';

  const newSrc: Source = {
    id,
    type:    payload.type,
    name:    payload.label,
    color:   colorMap[payload.type] || 'custom',
    status:  payload.type === 'screen' ? '1080p' : payload.type === 'camera' ? '720p' : '-18 dB',
    builtin: false,
    on:      true,
    isVideo,
  };
  sources.push(newSrc);

  // Start mic via controller for new mic sources
  if (payload.type === 'mic') {
    try {
      // Switch to the selected device via the controller
      const deviceLabel = payload.deviceId;
      if (deviceLabel && deviceLabel !== 'default') {
        await audioDriver.setMicDevice(deviceLabel);
      }
      await audioOwnership.acquireMic(['webm-opus', 'pcm-s16le'], () => captureLifecycle.isClosing);
    } catch (e: any) {
      console.error('[CaptureStudio] Failed to start mic for new source:', e.message);
      newSrc.on = false;
    }
  } else if (payload.type === 'system') {
    try {
      await enableSystemAudio();
    } catch (e: any) {
      console.error('[CaptureStudio] Failed to start system audio:', e.message);
      newSrc.on = false;
    }
  }

  if (isVideo) {
    if (payload.type === 'screen') {
      const screenId = deviceIdMap[payload.deviceId] || payload.deviceId;
      deviceIdMap[newSrc.name] = screenId;
      try { await mediaSources.acquireScreenForSource(id, screenId); }
      catch (e: any) { newSrc.on = false; console.error('[CaptureStudio] Failed to start added screen:', e.message); }
    }
    if (payload.type === 'camera') {
      deviceIdMap[newSrc.name] = deviceIdMap[payload.deviceId] || payload.deviceId;
      try { await mediaSources.acquireCameraForSource(id, deviceIdMap[newSrc.name]); }
      catch (e: any) { newSrc.on = false; console.error('[CaptureStudio] Failed to start added camera:', e.message); }
    }
    autoAssign();
    updateStreamAssignments();
    if (currentLayout.value === 'screenonly' || currentLayout.value === 'camonly') {
      currentLayout.value = 'pip';
    }
  }

  addPopupOpen.value = false;
}

function removeSource(id: string): Promise<void> {
  const inFlight = sourceRemovals.get(id);
  if (inFlight) return inFlight;
  const operation = performSourceRemoval(id);
  sourceRemovals.set(id, operation);
  void operation.finally(() => { if (sourceRemovals.get(id) === operation) sourceRemovals.delete(id); }).catch(() => {});
  return operation;
}

async function performSourceRemoval(id: string): Promise<void> {
  // Finalize and release only this source's recording stream; the driver may have other consumers.
  const src = sources.find(s => s.id === id);
  if (recording.value && src?.type === 'mic') {
    try { await micRecording.stop(); }
    catch (error: any) { statusMessage.value = `Could not finish source file: ${ error.message || error }`; return; }
  } else if (recording.value && src?.type === 'system' && speakerCapture.mode.value === 'blackhole') {
    try { await speakerCapture.stop(); }
    catch (error: any) { statusMessage.value = `Could not finish source file: ${ error.message || error }`; return; }
  } else if (recording.value && (src?.type === 'camera' || src?.type === 'screen' || (src?.type === 'system' && speakerCapture.mode.value === 'native'))) {
    try { await recorder.finalizeSource(src?.type === 'system' ? 'speaker' : id); }
    catch (error: any) { statusMessage.value = `Could not finish source file: ${ error.message || error }`; return; }
  }
  if (src?.type === 'mic') {
    await micRecording.stop().catch(() => '');
    await audioOwnership.releaseMic();
  } else if (src?.type === 'system') {
    await speakerCapture.stop().catch(() => '');
    speakerCapture.releaseNative();
    await audioOwnership.releaseSpeaker();
  } else if (src?.type === 'screen') {
    mediaSources.releaseScreen(id);
    delete deviceIdMap[src.name];
  } else if (src?.type === 'camera') {
    await mediaSources.releaseCamera(id).catch(() => {});
    delete deviceIdMap[src.name];
  }
  const idx = sources.findIndex(s => s.id === id);
  if (idx > -1) sources.splice(idx, 1);
  delete pausedSources[id];
  autoAssign();
  updateStreamAssignments();
}

// ─── Audio meter animation (real data) ───
let meterAnimId: number | null = null;

watch(() => currentLayout.value, (layout) => {
  if (layout === 'audioonly') {
    startAudioMeter();
  } else {
    stopAudioMeter();
  }
});

function startAudioMeter() {
  if (meterAnimId) return;

  function tryStart() {
    const container = captureCanvasRef.value?.audioMeterVisRef;
    if (!container) {
      // Retry — DOM may not have rendered audioonly yet
      setTimeout(tryStart, 100);
      return;
    }

    if (container.children.length === 0) {
      const colors = ['var(--status-success)', 'var(--accent)', 'var(--info)', 'var(--status-success)'];
      for (let i = 0; i < 32; i++) {
        const bar = document.createElement('div');
        bar.className = 'meter-bar';
        bar.style.background = colors[i % colors.length];
        bar.style.height = '4px';
        container.appendChild(bar);
      }
    }

    let meterLogCount = 0;
    function animateMeter() {
      if (!container || currentLayout.value !== 'audioonly') {
        meterAnimId = null;
        return;
      }
      const bars = container.children;

      // Combine mic level (from controller VAD) + speaker level
      const spActive = speakerCapture.active.value;
      const speakerPaused = sources.some(source => source.type === 'system' && source.on && pausedSources[source.id]);
      const speakerLvl = speakerPaused ? 0 : spActive ? speakerCapture.level.value : audioDriver.speakerLevel.value;
      const micPaused = sources.some(source => source.type === 'mic' && source.on && pausedSources[source.id]);
      const micLvl = audioDriver.micRunning.value && !micPaused ? audioDriver.micLevel.value : 0;
      const combinedLevel = Math.max(speakerLvl, micLvl);

      // Log occasionally to debug
      meterLogCount++;
      if (meterLogCount <= 5 || meterLogCount % 300 === 0) {
        console.log('[AudioMeter]', { combinedLevel: combinedLevel.toFixed(3), micLvl: micLvl.toFixed(3), speakerLvl: speakerLvl.toFixed(3), micRunning: audioDriver.micRunning.value, bars: bars.length });
      }

      for (let i = 0; i < bars.length; i++) {
        const el = bars[i] as HTMLElement;
        const center = bars.length / 2;
        const dist = Math.abs(i - center) / center;
        const base = (1 - dist) * combinedLevel * 100;
        const jitter = combinedLevel > 0.001 ? (Math.random() - 0.5) * combinedLevel * 40 : 0;
        const h = Math.max(4, base + jitter);
        el.style.height = h + 'px';
        el.style.opacity = String(0.4 + (h / 120) * 0.6);
      }
      meterAnimId = requestAnimationFrame(animateMeter);
    }
    meterAnimId = requestAnimationFrame(animateMeter);
  }

  nextTick(tryStart);
}

function stopAudioMeter() {
  if (meterAnimId) {
    cancelAnimationFrame(meterAnimId);
    meterAnimId = null;
  }
}

const ctxMenu = reactive({
  visible: false,
  x:       0,
  y:       0,
  title:   '',
  items:   [] as CtxMenuItem[],
});

function buildQualityChildren(
  currentPreset: string,
  setFn: (p: any) => Promise<void>,
  presets: readonly ('4k' | '1080p' | '720p' | '480p' | 'highest')[],
  autoLabel: string,
): CtxMenuItem[] {
  return [
    { id: 'q-auto', label: autoLabel, active: currentPreset === 'auto', action: () => applyQualityPreset(setFn, 'auto') },
    ...presets.map(preset => ({
      id:     `q-${ preset }`,
      label:  QUALITY_PRESETS[preset].label,
      active: currentPreset === preset,
      badge:  preset === 'highest' ? 'Max' : `${ QUALITY_PRESETS[preset].width }×${ QUALITY_PRESETS[preset].height }`,
      action: () => applyQualityPreset(setFn, preset),
    })),
  ];
}

async function applyQualityPreset(setFn: (preset: any) => Promise<void>, preset: QualityPreset): Promise<void> {
  try {
    await setFn(preset);
    // Camera fallback may replace its live stream, so keep the preview assignments current.
    updateStreamAssignments();
  } catch (error: any) {
    console.error('[CaptureStudio] Quality change failed:', error.message);
    statusMessage.value = error?.message || 'Could not change quality';
  }
}

function setFocusTracking(active: boolean, sourceId: string): void {
  if (!sources.some(source => source.id === sourceId && source.type === 'screen')) return;
  activeWindowTracking.value = active;
}

function setMicQualityMode(mode: string): void {
  if (!MIC_QUALITY_MODES.some(option => option.id === mode)) return;
  micQualityMode.value = mode;
  const pcmMode = mode === 'raw' || mode === 'streaming' ? 'raw' : 'noise-reduction';
  audioDriver.setMicPcmMode(pcmMode).catch(() => {});
}

async function selectScreenSource(source: Source, screenSource: ScreenSource, crop?: CropRegion, selectedArea = false): Promise<void> {
  await screenTileReplacer.replace(source, screenSource.id, `${screenSource.name}${selectedArea ? ' (selected area)' : ''}`, crop);
  const stream = mediaSources.screenStreams[source.id] || (source.id === 'screen' ? mediaSources.screenStream.value : null);
  stream?.getTracks().forEach(track => { track.enabled = !pausedSources[source.id]; });
  selectedScreenSourceIds[source.id] = screenSource.id;
  selectedScreenAreas[source.id] = selectedArea;
}

async function selectCameraDevice(sourceId: string, device: CaptureWatchDeviceOption): Promise<void> {
  try {
    deviceIdMap[device.label] = device.id;
    await mediaSources.switchCameraForSource(sourceId, device.id);
    const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'camera');
    if (source) source.name = device.label;
    if (!captureLifecycle.isClosing) updateStreamAssignments();
  } catch (error: any) {
    console.error('[CaptureStudio] Failed to switch camera:', error.message);
    statusMessage.value = error?.message || 'Could not switch camera';
  }
}

async function selectMicDevice(sourceId: string, device: CaptureWatchDeviceOption): Promise<void> {
  try {
    deviceIdMap[device.label] = device.id;
    await audioDriver.setMicDevice(device.label);
    const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'mic');
    if (source) {
      source.name = device.label;
      if (!source.on) await toggleSrc(source);
    }
  } catch (error: any) {
    const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'mic');
    if (source) source.on = false;
    console.error('[CaptureStudio] Failed to switch mic:', error.message);
    statusMessage.value = error?.message || 'Could not switch microphone';
  }
}

function sourceActionItems(sourceId: string): CtxMenuItem[] {
  const source = sources.find(candidate => candidate.id === sourceId);
  if (!source) return [];
  return [
    { id: `pause-${sourceId}`, label: pausedSources[sourceId] ? 'Resume' : 'Pause', action: () => toggleSourcePause(sourceId) },
    { id: `remove-${sourceId}`, label: 'Close Source', action: () => { void removeSource(sourceId); } },
    { id: `divider-source-${sourceId}`, label: '', divider: true, action: () => {} },
  ];
}

function showPipSlotMenu(slot?: CapturePipSlot): CtxMenuItem | null {
  if (currentLayout.value !== 'pip' || !slot) return null;
  return {
    id: 'sub-show',
    label: 'Show',
    children: pipSlotPicker.options(slot, assign, sources).map(option => ({
      id: option.id,
      label: option.label,
      active: option.active,
      action: () => pipSlotPicker.pick(slot, option.id, assign, sources),
    })),
    action: () => {},
  };
}

async function showScreenContextMenu(e: MouseEvent, sourceId = 'screen', slot?: CapturePipSlot) {
  try {
    const targetSource = sources.find(source => source.id === sourceId && source.type === 'screen');
    if (!targetSource) return;
    const screenSources = await mediaSources.listScreenSources();

    const sourceChildren: CtxMenuItem[] = screenSources.map(s => ({
      id:        s.id,
      label:     s.name,
      thumbnail: s.thumbnailDataUrl,
      active:    s.id === (selectedScreenSourceIds[sourceId] || (sourceId === 'screen' ? mediaSources.activeScreenSourceId.value : '')),
      action:    async() => {
        try {
          await selectScreenSource(targetSource, s);
        } catch (err) {
          console.error('[CaptureStudio] Failed to switch screen:', err);
        }
      },
    }));

    const qualityChildren = buildQualityChildren(
      mediaSources.screenQuality.value, mediaSources.setScreenQuality,
      ['4k', '1080p', '720p', '480p'], 'Auto (native)',
    );

    const trackingChildren: CtxMenuItem[] = [
      {
        id:     'track-off',
        label:  'Full Screen (no tracking)',
        active: !activeWindowTracking.value,
        action: () => setFocusTracking(false, sourceId),
      },
      {
        id:     'track-active',
        label:  'Active Window (auto-zoom in editor)',
        active: activeWindowTracking.value,
        action: () => setFocusTracking(true, sourceId),
      },
    ];

    const showItem = showPipSlotMenu(slot);
    ctxMenu.items = [
      ...(showItem ? [showItem] : []),
      ...sourceActionItems(sourceId),
      { id: 'sub-sources', label: 'Sources', children: sourceChildren, action: () => {} },
      { id: 'sub-quality', label: 'Quality', children: qualityChildren, action: () => {} },
      { id: 'divider-tracking', label: '', divider: true, action: () => {} },
      { id: 'sub-tracking', label: 'Focus Tracking', children: trackingChildren, action: () => {} },
    ];
    ctxMenu.title = 'Screen';
    ctxMenu.x = e.clientX;
    ctxMenu.y = e.clientY;
    ctxMenu.visible = true;
  } catch (err) {
    console.error('[CaptureStudio] Failed to list screen sources:', err);
  }
}

const watchSourceProjector = new CaptureWatchSourceProjector({
  sources,
  screenStreams: mediaSources.screenStreams,
  primaryScreenStream: mediaSources.screenStream,
  cameraStreams: mediaSources.cameraStreams,
  primaryCameraStream: mediaSources.cameraStream,
  screenQuality: mediaSources.screenQuality,
  cameraQuality: mediaSources.cameraQuality,
  cameraQualities: mediaSources.cameraQualities,
  cameraDeviceIds: mediaSources.cameraDeviceIds,
  cameraEffectsRevision: mediaSources.cameraEffectsRevision,
  effectsMenuRevision,
  activeScreenSourceId: mediaSources.activeScreenSourceId,
  selectedScreenSourceIds,
  selectedScreenAreas,
  deviceIdMap,
  screenSourceOptions: watchScreenSourceOptions,
  cameraDeviceOptions: watchCameraDeviceOptions,
  micQualityMode,
  micQualityModes: MIC_QUALITY_MODES,
  pausedSources,
  recording,
  micLevel: () => audioDriver.micLevel.value,
  speakerLevel: () => speakerCapture.level.value || audioDriver.speakerLevel.value,
  systemAudioMode,
  trackFiles: watchTrackFiles,
  cameraEffects: sourceId => mediaSources.cameraForSource(sourceId).effectOptions,
});
const watchSources = computed(() => watchSourceProjector.project());

watch(currentLayout, layout => {
  if (layout === 'sidebyside') {
    void watchDeviceCatalog.refreshScreenSources();
    void watchDeviceCatalog.refreshCameraDevices();
  }
});
const activeCameraMenuSourceId = ref('cam');
const cameraEffectsMenus = new Map<string, CameraEffectsMenu>();
function cameraEffectsMenuFor(sourceId: string): CameraEffectsMenu {
  let menu = cameraEffectsMenus.get(sourceId);
  if (!menu) {
    menu = new CameraEffectsMenu(
      mediaSources.cameraForSource(sourceId), () => recording.value || captureLifecycle.isClosing,
      message => { statusMessage.value = message; },
      () => { effectsMenuRevision.value++; },
    );
    cameraEffectsMenus.set(sourceId, menu);
  }
  return menu;
}
const cameraContextItems = computed(() => {
  // Service notifications invalidate active indicators on initialization/inference failure.
  void effectsMenuRevision.value;
  void mediaSources.cameraEffectsRevision.value;
  return ctxMenu.title === 'Camera' ? [...ctxMenu.items, ...cameraEffectsMenuFor(activeCameraMenuSourceId.value).items()] : ctxMenu.items;
});
watch(mediaSources.cameraEffectError, message => { if (message) statusMessage.value = message; });

async function showCameraContextMenu(e: MouseEvent, sourceId = 'cam', slot?: CapturePipSlot) {
  try {
    activeCameraMenuSourceId.value = sourceId;
    const cameras = await mediaSources.listVideoDevices();

    const deviceChildren: CtxMenuItem[] = cameras.map(cam => ({
      id:     cam.deviceId,
      label:  cam.label,
      active: cam.deviceId === mediaSources.cameraDeviceIds[sourceId],
      action: () => selectCameraDevice(sourceId, { id: cam.deviceId, label: cam.label }),
    }));

    const qualityChildren = buildQualityChildren(
      mediaSources.cameraQualities[sourceId] || mediaSources.cameraQuality.value, preset => mediaSources.setCameraQuality(preset, sourceId),
      ['highest', '4k', '1080p', '720p', '480p'], 'Auto (device default)',
    );

    const showItem = showPipSlotMenu(slot);
    ctxMenu.items = [
      ...(showItem ? [showItem] : []),
      ...sourceActionItems(sourceId),
      { id: 'sub-sources', label: 'Sources', children: deviceChildren, action: () => {} },
      { id: 'sub-quality', label: 'Quality', children: qualityChildren, action: () => {} },
    ];
    ctxMenu.title = 'Camera';
    ctxMenu.x = e.clientX;
    ctxMenu.y = e.clientY;
    ctxMenu.visible = true;
  } catch (err) {
    console.error('[CaptureStudio] Failed to list cameras:', err);
  }
}

async function showAudioContextMenu(e: MouseEvent, sourceId = 'mic') {
  try {
    const audioSource = sources.find(source => source.id === sourceId);
    if (!audioSource || (audioSource.type !== 'mic' && audioSource.type !== 'system')) return;

    if (audioSource.type === 'system') {
      ctxMenu.items = [
        ...sourceActionItems(sourceId),
        { id: 'toggle-system-audio',
        label: audioSource.on ? 'Stop System Audio' : 'Start System Audio',
        action: () => toggleSrc(audioSource),
      }];
      ctxMenu.title = 'System Audio';
      ctxMenu.x = e.clientX;
      ctxMenu.y = e.clientY;
      ctxMenu.visible = true;
      return;
    }

    const { inputs } = await listAudioDevices();
    // Refresh deviceIdMap with latest enumeration
    for (const d of inputs) {
      deviceIdMap[d.label] = d.deviceId;
    }

    const micSrc = audioSource;

    const deviceChildren: CtxMenuItem[] = inputs.map(d => ({
      id:     d.deviceId,
      label:  d.label,
      active: micSrc.name === d.label,
      action: () => selectMicDevice(sourceId, { id: d.deviceId, label: d.label }),
    }));

    const qualityChildren: CtxMenuItem[] = MIC_QUALITY_MODES.map(m => ({
      id:     `mq-${ m.id }`,
      label:  m.label,
      active: micQualityMode.value === m.id,
      action: () => setMicQualityMode(m.id),
    }));
    qualityChildren.unshift({
      id: 'wav-output-note',
      label: 'Pause-safe output: PCM WAV (larger than Opus)',
      disabled: true,
      action: () => {},
    });

    ctxMenu.items = [
      { id: 'sub-mics', label: 'Microphone', children: deviceChildren, action: () => {} },
      { id: 'divider-quality', label: '', divider: true, action: () => {} },
      { id: 'sub-quality', label: 'Quality', children: qualityChildren, action: () => {} },
    ];
    ctxMenu.items = [...sourceActionItems(sourceId), ...ctxMenu.items];
    ctxMenu.title = 'Audio';
    ctxMenu.x = e.clientX;
    ctxMenu.y = e.clientY;
    ctxMenu.visible = true;
  } catch (err) {
    console.error('[CaptureStudio] Failed to list audio devices:', err);
  }
}

async function changeWatchScreenSource(sourceId: string, screenSourceId: string): Promise<void> {
  if (recording.value) return;
  if (screenSourceId === '__selected-area__') {
    await openWatchAreaSelector(sourceId);
    return;
  }
  const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'screen');
  const selected = watchScreenSourceOptions.value.find(option => option.id === screenSourceId);
  if (!source || !selected) return;
  try {
    await selectScreenSource(source, { id: selected.id, name: selected.label, thumbnailDataUrl: '' });
  } catch (error: any) {
    console.error('[CaptureStudio] Failed to switch Watch screen source:', error.message);
    statusMessage.value = error?.message || 'Could not switch screen source';
  }
}

async function openWatchAreaSelector(sourceId: string): Promise<void> {
  if (recording.value) return;
  const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'screen');
  if (!source) return;
  await watchDeviceCatalog.refreshScreenSources();
  const displays = setupSources.value.filter(screen => screen.id.startsWith('screen:'));
  if (displays.length === 0) {
    statusMessage.value = 'No display is available for area capture';
    return;
  }
  const currentDisplayId = selectedScreenSourceIds[sourceId]
    || (sourceId === 'screen' ? mediaSources.activeScreenSourceId.value : '');
  setupMode.value = 'area';
  setupMic.value = false;
  setupCamera.value = false;
  setupSourceId.value = displays.some(screen => screen.id === currentDisplayId) ? currentDisplayId : displays[0].id;
  Object.assign(areaRegion, { x: 0.15, y: 0.15, width: 0.7, height: 0.7 });
  watchAreaTargetSourceId.value = sourceId;
  setupOpen.value = true;
}

function cancelSetup(): void {
  setupOpen.value = false;
  watchAreaTargetSourceId.value = '';
}

async function changeWatchCameraDevice(sourceId: string, deviceId: string): Promise<void> {
  const device = watchCameraDeviceOptions.value.find(option => option.id === deviceId);
  const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'camera');
  if (!device || !source) return;
  deviceIdMap[device.label] = device.id;
  if (!source.on) {
    source.name = device.label;
    return;
  }
  await selectCameraDevice(sourceId, device);
}

async function changeWatchMicDevice(sourceId: string, deviceLabel: string): Promise<void> {
  const device = watchAudioInputOptions.value.find(option => option.label === deviceLabel);
  if (device) await selectMicDevice(sourceId, device);
}

async function changeWatchQuality(sourceId: string, preset: string): Promise<void> {
  const source = sources.find(candidate => candidate.id === sourceId);
  if (!source || (source.type !== 'screen' && source.type !== 'camera') || !isQualityPreset(preset)) return;
  if (source.type === 'screen') await applyQualityPreset(mediaSources.setScreenQuality, preset);
  else await applyQualityPreset(value => mediaSources.setCameraQuality(value, sourceId), preset);
}

function changeWatchCameraEffect(sourceId: string, effect: 'autoFrame' | 'soften' | 'backgroundBlur', value: boolean | number): void {
  const options = mediaSources.cameraForSource(sourceId).effectOptions;
  const items = cameraEffectsMenuFor(sourceId).items();
  if (effect === 'autoFrame') {
    if (options.autoFrame !== value) items.find(item => item.id === 'effect-framing')?.action();
    return;
  }
  const effectItem = items.find(item => item.id === `effect-${effect}`);
  const selected = effectItem?.children?.find(item => item.id === `${effect}-${value}`);
  selected?.action();
}

function toggleWatchSystemAudio(sourceId: string): void {
  const source = sources.find(candidate => candidate.id === sourceId && candidate.type === 'system');
  if (source) void toggleSrc(source);
}

// ─── Source context menu dispatcher (right-click from floating controls) ───

function showSourceContextMenu(src: Source, e: MouseEvent) {
  contextMenuRouter.open(src.id, sources, e, {
    screen: (event, sourceId) => showScreenContextMenu(event, sourceId),
    camera: (event, sourceId) => showCameraContextMenu(event, sourceId),
    audio: (event, sourceId) => showAudioContextMenu(event, sourceId),
  });
}

// ─── Track panel waveform (continuous animation) ───
const waveformData = reactive<Record<string, number[]>>({});
const waveformHistory = reactive<Record<string, number[]>>({});
let waveformAnimId: number | null = null;
let waveformLastScroll = 0;
const WAVEFORM_SCROLL_INTERVAL = 80; // ms between scrolls — gives a steady DAW-like pace

function getCurrentLevel(src: { id: string; type: string; on: boolean }): number {
  if (src.type === 'mic') {
    // Mic level comes from the controller's VAD pipeline
    return audioDriver.micRunning.value && !pausedSources[src.id] ? audioDriver.micLevel.value : 0;
  } else if (src.type === 'system') {
    if (pausedSources[src.id]) return 0;
    const spActive = speakerCapture.active.value;
    return spActive ? speakerCapture.level.value : audioDriver.speakerLevel.value;
  }
  // Video sources: return a small constant when on to show activity
  return src.on ? 0.15 : 0;
}

function startWaveformLoop() {
  if (waveformAnimId) return;
  waveformLastScroll = performance.now();

  function tick() {
    const now = performance.now();
    const shouldScroll = recording.value && (now - waveformLastScroll >= WAVEFORM_SCROLL_INTERVAL);
    if (shouldScroll) waveformLastScroll = now;

    for (const src of sources) {
      if (!src.on) {
        waveformData[src.id] = [];
        waveformHistory[src.id] = [];
        continue;
      }

      const level = getCurrentLevel(src);

      // Update status text with live dB level for audio sources
      if (src.type === 'mic' || src.type === 'system') {
        if (level > 0.0001) {
          const db = Math.round(20 * Math.log10(Math.max(level, 0.0001)));
          src.status = `${ db } dB`;
        } else {
          src.status = '-∞ dB';
        }
      }

      if (recording.value) {
        // Scrolling timeline mode: push new sample, shift left
        if (!waveformHistory[src.id] || waveformHistory[src.id].length === 0) {
          waveformHistory[src.id] = new Array(100).fill(2);
        }
        if (shouldScroll) {
          const h = Math.max(2, level * 18);
          const hist = waveformHistory[src.id];
          hist.push(h);
          if (hist.length > 100) hist.shift();
        }
        waveformData[src.id] = [...waveformHistory[src.id]];
      } else {
        // Live spectrum mode (not recording)
        const bars: number[] = [];
        if (src.type === 'mic') {
          // Level-based bars from controller VAD (no local analyser needed)
          const lvl = level;
          for (let i = 0; i < 100; i++) {
            const jitter = lvl > 0.01 ? (Math.random() - 0.5) * lvl * 6 : 0;
            bars.push(Math.max(2, lvl * 14 + 2 + jitter));
          }
        } else if (src.type === 'system') {
          for (let i = 0; i < 100; i++) {
            if (level > 0.001) {
              const center = 50;
              const dist = Math.abs(i - center) / center;
              bars.push(Math.max(2, (1 - dist) * level * 16 + (Math.random() - 0.5) * level * 4));
            } else {
              bars.push(2);
            }
          }
        } else {
          for (let i = 0; i < 100; i++) bars.push(2);
        }
        waveformData[src.id] = bars;
        // Clear history so next recording starts fresh
        waveformHistory[src.id] = [];
      }
    }

    waveformAnimId = requestAnimationFrame(tick);
  }
  tick();
}

function stopWaveformLoop() {
  if (waveformAnimId) {
    cancelAnimationFrame(waveformAnimId);
    waveformAnimId = null;
  }
}

// ─── Lifecycle ───
// ─── Keyboard shortcuts ───
function onKeyDown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey;

  // Escape: close any open popup/overlay
  if (e.key === 'Escape') {
    if (addPopupOpen.value) { addPopupOpen.value = false; return }
    if (ctxMenu.visible) { ctxMenu.visible = false; return }
    if (playbackOpen.value) { closePlayback(); return }
  }

  // Cmd+Shift+R: toggle recording
  if (mod && e.shiftKey && e.key.toLowerCase() === 'r') {
    e.preventDefault();
    toggleRecord();
    return;
  }

  // Cmd+S: screenshot
  if (mod && !e.shiftKey && e.key.toLowerCase() === 's') {
    e.preventDefault();
    doScreenshot();
    return;
  }

  // 1-5: switch layout (only when no input focused)
  if (!mod && !e.shiftKey && (e.target as HTMLElement).tagName !== 'INPUT' && (e.target as HTMLElement).tagName !== 'TEXTAREA') {
    const layoutKeys: Record<string, string> = { 1: 'pip', 2: 'sidebyside', 3: 'screenonly', 4: 'camonly', 5: 'teleprompter' };
    if (layoutKeys[e.key]) {
      selectLayout(layoutKeys[e.key]);
    }
  }
}

// ─── Agent RPC bridge ──────────────────────────────────────────────
// Exposes recorder/camera/screen-stream actions to main-process agent
// tools via the captureStudioRpc bus. The bridge auto-registers this
// WebContents on mount and dispatches each incoming command to the
// matching handler below. Handlers reuse the same composable methods
// the UI uses, so agent-driven recordings produce identical session
// manifests.
useAgentBridge({
  // ── Recorder ──
  'recorder.status': () => ({
    recording:       recording.value,
    elapsedSeconds:  recorder.elapsedSeconds.value,
    bytesWritten:    recorder.bytesWritten.value + speakerCapture.bytesWritten.value + micRecording.bytesWritten.value,
    sessionDir:      recording.value ? recorder.getSessionDir() : (lastSessionDir.value || null),
    error:           recorder.error.value || null,
  }),
  'recorder.setup': async(params) => {
    if (recording.value) return { recording: true, setup: false, reason: 'already recording' };
    await openRecordSetup(params);
    return { recording: false, setup: true };
  },
  'recorder.start': async(params) => {
    if (recording.value) {
      return { started: false, reason: 'already recording' };
    }

    // Auto-acquire sources the agent asked for. Accepts:
    //   screen:  true (primary display) | "source-id" from desktopCapturer
    //   camera:  true (first camera)    | "deviceId"
    //   mic:     true — start mic via the driver
    //   speaker: true — start speaker loopback
    // Any existing acquired streams are left alone if params don't mention them.
    const wantScreen = params.screen;
    if (wantScreen) {
      const sourceId = typeof wantScreen === 'string' ? wantScreen : undefined;
      await mediaSources.acquireScreen(sourceId);
    }
    const wantCamera = params.camera;
    if (wantCamera) {
      const deviceId = typeof wantCamera === 'string' ? wantCamera : undefined;
      await mediaSources.acquireCamera(deviceId);
    }
    if (params.mic === true && !audioDriver.micRunning.value) {
      await audioOwnership.acquireMic();
    }
    if (params.speaker === true && !hasNativeSystemAudio()) {
      await enableSystemAudio();
    }

    // Reuse the same toggleRecord() the start button calls — same
    // disk-space check, same stream-gathering, same session/manifest
    // behavior. toggleRecord resolves statusMessage for errors.
    await toggleRecord();
    return {
      started:    recording.value,
      sessionDir: recording.value ? recorder.getSessionDir() : null,
      reason:     recording.value ? null : (statusMessage.value || 'failed to start'),
    };
  },
  'recorder.stop': async() => {
    if (!recording.value) {
      ipcRenderer.send('capture-studio:recording-state', { recording: false });
      return { stopped: true, sessionDir: null, reason: 'idle' };
    }
    await toggleRecord();
    return {
      stopped:    !recording.value,
      sessionDir: lastSessionDir.value || null,
    };
  },

  // ── System audio ──
  'system.enable': async() => {
    await enableSystemAudio();
    const source = sources.find(s => s.id === 'system');
    if (source) source.on = true;
    return { ok: true, mode: hasNativeSystemAudio() ? 'native' : 'blackhole' };
  },
  'system.disable': async() => {
    if (recording.value) throw new Error('Cannot disable system audio while recording');
    await disableSystemAudio();
    const source = sources.find(s => s.id === 'system');
    if (source) source.on = false;
    return { ok: true };
  },
  'system.status': () => ({
    active: hasNativeSystemAudio() || audioDriver.speakerRunning.value,
    mode:   hasNativeSystemAudio() ? 'native' : audioDriver.speakerRunning.value ? 'blackhole' : 'none',
  }),

  // ── Screen source ──
  'screen.list': async() => {
    return await mediaSources.listScreenSources();
  },
  'screen.set': async(params) => {
    const sourceId = typeof params.sourceId === 'string' ? params.sourceId : '';
    if (!sourceId) throw new Error('sourceId is required');
    await mediaSources.switchScreen(sourceId);
    return { ok: true, sourceId };
  },
  'screen.release': () => {
    mediaSources.releaseScreen();
    return { ok: true };
  },
  'screen.quality': async(params) => {
    const preset = String(params.preset || 'auto') as QualityPreset;
    if (!isQualityPreset(preset)) {
      throw new Error(`preset must be one of: ${ QUALITY_PRESET_IDS.join(', ') }`);
    }
    await mediaSources.setScreenQuality(preset);
    return { ok: true, preset };
  },
  'camera.quality': async(params) => {
    const preset = String(params.preset || 'auto') as QualityPreset;
    if (!isQualityPreset(preset)) {
      throw new Error(`preset must be one of: ${ QUALITY_PRESET_IDS.join(', ') }`);
    }
    await mediaSources.setCameraQuality(preset);
    return { ok: true, preset };
  },

  // ── Camera ──
  'camera.list': async() => {
    return await mediaSources.listVideoDevices();
  },
  'camera.set': async(params) => {
    mediaSources.camera.assertMutable();
    const deviceId = typeof params.deviceId === 'string' && params.deviceId ? params.deviceId : undefined;
    if (typeof params.quality === 'string') {
      const preset = params.quality as QualityPreset;
      if (!isQualityPreset(preset)) {
        throw new Error(`quality must be one of: ${ QUALITY_PRESET_IDS.join(', ') }`);
      }
      // Set before acquisition so the requested constraints apply to the
      // initial stream instead of briefly opening at the previous preset.
      mediaSources.cameraQuality.value = preset;
    }
    const stream = deviceId
      ? await mediaSources.switchCamera(deviceId)
      : await mediaSources.acquireCamera();
    return { ok: !!stream, deviceId: deviceId || null };
  },
  'camera.release': async() => {
    await mediaSources.releaseCamera();
    return { ok: true };
  },

  // ── Mic device selection ──
  'mic.list': async() => {
    return await listAudioDevices();
  },

  // ── Layout / shape ──
  'layout.set': (params) => {
    const layout = String(params.layout || '');
    if (!['pip', 'camonly', 'sidebyside', 'teleprompter', 'screenonly'].includes(layout)) {
      throw new Error('layout must be one of pip|camonly|sidebyside|teleprompter|screenonly');
    }
    selectLayout(layout);
    return { ok: true, layout };
  },
});

watch(recording, value => {
  ipcRenderer.send('capture-studio:recording-state', { recording: value, sessionDir: value ? recorder.getSessionDir() : (lastSessionDir.value || null) });
}, { immediate: true });

onMounted(async() => {
  document.addEventListener('keydown', onKeyDown);
  if (props.tabId) {
    unregisterCaptureCloseGuard = registerBrowserTabCloseGuard(props.tabId, requestCaptureStudioClose);
    ipcRenderer.send('capture-studio:tab-mounted' as any, { tabId: props.tabId, mounted: true });
  }
  ipcRenderer.on('capture-studio:request-window-close' as any, onCaptureStudioWindowCloseRequest);

  // Hook teleprompter style/script updates to sync with floating window.
  // Position sync is handled by the main process (teleprompterTracking.ts).
  nextTick(() => {
    const tp = teleprompterRef.value;
    if (tp) {
      tp.setOnStyleUpdate?.((style: { fontSize: number; highlightColor: string }) => {
        syncPrompterStyle(style);
      });
      tp.setOnScriptUpdate?.((data: { words: string[]; currentIndex: number }) => {
        syncPrompterScriptChange(data);
      });
    }
  });

  // ── Boot sequence with loading screen ──

  // 1. Read shared audio-driver state. System audio is acquired lazily when
  //    selected so Electron's native loopback remains the primary path and
  //    opening Capture Studio never mutates the Mac's output device.
  loadingMessage.value = 'Initializing audio devices...';
  try {
    await audioDriver.getState();
  } catch (e: any) {
    console.warn('[CaptureStudio] Could not read audio driver state:', e.message || e);
  }

  // 2. Enumerate devices
  loadingMessage.value = 'Detecting devices...';
  try {
    const screens = await mediaSources.listScreenSources();
    if (screens.length) {
      deviceOptions.screen = screens.map(screen => screen.name);
      for (const screen of screens) deviceIdMap[screen.name] = screen.id;
    }
    const { inputs } = await listAudioDevices();
    if (inputs.length > 0) {
      deviceOptions.mic = inputs.map(d => d.label);
      for (const d of inputs) {
        deviceIdMap[d.label] = d.deviceId;
      }
    }
    const cameras = await mediaSources.listVideoDevices();
    if (cameras.length > 0) {
      deviceOptions.camera = cameras.map(d => d.label);
      for (const d of cameras) {
        deviceIdMap[d.label] = d.deviceId;
      }
    }
    console.log('[CaptureStudio] Devices:', deviceOptions.mic.length, 'mics,', deviceOptions.camera.length, 'cameras');
  } catch (e) {
    console.warn('[CaptureStudio] Failed to enumerate devices:', e);
  }

  // 3. Load saved settings
  loadingMessage.value = 'Loading settings...';
  watch(() => settings.loaded.value, (loaded) => {
    if (!loaded) return;
    if (settings.layout.value) currentLayout.value = settings.layout.value;
    if (settings.cameraShape.value) cameraShape.value = settings.cameraShape.value;
    if (settings.screenQuality.value) mediaSources.screenQuality.value = settings.screenQuality.value as any;
    if (settings.cameraQuality.value) mediaSources.cameraQuality.value = settings.cameraQuality.value as any;
  }, { immediate: true });

  watch(currentLayout, v => { settings.layout.value = v });
  watch(cameraShape, v => { settings.cameraShape.value = v });
  watch(() => mediaSources.screenQuality.value, v => { settings.screenQuality.value = v });
  watch(() => mediaSources.cameraQuality.value, v => { settings.cameraQuality.value = v });

  // 4. Auto-enable default camera and mic independently. Leaving the device ID
  // unset lets the platform choose the current system default at this open.
  loadingMessage.value = 'Enabling camera and microphone...';
  await defaultSourceStartup.startDefaults();

  // 5. Set initial layout and start meters
  autoAssign();
  updateStreamAssignments();
  startWaveformLoop();
  if (currentLayout.value === 'audioonly') {
    startAudioMeter();
  }

  // Boot complete
  loadingMessage.value = 'Ready';
  console.log('[CaptureStudio] Boot complete');
  loading.value = false;
});

// ── Full cleanup — shared by before-quit and onUnmounted ──
function hasLiveTracks(streams: MediaStream[]): boolean {
  return streams.some(stream => stream.active && stream.getTracks().some(track => track.readyState === 'live'));
}

function hasOwnedCapture(): boolean {
  return recording.value || captureLifecycle.hasPendingAcquisitions ||
    hasLiveTracks([...Object.values(mediaSources.screenStreams), ...Object.values(mediaSources.cameraStreams)]) ||
    hasLiveTracks([speakerCapture.nativeStream.value].filter((stream): stream is MediaStream => !!stream)) ||
    micRecording.active.value || speakerCapture.active.value || audioDriver.micRunning.value || audioDriver.speakerRunning.value ||
    sources.some(source => source.on);
}

function requestCaptureStudioClose(): Promise<boolean> {
  if (!hasOwnedCapture()) return Promise.resolve(true);
  if (pendingCloseRequest) return pendingCloseRequest;
  closeError.value = '';
  closeConfirmationOpen.value = true;
  pendingCloseRequest = new Promise<boolean>(resolve => { pendingCloseDecision = resolve; });
  return pendingCloseRequest;
}

function settleCloseRequest(allow: boolean): void {
  const resolve = pendingCloseDecision;
  pendingCloseDecision = null;
  pendingCloseRequest = null;
  closeConfirmationOpen.value = false;
  resolve?.(allow);
  for (const requestId of windowCloseRequestIds.splice(0)) {
    ipcRenderer.send('capture-studio:window-close-response' as any, { requestId, tabId: props.tabId, allow });
  }
}

function onCaptureStudioWindowCloseRequest(_event: unknown, request: { requestId: string; tabIds: string[] }): void {
  if (!props.tabId || !request.tabIds.includes(props.tabId)) return;
  if (!hasOwnedCapture()) {
    ipcRenderer.send('capture-studio:window-close-response' as any, { requestId: request.requestId, tabId: props.tabId, allow: true });
    return;
  }
  windowCloseRequestIds.push(request.requestId);
  void requestCaptureStudioClose();
}

function keepCaptureOpen(): void { if (!closingCapture.value) settleCloseRequest(false); }

async function stopCaptureAndClose(): Promise<void> {
  if (closingCapture.value) return;
  closingCapture.value = true;
  closeError.value = '';
  try {
    await cleanupCaptureStudio();
    settleCloseRequest(true);
  } catch (error: any) {
    closeError.value = `Capture Studio could not finish saving. It will stay open. ${ error?.message || error }`;
    closeConfirmationOpen.value = true;
  } finally {
    closingCapture.value = false;
  }
}

async function cleanupCaptureStudio() {
  return captureLifecycle.close(async() => {
    console.log('[CaptureStudio] Cleaning up...');

    // Finalize every recorder and manifest before releasing media sources.
    await micRecording.stop();
    if (speakerCapture.mode.value === 'blackhole') await speakerCapture.stop();
    await recorder.stopSession();
    mediaSources.endAllCameraRecordings();
    recording.value = false;
    diskSpace.stopMonitoring();
    inputTracker.stopTracking();
    stopAudioMeter();
    stopWaveformLoop();
    teleprompterRef.value?.stopTracking?.();

    if (prompterEnabled.value) {
      await ipcRenderer.invoke('teleprompter:close');
      prompterEnabled.value = false;
    }

    mediaSources.releaseAllScreens();
    await mediaSources.releaseAllCameras();
    speakerCapture.releaseNative();

    // These stop calls release only Capture Studio's controller holds.
    await audioOwnership.releaseMic();
    await audioOwnership.releaseSpeaker();
  });
}

ipcRenderer.on('app:before-quit', () => {
  cleanupCaptureStudio();
});

onUnmounted(() => {
  document.removeEventListener('keydown', onKeyDown);
  ipcRenderer.removeListener('capture-studio:request-window-close' as any, onCaptureStudioWindowCloseRequest);
  unregisterCaptureCloseGuard?.();
  unregisterCaptureCloseGuard = null;
  if (props.tabId) ipcRenderer.send('capture-studio:tab-mounted' as any, { tabId: props.tabId, mounted: false });
  if (pendingCloseDecision) settleCloseRequest(false);
  ipcRenderer.removeAllListeners('app:before-quit');
  stopAudioMeter();
  stopWaveformLoop();
  diskSpace.stopMonitoring();
  cleanupCaptureStudio();
});
</script>

<style>
@import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600;700&display=swap');

*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  overflow: hidden;
  background: var(--bg-page);
  color: var(--text-primary);
  font-family: var(--font-mono), monospace;
}

#app {
  height: 100%;
}



.capture-studio-app {



  --bg-surface-hover: var(--border-subtle);






  --success:          var(--status-success);
  --info:             var(--status-info);
  --warning:          var(--status-warning);
  --error:            var(--status-error);
  --border:           var(--border-default);

  --mono:             var(--font-mono), monospace;
  --display:          var(--font-display), serif;
  --record-red:       #e5534b;

  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-page);
  color: var(--text-primary);
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.5;
  overflow: hidden;
}

.record-setup-backdrop { position: fixed; inset: 0; z-index: 700; display: grid; place-items: center; padding: 32px; background: rgba(5, 8, 12, .76); }
.record-setup { width: min(820px, 92vw); max-height: 90vh; overflow: auto; padding: 24px; border: 1px solid var(--border-default); border-radius: 18px; background: var(--bg-surface); box-shadow: 0 30px 90px rgba(0, 0, 0, .65); }
.record-setup header, .record-setup footer { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.record-setup header h2 { font: 600 24px var(--display); }
.record-setup header p { margin-top: 5px; color: var(--text-muted); }
.record-setup header button { border: 0; background: transparent; color: var(--text-secondary); font-size: 28px; cursor: pointer; }
.setup-modes, .setup-options { display: flex; gap: 8px; margin: 20px 0 14px; }
.setup-modes button, .setup-options button, .record-setup footer button { padding: 9px 14px; border: 1px solid var(--border-default); border-radius: 9px; color: var(--text-secondary); background: var(--bg-surface-alt); cursor: pointer; }
.setup-modes button.active, .setup-options button.active { color: var(--text-primary); border-color: var(--accent); background: color-mix(in srgb, var(--accent) 18%, var(--bg-surface-alt)); }
.setup-sources { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; max-height: 250px; overflow: auto; }
.setup-sources button { overflow: hidden; padding: 0; border: 2px solid transparent; border-radius: 10px; color: var(--text-secondary); background: var(--bg-page); cursor: pointer; text-align: left; }
.setup-sources button.active { border-color: var(--accent); color: var(--text-primary); }
.setup-sources img { display: block; width: 100%; aspect-ratio: 16/9; object-fit: cover; background: #000; }
.setup-sources span { display: block; padding: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.area-picker { position: relative; margin-top: 14px; overflow: hidden; border: 1px solid var(--border-default); border-radius: 10px; cursor: crosshair; user-select: none; }
.area-picker img { display: block; width: 100%; pointer-events: none; }
.area-shade { position: absolute; inset: 0; background: rgba(0, 0, 0, .42); pointer-events: none; }
.area-selection { position: absolute; border: 2px solid var(--accent-hover); background: rgba(80, 150, 179, .1); box-shadow: 0 0 0 9999px rgba(0, 0, 0, .18); pointer-events: none; }
.record-setup footer { justify-content: flex-end; margin-top: 20px; }
.record-setup footer .setup-record { min-width: 110px; color: var(--text-on-accent); border-color: var(--status-error); background: var(--status-error); }
.record-setup footer .setup-record:disabled { opacity: .5; cursor: default; }
.capture-close-dialog h2 { margin-bottom: 10px; font: 600 24px var(--display); }
.capture-close-dialog p { margin-top: 8px; color: var(--text-secondary); }
.capture-close-dialog footer { justify-content: flex-end; margin-top: 22px; }
.capture-close-dialog .capture-close-error { color: var(--status-error); }

/* ═══════════════════════════════════════════════
   CANVAS — full screen preview
   ═══════════════════════════════════════════════ */
.canvas {
  flex: 1;
  background: #000;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  transition: padding-bottom 0.3s;
}

.screen-preview {
  width: 88%;
  aspect-ratio: 16/9;
  max-height: 88%;
  background: var(--bg-surface);
  border-radius: 12px;
  border: 1px solid var(--border-default);
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  box-shadow: 0 8px 40px rgba(0,0,0,0.4);
  transition: width 0.4s ease, height 0.4s ease, opacity 0.3s ease, transform 0.4s ease;
}

.screen-preview .placeholder { color: var(--text-dim); font-size: 13px; text-align: center; }
.screen-preview .placeholder svg { display: block; margin: 0 auto 10px; opacity: 0.2; }

.fullscreen-camera {
  width: 0; aspect-ratio: 16/9; max-height: 88%;
  background: var(--bg-surface); border-radius: 12px; border: 1px solid var(--border-default);
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 8px 40px rgba(0,0,0,0.4); overflow: hidden;
  opacity: 0; transform: scale(0.9);
  transition: width 0.4s ease, opacity 0.35s ease, transform 0.4s ease;
  pointer-events: none; position: absolute;
}
.fullscreen-camera .placeholder { color: var(--text-dim); font-size: 13px; text-align: center; }
.fullscreen-camera .placeholder svg { display: block; margin: 0 auto 10px; opacity: 0.2; }

/* Keep the independent camera bubble clear of the Watch player. */
.canvas.layout-sidebyside .cam-container { opacity: 0; pointer-events: none; }

/* Layout: screen only */
.canvas.layout-screenonly .cam-container { opacity: 0; pointer-events: none; }

/* Layout: cam only */
.canvas.layout-camonly .screen-preview { width: 0; opacity: 0; }
.canvas.layout-camonly .cam-container { opacity: 0; pointer-events: none; }
.canvas.layout-camonly .fullscreen-camera { width: 70%; opacity: 1; transform: scale(1); pointer-events: auto; }

/* Layout: audio only */
.canvas.layout-audioonly .screen-preview { width: 0; opacity: 0; }
.canvas.layout-audioonly .cam-container { opacity: 0; pointer-events: none; }

/* Layout: teleprompter */
.canvas.layout-teleprompter .screen-preview { width: 0; opacity: 0; }
.canvas.layout-teleprompter .cam-container { opacity: 0; pointer-events: none; }
.canvas.layout-teleprompter .teleprompter-layout { display: flex; }

.teleprompter-layout {
  display: none; width: 100%; height: 100%; position: absolute; inset: 0;
  flex-direction: column; align-items: center; justify-content: center;
  overflow: hidden; transition: opacity 0.35s ease;
}

.tp-close-btn {
  position: absolute; top: 12px; right: 12px; z-index: 30;
  width: 28px; height: 28px; display: flex; align-items: center; justify-content: center;
  border-radius: 50%; border: 1px solid var(--border-default); background: var(--bg-surface);
  color: var(--text-secondary); cursor: pointer; transition: all 0.15s;
}
.tp-close-btn:hover { background: rgba(248,81,73,0.25); color: var(--status-error); border-color: var(--status-error); }

.tp-immersive-text {
  position: absolute; top: 60px; bottom: 70px; left: 60px; right: 60px;
  display: flex; justify-content: center; overflow: hidden;
}

.tp-preview-text {
  font-size: 42px; line-height: 1.7; text-align: center; max-width: 900px;
  font-family: var(--mono); transition: font-size 0.2s; position: relative;
  will-change: transform; padding-top: 10px;
}

.tp-preview-text .pw { display: inline; transition: opacity 0.3s, color 0.3s, font-weight 0.15s; opacity: 0.45; }
.tp-preview-text .pw.spoken { opacity: 0.15; }
.tp-preview-text .pw.current { font-weight: 700; opacity: 1; }
.tp-preview-text .pw.near { opacity: 0.7; }
.tp-preview-text .pw.upcoming { opacity: 0.45; }
.tp-preview-text .pw.far { opacity: 0.2; }

.tp-preview-text .tp-cursor {
  display: inline-block; width: 3px; height: 1em; background: var(--accent);
  margin-left: 2px; animation: tp-blink 1s ease-in-out infinite; vertical-align: text-bottom;
}
@keyframes tp-blink { 0%,100%{opacity:1} 50%{opacity:0} }

/* Floating toolbar */
.tp-float-toolbar {
  position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 6px; padding: 6px 10px;
  background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 14px;
  box-shadow: 0 4px 20px rgba(0,0,0,0.3); z-index: 25;
}

.canvas.layout-teleprompter .float-controls { opacity: 0; pointer-events: none; }
.float-controls.tp-hidden { opacity: 0; pointer-events: none; }

.tp-float-toolbar .tp-tb-divider { width: 1px; height: 24px; background: var(--border-default); margin: 0 2px; }
.tp-float-toolbar .tp-tb-label { font-size: 10px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.05em; margin-right: 2px; white-space: nowrap; }

.tp-swatch {
  width: 20px; height: 20px; border-radius: 50%; border: 2px solid transparent;
  cursor: pointer; transition: all 0.12s; flex-shrink: 0;
}
.tp-swatch:hover { transform: scale(1.15); }
.tp-swatch.active { border-color: white; box-shadow: 0 0 0 2px var(--accent); }

.tp-tb-btn {
  width: 30px; height: 30px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: none; cursor: pointer;
  color: var(--text-secondary); font-family: var(--mono); font-size: 14px; font-weight: 600;
  transition: all 0.12s;
}
.tp-tb-btn:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.tp-tb-btn.active { color: var(--accent); background: rgba(80,150,179,0.1); }

.tp-tb-val { font-size: 11px; color: var(--text-muted); min-width: 24px; text-align: center; font-variant-numeric: tabular-nums; }

.tp-float-toolbar input[type="range"] { width: 70px; height: 3px; accent-color: var(--accent); }

.tp-tb-edit-btn {
  display: flex; align-items: center; gap: 5px; padding: 5px 12px; border-radius: 8px;
  border: 1px solid var(--border-default); background: var(--bg-surface-alt); color: var(--text-secondary);
  font-family: var(--mono); font-size: 11px; cursor: pointer; transition: all 0.12s; white-space: nowrap;
}
.tp-tb-edit-btn:hover { border-color: var(--accent); color: var(--text-primary); }
.tp-tb-edit-btn svg { width: 14px; height: 14px; }

/* Script overlay */
.tp-script-overlay {
  position: absolute; top: 0; right: 0; width: 360px; height: 100%;
  background: var(--bg-surface); border-left: 1px solid var(--border-default);
  display: flex; flex-direction: column; z-index: 30;
  transform: translateX(100%); transition: transform 0.3s ease;
}
.tp-script-overlay.open { transform: translateX(0); }

.tp-overlay-header {
  padding: 14px 16px; border-bottom: 1px solid var(--border-subtle); font-size: 12px;
  font-weight: 600; color: var(--text-secondary); display: flex; align-items: center;
  justify-content: space-between;
}

.tp-overlay-close {
  width: 28px; height: 28px; display: flex; align-items: center; justify-content: center;
  border: none; background: none; color: var(--text-dim); cursor: pointer; border-radius: 6px;
  transition: all 0.12s;
}
.tp-overlay-close:hover { background: var(--bg-surface-hover); color: var(--text-primary); }

.tp-overlay-body { flex: 1; padding: 16px; display: flex; flex-direction: column; gap: 12px; overflow-y: auto; }

.tp-overlay-body .tp-textarea {
  flex: 1; width: 100%; min-height: 200px; background: var(--bg-surface-alt);
  border: 1px solid var(--border-default); border-radius: 8px; padding: 12px;
  color: var(--text-primary); font-family: var(--mono); font-size: 12px; line-height: 1.6; resize: none;
}
.tp-overlay-body .tp-textarea:focus { outline: none; border-color: var(--accent); }
.tp-overlay-body .tp-textarea::placeholder { color: var(--text-dim); }

.tp-meta-row { display: flex; align-items: center; justify-content: space-between; font-size: 10px; color: var(--text-dim); }

.tp-file-btn {
  display: flex; align-items: center; gap: 6px; padding: 7px 12px;
  background: var(--bg-surface-alt); border: 1px solid var(--border-default); border-radius: 6px;
  color: var(--text-secondary); font-family: var(--mono); font-size: 11px;
  cursor: pointer; transition: all 0.12s; width: 100%; justify-content: center;
}
.tp-file-btn:hover { border-color: var(--accent); color: var(--text-primary); }
.tp-file-btn svg { width: 14px; height: 14px; }

/* ═══════════════════════════════════════════════
   CAMERA BUBBLE
   ═══════════════════════════════════════════════ */
.cam-container {
  position: absolute; bottom: 32px; left: 32px; display: flex; flex-direction: column;
  align-items: center; gap: 8px; z-index: 10; cursor: move;
  transition: opacity 0.3s ease; user-select: none;
}
.cam-container.dragging { transition: none; }
.cam-container.dragging .shape-picker { opacity: 0 !important; }

.cam-bubble {
  width: 180px; height: 180px; border-radius: 50%; background: var(--bg-surface-alt);
  border: 3px solid var(--accent); display: flex; align-items: center; justify-content: center;
  overflow: hidden; transition: all 0.3s; box-shadow: 0 8px 32px rgba(0,0,0,0.5);
}
.cam-bubble.recording { border-color: var(--record-red); box-shadow: 0 8px 32px rgba(0,0,0,0.5), 0 0 0 6px rgba(229,83,75,0.08); }
.cam-bubble.hidden { display: none; }
.cam-bubble svg { width: 36px; height: 36px; color: var(--text-dim); }

.shape-picker {
  display: flex; gap: 3px; opacity: 0; transition: opacity 0.2s;
  background: rgba(22,27,34,0.9); border: 1px solid var(--border-default); border-radius: 8px;
  padding: 3px; background: var(--bg-surface);
}
.cam-container:hover .shape-picker { opacity: 1; }

.shape-btn {
  width: 26px; height: 26px; background: none; border: 1px solid transparent;
  border-radius: 5px; cursor: pointer; display: flex; align-items: center; justify-content: center;
  color: var(--text-dim); transition: all 0.12s;
}
.shape-btn:hover { color: var(--text-secondary); background: var(--bg-surface-hover); }
.shape-btn.active { color: var(--accent); border-color: var(--accent); background: rgba(80,150,179,0.1); }
.shape-btn svg { width: 14px; height: 14px; }

/* ═══════════════════════════════════════════════
   LAYOUT BAR
   ═══════════════════════════════════════════════ */
.layout-bar {
  position: absolute; top: 16px; left: 50%; transform: translateX(-50%);
  display: flex; gap: 3px; padding: 4px; background: var(--bg-surface);
  border: 1px solid var(--border-default); border-radius: 10px; z-index: 10;
}
/* The layout bar is 30px tall with 4px vertical padding and a 1px border, positioned 16px from the top. */
.capture-studio-app { --capture-studio-header-clearance: calc(16px + 30px + 8px + 2px); }
.layout-btn {
  width: 40px; height: 30px; background: none; border: 1px solid transparent;
  border-radius: 6px; cursor: pointer; display: flex; align-items: center; justify-content: center;
  color: var(--text-dim); transition: all 0.12s; position: relative;
}
.layout-btn:hover { color: var(--text-secondary); background: var(--bg-surface-hover); }
.layout-btn.active { color: var(--accent); background: rgba(80,150,179,0.1); border-color: var(--accent); }
.layout-btn svg { width: 18px; height: 18px; }
.layout-btn .tip {
  position: absolute; bottom: -26px; font-size: 10px; white-space: nowrap;
  color: var(--text-muted); background: var(--bg-surface); padding: 2px 6px;
  border-radius: 3px; border: 1px solid var(--border-default); opacity: 0; pointer-events: none;
  transition: opacity 0.15s;
}
.layout-btn:hover .tip { opacity: 1; }

/* ═══════════════════════════════════════════════
   INFO BADGES
   ═══════════════════════════════════════════════ */
.info-badges { position: absolute; top: 16px; right: 16px; display: flex; gap: 6px; z-index: 10; }
.info-badge {
  padding: 4px 10px; background: var(--bg-surface); border: 1px solid var(--border-default);
  border-radius: 6px; font-size: 10px; color: var(--text-muted);
  display: flex; align-items: center; gap: 4px;
}
.info-badge .dot { width: 5px; height: 5px; border-radius: 50%; }
.info-badge .dot.green { background: var(--status-success); }
.info-badge .dot.blue { background: var(--info); }
.info-badge .dot.off { background: var(--border-strong); }

/* ═══════════════════════════════════════════════
   FLOATING CONTROLS
   ═══════════════════════════════════════════════ */
.float-controls {
  position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%);
  display: flex; align-items: center; gap: 4px; padding: 5px;
  background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 14px;
  box-shadow: 0 4px 20px rgba(0,0,0,0.3); z-index: 20;
}

.src-toggle {
  width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: none; cursor: pointer;
  transition: all 0.12s; position: relative; color: var(--text-dim);
}
.src-toggle:hover { background: var(--bg-surface-hover); color: var(--text-secondary); }
.src-toggle svg { width: 18px; height: 18px; }
.src-toggle.on { color: var(--accent); }
.src-toggle.on .active-dot {
  position: absolute; bottom: 4px; right: 4px; width: 6px; height: 6px;
  background: var(--status-success); border-radius: 50%; border: 1.5px solid rgba(22,27,34,0.88);
}
.src-toggle.off { opacity: 0.35; }
.src-toggle.recording { color: var(--record-red); }

.src-toggle .mic-ring {
  position: absolute; inset: 3px; border-radius: 7px; border: 2px solid transparent;
  pointer-events: none; transition: all 0.15s;
}
.src-toggle.on .mic-ring { border-bottom-color: var(--status-success); border-left-color: var(--status-success); }

.src-toggle.custom { border: 1px dashed var(--border-default); border-radius: 8px; }
.src-toggle.custom.on { border-style: solid; border-color: var(--accent); }

.fc-divider { width: 1px; height: 24px; background: var(--border-default); margin: 0 2px; }

.add-src-btn {
  width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: 1px dashed var(--border-default); background: none;
  color: var(--text-dim); cursor: pointer; transition: all 0.15s;
}
.add-src-btn:hover { border-color: var(--accent); color: var(--accent); background: rgba(80,150,179,0.05); }
.add-src-btn svg { width: 16px; height: 16px; }

.prompter-toggle {
  width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: none; color: var(--text-dim);
  cursor: pointer; transition: all 0.12s; position: relative;
}
.prompter-toggle:hover { background: var(--bg-surface-hover); color: var(--text-secondary); }
.prompter-toggle.active { color: var(--accent); }
.prompter-toggle svg { width: 18px; height: 18px; }

.track-toggle-btn {
  width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: none; color: var(--text-dim);
  cursor: pointer; transition: all 0.12s;
}
.track-toggle-btn:hover { background: var(--bg-surface-hover); color: var(--text-secondary); }
.track-toggle-btn.active { color: var(--accent); }
.track-toggle-btn svg { width: 18px; height: 18px; }

.fc-timer {
  font-size: 14px; font-weight: 600; color: var(--record-red); font-variant-numeric: tabular-nums;
  padding: 0 4px; min-width: 52px; text-align: center; display: none;
}
.fc-timer.visible { display: block; }

.record-pill {
  display: flex; align-items: center; gap: 8px; padding: 8px 18px; border: none;
  border-radius: 10px; font-family: var(--mono); font-size: 13px; font-weight: 600;
  cursor: pointer; transition: all 0.2s;
}
.record-pill.idle { background: var(--record-red); color: white; }
.record-pill.idle:hover { background: #d04842; }
.record-pill.active { background: rgba(229,83,75,0.1); border: 1px solid var(--record-red); color: var(--record-red); }
.record-pill .dot { width: 14px; height: 14px; background: currentColor; border-radius: 50%; transition: all 0.2s; }
.record-pill.active .dot { width: 12px; height: 12px; border-radius: 3px; }

.screenshot-btn {
  width: 36px; height: 36px; display: flex; align-items: center; justify-content: center;
  border-radius: 8px; border: none; background: none; color: var(--text-dim);
  cursor: pointer; transition: all 0.12s;
}
.screenshot-btn:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.screenshot-btn svg { width: 18px; height: 18px; }

/* Assignment indicator */
.src-toggle .role-indicator {
  position: absolute; top: 2px; right: 2px; font-size: 7px; font-weight: 700;
  color: var(--text-on-accent); width: 12px; height: 12px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center; line-height: 1;
}
.src-toggle .role-indicator.primary-role { background: var(--accent); }
.src-toggle .role-indicator.pip-role { background: var(--status-success); }

/* ═══════════════════════════════════════════════
   ADD SOURCE POPUP
   ═══════════════════════════════════════════════ */
.add-popup-overlay {
  position: fixed; inset: 0; z-index: 100; display: none; align-items: center;
  justify-content: center; background: rgba(0,0,0,0.5);
}
.add-popup-overlay.open { display: flex; }

.add-popup {
  background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 14px;
  width: 360px; overflow: hidden; box-shadow: 0 16px 48px rgba(0,0,0,0.4);
}

.popup-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 14px 18px; border-bottom: 1px solid var(--border-subtle);
}
.popup-header h3 { font-size: 14px; font-weight: 600; }

.popup-close {
  width: 28px; height: 28px; background: none; border: none; color: var(--text-dim);
  cursor: pointer; display: flex; align-items: center; justify-content: center;
  border-radius: 6px; transition: all 0.12s;
}
.popup-close:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.popup-close svg { width: 16px; height: 16px; }

.type-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 18px; }

.type-card {
  display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 20px 12px;
  background: var(--bg-surface-alt); border: 1px solid var(--border-default); border-radius: 10px;
  cursor: pointer; transition: all 0.15s;
}
.type-card:hover { border-color: var(--accent); background: var(--bg-surface-hover); }
.type-card svg { width: 24px; height: 24px; color: var(--text-muted); }
.type-card span { font-size: 11px; color: var(--text-secondary); font-weight: 500; }

.device-step { display: none; padding: 18px; flex-direction: column; gap: 12px; }
.device-step.visible { display: flex; }
.device-step label { font-size: 11px; font-weight: 600; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; }

.device-select {
  width: 100%; background: var(--bg-surface-alt); border: 1px solid var(--border-default); border-radius: 8px;
  padding: 10px 30px 10px 12px; color: var(--text-primary); font-family: var(--mono); font-size: 12px;
  appearance: none; cursor: pointer;
  background-image: url("data:image/svg+xml,%3Csvg width='10' height='6' viewBox='0 0 10 6' fill='none' xmlns='http://www.w3.org/2000/svg'%3E%3Cpath d='M1 1L5 5L9 1' stroke='%238b949e' stroke-width='1.5' stroke-linecap='round'/%3E%3C/svg%3E");
  background-repeat: no-repeat; background-position: right 12px center;
}
.device-select:focus { outline: none; border-color: var(--accent); }

.device-label-input {
  width: 100%; background: var(--bg-surface-alt); border: 1px solid var(--border-default); border-radius: 8px;
  padding: 10px 12px; color: var(--text-primary); font-family: var(--mono); font-size: 12px;
}
.device-label-input:focus { outline: none; border-color: var(--accent); }

.popup-actions { display: flex; gap: 8px; padding: 0 18px 18px; }
.popup-btn {
  flex: 1; padding: 10px; border-radius: 8px; font-family: var(--mono); font-size: 12px;
  font-weight: 600; cursor: pointer; transition: all 0.15s; text-align: center;
}
.popup-btn.secondary { background: var(--bg-surface-alt); border: 1px solid var(--border-default); color: var(--text-secondary); }
.popup-btn.secondary:hover { border-color: var(--text-dim); }
.popup-btn.primary { background: var(--accent); border: 1px solid var(--accent); color: white; }
.popup-btn.primary:hover { background: var(--accent-hover); }

/* ═══════════════════════════════════════════════
   TRACK PANEL
   ═══════════════════════════════════════════════ */
.track-panel { background: var(--bg-surface); border-top: 1px solid var(--border-default); height: 0; overflow: hidden; transition: height 0.3s; }
.track-panel.open { height: 170px; }

.track-panel-header {
  display: flex; align-items: center; padding: 6px 12px;
  border-bottom: 1px solid var(--border-subtle); font-size: 10px; font-weight: 600;
  color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.06em;
}
.track-panel-header .spacer { flex: 1; }
.track-panel-header .disk-info { color: var(--text-dim); font-weight: 400; text-transform: none; letter-spacing: 0; }

.track-lanes { overflow-y: auto; max-height: 140px; }

.track-lane { display: flex; align-items: center; height: 32px; padding: 0 12px; gap: 8px; border-bottom: 1px solid var(--border-subtle); }
.track-lane:last-child { border-bottom: none; }

.track-color { width: 3px; height: 18px; border-radius: 2px; flex-shrink: 0; }
.track-color.screen { background: var(--info); }
.track-color.cam { background: var(--accent); }
.track-color.mic { background: var(--status-success); }
.track-color.sys { background: var(--status-warning); }
.track-color.custom { background: #b392f0; }

.track-icon { flex-shrink: 0; width: 16px; height: 16px; color: var(--text-dim); }
.track-icon svg { width: 16px; height: 16px; }

.track-name { width: 90px; font-size: 11px; color: var(--text-secondary); flex-shrink: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.track-wave { flex: 1; height: 20px; background: var(--bg-surface-alt); border-radius: 3px; position: relative; overflow: hidden; }
.track-wave .bars { display: flex; align-items: center; gap: 1px; height: 100%; padding: 2px; }
.track-wave .bars .b { flex: 1; border-radius: 1px; opacity: 0.4; min-height: 2px; transition: height 0.08s ease-out; }
.track-wave.recording .bars .b { opacity: 0.7; }
.track-wave .playhead { position: absolute; right: 0; top: 0; bottom: 0; width: 2px; background: var(--record-red); box-shadow: 0 0 6px var(--record-red); animation: playhead-pulse 1s ease-in-out infinite; }
@keyframes playhead-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.6; } }

.track-status { width: 44px; font-size: 10px; color: var(--text-dim); text-align: right; font-variant-numeric: tabular-nums; flex-shrink: 0; }

.track-mute {
  width: 20px; height: 20px; background: none; border: 1px solid var(--border-default); border-radius: 4px;
  color: var(--text-dim); cursor: pointer; display: flex; align-items: center; justify-content: center;
  font-size: 9px; font-family: var(--mono); flex-shrink: 0;
}
.track-mute:hover { border-color: var(--status-error); color: var(--status-error); }
.track-mute.muted { background: rgba(248,81,73,0.1); border-color: var(--status-error); color: var(--status-error); }

.track-remove {
  width: 20px; height: 20px; background: none; border: none; color: var(--text-dim);
  cursor: pointer; display: flex; align-items: center; justify-content: center;
  border-radius: 4px; opacity: 0; transition: opacity 0.12s;
}
.track-lane:hover .track-remove { opacity: 1; }
.track-remove:hover { color: var(--status-error); background: rgba(248,81,73,0.1); }
.track-remove svg { width: 12px; height: 12px; }

/* ═══════════════════════════════════════════════
   AUDIO-ONLY METER
   ═══════════════════════════════════════════════ */
.audio-only-display {
  display: none; flex-direction: column; align-items: center; gap: 20px;
  padding: 40px; opacity: 0; transition: opacity 0.4s ease;
}
.audio-only-display.visible { display: flex; opacity: 1; }

.audio-meter-vis { display: flex; align-items: flex-end; gap: 4px; height: 120px; }
.audio-meter-vis .meter-bar { width: 6px; border-radius: 3px; transition: height 0.12s ease; }

.audio-meter-label { font-size: 12px; color: var(--text-muted); text-align: center; }
.audio-meter-label .source-name { color: var(--text-secondary); font-weight: 600; }

/* ═══════════════════════════════════════════════
   ANIMATIONS
   ═══════════════════════════════════════════════ */
@keyframes blink { 0%,100%{opacity:1} 50%{opacity:0.3} }
.rec-blink { animation: blink 1s ease-in-out infinite; }

/* ═══════════════════════════════════════════════
   CONTEXT MENU
   ═══════════════════════════════════════════════ */
.ctx-menu-backdrop {
  position: fixed; inset: 0; z-index: 199;
}

.ctx-menu {
  position: fixed; z-index: 200; min-width: 180px; max-width: 340px;
  max-height: 400px; overflow-y: auto;
  background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px;
  box-shadow: 0 12px 40px rgba(0,0,0,0.5); padding: 4px;
}

.ctx-menu-flyout {
  z-index: 201;
}

.ctx-menu-header {
  padding: 6px 10px 4px; font-size: 10px; font-weight: 600; color: var(--text-dim);
  text-transform: uppercase; letter-spacing: 0.05em;
}

.ctx-menu-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 6px 10px; border: none; background: none; color: var(--text-secondary);
  font-family: var(--mono); font-size: 11px; text-align: left;
  border-radius: 6px; cursor: pointer; transition: all 0.1s;
}
.ctx-menu-item:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.ctx-menu-item:disabled { opacity: .45; cursor: not-allowed; }
.ctx-menu-item.active { color: var(--accent); }

.ctx-menu-has-sub {
  justify-content: space-between;
}

.ctx-menu-arrow {
  width: 6px; height: 10px; flex-shrink: 0; opacity: 0.5;
}

.ctx-menu-sub-parent {
  position: relative;
}
.ctx-menu-sub-parent:hover > .ctx-menu-has-sub {
  background: var(--bg-surface-hover); color: var(--text-primary);
}

.ctx-menu-thumb {
  width: 48px; height: 27px; border-radius: 3px; object-fit: cover;
  border: 1px solid var(--border-default); flex-shrink: 0;
}

.ctx-menu-divider {
  border-top: 1px solid var(--border-default); margin: 4px 0;
}

.ctx-menu-section {
  display: block; padding: 6px 10px 2px; font-size: 9px; font-weight: 600;
  color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.06em;
}

.ctx-menu-badge {
  margin-left: auto; font-size: 9px; color: var(--text-dim);
  background: var(--bg-surface-hover); padding: 1px 5px; border-radius: 3px;
}

/* ═══════════════════════════════════════════════
   STATUS TOAST
   ═══════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════
   LOADING SCREEN
   ═══════════════════════════════════════════════ */
.loading-screen {
  position: absolute; inset: 0; z-index: 500;
  background: var(--bg-page);
  display: flex; align-items: center; justify-content: center;
  -webkit-app-region: drag;
}

.loading-content {
  text-align: center;
  -webkit-app-region: no-drag;
}

.loading-icon {
  color: var(--accent); opacity: 0.6; margin-bottom: 20px;
  animation: loading-pulse 2s ease-in-out infinite;
}

@keyframes loading-pulse {
  0%, 100% { opacity: 0.4; transform: scale(1); }
  50% { opacity: 0.8; transform: scale(1.05); }
}

.loading-content h2 {
  font-size: 20px; font-weight: 600; color: var(--text-primary); margin: 0 0 8px;
}

.loading-msg {
  font-size: 12px; color: var(--text-muted); margin: 0 0 20px;
}

.loading-bar {
  width: 200px; height: 3px; background: var(--border-default); border-radius: 2px;
  overflow: hidden; margin: 0 auto;
}

.loading-bar-fill {
  width: 40%; height: 100%; background: var(--accent); border-radius: 2px;
  animation: loading-slide 1.5s ease-in-out infinite;
}

@keyframes loading-slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(350%); }
}

.status-toast {
  position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
  padding: 8px 18px; background: var(--bg-surface); border: 1px solid var(--border-default);
  border-radius: 8px; font-size: 12px; color: var(--text-secondary);
  box-shadow: 0 4px 20px rgba(0,0,0,0.3);
  z-index: 60; animation: toast-in 0.2s ease;
}
@keyframes toast-in { from { opacity: 0; transform: translateX(-50%) translateY(10px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }

/* ═══════════════════════════════════════════════
   PLAYBACK BAR
   ═══════════════════════════════════════════════ */
/* ═══════════════════════════════════════════════
   RECORDING TOAST (top-right)
   ═══════════════════════════════════════════════ */
.recording-toast {
  position: fixed; top: 16px; right: 16px; z-index: 55;
  animation: toast-in 0.3s ease;
}

.recording-toast-content {
  display: flex; align-items: center; gap: 10px; padding: 10px 14px;
  background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px;
  box-shadow: 0 8px 32px rgba(0,0,0,0.4);
}

.recording-toast-text { display: flex; flex-direction: column; gap: 1px; }
.recording-toast-title { font-size: 12px; font-weight: 600; color: var(--text-primary); }
.recording-toast-sub { font-size: 10px; color: var(--text-muted); }

.playback-btn {
  display: flex; align-items: center; gap: 4px; padding: 5px 10px;
  border-radius: 6px; border: 1px solid var(--border-default); background: var(--bg-surface-alt);
  color: var(--text-secondary); font-family: var(--mono); font-size: 10px;
  cursor: pointer; transition: all 0.12s; white-space: nowrap;
}
.playback-btn:hover { border-color: var(--accent); color: var(--text-primary); }
.playback-btn.dismiss { padding: 5px; border: none; background: none; color: var(--text-dim); }
.playback-btn.dismiss:hover { color: var(--text-primary); }

/* ═══════════════════════════════════════════════
   TILE-BASED PLAYBACK OVERLAY
   ═══════════════════════════════════════════════ */
.playback-overlay {
  position: fixed; inset: 0; z-index: 100; background: rgba(0, 0, 0, 0.95);
  display: flex; flex-direction: column; overflow: hidden;
}

.playback-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 52px 16px 12px 88px; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  flex-shrink: 0;
}

.playback-header-leading { display: flex; align-items: center; gap: 12px; min-width: 0; }
.playback-header button { -webkit-app-region: no-drag; }
.playback-back-btn { white-space: nowrap; }

.playback-title {
  font-size: 14px; font-weight: 600; color: var(--text-primary); letter-spacing: 0.02em;
}

.playback-header-actions {
  display: flex; align-items: center; gap: 8px;
}

.playback-action-btn {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 14px; border-radius: 6px; border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.06); color: var(--text-primary);
  font-size: 12px; font-weight: 500; cursor: pointer; transition: all 0.12s;
}
.playback-action-btn:hover { background: rgba(255, 255, 255, 0.12); border-color: rgba(255, 255, 255, 0.2); }

.playback-close-btn {
  width: 36px; height: 36px; border-radius: 50%; border: none;
  background: rgba(255, 255, 255, 0.06); color: white; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: background 0.12s;
}
.playback-close-btn:hover { background: rgba(255, 255, 255, 0.15); }

.playback-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding: 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  flex: 1 1 auto;
  min-height: 0;
}

@media (max-width: 760px) {
  .playback-grid { grid-template-columns: minmax(0, 1fr); }
}

.playback-tile {
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.06);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.playback-tile:hover {
  border-color: rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05);
}
.tile-actions { margin-left: auto; display: flex; gap: 6px; opacity: 0; transition: opacity .12s ease; }
.playback-tile:hover .tile-actions, .playback-tile:focus-within .tile-actions { opacity: 1; }
.tile-actions button { border: 1px solid var(--border); border-radius: 5px; padding: 3px 7px; color: var(--text-primary); background: var(--bg-page); cursor: pointer; }
.tile-actions .tile-remove { font-size: 17px; line-height: 1; }

.tile-label {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 12px; font-size: 12px; font-weight: 500; color: var(--text-muted);
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}

.tile-dot {
  width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
}

.tile-media {
  flex: 1; padding: 8px; min-height: 0;
  display: flex; align-items: center; justify-content: center;
}

.tile-audio-wrap {
  display: flex; flex-direction: column; align-items: center; gap: 16px;
  width: 100%; padding: 24px 12px;
}

.tile-audio-icon {
  width: 64px; height: 64px; border-radius: 50%;
  background: rgba(255, 255, 255, 0.04);
  display: flex; align-items: center; justify-content: center;
}

.tile-audio-wrap audio {
  width: 100%; max-width: 320px; height: 36px;
}

.flash-overlay {
  position: fixed; inset: 0; background: white; opacity: 0;
  pointer-events: none; z-index: 999; transition: opacity 0.05s;
}
.flash-overlay.flash { opacity: 0.15; transition: opacity 0.01s; }
</style>

<style>
.capture-studio-app {
  --bg-page: var(--nx-paper);
  --bg-surface: var(--nx-surface);
  --bg-surface-alt: color-mix(in srgb, var(--nx-hair-strong) 28.125%, transparent);
  --bg-surface-hover: color-mix(in srgb, var(--nx-accent) 12%, transparent);
  --text-primary: var(--nx-read-1);
  --text-secondary: var(--nx-read-3);
  --text-muted: var(--nx-read-4);
  --text-dim: var(--nx-read-5);
  --accent: var(--nx-accent);
  --accent-hover: var(--nx-accent-2);
  --border: color-mix(in srgb, var(--nx-hair-strong) 75%, transparent);
  --border-subtle: color-mix(in srgb, var(--nx-hair-strong) 43.75%, transparent);
  --mono: ui-monospace, var(--font-mono), monospace;
  background: var(--nx-paper);
}

.capture-studio-app .canvas {
  background: var(--nx-paper);
}

.capture-studio-app .screen-preview,
.capture-studio-app .fullscreen-camera {
  border-color: color-mix(in srgb, var(--nx-hair-strong) 62.5%, transparent);
  border-radius: 18px;
  background: color-mix(in srgb, var(--nx-surface) 78%, transparent);
  box-shadow: 0 24px 70px color-mix(in srgb, var(--shadow) 51.1111%, transparent), inset 0 0 0 1px color-mix(in srgb, var(--nx-hair-strong) 15.625%, transparent);
}

.capture-studio-app .layout-bar,
.capture-studio-app .float-controls,
.capture-studio-app .tp-float-toolbar,
.capture-studio-app .shape-picker {
  background: var(--nx-surface);
  border-color: color-mix(in srgb, var(--nx-hair-strong) 75%, transparent);
  border-radius: 18px;
  box-shadow: 0 18px 50px color-mix(in srgb, var(--shadow) 55.5556%, transparent), inset 0 0 0 1px color-mix(in srgb, var(--nx-hair-strong) 15.625%, transparent);

}

.capture-studio-app .layout-btn,
.capture-studio-app .src-toggle,
.capture-studio-app .add-src-btn,
.capture-studio-app .prompter-toggle,
.capture-studio-app .track-toggle-btn,
.capture-studio-app .screenshot-btn {
  border-radius: 12px;
  transition: color 0.16s, background 0.16s, border-color 0.16s, transform 0.48s cubic-bezier(.22, 1, .36, 1);
}

.capture-studio-app .layout-btn:hover,
.capture-studio-app .src-toggle:hover,
.capture-studio-app .add-src-btn:hover,
.capture-studio-app .prompter-toggle:hover,
.capture-studio-app .track-toggle-btn:hover,
.capture-studio-app .screenshot-btn:hover {
  color: var(--nx-read-1);
  background: color-mix(in srgb, var(--nx-accent) 13%, transparent);
  transform: translateY(-1px);
}

.capture-studio-app .layout-btn.active,
.capture-studio-app .prompter-toggle.active,
.capture-studio-app .track-toggle-btn.active {
  color: var(--nx-read-1);
  background: linear-gradient(180deg, color-mix(in srgb, var(--nx-accent) 30%, transparent), color-mix(in srgb, var(--nx-accent) 14%, transparent));
  border-color: color-mix(in srgb, var(--nx-accent-2) 50%, transparent);
}

.capture-studio-app .info-badge {
  min-height: 28px;
  padding: 0 10px;
  color: var(--nx-read-3);
  background: var(--nx-surface);
  border-color: color-mix(in srgb, var(--nx-hair-strong) 62.5%, transparent);
  border-radius: 14px;
  font-family: ui-monospace, var(--font-mono), monospace;
}

.capture-studio-app .record-pill {
  min-width: 110px;
  height: 40px;
  justify-content: center;
  border-radius: 20px;
  transition: transform 0.5s cubic-bezier(.22, 1, .36, 1), box-shadow 0.2s, background 0.2s;
}

.capture-studio-app .record-pill.idle {
  background: var(--nx-danger);
}

.capture-studio-app .record-pill.idle:hover {
  transform: translateY(-2px) scale(1.025);
}

.capture-studio-app .record-pill.idle {
  background: var(--nx-danger);
}

.capture-studio-app .record-pill.active {
  background: color-mix(in srgb, var(--nx-danger) 8%, transparent);
  border-color: color-mix(in srgb, var(--nx-danger) 55%, transparent);
}

.capture-studio-app .fc-timer,
.capture-studio-app .track-status,
.capture-studio-app .disk-info,
.capture-studio-app .tp-tb-val {
  font-family: ui-monospace, var(--font-mono), monospace;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.04em;
}

.capture-studio-app .track-panel {
  padding: 8px 10px 10px;
  background: var(--nx-surface);
  border-color: var(--nx-hair);
  box-shadow: 0 -18px 42px color-mix(in srgb, var(--shadow) 27.7778%, transparent);

}

.capture-studio-app .track-panel.open { height: 190px; }
.capture-studio-app .track-panel-header {
  height: 30px;
  padding: 0 8px;
  color: var(--nx-accent-2);
  border: 0;
  font-family: ui-monospace, var(--font-mono), monospace;
  letter-spacing: 0.14em;
}

.capture-studio-app .track-lanes {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 142px;
}

.capture-studio-app .track-lane {
  height: 35px;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--nx-hair-strong) 40.625%, transparent);
  border-radius: 11px;
  background: color-mix(in srgb, var(--nx-hair-strong) 18.75%, transparent);
  transition: background 0.15s, border-color 0.15s, transform 0.42s cubic-bezier(.22, 1, .36, 1);
}

.capture-studio-app .track-lane:hover {
  background: color-mix(in srgb, var(--nx-accent) 8%, transparent);
  border-color: color-mix(in srgb, var(--nx-accent-2) 18%, transparent);
  transform: translateX(2px);
}

.capture-studio-app .track-name { color: var(--nx-read-2); }
.capture-studio-app .track-wave {
  height: 21px;
  background: color-mix(in srgb, var(--nx-paper) 72%, transparent);
  border: 1px solid color-mix(in srgb, var(--nx-hair-strong) 37.5%, transparent);
  border-radius: 7px;
}

.capture-studio-app .track-mute,
.capture-studio-app .track-remove {
  border-color: color-mix(in srgb, var(--nx-hair-strong) 62.5%, transparent);
  border-radius: 8px;
}

.capture-studio-app .add-popup,
.capture-studio-app .ctx-menu,
.capture-studio-app .tp-script-overlay,
.capture-studio-app .playback-overlay {
  background: var(--nx-surface);
  border-color: color-mix(in srgb, var(--nx-hair-strong) 75%, transparent);
  box-shadow: 0 26px 80px color-mix(in srgb, var(--shadow) 68.8889%, transparent), inset 0 0 0 1px color-mix(in srgb, var(--nx-hair-strong) 15.625%, transparent);

}

.capture-studio-app .add-popup,
.capture-studio-app .ctx-menu { border-radius: 18px; }
.capture-studio-app .type-card,
.capture-studio-app .playback-tile {
  background: color-mix(in srgb, var(--nx-hair-strong) 21.875%, transparent);
  border-color: var(--nx-hair);
  border-radius: 14px;
}

.capture-studio-app .type-card:hover {
  background: color-mix(in srgb, var(--nx-accent) 10%, transparent);
  border-color: color-mix(in srgb, var(--nx-accent-2) 32%, transparent);
  transform: translateY(-2px);
}

.capture-studio-app .loading-screen {
  background: var(--nx-paper);
}

.capture-studio-app .loading-content h1,
.capture-studio-app .playback-title {
  color: var(--nx-read-1);
  font-family: var(--font-display), Georgia, serif;
}

@media (prefers-reduced-motion: reduce) {
    .capture-studio-app .track-lane,
  .capture-studio-app .record-pill,
  .capture-studio-app .layout-btn,
  .capture-studio-app .src-toggle { transition-duration: 0.01ms; }
}
</style>
