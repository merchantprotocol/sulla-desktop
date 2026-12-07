// SPDX-License-Identifier: GPL-2.0-or-later
import type { WebContents } from 'electron';

import type { CaptureRedaction } from './AgentScreenshotCapture';

export interface ScreenshotFieldRedactionLogger {
  warn(message: string, error: unknown): void;
}

/** Owns native CSS handles used to mask form fields during agent screenshots. */
export class ScreenshotFieldRedaction {
  /** Hide glyph fill, stroke, shadow and caret; stop transitions so an old visible value can't still be painting. */
  private static readonly maskDeclarations = 'color: transparent !important; -webkit-text-fill-color: transparent !important; ' +
    '-webkit-text-stroke: 0 !important; text-shadow: none !important; caret-color: transparent !important; ' +
    'transition: none !important; animation: none !important;';

  /** Three ID-level :not()s let this author-origin sheet outrank page author rules, including !important ones. */
  private static readonly specificityBoost = ':not(#sulla-field-redaction):not(#sulla-field-redaction):not(#sulla-field-redaction)';

  /** Keys whose removal hasn't been confirmed yet (rejected, or still pending past the cleanup bound). */
  private readonly pendingRemovals = new WeakMap<WebContents, string[]>();

  constructor(private readonly logger: ScreenshotFieldRedactionLogger) {}

  forWebContents(webContents: WebContents, isCredentialFilledDocument: () => boolean): CaptureRedaction {
    let insertedCssKey: string | undefined;
    let removalRequested = false;

    const removeKey = async(key: string): Promise<void> => {
      // Record first: if removal never settles, the capture's cleanup bound
      // gives up on this promise and the next capture must still retry it.
      this.rememberPendingRemoval(webContents, key);
      try {
        await webContents.removeInsertedCSS(key);
        this.forgetPendingRemoval(webContents, key);
      } catch (error) {
        this.logger.warn('Browser screenshot field redaction CSS could not be removed; it will be retried on the next capture.', error);
      }
    };

    return {
      apply: async() => {
        await this.retryPendingRemovals(webContents);
        const fields = isCredentialFilledDocument()
          ? 'input, textarea, select'
          : 'input[type="password"], input[data-sulla-password-field]';
        const css = `:is(${ fields })${ ScreenshotFieldRedaction.specificityBoost } { ${ ScreenshotFieldRedaction.maskDeclarations } }`;

        try {
          // Author origin on purpose: Electron 40's removeInsertedCSS() only
          // removes author sheets, so a user-origin mask would never come off.
          const key = await webContents.insertCSS(css, { cssOrigin: 'author' });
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

  private async retryPendingRemovals(webContents: WebContents): Promise<void> {
    for (const key of [...(this.pendingRemovals.get(webContents) ?? [])]) {
      try {
        await webContents.removeInsertedCSS(key);
        this.forgetPendingRemoval(webContents, key);
      } catch (error) {
        this.logger.warn('Browser screenshot field redaction CSS could not be removed; it will be retried on the next capture.', error);
      }
    }
  }

  private rememberPendingRemoval(webContents: WebContents, key: string): void {
    const pending = this.pendingRemovals.get(webContents) ?? [];
    if (!pending.includes(key)) pending.push(key);
    this.pendingRemovals.set(webContents, pending);
  }

  private forgetPendingRemoval(webContents: WebContents, key: string): void {
    const pending = this.pendingRemovals.get(webContents);
    if (!pending) return;
    const remaining = pending.filter(pendingKey => pendingKey !== key);
    if (remaining.length > 0) this.pendingRemovals.set(webContents, remaining);
    else this.pendingRemovals.delete(webContents);
  }
}
