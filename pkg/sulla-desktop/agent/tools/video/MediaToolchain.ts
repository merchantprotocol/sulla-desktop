// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path/posix';
import { MediaOutputService } from './MediaOutputService';
import { VideoContainerExecutionError } from './MediaCommandRunner';

export class MediaToolchain {
  readonly home = '/opt/sulla-media';

  constructor(private readonly files = new MediaOutputService()) {}

  binary(name: 'ffmpeg' | 'ffprobe' | 'whisper-cli' | 'sulla-segment'): string {
    return path.join(this.home, 'bin', name);
  }

  model(name: 'ggml-base.en.bin' | 'rnnoise/std.rnnn' | 'selfie_multiclass_256x256.tflite'): string {
    return path.join(this.home, 'models', name);
  }

  async requireBinary(name: 'ffmpeg' | 'ffprobe' | 'whisper-cli' | 'sulla-segment'): Promise<string> {
    const target = path.join(await this.mediaHome(), 'bin', name);
    try {
      await this.files.access(target);
      return target;
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      throw new Error(`Missing media runtime component ${ name } at ${ target }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`);
    }
  }

  async requireModel(name: 'ggml-base.en.bin' | 'rnnoise/std.rnnn' | 'selfie_multiclass_256x256.tflite'): Promise<string> {
    const target = path.join(await this.mediaHome(), 'models', name);
    try {
      await this.files.access(target);
      return target;
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      throw new Error(`Missing media runtime component model ${ name } at ${ target }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`);
    }
  }

  /** The bundled venv interpreter: sulla-segment needs its numpy/Pillow/LiteRT, which system python3 lacks. */
  async requirePython(): Promise<string> {
    const target = path.join(await this.mediaHome(), 'venv', 'bin', 'python3');
    try {
      await this.files.access(target);
      return target;
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      throw new Error(`Missing media runtime component python3 at ${ target }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`);
    }
  }

  private async mediaHome(): Promise<string> {
    return (await this.files.environment('SULLA_MEDIA_HOME'))?.trim() || this.home;
  }
}
