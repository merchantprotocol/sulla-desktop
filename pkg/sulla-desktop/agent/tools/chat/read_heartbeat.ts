// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chatHeartbeatProvider } from '../../app/Providers/ChatHeartbeatServiceProvider';
import type { ToolResponse } from '../base';
import { ChatHeartbeatTool } from './ChatHeartbeatTool';

export class ReadChatHeartbeatWorker extends ChatHeartbeatTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: Record<string, unknown>): Promise<ToolResponse> {
    try {
      const { threadId } = this.resolveCaller();
      const status = await chatHeartbeatProvider.scheduler().read(threadId);
      return { successBoolean: true, responseString: this.report(status) };
    } catch (error) {
      return { successBoolean: false, responseString: error instanceof Error ? error.message : 'Heartbeat status could not be read.' };
    }
  }
}
