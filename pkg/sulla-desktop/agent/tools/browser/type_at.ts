// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { LIVE_VIEW_NOTE, saveScreenshot } from './screenshot_store';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { CREDENTIAL_SCREENSHOT_REFUSAL } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Type At Coordinates Tool - Clicks to focus then types text via CDP.
 *
 * First clicks at the given coordinates to focus the target element
 * (input, textarea, contenteditable, etc.), then types the text
 * character-by-character using trusted CDP keyboard events. After
 * typing, captures a screenshot so the model can verify.
 *
 * Useful for chat widgets, shadow DOM inputs, and other elements
 * that DOM-based set_field can't reach.
 */
export class TypeCoordinatesWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { x, y, text } = input;
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;
    const isTainted = () => result.bridge.isCredentialFillTainted();
    const refusal = (): ToolResponse => ({ successBoolean: false, responseString: CREDENTIAL_SCREENSHOT_REFUSAL });
    if (isTainted()) return refusal();

    try {
      // Click to focus the target element
      const clicked = await result.bridge.clickAtCoordinate(x, y);
      if (!clicked) {
        return {
          successBoolean: false,
          responseString: `[${ result.assetId }] Failed to click at (${ x }, ${ y }) to focus element.`,
        };
      }

      // Brief wait for focus
      await new Promise(r => setTimeout(r, 200));

      // Type the text character by character
      const typed = await result.bridge.typeText(text);
      if (!typed) {
        return {
          successBoolean: false,
          responseString: `[${ result.assetId }] Focused at (${ x }, ${ y }) but failed to type text.`,
        };
      }

      // Optional: press Enter if submit flag is set
      if (input.submit) {
        await result.bridge.pressKey('Enter');
        await new Promise(r => setTimeout(r, 500));
      }

      // Auto-capture screenshot to show the result
      const screenshot = await result.bridge.captureScreenshot({
        format:  'jpeg',
        quality: 80,
      }).catch(() => null);

      const title = await result.bridge.getPageTitle();
      const url = await result.bridge.getPageUrl();

      const responseObj: any = {
        successBoolean: true,
        responseString: `[${ result.assetId }] Typed "${ text.slice(0, 50) }${ text.length > 50 ? '...' : '' }" at (${ x }, ${ y }) on ${ title } (${ url })`,
      };

      if (screenshot) {
        if (isTainted()) return refusal();
        const ref = await saveScreenshot(screenshot, isTainted);
        if (isTainted()) return refusal();
        responseObj.screenshot = ref;
        responseObj.responseString += ` — screenshot at ${ ref.path } (${ ref.width }×${ ref.height }, ${ ref.bytes } bytes). Use Read on that path to inspect visually.`;
        if (ref.liveHumanView) responseObj.responseString += ` ${ LIVE_VIEW_NOTE }`;
      }

      return isTainted() ? refusal() : responseObj;
    } catch (err) {
      if (isTainted()) return refusal();
      return {
        successBoolean: false,
        responseString: `[${ result.assetId }] Type at (${ x }, ${ y }) failed: ${ String(err) }`,
      };
    }
  }
}
