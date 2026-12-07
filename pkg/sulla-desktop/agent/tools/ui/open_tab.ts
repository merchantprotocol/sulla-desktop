// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { BaseTool, ToolResponse } from '../base';

import { getActiveAgentWindow } from '@pkg/window/agentWindows';

/**
 * UI Open Tab — bridge between the agent and the renderer's `agent-command`
 * IPC handler. Lets the agent open a built-in app view in the background (use-cases,
 * vault, integrations, routines, history, secretary, chat, etc.) from chat.
 *
 * The renderer's `onAgentCommand` handler in pages/AgentRouter.vue accepts
 * `{ command: 'open-tab', mode, background: true }` and
 * `{ command: 'open-url', url, active: false }` — this tool only dispatches
 * them to an existing Sulla agent window and never focuses it.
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
  'preferences',
  'docker',
  'settings',
  'models',
  'audio',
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
      const agentWindow = getActiveAgentWindow();
      if (!agentWindow) {
        return {
          successBoolean: false,
          responseString: 'Main agent window not available — Sulla Desktop UI may not be ready yet.',
        };
      }

      const assetId = randomUUID();
      try {
        // Provenance is created in main before the renderer sees the request.
        // Its later browser-tab-view:create IPC only attaches this existing record.
        tabRegistry.open({ assetId, url, origin: 'agent', ownerWindow: agentWindow, active: false });
      } catch (cause) {
        const details = cause instanceof Error && cause.message.trim() ? `: ${ cause.message }` : '';
        return { successBoolean: false, responseString: `Could not open the agent browser tab${ details }` };
      }

      const sent = sendToAgentWindow({ command: 'open-url', url, active: false, agentRequest: true, assetId }, agentWindow);
      if (!sent) {
        tabRegistry.close(assetId);
        return {
          successBoolean: false,
          responseString: 'Main agent window not available — Sulla Desktop UI may not be ready yet.',
        };
      }
      return {
        successBoolean: true,
        responseString: `Opened in the background; the human can switch to it.\n${ url }`,
      };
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

    const normalized = mode === 'settings' ? 'preferences' : mode === 'models' || mode === 'audio' ? 'preferences' : (MODE_ALIASES[mode] ?? mode);
    const requestedSection = mode === 'models' ? 'models' : mode === 'audio' ? 'voice' : section;
    const sent = sendToAgentWindow({ command: 'open-tab', mode: normalized, ...(requestedSection ? { section: requestedSection } : {}), background: true, agentRequest: true });
    if (!sent) {
      return {
        successBoolean: false,
        responseString: 'Main agent window not available — Sulla Desktop UI may not be ready yet.',
      };
    }

    return {
      successBoolean: true,
      responseString: `Opened in the background; the human can switch to it. ("${ mode }")`,
    };
  }
}

function sendToAgentWindow(payload: Record<string, unknown>, targetWindow = getActiveAgentWindow()): boolean {
  const agentWindow = targetWindow;
  if (!agentWindow) return false;

  const dispatch = () => agentWindow.webContents.send('agent-command', payload);

  if (agentWindow.webContents.isLoading()) {
    agentWindow.webContents.once('did-finish-load', dispatch);
  } else {
    dispatch();
  }

  return true;
}
