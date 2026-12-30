// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VideoWorkerBase } from './VideoWorkerBase';
import type { EditSegment } from './ClipEditingService';

export class ListRecordingsWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, (_runtime, catalog) => catalog.listRecordings(input.root, input.limit, input.includeLegacy, input.includeEvents)); }
}

export class ProbeWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, (_runtime, catalog) => catalog.probe(input.input)); }
}

export class TranscribeWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.transcripts.transcribe(input.input, input)); }
}

export class FramesWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.clips.frames(input.input, input)); }
}

export class ContactSheetWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.clips.contactSheet(input.input, input)); }
}

export class TrimWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.clips.trim(input.input, input)); }
}

export class CutWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.clips.cut(input.input, input.segments as EditSegment[], input.mode, input.output)); }
}

export class ConcatWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.clips.concat(input.inputs, input.segmentList, input.output, input.crossfade)); }
}

export class SyncAudioWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.audio.syncAudio(input.video, input.audio, input)); }
}

export class CleanAudioWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.audio.cleanAudio(input.input, input)); }
}

export class ReframeWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.visuals.reframe(input.input, input)); }
}

export class BackgroundWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, (runtime, _catalog, signal) => runtime.visuals.removeOrBlurBackground(input.input, input, signal)); }
}

export class CaptionsWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.visuals.captions(input.input, input)); }
}

export class OverlayWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.visuals.overlay(input.input, input.items, input.output)); }
}

export class ExportWorker extends VideoWorkerBase {
  protected async _validatedCall(input: any) { return this.runWithInput(input, runtime => runtime.visuals.export(input.input, input.preset, input.output)); }
}
