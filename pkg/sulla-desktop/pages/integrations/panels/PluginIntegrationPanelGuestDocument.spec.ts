// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { PluginIntegrationPanelGuestDocument, PluginIntegrationPanelGuestTransport } from './PluginIntegrationPanelGuestDocument';

/** Runs the real guest shell; the transport talks to it the way it talks to a webview. */
function openGuest(panelHtml: string) {
  const url = new PluginIntegrationPanelGuestDocument().toDataUrl(panelHtml);
  const dom = new JSDOM(decodeURIComponent(url.slice(url.indexOf(',') + 1, url.lastIndexOf('#'))), { runScripts: 'dangerously' });
  const frame = dom.window.document.querySelector('iframe')!;
  const panel = frame.contentWindow as any;
  const received = vi.fn();
  panel.postMessage = received;
  const transport = new PluginIntegrationPanelGuestTransport(() => ({
    executeJavaScript: async(code: string) => dom.window.eval(code),
  }) as any);
  const say = (data: unknown, source: unknown = panel) => {
    const event = new dom.window.MessageEvent('message', { data });
    Object.defineProperty(event, 'source', { value: source });
    dom.window.dispatchEvent(event);
  };
  const load = () => frame.dispatchEvent(new dom.window.Event('load'));
  return { dom, frame, received, transport, say, load };
}

describe('PluginIntegrationPanelGuestDocument', () => {
  // Story: a person can use a plugin's integration panel, contained, exactly as the plugin wrote it
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: the panel HTML or its CSP being altered or cut off, or the inner frame gaining popup, navigation or origin rights
  it('loads the wrapped panel document unchanged into a scripts-only frame', () => {
    const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><!-- note -->
<script>const s = "</script>";</script><script>run(\'\u2028 # % é\')</script></body></html>`;
    const { dom, frame } = openGuest(html);
    expect(frame.srcdoc).toBe(html);
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    dom.window.close();
  });

  // Story: a plugin's integration panel receives what Sulla sends it, even before it has finished loading
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: the theme message being lost because it arrived before the panel loaded
  it('forwards host messages to the panel frame, holding early ones until it loads', async() => {
    const { dom, received, transport, load } = openGuest('<p>panel</p>');
    transport.postMessage({ type: 'sulla-integration-panel:init', isDark: true }, '*');
    await Promise.resolve();
    expect(received).not.toHaveBeenCalled();
    load();
    transport.postMessage({ type: 'sulla-integration-panel:settings', values: { a: 1 } }, '*');
    await Promise.resolve();
    expect(received.mock.calls.map(call => call[0])).toEqual([
      { type: 'sulla-integration-panel:init', isDark: true },
      { type: 'sulla-integration-panel:settings', values: { a: 1 } },
    ]);
    dom.window.close();
  });

  // Story: only a plugin's own panel can ask Sulla for anything, and only to resize or use its own settings
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: another window or an unapproved message type reaching the host, or a flooding panel growing the queue without limit
  it('queues only the three approved messages from its own frame, up to a bound', async() => {
    const { dom, transport, say, load } = openGuest('<p>panel</p>');
    load();
    const approved = [
      { type: 'sulla-integration-panel:resize', height: 500 },
      { type: 'sulla-integration-panel:get-settings' },
      { type: 'sulla-integration-panel:set-settings', values: { a: 1 } },
    ];
    for (const source of [dom.window, null, {}]) say(approved[2], source);
    for (const data of [null, 'resize', { type: 42 }, { type: 'sulla-integration-panel:vault-read' }]) say(data);
    approved.forEach(data => say(data));
    // Spread: the queue is an array from the guest window.
    expect([...await transport.drain()]).toEqual(approved);
    expect(await transport.drain()).toHaveLength(0);

    for (let index = 0; index < 250; index++) say({ type: 'sulla-integration-panel:resize', height: index });
    let queued = 0;
    for (let batch = await transport.drain(); batch.length; batch = await transport.drain()) {
      expect(batch.length).toBeLessThanOrEqual(10);
      queued += batch.length;
    }
    expect(queued).toBe(100);
    dom.window.close();
  });

  // Story: a plugin panel cannot smuggle extra, huge or unserializable data to Sulla
  // Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
  // Catches: extra fields reaching the host, or an oversize or cyclic message being queued
  it('rebuilds approved messages and drops oversize or cyclic ones', async() => {
    const { dom, transport, say, load } = openGuest('<p>panel</p>');
    load();
    say({ type: 'sulla-integration-panel:resize', height: 500, extra: 'x' });
    say({ type: 'sulla-integration-panel:get-settings', values: { a: 1 } });
    say({ type: 'sulla-integration-panel:set-settings', values: { a: 1 }, integrationId: 'other' });
    say({ type: 'sulla-integration-panel:set-settings', values: { a: 'x'.repeat(70_000) } });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    say({ type: 'sulla-integration-panel:set-settings', values: cyclic });

    // Read the guest queue directly so the host's own filter cannot hide a shell that let something in.
    const queued = (dom.window as any)[PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL].drain();
    expect([...queued]).toEqual([
      { type: 'sulla-integration-panel:resize', height: 500 },
      { type: 'sulla-integration-panel:get-settings' },
      { type: 'sulla-integration-panel:set-settings', values: { a: 1 } },
    ]);
    expect(await transport.drain()).toHaveLength(0);
    dom.window.close();
  });

  // Story: a misbehaving plugin guest cannot flood Sulla or push huge messages into it
  // Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
  // Catches: the host trusting the guest's own queue limits
  it('takes at most ten messages per drain and filters oversize ones on the host side', async() => {
    const small = { type: 'sulla-integration-panel:get-settings' };
    const huge = { type: 'sulla-integration-panel:set-settings', values: { a: 'x'.repeat(70_000) } };
    const transport = new PluginIntegrationPanelGuestTransport(() => ({
      executeJavaScript: async() => [huge, ...Array(25).fill(small)],
    }) as any);
    const drained = await transport.drain();
    expect(drained.length).toBeGreaterThan(0);
    expect(drained.length).toBeLessThanOrEqual(10);
    expect(drained).not.toContainEqual(huge);
  });

  // Story: a plugin panel cannot push huge multi-byte data through Sulla's bridge in either direction
  // Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
  // Catches: a message that is short in characters but over 64 KiB getting through
  it('drops messages over the byte cap in both directions', async() => {
    const { dom, received, transport, say, load } = openGuest('<p>panel</p>');
    load();
    const values = { a: '\u00e9'.repeat(40_000) };
    say({ type: 'sulla-integration-panel:set-settings', values });
    const bridge = (dom.window as any)[PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL];
    expect(bridge.drain()).toHaveLength(0);

    bridge.receive({ type: 'sulla-integration-panel:settings', values });
    transport.postMessage({ type: 'sulla-integration-panel:settings', values }, '*');
    await Promise.resolve();
    expect(received).not.toHaveBeenCalled();
    dom.window.close();
  });

  // Story: a plugin panel only receives the messages Sulla means to send it, and cannot be buried in a backlog
  // Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
  // Catches: an unknown host message type reaching the panel, or the pre-load queue growing without limit
  it('drops unknown host message types and caps the pre-load queue', () => {
    const { dom, received, load } = openGuest('<p>panel</p>');
    const bridge = (dom.window as any)[PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL];
    bridge.receive({ type: 'sulla-integration-panel:vault-secret' });
    for (let index = 0; index < 150; index++) bridge.receive({ type: 'sulla-integration-panel:settings', values: { index } });
    load();
    expect(received).toHaveBeenCalledTimes(100);
    bridge.receive({ type: 'sulla-integration-panel:vault-secret' });
    expect(received).toHaveBeenCalledTimes(100);
    bridge.receive({ type: 'sulla-integration-panel:settings-error', error: 'no' });
    expect(received).toHaveBeenLastCalledWith({ type: 'sulla-integration-panel:settings-error', error: 'no' }, '*');
    dom.window.close();
  });
});
