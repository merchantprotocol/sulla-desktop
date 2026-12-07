// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { getSecretaryModeState } from '@pkg/main/secretaryModeState';
import { getActiveAgentWindow } from '@pkg/window/agentWindows';

/*
  sulla secretary/start — offer a Secretary Mode tab to the human. Agents
  must not move the human's view or start listening without an explicit
  human action.

  Flow: dispatch `agent-command` with `{ command: 'open-tab', mode:
  'secretary', suggestion: true }` to an existing agent window. The human
  selects the suggested tab and explicitly presses START to listen.

  Idempotent: if a session is already listening, reports that and does
  nothing. Does NOT create a second listening tab.
*/
export class SecretaryStartWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(_input: any): Promise<ToolResponse> {
    // Only the human's own top-level chat may offer the Secretary suggestion.
    if (!TabCaller.fromToolState(this.state, undefined, this.executionContext).canTakeForeground) {
      return {
        successBoolean: false,
        responseString: 'secretary/start is unavailable to delegated jobs and other callers outside top-level Desktop chat.',
      };
    }

    const current = getSecretaryModeState();

    if (current.listening) {
      return {
        successBoolean: true,
        responseString: 'Secretary Mode is already listening.',
      };
    }

    const sent = sendToAgentWindow({ command: 'open-tab', mode: 'secretary', suggestion: true });

    if (!sent) {
      return {
        successBoolean: false,
        responseString: 'Main agent window not available — Sulla Desktop UI may not be ready yet.',
      };
    }

    return {
      successBoolean: true,
      responseString: 'Secretary Mode is shown as a suggestion. Select it, then press START to begin listening.',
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
