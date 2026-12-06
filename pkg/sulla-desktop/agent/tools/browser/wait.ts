// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Wait For Element Tool - Waits for a CSS selector to become visible on a website asset.
 */
export class WaitForElementWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const { selector, timeout = 5000 } = input;
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;
    try {
      const found = await result.bridge.waitForSelector(selector, timeout);
      if (found) {
        return {
          successBoolean: true,
          responseString: `[${ result.assetId }] Element matching "${ selector }" is now visible.`,
        };
      }

      return {
        successBoolean: false,
        responseString: `[${ result.assetId }] Timed out after ${ timeout }ms waiting for "${ selector }" to become visible.`,
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error waiting for element: ${ (error as Error).message }`,
      };
    }
  }
}
