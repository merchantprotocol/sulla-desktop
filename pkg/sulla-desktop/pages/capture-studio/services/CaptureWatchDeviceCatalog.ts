// SPDX-License-Identifier: GPL-2.0-or-later

import type { ScreenSource } from '../composables/useMediaSources';
import type { CaptureWatchDeviceOption } from './CaptureWatchSourceProjector';

interface ValueRef<T> { value: T }
interface CaptureDevice { deviceId: string; label: string }

export interface CaptureWatchDeviceCatalogDependencies {
  listScreenSources: () => Promise<ScreenSource[]>;
  listVideoDevices: () => Promise<CaptureDevice[]>;
  listAudioDevices: () => Promise<{ inputs: CaptureDevice[] }>;
  setupSources: ValueRef<ScreenSource[]>;
  screenOptions: ValueRef<CaptureWatchDeviceOption[]>;
  cameraOptions: ValueRef<CaptureWatchDeviceOption[]>;
  audioOptions: ValueRef<CaptureWatchDeviceOption[]>;
  deviceIdMap: Record<string, string>;
}

/** Owns the live option lists used by Watch's source-setting controls. */
export class CaptureWatchDeviceCatalog {
  constructor(private readonly dependencies: CaptureWatchDeviceCatalogDependencies) {}

  async refreshScreenSources(): Promise<void> {
    try {
      const available = await this.dependencies.listScreenSources();
      this.dependencies.setupSources.value = available;
      this.dependencies.screenOptions.value = available.map(source => ({ id: source.id, label: source.name }));
    } catch (error: unknown) {
      console.error('[CaptureStudio] Failed to list Watch screen sources:', this.errorMessage(error));
    }
  }

  async refreshCameraDevices(): Promise<void> {
    try {
      const cameras = await this.dependencies.listVideoDevices();
      this.dependencies.cameraOptions.value = cameras.map(camera => ({ id: camera.deviceId, label: camera.label }));
    } catch (error: unknown) {
      console.error('[CaptureStudio] Failed to list Watch camera devices:', this.errorMessage(error));
    }
  }

  async refreshAudioDevices(): Promise<void> {
    try {
      const { inputs } = await this.dependencies.listAudioDevices();
      this.dependencies.audioOptions.value = inputs.map(device => ({ id: device.deviceId, label: device.label }));
      for (const device of inputs) this.dependencies.deviceIdMap[device.label] = device.deviceId;
    } catch (error: unknown) {
      console.error('[CaptureStudio] Failed to list Watch microphone devices:', this.errorMessage(error));
    }
  }

  private errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
}
