// SPDX-License-Identifier: GPL-2.0-or-later

import type { QualityPreset } from '../composables/useMediaSources';

export interface CaptureWatchDeviceOption { id: string; label: string }

export interface CaptureWatchSourceInput {
  id: string;
  type: string;
  name: string;
  on: boolean;
  isVideo: boolean;
  errorReason?: string;
}

export interface CaptureWatchSource {
  id: string;
  type: string;
  name: string;
  on: boolean;
  isVideo: boolean;
  stream: MediaStream | null;
  level: number;
  state: 'recording' | 'paused' | 'on' | 'off';
  details: string;
  quality: string;
  screenSourceId: string;
  cameraDeviceId: string;
  audioDeviceLabel: string;
  trackFile?: string;
  effects?: { autoFrame: boolean; soften: number; backgroundBlur: number };
}

interface ValueRef<T> { value: T }

export interface CaptureWatchSourceProjectorDependencies {
  sources: readonly CaptureWatchSourceInput[];
  screenStreams: Record<string, MediaStream>;
  primaryScreenStream: ValueRef<MediaStream | null>;
  cameraStreams: Record<string, MediaStream>;
  primaryCameraStream: ValueRef<MediaStream | null>;
  screenQuality: ValueRef<QualityPreset>;
  cameraQuality: ValueRef<QualityPreset>;
  cameraQualities: Record<string, QualityPreset>;
  cameraDeviceIds: Record<string, string>;
  cameraEffectsRevision: ValueRef<number>;
  effectsMenuRevision: ValueRef<number>;
  activeScreenSourceId: ValueRef<string>;
  selectedScreenSourceIds: Record<string, string>;
  selectedScreenAreas: Record<string, boolean>;
  deviceIdMap: Record<string, string>;
  screenSourceOptions: ValueRef<CaptureWatchDeviceOption[]>;
  cameraDeviceOptions: ValueRef<CaptureWatchDeviceOption[]>;
  micQualityMode: ValueRef<string>;
  micQualityModes: readonly { id: string; label: string }[];
  pausedSources: Record<string, boolean>;
  recording: ValueRef<boolean>;
  micLevel: () => number;
  speakerLevel: () => number;
  systemAudioMode: ValueRef<'native' | 'blackhole' | 'none'>;
  trackFiles: ValueRef<Record<string, string>>;
  cameraEffects: (sourceId: string) => { autoFrame: boolean; soften: number; backgroundBlur: number };
}

/** Projects live Capture Studio state into the view-only Watch rail/player model. */
export class CaptureWatchSourceProjector {
  constructor(private readonly dependencies: CaptureWatchSourceProjectorDependencies) {}

  project(): CaptureWatchSource[] {
    void this.dependencies.effectsMenuRevision.value;
    void this.dependencies.cameraEffectsRevision.value;
    return this.dependencies.sources.map(source => this.projectSource(source));
  }

  private projectSource(source: CaptureWatchSourceInput): CaptureWatchSource {
    const stream = this.streamFor(source);
    const videoTrack = stream?.getVideoTracks()[0];
    const videoSettings = videoTrack?.getSettings() || {};
    const quality = this.qualityFor(source);
    const qualityLabel = quality === 'auto' ? 'Auto' : quality === '4k' ? '4K' : quality;
    const resolution = videoSettings.width && videoSettings.height ? `${videoSettings.width}×${videoSettings.height}` : '';
    const fps = videoSettings.frameRate ? `${Math.round(videoSettings.frameRate)} fps` : '';
    const screenSourceId = this.dependencies.selectedScreenSourceIds[source.id]
      || (source.id === 'screen' ? this.dependencies.activeScreenSourceId.value : this.dependencies.deviceIdMap[source.name])
      || '';
    const cameraDeviceId = this.dependencies.cameraDeviceIds[source.id] || this.dependencies.deviceIdMap[source.name] || '';
    const cameraDeviceName = this.dependencies.cameraDeviceOptions.value.find(option => option.id === cameraDeviceId)?.label || source.name;
    const screenDeviceName = `${this.dependencies.screenSourceOptions.value.find(option => option.id === screenSourceId)?.label || source.name}${this.dependencies.selectedScreenAreas[source.id] ? ' · Selected area' : ''}`;
    const audioDeviceLabel = source.type === 'mic' && source.name !== 'Microphone' ? source.name : '';
    const qualityMode = this.dependencies.micQualityModes.find(mode => mode.id === this.dependencies.micQualityMode.value)?.label || 'Studio Quality — Raw (ASMR)';
    const details = this.detailsFor(source, { screenDeviceName, cameraDeviceName, qualityLabel, resolution, fps, audioDeviceLabel, qualityMode });
    const state: CaptureWatchSource['state'] = !source.on
      ? 'off'
      : this.dependencies.pausedSources[source.id] ? 'paused' : this.dependencies.recording.value ? 'recording' : 'on';
    const trackFile = this.dependencies.trackFiles.value[source.id]
      || (source.type === 'system' ? this.dependencies.trackFiles.value.speaker : undefined);
    const effects = source.type === 'camera' ? { ...this.dependencies.cameraEffects(source.id) } : undefined;

    return {
      id: source.id,
      type: source.type,
      name: source.name,
      on: source.on,
      isVideo: source.isVideo,
      stream,
      level: this.levelFor(source),
      state,
      details,
      quality,
      screenSourceId,
      cameraDeviceId,
      audioDeviceLabel,
      trackFile,
      effects,
    };
  }

  private streamFor(source: CaptureWatchSourceInput): MediaStream | null {
    if (source.type === 'screen') return this.dependencies.screenStreams[source.id]
      || (source.id === 'screen' ? this.dependencies.primaryScreenStream.value : null)
      || null;
    if (source.type === 'camera') return this.dependencies.cameraStreams[source.id]
      || (source.id === 'cam' ? this.dependencies.primaryCameraStream.value : null)
      || null;
    return null;
  }

  private qualityFor(source: CaptureWatchSourceInput): string {
    if (source.type === 'screen') return this.dependencies.screenQuality.value;
    if (source.type === 'camera') return this.dependencies.cameraQualities[source.id] || this.dependencies.cameraQuality.value;
    return '';
  }

  private levelFor(source: CaptureWatchSourceInput): number {
    if (source.type === 'mic') return this.dependencies.pausedSources[source.id] ? 0 : this.dependencies.micLevel();
    if (source.type === 'system') return this.dependencies.pausedSources[source.id] ? 0 : this.dependencies.speakerLevel();
    return 0;
  }

  private detailsFor(source: CaptureWatchSourceInput, values: {
    screenDeviceName: string;
    cameraDeviceName: string;
    qualityLabel: string;
    resolution: string;
    fps: string;
    audioDeviceLabel: string;
    qualityMode: string;
  }): string {
    if (!source.on && source.errorReason) return source.errorReason;
    if (source.type === 'screen') return [values.screenDeviceName, values.qualityLabel, values.resolution, values.fps].filter(Boolean).join(' · ');
    if (source.type === 'camera') return [values.cameraDeviceName, values.qualityLabel, values.resolution, values.fps].filter(Boolean).join(' · ');
    if (source.type === 'mic') return [values.audioDeviceLabel || source.name, values.qualityMode].filter(Boolean).join(' · ');
    if (source.type === 'system') {
      const route = this.dependencies.systemAudioMode.value === 'native'
        ? 'Native system audio'
        : this.dependencies.systemAudioMode.value === 'blackhole' ? 'Audio driver fallback' : 'System audio stopped';
      return [route, 'System audio'].join(' · ');
    }
    return source.name;
  }
}
