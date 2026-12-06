// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { resolveBridge, isBridgeResolved } from './resolve_bridge';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

/**
 * Get Form Values Tool - Returns all visible form field values from a website asset.
 */
export class GetFormValuesWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const result = await resolveBridge(input.assetId, TabCaller.fromToolState(this.state, undefined, this.executionContext));
    if (!isBridgeResolved(result)) return result;
    const refusal = (): ToolResponse => ({
      successBoolean: false,
      responseString: `[${ result.assetId }] Form values are unavailable on a vault-filled page.`,
    });
    if (result.bridge.isCredentialFillTainted()) return refusal();

    try {
      const values = await result.bridge.getFormValues();
      if (result.bridge.isCredentialFillTainted()) return refusal();
      const entries = Object.entries(values);
      if (entries.length === 0) {
        return {
          successBoolean: true,
          responseString: `[${ result.assetId }] No visible form fields found on the page.`,
        };
      }

      const lines = entries.map(([key, val]) => `- **@field-${ key }** = "${ val }"`);
      return {
        successBoolean: true,
        responseString: `[asset: ${ result.assetId }]\n## Form Field Values (${ entries.length } fields)\n${ lines.join('\n') }`,
      };
    } catch (error) {
      if (result.bridge.isCredentialFillTainted()) return refusal();
      return {
        successBoolean: false,
        responseString: `Error getting form values: ${ (error as Error).message }`,
      };
    }
  }
}
