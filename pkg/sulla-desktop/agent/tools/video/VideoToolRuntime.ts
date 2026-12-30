// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AudioToolService } from './AudioToolService';
import { CaptureSessionRepository } from './CaptureSessionRepository';
import { ClipEditingService } from './ClipEditingService';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';
import { ProbeService } from './ProbeService';
import { TranscriptService } from './TranscriptService';
import { VisualToolService } from './VisualToolService';

export class VideoToolRuntime {
  readonly toolchain = new MediaToolchain();
  readonly runner = new MediaProcessRunner();
  readonly files = new MediaOutputService();
  readonly probes = new ProbeService(this.toolchain, this.runner);
  readonly validation = new MediaValidationService(this.files, this.probes);
  readonly results = new MediaResultService(this.probes);
  readonly sessions = new CaptureSessionRepository(this.probes, this.files);
  readonly transcripts = new TranscriptService(this.toolchain, this.runner, this.files, this.validation);
  readonly clips = new ClipEditingService(this.toolchain, this.runner, this.files, this.validation, this.results);
  readonly audio = new AudioToolService(this.toolchain, this.runner, this.files, this.validation, this.probes, this.results, this.sessions);
  readonly visuals = new VisualToolService(this.toolchain, this.runner, this.files, this.validation, this.probes, this.results, this.transcripts);
}
