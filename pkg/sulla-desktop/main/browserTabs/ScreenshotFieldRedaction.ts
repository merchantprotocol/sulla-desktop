// SPDX-License-Identifier: GPL-2.0-or-later
import type { WebContents } from 'electron';

import type { CaptureRedaction } from './AgentScreenshotCapture';

export interface ScreenshotFieldRedactionLogger {
  warn(message: string, error: unknown): void;
}

/** Owns native CSS handles used to mask form fields during agent screenshots. */
export class ScreenshotFieldRedaction {
  private readonly failedRemovals = new WeakMap<WebContents, string[]>();

  constructor(private readonly logger: ScreenshotFieldRedactionLogger) {}

  forWebContents(webContents: WebContents, isCredentialFilledDocument: () => boolean): CaptureRedaction {
    let insertedCssKey: string | undefined;
    let removalRequested = false;

    const removeKey = async(key: string): Promise<void> => {
      try {
        await webContents.removeInsertedCSS(key);
        this.forgetFailedRemoval(webContents, key);
      } catch (error) {
        this.rememberFailedRemoval(webContents, key);
        this.logger.warn('Browser screenshot field redaction CSS could not be removed; it will be retried on the next capture.', error);
      }
    };

    return {
      apply: async() => {
        await this.retryFailedRemovals(webContents);
        const selector = isCredentialFilledDocument()
          ? 'input, textarea, select'
          : 'input[type="password"], input[data-sulla-password-field]';
        const css = `${ selector } { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }`;

        try {
          const key = await webContents.insertCSS(css, { cssOrigin: 'user' });
          insertedCssKey = key;
          // apply() can finish after its capture deadline. If cleanup already
          // ran while insertCSS was pending, remove the late-installed handle.
          if (removalRequested) {
            insertedCssKey = undefined;
            await removeKey(key);
          }
        } catch {
          throw new Error('Browser screenshot field redaction is unavailable.');
        }
      },
      remove: async() => {
        removalRequested = true;
        if (insertedCssKey === undefined) return;
        const key = insertedCssKey;
        insertedCssKey = undefined;
        await removeKey(key);
      },
    };
  }

  private async retryFailedRemovals(webContents: WebContents): Promise<void> {
    for (const key of [...(this.failedRemovals.get(webContents) ?? [])]) {
      try {
        await webContents.removeInsertedCSS(key);
        this.forgetFailedRemoval(webContents, key);
      } catch (error) {
        this.logger.warn('Browser screenshot field redaction CSS could not be removed; it will be retried on the next capture.', error);
      }
    }
  }

  private rememberFailedRemoval(webContents: WebContents, key: string): void {
    const pending = this.failedRemovals.get(webContents) ?? [];
    if (!pending.includes(key)) pending.push(key);
    this.failedRemovals.set(webContents, pending);
  }

  private forgetFailedRemoval(webContents: WebContents, key: string): void {
    const pending = this.failedRemovals.get(webContents);
    if (!pending) return;
    const remaining = pending.filter(pendingKey => pendingKey !== key);
    if (remaining.length > 0) this.failedRemovals.set(webContents, remaining);
    else this.failedRemovals.delete(webContents);
  }
}
