// SPDX-License-Identifier: GPL-2.0-or-later

export interface CaptureWatchDefaultSource {
  id: string;
  type: string;
  on: boolean;
  errorReason?: string;
}

export interface CaptureWatchDefaultSourceStartupDependencies {
  sources: readonly CaptureWatchDefaultSource[];
  ensureSourceOn: (source: CaptureWatchDefaultSource, options: { useSystemDefault: true }) => Promise<void>;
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

  private async startDefaultSources(): Promise<void> {
    const defaultSources = ['cam', 'mic']
      .map(id => this.dependencies.sources.find(source => source.id === id))
      .filter((source): source is CaptureWatchDefaultSource => !!source);
    await Promise.all(defaultSources.map(source => this.startDefaultSource(source)));
  }

  private async startDefaultSource(source: CaptureWatchDefaultSource): Promise<void> {
    await this.dependencies.ensureSourceOn(source, { useSystemDefault: true });
  }
}
