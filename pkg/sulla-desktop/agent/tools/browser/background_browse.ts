// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { ChatToolReporting } from '../ChatToolReporting';
import { saveScreenshot } from './screenshot_store';

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { CREDENTIAL_SCREENSHOT_REFUSAL, CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { getChromeApi } from '@pkg/main/chromeApi';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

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

const HAS_FILLED_PASSWORD_FIELD_SCRIPT = `(function() {
  var fields = document.querySelectorAll('input');
  for (var i = 0; i < fields.length; i++) {
    var field = fields[i];
    var type = String(field.type || field.getAttribute('type') || 'text').toLowerCase();
    if ((type === 'password' || field.hasAttribute('data-sulla-password-field')) && String(field.value || '').length > 0) return true;
  }
  return false;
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
    let targetGuard: CredentialFilledDocumentGuard | null = null;
    try {
      const caller = TabCaller.fromToolState(this.state, undefined, this.executionContext);
      if (input.tabId && ['read', 'navigate', 'screenshot', 'close'].includes(action) && tabRegistry.get(input.tabId)) {
        // background_browse is intended for hidden service tabs, but ChromeApi
        // can also resolve a visible TabRegistry id. Apply the same boundary
        // check before that API gets a chance to read, navigate, activate or close it.
        tabRegistry.assertCanAccess(input.tabId, caller);
      }

      const chrome = getChromeApi();
      if (input.tabId && ['read', 'navigate', 'screenshot'].includes(action)) {
        const wc = BrowserTabViewManager.getInstance().getWebContents(String(input.tabId));
        if (wc) targetGuard = CredentialFilledDocumentGuard.forWebContents(wc);
      }
      switch (action) {
      case 'open': {
        if (!input.url) {
          return { successBoolean: false, responseString: '"url" is required for open action.' };
        }

        const tab = await chrome.tabs.create({ url: input.url, hidden: true, denyPopups: true, viewport: input.viewport }, caller);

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
        const guard = targetGuard;
        const projection = guard?.getCredentialFilledProjection();
        if (projection) {
          if (requestedCode) return this.agentScriptRefusal(String(input.tabId), 'credential_filled');
          return { successBoolean: true, responseString: `[${ input.tabId }] ${ projection.url }\n\n${ projection.title }` };
        }
        if (requestedCode) {
          if (bridge) {
            const decision = await bridge.authorizeAgentJavaScript();
            if (decision !== 'allowed') return this.agentScriptRefusal(String(input.tabId), decision);
          } else {
            const probe = await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: HAS_FILLED_PASSWORD_FIELD_SCRIPT }, caller);
            const decision = guard
              ? guard.authorizeAgentJavaScript(probe[0]?.result === true ? true : probe[0]?.result === false ? false : null)
              : probe[0]?.result === false ? 'allowed' : probe[0]?.result === true ? 'password_field_filled' : 'inspection_failed';
            if (decision !== 'allowed') return this.agentScriptRefusal(String(input.tabId), decision);
          }
        }

        const results = requestedCode
          ? bridge
            ? [{ result: await bridge.execInPageStrict(requestedCode) }]
            : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: requestedCode }, caller)
          : bridge
            ? [{ result: `${ await bridge.getPageTitle() }\n\n${ await bridge.getPageText() }` }]
            : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: DEFAULT_PAGE_TEXT_SCRIPT }, caller);

        const content = results[0]?.result as string || '';
        const safeUrl = bridge ? await bridge.getPageUrl() : '[URL omitted]';
        const projected = guard?.getCredentialFilledProjection();
        if (projected) {
          if (requestedCode) return this.agentScriptRefusal(String(input.tabId), 'credential_filled');
          return { successBoolean: true, responseString: `[${ input.tabId }] ${ projected.url }\n\n${ projected.title }` };
        }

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
        const projection = targetGuard?.getCredentialFilledProjection();
        if (projection) return { successBoolean: true, responseString: `[${ input.tabId }] Navigated to ${ projection.url }\n\n${ projection.title }` };
        const results = bridge
          ? [{ result: `${ await bridge.getPageTitle() }\n\n${ await bridge.getPageText() }` }]
          : await chrome.scripting.executeScript({ target: { tabId: input.tabId }, code: DEFAULT_PAGE_TEXT_SCRIPT }, caller);

        const projected = targetGuard?.getCredentialFilledProjection();
        const content = projected?.title ?? (results[0]?.result as string || '');

        return {
          successBoolean: true,
          responseString: `[${ input.tabId }] Navigated to ${ projected?.url ?? input.url }\n\n${ content }`,
        };
      }

      case 'screenshot': {
        if (!input.tabId) {
          return { successBoolean: false, responseString: '"tabId" is required for screenshot action.' };
        }

        const bridge = tabRegistry.bridge(String(input.tabId), caller);
        const guard = targetGuard;
        const isTainted = () => guard?.isCredentialFillTainted() === true;
        const refusal = (): ToolResponse => ({ successBoolean: false, responseString: CREDENTIAL_SCREENSHOT_REFUSAL });
        if (isTainted()) return refusal();
        let redactionApplied = false;
        const injected = await chrome.scripting.executeScript({
          target: { tabId: input.tabId },
          code: `(${ SCREENSHOT_FIELD_REDACTION_SCRIPT })(false)`,
        }, caller);
        if (injected[0]?.result !== true) throw new Error('Browser screenshot field redaction is unavailable.');
        redactionApplied = true;
        let screenshot;
        try {
          if (isTainted()) return refusal();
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

        if (isTainted()) return refusal();
        if (!screenshot) {
          return {
            successBoolean: false,
            responseString: `[${ input.tabId }] Failed to capture screenshot. The hidden tab may not be ready.`,
          };
        }

        const safeTitle = bridge ? await bridge.getPageTitle().catch(() => '') : '';
        const safeUrl = bridge ? await bridge.getPageUrl().catch(() => '') : '';
        if (isTainted()) return refusal();
        const ref = await saveScreenshot(screenshot, isTainted);
        if (isTainted()) return refusal();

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
      if (targetGuard?.isCredentialFillTainted()) {
        return { successBoolean: false, responseString: action === 'screenshot' ? CREDENTIAL_SCREENSHOT_REFUSAL : 'Browser content is unavailable on a vault-filled tab.' };
      }
      return { successBoolean: false, responseString: `Background browse failed: ${ (error as Error).message }` };
    }
  }

  private agentScriptRefusal(tabId: string, decision: 'credential_filled' | 'password_field_filled' | 'inspection_failed' | 'allowed'): ToolResponse {
    const message = decision === 'credential_filled'
      ? 'Arbitrary JavaScript is blocked for a tab filled by the vault. Open a new tab before running page code.'
      : decision === 'password_field_filled'
        ? 'Arbitrary JavaScript is blocked while a password field has a value. Clear the field or reload the page first.'
        : 'Arbitrary JavaScript is blocked because the password-field safety check could not complete.';
    return { successBoolean: false, responseString: `[${ tabId }] ${ message }` };
  }
}
