// SPDX-License-Identifier: GPL-2.0-or-later
import type { WebContents } from 'electron';

import { CaptureRedactionUnavailable, type CaptureRedaction } from './AgentScreenshotCapture';

export interface ScreenshotFieldRedactionLogger {
  warn(message: string, error: unknown): void;
}

/** Owns native CSS handles used to mask form fields during agent screenshots. */
export class ScreenshotFieldRedaction {
  /** Hide glyph fill, stroke, shadow and caret; stop transitions so an old visible value can't still be painting. */
  private static readonly maskDeclarations = 'color: transparent !important; -webkit-text-fill-color: transparent !important; ' +
    '-webkit-text-stroke: 0 !important; text-shadow: none !important; caret-color: transparent !important; ' +
    'transition: none !important; animation: none !important;';

  /** Adds ID-level specificity three times while still matching every element (`*`), so no field ID can opt out. */
  private static readonly specificityBoost = ':is(*, #sulla-field-redaction)'.repeat(3);

  /** Separate JS world so page scripts can't patch getComputedStyle to fake a mask. */
  private static readonly verificationWorldId = 1_000_017;

  /**
   * Count matching fields (document plus open shadow roots) that would still paint glyphs.
   * Specificity can't beat every page rule (cascade layers, inline !important), so the
   * computed style decides.
   */
  private static verificationScript(fields: string): string {
    return `(function(selector) {
      var unmasked = 0;
      var visit = function(root) {
        var matches = root.querySelectorAll(selector);
        for (var i = 0; i < matches.length; i++) {
          var style = getComputedStyle(matches[i]);
          var fill = style.webkitTextFillColor;
          // Only a fully transparent rgba() counts; any other colour syntax fails closed.
          var hiddenFill = fill === 'transparent' || /^rgba\\(\\s*[\\d.]+,\\s*[\\d.]+,\\s*[\\d.]+,\\s*0(\\.0+)?\\s*\\)$/.test(fill);
          if (!hiddenFill || style.webkitTextStrokeWidth !== '0px' || style.textShadow !== 'none') unmasked++;
        }
        var all = root.querySelectorAll('*');
        for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) visit(all[j].shadowRoot);
      };
      visit(document);
      return unmasked;
    })(${ JSON.stringify(fields) })`;
  }

  /** Keys whose removal hasn't been confirmed yet (rejected, or still pending past the cleanup bound). */
  private readonly pendingRemovals = new WeakMap<WebContents, string[]>();

  constructor(private readonly logger: ScreenshotFieldRedactionLogger) {}

  forWebContents(webContents: WebContents, isCredentialFilledDocument: () => boolean): CaptureRedaction {
    let insertedCssKey: string | undefined;
    let maskedFields: string | undefined;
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

        maskedFields = fields;
        let key: string;
        try {
          // Author origin on purpose: Electron 40's removeInsertedCSS() only
          // removes author sheets, so a user-origin mask would never come off.
          key = await webContents.insertCSS(css, { cssOrigin: 'author' });
        } catch {
          throw new CaptureRedactionUnavailable();
        }
        insertedCssKey = key;
        // apply() can finish after its capture deadline. If cleanup already
        // ran while insertCSS was pending, remove the late-installed handle.
        if (removalRequested) {
          insertedCssKey = undefined;
          await removeKey(key);
          return;
        }
      },
      verify: async() => {
        // Fail closed: never capture while any matching field still paints its value.
        if (insertedCssKey === undefined || maskedFields === undefined) throw new CaptureRedactionUnavailable();
        const unmasked = await webContents.executeJavaScriptInIsolatedWorld(ScreenshotFieldRedaction.verificationWorldId,
          [{ code: ScreenshotFieldRedaction.verificationScript(maskedFields) }]).catch(() => -1);
        if (unmasked !== 0) throw new CaptureRedactionUnavailable();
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
