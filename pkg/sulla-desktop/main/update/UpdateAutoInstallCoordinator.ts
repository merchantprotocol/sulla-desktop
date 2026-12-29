// SPDX-License-Identifier: GPL-2.0-or-later

const DEFAULT_RETRY_DELAY_MS = 3 * 60 * 1000;

export interface UpdateAutoInstallLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface UpdateAutoInstallCoordinatorOptions {
  isEnabled(): boolean;
  getBusyReason(): string | undefined | Promise<string | undefined>;
  install(): Promise<void>;
  logger: UpdateAutoInstallLogger;
  retryDelayMs?: number;
  setRetryTimer?(callback: () => void, delayMs: number): () => void;
}

/** Installs a verified update only when the app has reached a safe idle point. */
export class UpdateAutoInstallCoordinator {
  private readonly retryDelayMs: number;
  private readonly setRetryTimer: NonNullable<UpdateAutoInstallCoordinatorOptions['setRetryTimer']>;
  private cancelRetry?: () => void;
  private pendingVersion?: string;
  private checkingOrInstalling = false;

  constructor(private readonly options: UpdateAutoInstallCoordinatorOptions) {
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.setRetryTimer = options.setRetryTimer ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  }

  async onVerifiedUpdateDownloaded(version: string): Promise<void> {
    this.pendingVersion = version;
    if (!this.options.isEnabled()) return;

    this.clearRetry();
    await this.tryInstall();
  }

  async onSettingsChanged(): Promise<void> {
    if (!this.options.isEnabled()) {
      this.clearRetry();
      return;
    }
    if (this.pendingVersion) {
      this.clearRetry();
      await this.tryInstall();
    }
  }

  cancelPendingUpdate(): void {
    this.pendingVersion = undefined;
    this.clearRetry();
  }

  private async tryInstall(): Promise<void> {
    if (!this.pendingVersion || this.checkingOrInstalling) return;

    if (!this.options.isEnabled()) {
      this.clearRetry();
      return;
    }

    this.checkingOrInstalling = true;
    try {
      let busyReason: string | undefined;
      try {
        busyReason = await this.options.getBusyReason();
      } catch {
        // Missing activity evidence is not evidence that it is safe to quit.
        busyReason = 'could not confirm the app is idle';
      }

      if (!this.options.isEnabled()) {
        this.clearRetry();
        return;
      }
      if (busyReason) {
        this.options.logger.warn(`[update] auto-install deferred: ${ busyReason }`);
        this.scheduleRetry();
        return;
      }

      const version = this.pendingVersion;
      if (!version) return;

      this.pendingVersion = undefined;
      this.options.logger.info(`[update] auto-install starting ${ version }`);
      await this.options.install();
    } catch (error) {
      this.pendingVersion = undefined;
      this.options.logger.error('[update] automatic install request failed', error);
    } finally {
      this.checkingOrInstalling = false;
    }
  }

  private scheduleRetry(): void {
    if (this.cancelRetry) return;

    this.cancelRetry = this.setRetryTimer(() => {
      this.cancelRetry = undefined;
      void this.tryInstall();
    }, this.retryDelayMs);
  }

  private clearRetry(): void {
    this.cancelRetry?.();
    this.cancelRetry = undefined;
  }
}
