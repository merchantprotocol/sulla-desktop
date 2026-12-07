// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { getActiveAgentWindow } from '@pkg/window/agentWindows';

/**
 * UI Open Tab — bridge between the agent and the renderer's `agent-command`
 * IPC handler. Lets the agent request a built-in app view (use-cases,
 * vault, integrations, routines, history, secretary, chat, etc.) from chat.
 *
 * The renderer's `onAgentCommand` handler in pages/AgentRouter.vue accepts
 * `{ command: 'open-tab', mode }` and `{ command: 'open-url', url }` shapes;
 * this tool dispatches a suggestion to an existing Sulla agent window only.
 *
 * For extension web UIs (Twenty CRM, etc.), prefer `browser/tab` with the
 * extension's URL — those aren't built-in modes.
 */

// The renderer still keys that view as `marketplace`; all three public names
// remain accepted for backwards compatibility.
const MODE_ALIASES: Record<string, string> = { 'use-cases': 'marketplace', packages: 'marketplace' };

const VALID_MODES = new Set([
  'chat',
  'use-cases',
  'packages',
  'marketplace',
  'integrations',
  'vault',
  'preferences',
  'docker',
  'settings',
  'models',
  'audio',
  'routines',
  'history',
  'secretary',
  'conversations',
  'document',
  'browser',
  'welcome',
  'agents',
  'files',
  'decide',
]);

export class UiOpenTabWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    const mode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : '';

    const section = typeof input.section === 'string' ? input.section.trim() : '';

    // If only a URL is given, route as open-url (raw browser tab on that URL).
    if (url && !mode) {
      return this.showSuggestion({ command: 'open-url', url, suggestion: true }, `browser tab for ${ url }`);
    }

    if (!mode) {
      return {
        successBoolean: false,
        responseString: `Missing required field: mode. Valid modes: ${ Array.from(VALID_MODES).join(', ') }, preferences, settings, models, audio, docker. (Or pass a "url" to open a raw browser tab.)`,
      };
    }

    if (!VALID_MODES.has(mode)) {
      return {
        successBoolean: false,
        responseString: `Unknown tab mode "${ mode }". Valid modes: ${ Array.from(VALID_MODES).join(', ') }, preferences, settings, models, audio, docker.`,
      };
    }

    // Preferences/Docker aliases are staged just like every other mode; no
    // helper here creates a native window or changes the selected route.
    const requested = mode === 'settings' ? { mode: 'preferences', section }
      : mode === 'models' ? { mode: 'preferences', section: 'models' }
      : mode === 'audio' ? { mode: 'preferences', section: 'voice' }
      : { mode: MODE_ALIASES[mode] ?? mode, ...(section ? { section } : {}) };

    return this.showSuggestion({ command: 'open-tab', ...requested, suggestion: true }, mode);
  }

  private showSuggestion(payload: Record<string, unknown>, label: string): ToolResponse {
    if (!sendToAgentWindow(payload)) {
      return {
        successBoolean: false,
        responseString: `No existing Sulla Desktop window is available, so the suggestion for ${ label } was not shown. No window was created or focused.`,
      };
    }

    return {
      successBoolean: true,
      responseString: `Shown as a suggestion in the tab strip: ${ label }. Click the tab to open it; no window was focused or view switched.`,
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
