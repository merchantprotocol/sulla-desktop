// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { getSecretaryModeState } from '@pkg/main/secretaryModeState';
import { getActiveAgentWindow } from '@pkg/window/agentWindows';

/** Agent requests offer a background Secretary tab; listening still needs a human click on START. */
export class SecretaryStartWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    const current = getSecretaryModeState();

    if (current.listening) {
      return {
        successBoolean: true,
        responseString: 'Secretary Mode is already listening.',
      };
    }

    const sent = sendToAgentWindow({ command: 'open-tab', mode: 'secretary', background: true, agentRequest: true });

    if (!sent) {
      return {
        successBoolean: false,
        responseString: 'Main agent window not available — Sulla Desktop UI may not be ready yet.',
      };
    }

    return {
      successBoolean: true,
      responseString: 'Opened in the background; the human can switch to it and press START to begin listening.',
    };
  }
}

function sendToAgentWindow(payload: Record<string, unknown>): boolean {
  const agentWindow = getActiveAgentWindow();

  if (!agentWindow) return false;

  const dispatch = () => agentWindow.webContents.send('agent-command', payload);

  if (agentWindow.webContents.isLoading()) {
    agentWindow.webContents.once('did-finish-load', dispatch);
  } else {
    dispatch();
  }
  return true;
}
