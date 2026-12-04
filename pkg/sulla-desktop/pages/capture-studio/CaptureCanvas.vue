<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <!-- Watch view: selecting a stream is intentionally local to this preview. -->
  <div v-if="currentLayout === 'sidebyside'" class="watch-view">
    <main class="watch-main">
      <div class="watch-player" :data-source-id="selectedWatchSource?.id || ''">
        <video
          v-if="selectedWatchSource?.isVideo && selectedWatchSource.stream"
          :ref="el => bindWatchVideo(selectedWatchSource.id, 'main', el as HTMLVideoElement | null)"
          autoplay muted playsinline
        />
        <div v-else-if="selectedWatchSource && !selectedWatchSource.isVideo" class="watch-player-audio">
          <span class="watch-type-mark">{{ sourceTypeLabel(selectedWatchSource.type) }}</span>
          <div class="watch-main-meter" :class="{ muted: !selectedWatchSource.on || selectedWatchSource.state === 'paused' }">
            <span v-for="(height, index) in mainMeterBars(selectedWatchSource.level || 0)" :key="index" :style="{ height: `${height}px` }" />
          </div>
        </div>
        <div v-else class="watch-player-placeholder">
          <span class="watch-type-mark">{{ selectedWatchSource ? sourceTypeLabel(selectedWatchSource.type) : 'STREAM' }}</span>
          <strong>{{ selectedWatchSource?.name || 'No streams' }}</strong>
          <span>{{ selectedWatchSource ? 'Source is off' : 'Click + Add to add a stream' }}</span>
        </div>
        <div v-if="selectedWatchSource" class="watch-player-status" :class="`watch-state-${selectedWatchSource.state}`">
          <i />{{ sourceStateLabel(selectedWatchSource.state) }}
        </div>
      </div>

      <header v-if="selectedWatchSource" class="watch-stream-heading">
        <div>
          <h2>{{ selectedWatchSource.name }}</h2>
          <p>{{ selectedWatchSource.details }}<span v-if="selectedWatchSource.trackFile"> · Track file: {{ selectedWatchSource.trackFile }}</span></p>
        </div>
        <span class="watch-heading-state" :class="`watch-state-${selectedWatchSource.state}`">
          <i />{{ sourceStateLabel(selectedWatchSource.state) }}
        </span>
      </header>

      <section v-if="selectedWatchSource" class="watch-settings" aria-label="Selected stream settings">
        <h3>{{ selectedWatchSource.isVideo ? 'Video' : 'Audio' }} settings</h3>
        <div class="watch-settings-grid">
          <label v-if="selectedWatchSource.type === 'screen'" class="watch-setting">
            <span>Source</span>
            <select :value="selectedWatchSource.screenSourceId || ''" aria-label="Screen source" @focus="$emit('refresh-screen-sources')" @change="emitSetting('screen-source-change', $event)">
              <option v-for="option in screenSourceOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
              <option value="__selected-area__">Selected area…</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'camera'" class="watch-setting">
            <span>Camera</span>
            <select :value="selectedWatchSource.cameraDeviceId || ''" aria-label="Camera device" :disabled="recording" @focus="$emit('refresh-camera-devices')" @change="emitSetting('camera-device-change', $event)">
              <option v-for="option in cameraDeviceOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'mic'" class="watch-setting">
            <span>Microphone</span>
            <select :value="selectedWatchSource.audioDeviceLabel || ''" aria-label="Microphone device" @focus="$emit('refresh-audio-devices')" @change="emitSetting('mic-device-change', $event)">
              <option value="" disabled>Choose a microphone</option>
              <option v-for="option in audioInputOptions" :key="option.id" :value="option.label">{{ option.label }}</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'screen' || selectedWatchSource.type === 'camera'" class="watch-setting">
            <span>Quality</span>
            <select :value="selectedWatchSource.quality || 'auto'" aria-label="Video quality" :disabled="recording && selectedWatchSource.type === 'camera'" @change="emitSetting('quality-change', $event)">
              <option v-for="option in qualityOptionsFor(selectedWatchSource.type)" :key="option.id" :value="option.id">{{ option.label }}</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'screen'" class="watch-setting">
            <span>Focus tracking</span>
            <select :value="activeWindowTracking ? 'active' : 'full'" aria-label="Focus tracking" @change="emitFocusTracking($event)">
              <option value="full">Full screen</option>
              <option value="active">Active window</option>
            </select>
          </label>
          <div v-if="selectedWatchSource.type === 'camera'" class="watch-setting watch-setting-effects">
            <span>Camera effects</span>
            <button type="button" class="watch-effect-toggle" :aria-pressed="!!selectedWatchSource.effects?.autoFrame" :disabled="recording" @click="$emit('camera-effect-change', selectedWatchSource.id, 'autoFrame', !selectedWatchSource.effects?.autoFrame)">
              <span>Smooth auto-framing</span><i :class="{ on: selectedWatchSource.effects?.autoFrame }" />
            </button>
          </div>
          <label v-if="selectedWatchSource.type === 'camera'" class="watch-setting">
            <span>Appearance softening</span>
            <select :value="selectedWatchSource.effects?.soften ?? 0" aria-label="Appearance softening" :disabled="recording" @change="emitCameraEffect('soften', $event)">
              <option v-for="amount in cameraEffectAmounts" :key="amount" :value="amount">{{ amount ? `${Math.round(amount * 100)}%` : 'Off' }}</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'camera'" class="watch-setting">
            <span>Background blur</span>
            <select :value="selectedWatchSource.effects?.backgroundBlur ?? 0" aria-label="Background blur" :disabled="recording" @change="emitCameraEffect('backgroundBlur', $event)">
              <option v-for="amount in cameraEffectAmounts" :key="amount" :value="amount">{{ amount ? `${Math.round(amount * 100)}%` : 'Off' }}</option>
            </select>
          </label>
          <label v-if="selectedWatchSource.type === 'mic'" class="watch-setting">
            <span>Quality</span>
            <select :value="micQualityMode" aria-label="Microphone quality" @change="emitSetting('mic-quality-change', $event)">
              <option v-for="mode in micQualityModes" :key="mode.id" :value="mode.id">{{ mode.label }}</option>
            </select>
          </label>
          <div v-if="selectedWatchSource.type === 'mic'" class="watch-setting watch-setting-note">
            <span>Recording format</span>
            <p>Pause-safe PCM WAV is always used so pausing never corrupts the audio file.</p>
          </div>
          <div v-if="selectedWatchSource.type === 'system'" class="watch-setting watch-setting-note">
            <span>Capture route</span>
            <p>{{ systemAudioMode === 'native' ? 'Native system audio' : systemAudioMode === 'blackhole' ? 'Audio driver fallback' : 'System audio is stopped' }}</p>
          </div>
        </div>
        <div class="watch-actions">
          <button
            v-if="selectedWatchSource.type === 'system'"
            type="button"
            class="watch-action-button"
            @click="$emit('system-audio-toggle', selectedWatchSource.id)"
          >{{ selectedWatchSource.on ? 'Stop system audio' : 'Start system audio' }}</button>
          <button type="button" class="watch-action-button" :disabled="!selectedWatchSource.on" @click="$emit('toggle-pause', selectedWatchSource.id)">
            {{ selectedWatchSource.state === 'paused' ? '▶ Resume track' : 'Ⅱ Pause track' }}
          </button>
          <button type="button" class="watch-action-button watch-action-danger" @click="$emit('remove-source', selectedWatchSource.id)">Remove from stream</button>
        </div>
      </section>
    </main>

    <aside class="watch-rail" aria-label="Streams">
      <div class="watch-rail-heading">
        <h3>Streams <span>{{ watchSources.length }}</span></h3>
        <button type="button" class="watch-add-button" @click="$emit('add-source')">+ Add</button>
      </div>
      <button
        v-for="source in watchSources"
        :key="source.id"
        type="button"
        class="watch-stream-row"
        :class="{ selected: selectedWatchSource?.id === source.id }"
        :aria-pressed="selectedWatchSource?.id === source.id"
        @click="selectWatchSource(source.id)"
        @contextmenu.prevent="showWatchContextMenu($event, source)"
      >
        <div class="watch-thumbnail">
          <video v-if="source.isVideo && source.stream" :ref="el => bindWatchVideo(source.id, 'thumbnail', el as HTMLVideoElement | null)" autoplay muted playsinline />
          <div v-else-if="!source.isVideo" class="watch-thumbnail-meter" :class="{ muted: !source.on || source.state === 'paused' }">
            <span v-for="(height, index) in meterBars(source.level || 0)" :key="index" :style="{ height: `${height}px` }" />
          </div>
          <span v-else class="watch-thumbnail-placeholder">{{ sourceTypeLabel(source.type) }}</span>
        </div>
        <span class="watch-stream-info">
          <strong>{{ source.name }}</strong>
          <small>{{ source.details }}</small>
          <small v-if="source.trackFile" class="watch-track-file">{{ source.trackFile }}</small>
          <small class="watch-source-state" :class="`watch-state-${source.state}`"><i />{{ sourceStateLabel(source.state) }}</small>
        </span>
      </button>
      <p v-if="watchSources.length === 0" class="watch-empty">No streams yet. Add a source to get started.</p>
    </aside>
  </div>

  <div v-show="currentLayout !== 'sidebyside'" class="screen-preview"
    @contextmenu.prevent="$emit(primarySource?.type === 'camera' ? 'show-camera-menu' : 'show-screen-menu', $event, primarySource?.id)"
  >
    <div v-if="primarySource" class="live-source-controls">
      <button type="button" class="live-source-action" :aria-label="pausedSources[primarySource.id] ? `Resume ${primarySource.name}` : `Pause ${primarySource.name}`" @click.stop="$emit('toggle-pause', primarySource.id)">{{ pausedSources[primarySource.id] ? '▶' : 'Ⅱ' }}</button>
      <button type="button" class="live-source-action close" :aria-label="`Remove ${primarySource.name}`" @click.stop="$emit('remove-source', primarySource.id)">×</button>
    </div>
    <video
      ref="screenVideoEl"
      autoplay
      muted
      playsinline
      :style="{ width: '100%', height: '100%', objectFit: 'contain', borderRadius: '12px', display: screenStream ? 'block' : 'none' }"
    />
    <div
      v-if="!screenStream"
      class="placeholder"
    >
      <svg
        width="56"
        height="56"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1"
      ><rect
        x="2"
        y="3"
        width="20"
        height="14"
        rx="2"
      /><line
        x1="8"
        y1="21"
        x2="16"
        y2="21"
      /><line
        x1="12"
        y1="17"
        x2="12"
        y2="21"
      /></svg>
      {{ primarySource?.name || 'Screen Capture' }}
    </div>
  </div>

  <!-- Side-by-side camera (shown in sidebyside layout) -->
  <div
    class="sbs-camera"
    @contextmenu.prevent="$emit(pipSource?.type === 'screen' ? 'show-screen-menu' : 'show-camera-menu', $event, pipSource?.id)"
  >
    <div v-if="pipSource" class="live-source-controls">
      <button type="button" class="live-source-action" :aria-label="pausedSources[pipSource.id] ? `Resume ${pipSource.name}` : `Pause ${pipSource.name}`" @click.stop="$emit('toggle-pause', pipSource.id)">{{ pausedSources[pipSource.id] ? '▶' : 'Ⅱ' }}</button>
      <button type="button" class="live-source-action close" :aria-label="`Remove ${pipSource.name}`" @click.stop="$emit('remove-source', pipSource.id)">×</button>
    </div>
    <video
      ref="sbsCameraVideoEl"
      autoplay
      muted
      playsinline
      :style="{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '12px', display: cameraStream ? 'block' : 'none' }"
    />
    <div
      v-if="!cameraStream"
      class="placeholder"
    >
      <svg
        width="48"
        height="48"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1"
      ><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle
        cx="12"
        cy="7"
        r="4"
      /></svg>
      {{ pipSource?.name || 'Camera' }}
    </div>
  </div>

  <!-- Full-screen camera (shown in camonly layout) -->
  <div
    class="fullscreen-camera"
    @contextmenu.prevent="$emit(primarySource?.type === 'screen' ? 'show-screen-menu' : 'show-camera-menu', $event, primarySource?.id)"
  >
    <div v-if="primarySource" class="live-source-controls">
      <button type="button" class="live-source-action" :aria-label="pausedSources[primarySource.id] ? `Resume ${primarySource.name}` : `Pause ${primarySource.name}`" @click.stop="$emit('toggle-pause', primarySource.id)">{{ pausedSources[primarySource.id] ? '▶' : 'Ⅱ' }}</button>
      <button type="button" class="live-source-action close" :aria-label="`Remove ${primarySource.name}`" @click.stop="$emit('remove-source', primarySource.id)">×</button>
    </div>
    <video
      ref="fullCameraVideoEl"
      autoplay
      muted
      playsinline
      :style="{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '12px', display: screenStream ? 'block' : 'none' }"
    />
    <div
      v-if="!screenStream"
      class="placeholder"
    >
      <svg
        width="56"
        height="56"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1"
      ><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle
        cx="12"
        cy="7"
        r="4"
      /></svg>
      {{ primarySource?.name || 'Camera Full' }}
    </div>
  </div>

  <!-- Audio-only display -->
  <div
    class="audio-only-display"
    :class="{ visible: currentLayout === 'audioonly' }"
    @contextmenu.prevent="$emit('show-audio-menu', $event, audioOnlySourceId)"
  >
    <div
      ref="audioMeterVisRef"
      class="audio-meter-vis"
    />
    <div class="audio-meter-label">
      <div class="source-name">
        {{ audioOnlySources }}
      </div>
      <div>Audio only — no video sources active</div>
    </div>
    <div class="live-source-controls-list">
      <div v-for="channel in audioChannels" :key="channel.id" class="live-source-controls">
        <button type="button" class="live-source-action" :aria-label="pausedSources[channel.id] ? `Resume ${channel.name}` : `Pause ${channel.name}`" @click.stop="$emit('toggle-pause', channel.id)">{{ pausedSources[channel.id] ? '▶' : 'Ⅱ' }}</button>
        <button type="button" class="live-source-action close" :aria-label="`Remove ${channel.name}`" @click.stop="$emit('remove-source', channel.id)">×</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, nextTick, computed } from 'vue';

interface Source {
  id:            string;
  type:          string;
  name:          string;
  on:            boolean;
  isVideo:       boolean;
  [key: string]: any;
}

interface Channel { id: string; type: string; name: string; stream?: MediaStream | null; level?: number }

interface WatchDeviceOption { id: string; label: string }
interface WatchSource {
  id: string;
  type: string;
  name: string;
  on: boolean;
  isVideo: boolean;
  stream?: MediaStream | null;
  level?: number;
  state: 'recording' | 'paused' | 'off';
  details: string;
  quality?: string;
  screenSourceId?: string;
  cameraDeviceId?: string;
  audioDeviceLabel?: string;
  trackFile?: string;
  effects?: { autoFrame: boolean; soften: number; backgroundBlur: number };
}

const props = defineProps<{
  screenStream:     MediaStream | null;
  cameraStream:     MediaStream | null;
  currentLayout:    string;
  primarySource:    Source | null;
  pipSource:        Source | null;
  audioOnlySources: string;
  audioOnlySourceId: string;
  channels: Channel[];
  pausedSources: Record<string, boolean>;
  watchSources: WatchSource[];
  screenSourceOptions: WatchDeviceOption[];
  cameraDeviceOptions: WatchDeviceOption[];
  audioInputOptions: WatchDeviceOption[];
  activeWindowTracking: boolean;
  recording: boolean;
  micQualityMode: string;
  micQualityModes: readonly { id: string; label: string }[];
  systemAudioMode: string;
}>();

const audioChannels = computed(() => props.channels.filter(channel => channel.type === 'mic' || channel.type === 'system'));
const selectedWatchSourceId = ref('');
const selectedWatchSource = computed(() => props.watchSources.find(source => source.id === selectedWatchSourceId.value)
  || props.watchSources.find(source => source.on)
  || props.watchSources[0]
  || null);
const cameraEffectAmounts = [0, 0.15, 0.2, 0.35, 0.5, 0.75, 1];
const screenQualityOptions = [
  { id: 'auto', label: 'Auto' }, { id: '4k', label: '4K' }, { id: '1080p', label: '1080p' },
  { id: '720p', label: '720p' }, { id: '480p', label: '480p' },
];
const cameraQualityOptions = [
  { id: 'auto', label: 'Auto' }, { id: '1080p', label: '1080p' },
  { id: '720p', label: '720p' }, { id: '480p', label: '480p' },
];

watch(() => props.watchSources.map(source => source.id), ids => {
  if (!ids.includes(selectedWatchSourceId.value)) {
    selectedWatchSourceId.value = props.watchSources.find(source => source.on)?.id || ids[0] || '';
  }
}, { immediate: true });

const emit = defineEmits<{
  (e: 'show-screen-menu', event: MouseEvent, sourceId?: string): void;
  (e: 'show-camera-menu', event: MouseEvent, sourceId?: string): void;
  (e: 'show-audio-menu', event: MouseEvent, sourceId?: string): void;
  (e: 'toggle-pause', sourceId: string): void;
  (e: 'remove-source', sourceId: string): void;
  (e: 'add-source'): void;
  (e: 'screen-source-change', sourceId: string, screenSourceId: string): void;
  (e: 'camera-device-change', sourceId: string, deviceId: string): void;
  (e: 'mic-device-change', sourceId: string, deviceLabel: string): void;
  (e: 'quality-change', sourceId: string, preset: string): void;
  (e: 'focus-tracking-change', active: boolean): void;
  (e: 'camera-effect-change', sourceId: string, effect: 'autoFrame' | 'soften' | 'backgroundBlur', value: boolean | number): void;
  (e: 'mic-quality-change', mode: string): void;
  (e: 'system-audio-toggle', sourceId: string): void;
  (e: 'refresh-screen-sources'): void;
  (e: 'refresh-camera-devices'): void;
  (e: 'refresh-audio-devices'): void;
}>();

const screenVideoEl = ref<HTMLVideoElement | null>(null);
const sbsCameraVideoEl = ref<HTMLVideoElement | null>(null);
const fullCameraVideoEl = ref<HTMLVideoElement | null>(null);
const audioMeterVisRef = ref<HTMLElement | null>(null);
const channelVideos = new Map<string, HTMLVideoElement>();
const watchVideos = new Map<string, Map<'main' | 'thumbnail', HTMLVideoElement>>();
function bindChannelVideo(id: string, element: HTMLVideoElement | null) {
  if (!element) { channelVideos.delete(id); return; }
  channelVideos.set(id, element);
  const stream = props.channels.find(channel => channel.id === id)?.stream;
  if (element.srcObject !== stream) element.srcObject = stream || null;
}
function bindWatchVideo(id: string, slot: 'main' | 'thumbnail', element: HTMLVideoElement | null) {
  let slots = watchVideos.get(id);
  if (!element) {
    slots?.delete(slot);
    if (slots?.size === 0) watchVideos.delete(id);
    return;
  }
  if (!slots) { slots = new Map(); watchVideos.set(id, slots); }
  slots.set(slot, element);
  const source = props.watchSources.find(candidate => candidate.id === id);
  if (element.srcObject !== source?.stream) element.srcObject = source?.stream || null;
}

watch(() => props.watchSources.map(source => [source.id, source.stream] as const), () => nextTick(() => {
  for (const [id, slots] of watchVideos) {
    const source = props.watchSources.find(candidate => candidate.id === id);
    for (const video of slots.values()) {
      if (video.srcObject !== source?.stream) video.srcObject = source?.stream || null;
    }
  }
}), { immediate: true });

watch(() => [selectedWatchSource.value?.id, selectedWatchSource.value?.stream], () => nextTick(() => {
  const source = selectedWatchSource.value;
  const video = source ? watchVideos.get(source.id)?.get('main') : null;
  if (video && video.srcObject !== source?.stream) video.srcObject = source?.stream || null;
}));

function selectWatchSource(id: string): void {
  if (props.watchSources.some(source => source.id === id)) selectedWatchSourceId.value = id;
}

function sourceTypeLabel(type: string): string {
  if (type === 'screen') return 'SCREEN';
  if (type === 'camera') return 'CAMERA';
  if (type === 'mic') return 'MIC';
  if (type === 'system') return 'SYSTEM AUDIO';
  return 'CUSTOM';
}

function sourceStateLabel(state: WatchSource['state']): string {
  if (state === 'recording') return 'Recording';
  if (state === 'paused') return 'Paused';
  return 'Off';
}

function qualityOptionsFor(type: string): { id: string; label: string }[] {
  return type === 'screen' ? screenQualityOptions : cameraQualityOptions;
}

function showWatchContextMenu(event: MouseEvent, source: WatchSource): void {
  if (source.type === 'camera') emit('show-camera-menu', event, source.id);
  else if (source.type === 'screen') emit('show-screen-menu', event, source.id);
  else emit('show-audio-menu', event, source.id);
}

function emitSetting(event: 'screen-source-change' | 'camera-device-change' | 'mic-device-change' | 'quality-change' | 'mic-quality-change', inputEvent: Event): void {
  const source = selectedWatchSource.value;
  if (!source) return;
  const value = (inputEvent.target as HTMLSelectElement).value;
  if (event === 'screen-source-change') emit(event, source.id, value);
  else if (event === 'camera-device-change') emit(event, source.id, value);
  else if (event === 'mic-device-change') emit(event, source.id, value);
  else if (event === 'quality-change') emit(event, source.id, value);
  else emit(event, value);
}

function emitFocusTracking(inputEvent: Event): void {
  emit('focus-tracking-change', (inputEvent.target as HTMLSelectElement).value === 'active');
}

function emitCameraEffect(effect: 'soften' | 'backgroundBlur', inputEvent: Event): void {
  const source = selectedWatchSource.value;
  if (!source) return;
  emit('camera-effect-change', source.id, effect, Number((inputEvent.target as HTMLSelectElement).value));
}

function meterBars(level: number): number[] {
  const amplitude = Math.min(1, Math.max(0, level));
  return Array.from({ length: 36 }, (_, index) => 3 + Math.round(amplitude * (8 + 16 * (1 - Math.abs(index - 18) / 18))));
}
function mainMeterBars(level: number): number[] {
  const amplitude = Math.min(1, Math.max(0, level));
  return Array.from({ length: 36 }, (_, index) => 8 + Math.round(amplitude * (42 + 28 * (1 - Math.abs(index - 18) / 18))));
}
watch(() => props.channels.map(channel => [channel.id, channel.stream]), () => nextTick(() => {
  for (const channel of props.channels) {
    const video = channelVideos.get(channel.id);
    if (video && video.srcObject !== channel.stream) video.srcObject = channel.stream || null;
  }
}), { deep: true, immediate: true });

// Bind screen stream to video element
watch(() => props.screenStream, (stream) => {
  console.log('[CaptureCanvas] screenStream watcher fired:', stream ? 'stream' : 'null', stream?.active ? 'active' : 'inactive');
  nextTick(() => {
    const el = screenVideoEl.value;
    console.log('[CaptureCanvas] screenVideoEl:', el ? 'exists' : 'null');
    if (!el) return;
    try {
      el.srcObject = stream || null;
      // Fullscreen displays the primary assignment, not the secondary/PiP slot.
      const fullEl = fullCameraVideoEl.value;
      if (fullEl) fullEl.srcObject = stream || null;
      console.log('[CaptureCanvas] srcObject set successfully, active:', stream?.active, 'videoTracks:', stream?.getVideoTracks().length);
    } catch (e: any) {
      console.warn('[CaptureCanvas] Failed to set screen srcObject:', e.message);
      el.srcObject = null;
    }
  });
}, { immediate: true });

// Bind camera stream to all camera video elements
watch(() => props.cameraStream, (stream) => {
  console.log('[CaptureCanvas] cameraStream watcher fired:', stream ? 'stream' : 'null');
  nextTick(() => {
    const sbsEl = sbsCameraVideoEl.value;
    if (sbsEl) {
      try { sbsEl.srcObject = stream || null } catch (e: any) {
        console.warn('[CaptureCanvas] Failed to set sbs camera srcObject:', e.message);
      }
    }
  });
}, { immediate: true });

defineExpose({ audioMeterVisRef });
</script>

<style>
.live-source-controls,
.live-source-controls-list {
  position: absolute;
  z-index: 5;
  top: 8px;
  right: 8px;
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity 120ms ease;
}
.live-source-controls-list { flex-direction: column; align-items: flex-end; }
.live-source-controls-list .live-source-controls { position: static; opacity: 1; }
.sbs-tile:hover > .live-source-controls,
.screen-preview:hover > .live-source-controls,
.sbs-camera:hover > .live-source-controls,
.fullscreen-camera:hover > .live-source-controls,
.audio-only-display:hover > .live-source-controls-list,
.live-source-controls:focus-within,
.live-source-controls-list:focus-within { opacity: 1; }
.live-source-action {
  width: 28px;
  height: 28px;
  border: 1px solid rgba(255,255,255,.45);
  border-radius: 6px;
  color: white;
  background: rgba(18, 22, 28, .82);
  cursor: pointer;
  font: inherit;
}
.live-source-action:hover { background: rgba(50, 60, 72, .96); }
.live-source-action:focus-visible { opacity: 1; outline: 2px solid #fff; outline-offset: 2px; }
.live-source-action.close { font-size: 20px; line-height: 20px; }
.audio-only-display { position: relative; }

/* The canvas toolbar remains untouched; this view leaves its bottom control lane clear. */
.watch-view {
  position: absolute;
  inset: 18px 22px 104px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 360px;
  gap: 22px;
  min-width: 0;
  min-height: 0;
  color: var(--text-primary);
}
.watch-main, .watch-rail { min-width: 0; min-height: 0; overflow: auto; scrollbar-width: thin; }
.watch-main { padding: 0 2px 18px 0; }
.watch-player {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: 16px;
  background: #171a20;
  box-shadow: 0 12px 34px color-mix(in srgb, var(--shadow) 34%, transparent);
}
.watch-player > video { width: 100%; height: 100%; object-fit: contain; }
.watch-player-audio, .watch-player-placeholder { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; width: 100%; height: 100%; color: var(--text-primary); }
.watch-player-placeholder span:last-child { color: var(--text-dim); font-size: 13px; }
.watch-type-mark { padding: 5px 9px; border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent); border-radius: 999px; color: var(--accent); font-size: 10px; font-weight: 700; letter-spacing: .08em; }
.watch-main-meter, .watch-thumbnail-meter { display: flex; align-items: center; justify-content: center; gap: 3px; width: min(72%, 520px); height: 92px; }
.watch-main-meter span, .watch-thumbnail-meter span { flex: 0 0 4px; min-height: 3px; border-radius: 4px; background: var(--status-success); opacity: .88; transition: height 90ms linear; }
.watch-main-meter.muted span, .watch-thumbnail-meter.muted span { opacity: .3; }
.watch-player-status { position: absolute; top: 14px; left: 14px; display: inline-flex; align-items: center; gap: 7px; padding: 5px 9px; border-radius: 7px; background: color-mix(in srgb, #111 62%, transparent); color: #fff; font-size: 11px; font-weight: 650; }
.watch-player-status i, .watch-heading-state i, .watch-source-state i { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: currentColor; }
.watch-state-recording { color: var(--status-error); }
.watch-state-paused { color: var(--status-warning); }
.watch-state-off { color: var(--text-dim); }
.watch-player-status.watch-state-recording, .watch-player-status.watch-state-paused, .watch-player-status.watch-state-off { color: #fff; }
.watch-player-status.watch-state-recording i { background: var(--status-error); }
.watch-player-status.watch-state-paused i { background: var(--status-warning); }
.watch-player-status.watch-state-off i { background: #aeb6c2; }
.watch-stream-heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; padding: 13px 2px 0; }
.watch-stream-heading h2 { margin: 0; overflow: hidden; text-overflow: ellipsis; font-size: 20px; font-weight: 650; }
.watch-stream-heading p { margin: 5px 0 0; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.watch-heading-state { display: inline-flex; align-items: center; gap: 7px; padding-top: 4px; flex: 0 0 auto; font-size: 12px; font-weight: 650; }
.watch-settings { margin-top: 16px; padding: 16px; border: 1px solid var(--border-default); border-radius: 14px; background: var(--bg-surface); }
.watch-settings h3, .watch-rail-heading h3 { margin: 0; font-size: 15px; font-weight: 650; }
.watch-settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(205px, 1fr)); gap: 14px 16px; margin-top: 14px; }
.watch-setting { display: flex; flex-direction: column; gap: 6px; min-width: 0; color: var(--text-secondary); font-size: 11px; font-weight: 650; letter-spacing: .04em; text-transform: uppercase; }
.watch-setting select { width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-page); color: var(--text-primary); font: inherit; font-size: 13px; letter-spacing: normal; text-transform: none; }
.watch-setting-note p { margin: 2px 0 0; color: var(--text-secondary); font-size: 12px; font-weight: 400; line-height: 1.45; letter-spacing: normal; text-transform: none; }
.watch-effect-toggle { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-page); color: var(--text-primary); font: inherit; font-size: 13px; text-align: left; letter-spacing: normal; text-transform: none; cursor: pointer; }
.watch-effect-toggle:disabled { opacity: .45; cursor: not-allowed; }
.watch-effect-toggle > i { position: relative; width: 34px; height: 19px; flex: 0 0 34px; border-radius: 999px; background: var(--border-default); transition: background 120ms ease; }
.watch-effect-toggle > i::after { content: ''; position: absolute; top: 2px; left: 2px; width: 15px; height: 15px; border-radius: 50%; background: var(--bg-surface); transition: transform 120ms ease; }
.watch-effect-toggle > i.on { background: var(--accent); }
.watch-effect-toggle > i.on::after { transform: translateX(15px); }
.watch-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; padding-top: 13px; border-top: 1px solid var(--border-subtle); }
.watch-action-button, .watch-add-button { padding: 8px 12px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-page); color: var(--text-primary); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.watch-action-button:disabled { opacity: .45; cursor: not-allowed; }
.watch-action-button:hover:not(:disabled) { background: var(--bg-surface-hover); }
.watch-action-danger { color: var(--status-error); }
.watch-rail { padding: 0 2px 18px; }
.watch-rail-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
.watch-rail-heading h3 span { margin-left: 5px; color: var(--text-dim); font-size: 12px; font-weight: 450; }
.watch-add-button { border-color: transparent; background: var(--accent); color: white; }
.watch-add-button:hover { background: var(--accent-hover); }
.watch-stream-row { display: grid; grid-template-columns: minmax(110px, 142px) minmax(0, 1fr); align-items: center; gap: 10px; width: 100%; margin: 0 0 7px; padding: 8px; border: 1px solid transparent; border-radius: 12px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.watch-stream-row:hover { background: var(--bg-surface-hover); }
.watch-stream-row.selected { border-color: color-mix(in srgb, var(--accent) 45%, var(--border-default)); background: color-mix(in srgb, var(--accent) 10%, var(--bg-surface)); }
.watch-stream-row:focus-visible, .watch-add-button:focus-visible, .watch-action-button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.watch-thumbnail { position: relative; display: flex; align-items: center; justify-content: center; aspect-ratio: 16 / 9; overflow: hidden; border-radius: 9px; background: color-mix(in srgb, var(--bg-surface-alt) 45%, #171a20); }
.watch-thumbnail video { width: 100%; height: 100%; object-fit: cover; }
.watch-thumbnail-placeholder { color: var(--text-secondary); font-size: 10px; font-weight: 700; letter-spacing: .05em; }
.watch-thumbnail-meter { gap: 2px; width: 90%; height: 34px; }
.watch-thumbnail-meter span { flex-basis: 3px; }
.watch-stream-info { display: flex; flex-direction: column; min-width: 0; gap: 3px; }
.watch-stream-info strong { overflow: hidden; color: var(--text-primary); font-size: 12px; font-weight: 650; text-overflow: ellipsis; white-space: nowrap; }
.watch-stream-info small { overflow: hidden; color: var(--text-secondary); font-size: 10px; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }
.watch-stream-info .watch-track-file { color: var(--text-dim); }
.watch-stream-info .watch-source-state { display: inline-flex; align-items: center; gap: 5px; font-size: 10px; font-weight: 650; }
.watch-source-state i { width: 6px; height: 6px; flex-basis: 6px; }
.watch-empty { padding: 12px; color: var(--text-secondary); font-size: 12px; }
@media (max-width: 1000px) { .watch-view { grid-template-columns: minmax(0, 1fr) minmax(260px, 32%); gap: 14px; inset-inline: 14px; } }
@media (max-width: 720px) { .watch-view { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto; overflow-y: auto; inset: 12px 12px 104px; } .watch-main, .watch-rail { overflow: visible; } .watch-rail { padding-bottom: 20px; } .watch-stream-row { grid-template-columns: 138px minmax(0, 1fr); } }
</style>
