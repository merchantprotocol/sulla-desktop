// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';
import { access } from 'node:fs/promises';

export class MediaToolchain {
  readonly home: string;

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    this.home = environment.SULLA_MEDIA_HOME?.trim() || '/opt/sulla-media';
  }

  binary(name: 'ffmpeg' | 'ffprobe' | 'whisper-cli' | 'sulla-segment'): string {
    return path.join(this.home, 'bin', name);
  }

  model(name: 'ggml-base.en.bin' | 'rnnoise/std.rnnn' | 'selfie_multiclass_256x256.tflite'): string {
    return path.join(this.home, 'models', name);
  }

  async requireBinary(name: 'ffmpeg' | 'ffprobe' | 'whisper-cli' | 'sulla-segment'): Promise<string> {
    const target = this.binary(name);
    try {
      await access(target);
      return target;
    } catch {
      throw new Error(`Missing media runtime component ${ name } at ${ target }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`);
    }
  }

  async requireModel(name: 'ggml-base.en.bin' | 'rnnoise/std.rnnn' | 'selfie_multiclass_256x256.tflite'): Promise<string> {
    const target = this.model(name);
    try {
      await access(target);
      return target;
    } catch {
      throw new Error(`Missing media runtime component model ${ name } at ${ target }; agent image too old; rebuild ghcr.io/praxeic/sulla-agent`);
    }
  }
}
