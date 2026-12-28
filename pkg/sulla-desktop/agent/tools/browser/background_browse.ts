// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { ChatToolReporting } from '../ChatToolReporting';
import { saveScreenshot } from './screenshot_store';

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { getChromeApi } from '@pkg/main/chromeApi';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { AgentScreenshotMaskingSetting } from '@pkg/agent/services/AgentScreenshotMaskingSetting';
import { BrowserTabIdleReaperRegistry, type BrowserTabIdleReaper } from '@pkg/agent/services/BrowserTabIdleReaper';

const DEFAULT_PAGE_TEXT_SCRIPT = `(function() {
  var values = [];
  var fields = document.querySelectorAll('input, textarea, select');
  for (var i = 0; i < fields.length; i++) {
    var field = fields[i];
    if (field.value) values.push(String(field.value));
  }
  values.sort(function(a, b) { return b.length - a.length; });
  var text = document.body ? (document.body.innerText || '') : '';
  for (var j = 0; j < values.length; j++) text = text.split(values[j]).join('[hidden]');
  var title = document.title || '';
  for (var k = 0; k < values.length; k++) title = title.split(values[k]).join('[hidden]');
  return title + '\\n\\n' + text.substring(0, 8000);
})()`;

const SCREENSHOT_FIELD_REDACTION_SCRIPT = `(function(redactAllFields) {
  if (!document.documentElement) return false;
  var selector = redactAllFields ? 'input, textarea, select' : 'input[type="password"], input[data-sulla-password-field]';
  var style = document.createElement('style');
  style.setAttribute('data-sulla-field-redaction', '1');
  style.textContent = selector + ' { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }';
  (document.head || document.documentElement).appendChild(style);
  return true;
})`;

/**
 * Background Browse Tool — open a hidden tab, navigate, read or capture content, close.
 *
 * Lets the AI agent do research without stealing the user's visible tab.
 * The hidden WebContentsView is fully functional (cookies, JS, network)
 * and stays parked outside the visible window between reads and captures.
 */
export class BackgroundBrowseWorker extends BaseTool {
  name = '';
  description = '';

  /** Hidden tabs are agent-opened and unseen: they close after 30 minutes unused. */
  protected idleReaper(): BrowserTabIdleReaper {
    return BrowserTabIdleReaperRegistry.get();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const action = ChatToolReporting.hiddenOperation(input.action);
    if (!action) return { successBoolean: false, responseString: 'Unknown hidden browser action.' };
    const report = this.bindChatToolActivity();
    await report(`browser:${ action }:Running`);
    const result = await this.browse(action, input);
    await report(`browser:${ action }:${ result.successBoolean ? 'Completed' : 'Failed' }`);
    return result;
  }

  private async browse(action: string, input: any): Promise<ToolResponse> {
    try {
      const caller = TabCaller.fromToolState(this.state);
      const chrome = getChromeApi();
      if (input.tabId) this.idleReaper().touch(String(input.tabId));
      switch (action) {
      case 'open': {
        if (!input.url) {
          return { successBoolean: false, responseString: '"url" is required for open action.' };
        }

        const tab = await chrome.tabs.create({ url: input.url, hidden: true, viewport: input.viewport }, caller);
        this.idleReaper().track(String(tab.id), true, 'hidden');

        // Wait for page to load
        const waitMs = input.waitMs || 3000;

        await new Promise(resolve => setTimeout(resolve, waitMs));

        // Read content
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          code:   DEFAULT_PAGE_TEXT_SCRIPT,
        }, caller);

        const content = results[0]?.result as string || '';

        return {
          successBoolean: true,
          responseString: `[Hidden tab ${ tab.id }] Loaded ${ input.url }\n\n${ content }`,
        };
      }

      case 'read': {
        if (!input.tabId) {
          return { successBoolean: false, responseString: '"tabId" is required for read action.' };
        }

        const tab = await chrome.tabs.get(input.tabId, caller);

        if (!tab) {
          return { successBoolean: false, responseString: `Tab ${ input.tabId } not found.` };
        }

        const requestedCode = typeof input.code === 'string' ? input.code.trim() : '';
        const bridge = tabRegistry.bridge(String(input.tabId), caller);
        const results = requestedCode
          ? bridge
            ? [{ result: await bridge.execInPageStrict(requestedCode) }]
            : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: requestedCode }, caller)
          : bridge
            ? [{ result: `${ await bridge.getPageTitle() }\n\n${ await bridge.getPageText() }` }]
            : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: DEFAULT_PAGE_TEXT_SCRIPT }, caller);

        const content = results[0]?.result as string || '';
        const safeUrl = bridge ? await bridge.getPageUrl() : '[URL omitted]';

        return {
          successBoolean: true,
          responseString: `[${ input.tabId }] ${ safeUrl }\n\n${ content }`,
        };
      }

      case 'navigate': {
        if (!input.tabId || !input.url) {
          return { successBoolean: false, responseString: '"tabId" and "url" are required for navigate action.' };
        }

        await chrome.tabs.update(input.tabId, { url: input.url }, caller);

        const waitMs = input.waitMs || 3000;

        await new Promise(resolve => setTimeout(resolve, waitMs));

        const bridge = tabRegistry.bridge(String(input.tabId), caller);
        const results = bridge
          ? [{ result: `${ await bridge.getPageTitle() }\n\n${ await bridge.getPageText() }` }]
          : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: DEFAULT_PAGE_TEXT_SCRIPT }, caller);

        const content = results[0]?.result as string || '';

        return {
          successBoolean: true,
          responseString: `[${ input.tabId }] Navigated to ${ input.url }\n\n${ content }`,
        };
      }

      case 'screenshot': {
        if (!input.tabId) {
          return { successBoolean: false, responseString: '"tabId" is required for screenshot action.' };
        }

        const bridge = tabRegistry.bridge(String(input.tabId), caller);
        let redactionApplied = false;
        if (await new AgentScreenshotMaskingSetting().isEnabled()) {
          const injected = await chrome.scripting.executeScript({
            target: { tabId: input.tabId },
            code: `(${ SCREENSHOT_FIELD_REDACTION_SCRIPT })(false)`,
          }, caller);
          if (injected[0]?.result !== true) throw new Error('Browser screenshot field redaction is unavailable.');
          redactionApplied = true;
        }
        let screenshot;
        try {
          screenshot = await chrome.captureHiddenTabScreenshot(input.tabId, {
            viewport: input.viewport, fullPage: input.fullPage, scale: input.scale,
          }, caller);
        } finally {
          if (redactionApplied) {
            await chrome.scripting.executeScript({
              target: { tabId: input.tabId },
              code: `document.querySelectorAll('[data-sulla-field-redaction]').forEach(el => el.remove())`,
            }, caller);
          }
        }

        if (!screenshot) {
          return {
            successBoolean: false,
            responseString: `[${ input.tabId }] Failed to capture screenshot. The hidden tab may not be ready.`,
          };
        }

        const safeTitle = bridge ? await bridge.getPageTitle().catch(() => '') : '';
        const safeUrl = bridge ? await bridge.getPageUrl().catch(() => '') : '';
        const ref = await saveScreenshot(screenshot);

        return {
          successBoolean: true,
          responseString: `[${ input.tabId }] Background screenshot captured: ${ safeTitle || safeUrl || 'Untitled' } — ${ ref.width }×${ ref.height }, ${ ref.bytes } bytes at ${ ref.path }. Capture: ${ JSON.stringify(screenshot.metadata) }. Use Read on that path to load the image into vision context.`,
          screenshot:     ref,
        } as any;
      }

      case 'close': {
        if (!input.tabId) {
          return { successBoolean: false, responseString: '"tabId" is required for close action.' };
        }

        await chrome.tabs.remove(input.tabId, caller);
        this.idleReaper().untrack(String(input.tabId));

        return { successBoolean: true, responseString: `Hidden tab ${ input.tabId } closed.` };
      }

      case 'list': {
        const tabs = await chrome.tabs.query({ hidden: true }, caller);

        if (tabs.length === 0) {
          return { successBoolean: true, responseString: 'No hidden tabs open.' };
        }

        const lines = tabs.map(t => `  ${ t.id } — ${ t.title } (${ t.url }) [${ t.status }]`);

        return {
          successBoolean: true,
          responseString: `${ tabs.length } hidden tab(s):\n${ lines.join('\n') }`,
        };
      }

      default:
        return { successBoolean: false, responseString: `Unknown action: ${ action }. Use open, read, navigate, screenshot, close, or list.` };
      }
    } catch (error) {
      return { successBoolean: false, responseString: `Background browse failed: ${ (error as Error).message }` };
    }
  }
}
