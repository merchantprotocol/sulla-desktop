// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AudioToolService } from './AudioToolService';
import { CaptureSessionRepository } from './CaptureSessionRepository';
import { ClipEditingService } from './ClipEditingService';
import { ContainerMediaFileSystem } from './ContainerMediaFileSystem';
import { MediaCommandRunner } from './MediaCommandRunner';
import { MediaOutputService } from './MediaOutputService';
import { MediaProcessRunner } from './MediaProcessRunner';
import { MediaResultService } from './MediaResultService';
import { MediaToolchain } from './MediaToolchain';
import { MediaValidationService } from './MediaValidationService';
import { ProbeService } from './ProbeService';
import { TranscriptService } from './TranscriptService';
import { VisualToolService } from './VisualToolService';

export class VideoToolRuntime {
  readonly toolchain: MediaToolchain;
  readonly runner: MediaProcessRunner;
  readonly files: MediaOutputService;
  readonly probes: ProbeService;
  readonly validation: MediaValidationService;
  readonly results: MediaResultService;
  readonly sessions: CaptureSessionRepository;
  readonly transcripts: TranscriptService;
  readonly clips: ClipEditingService;
  readonly audio: AudioToolService;
  readonly visuals: VisualToolService;

  constructor(target?: 'vm') {
    const commands = new MediaCommandRunner(target);
    this.files = new MediaOutputService(new ContainerMediaFileSystem(commands));
    this.runner = new MediaProcessRunner(commands);
    this.toolchain = new MediaToolchain(this.files);
    this.probes = new ProbeService(this.toolchain, this.runner);
    this.validation = new MediaValidationService(this.files, this.probes);
    this.results = new MediaResultService(this.probes, this.files);
    this.sessions = new CaptureSessionRepository(this.probes, this.files);
    this.transcripts = new TranscriptService(this.toolchain, this.runner, this.files, this.validation);
    this.clips = new ClipEditingService(this.toolchain, this.runner, this.files, this.validation, this.results);
    this.audio = new AudioToolService(this.toolchain, this.runner, this.files, this.validation, this.probes, this.results, this.sessions);
    this.visuals = new VisualToolService(this.toolchain, this.runner, this.files, this.validation, this.probes, this.results, this.transcripts);
  }
}
