// SPDX-License-Identifier: GPL-2.0-or-later

export interface CaptureControlledSource {
  id: string;
  type: string;
  on: boolean;
  errorReason?: string;
}

export interface CaptureSourceIntentOptions {
  useSystemDefault?: boolean;
}

export interface CaptureSourceControllerDependencies {
  startSource: (sourceId: string, action: () => Promise<void>) => Promise<void>;
  isClosing: () => boolean;
  assertCameraMutable: (sourceId: string) => void;
  acquireSource: (source: CaptureControlledSource, options: CaptureSourceIntentOptions) => Promise<void>;
  releaseSource: (source: CaptureControlledSource) => Promise<void>;
  setStatusMessage: (message: string) => void;
  afterSourceChange: () => void;
  reportFailure: (source: CaptureControlledSource, error: unknown) => void;
}

/** Applies source intents through the serialized Studio lifecycle. */
export class CaptureSourceController {
  constructor(private readonly dependencies: CaptureSourceControllerDependencies) {}

  toggleSource(source: CaptureControlledSource, options: CaptureSourceIntentOptions = {}): Promise<void> {
    return this.dependencies.startSource(source.id, async() => {
      if (this.dependencies.isClosing()) return;
      await this.applyIntent(source, !source.on, options);
    });
  }

  ensureSourceOn(source: CaptureControlledSource, options: CaptureSourceIntentOptions = {}): Promise<void> {
    return this.dependencies.startSource(source.id, async() => {
      if (this.dependencies.isClosing() || source.on) return;
      await this.applyIntent(source, true, options);
    });
  }

  private async applyIntent(source: CaptureControlledSource, enabled: boolean, options: CaptureSourceIntentOptions): Promise<void> {
    if (source.type === 'camera') {
      try { this.dependencies.assertCameraMutable(source.id); }
      catch (error) {
        source.errorReason = this.reasonForFailure(source.type, error);
        this.dependencies.setStatusMessage(this.errorMessage(error));
        return;
      }
    }

    console.log('[CaptureStudio] toggleSrc:', source.id, source.type, 'currently on:', source.on, '→', enabled);
    source.on = enabled;

    if (enabled) {
      source.errorReason = '';
      try {
        await this.dependencies.acquireSource(source, options);
      } catch (error) {
        this.dependencies.reportFailure(source, error);
        source.on = false;
        source.errorReason = this.reasonForFailure(source.type, error);
      }
    } else {
      source.errorReason = '';
      await this.dependencies.releaseSource(source);
    }

    if (this.dependencies.isClosing()) {
      source.on = false;
      return;
    }

    this.dependencies.afterSourceChange();
  }

  private reasonForFailure(type: string, error: unknown): string {
    const device = type === 'camera' ? 'Camera' : type === 'mic' ? 'Microphone' : 'Source';
    const errorName = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
    if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(errorName)) return `${device} permission denied`;
    if (['NotFoundError', 'DevicesNotFoundError'].includes(errorName)) return `No ${device.toLowerCase()} found`;
    if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(errorName)) return `${device} is in use or unavailable`;

    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const conciseMessage = message.trim().replace(/\s+/g, ' ').slice(0, 80);
    return conciseMessage ? `${device} could not start: ${conciseMessage}` : `${device} could not start`;
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return typeof error === 'string' ? error : String(error);
  }
}
