// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RECORDING_PRIVACY_REFUSAL } from './capturePrivacy';
import { BaseTool, ToolResponse } from '../base';

export class RecorderStatusWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: unknown): Promise<ToolResponse> {
    return { successBoolean: false, responseString: RECORDING_PRIVACY_REFUSAL };
  }
}
