// SPDX-License-Identifier: GPL-2.0-or-later

export interface CaptureWatchDefaultSource {
  id: string;
  type: string;
  on: boolean;
  errorReason?: string;
}

export interface CaptureWatchDefaultSourceStartupDependencies {
  sources: readonly CaptureWatchDefaultSource[];
  startSource: (source: CaptureWatchDefaultSource, options: { useSystemDefault: true }) => Promise<void>;
}

/** Starts Capture Watch's built-in camera and microphone once per Studio session. */
export class CaptureWatchDefaultSourceStartup {
  private startPromise?: Promise<void>;

  constructor(private readonly dependencies: CaptureWatchDefaultSourceStartupDependencies) {}

  startDefaults(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startDefaultSources();
    return this.startPromise;
  }

  reasonForFailure(type: string, error: unknown): string {
    const device = type === 'camera' ? 'Camera' : type === 'mic' ? 'Microphone' : 'Source';
    const errorName = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
    if (['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(errorName)) return `${device} permission denied`;
    if (['NotFoundError', 'DevicesNotFoundError'].includes(errorName)) return `No ${device.toLowerCase()} found`;
    if (['NotReadableError', 'TrackStartError', 'AbortError'].includes(errorName)) return `${device} is in use or unavailable`;

    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const conciseMessage = message.trim().replace(/\s+/g, ' ').slice(0, 80);
    return conciseMessage ? `${device} could not start: ${conciseMessage}` : `${device} could not start`;
  }

  private async startDefaultSources(): Promise<void> {
    const defaultSources = ['cam', 'mic']
      .map(id => this.dependencies.sources.find(source => source.id === id))
      .filter((source): source is CaptureWatchDefaultSource => !!source);
    await Promise.all(defaultSources.map(source => this.startDefaultSource(source)));
  }

  private async startDefaultSource(source: CaptureWatchDefaultSource): Promise<void> {
    if (source.on) return;
    source.errorReason = '';
    try {
      await this.dependencies.startSource(source, { useSystemDefault: true });
    } catch (error) {
      source.on = false;
      source.errorReason = this.reasonForFailure(source.type, error);
    }
  }
}
