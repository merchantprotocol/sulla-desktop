// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// risk: only the panel's own frame may use the settings bridge, and it can never pick the storage key.

import { describe, expect, it, vi } from 'vitest';

import { PluginIntegrationPanelBridge } from './PluginIntegrationPanelBridge';
import type { PanelBridgeIpc } from './PluginIntegrationPanelBridge';

const ref = { extensionId: 'function:repo-map', integrationId: 'slack', panelId: 'repos' };

function makeBridge(invoke: PanelBridgeIpc['invoke'] = vi.fn(async(_channel: string, ..._args: unknown[]) => ({ ok: true, values: { a: 1 } })) as PanelBridgeIpc['invoke']) {
  const frame = { postMessage: vi.fn() };
  const onResize = vi.fn();
  const bridge = new PluginIntegrationPanelBridge({ ref: () => ref, frameWindow: () => frame, ipc: { invoke }, onResize });
  return { bridge, frame, invoke, onResize };
}

describe('PluginIntegrationPanelBridge', () => {
  it('ignores messages that do not come from this frame', async() => {
    const { bridge, frame, invoke, onResize } = makeBridge();
    for (const source of [null, {}, globalThis]) {
      await bridge.handle({ source: source as any, data: { type: 'sulla-integration-panel:set-settings', values: { a: 1 } } });
      await bridge.handle({ source: source as any, data: { type: 'sulla-integration-panel:resize', height: 900 } });
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();
    expect(frame.postMessage).not.toHaveBeenCalled();
  });

  it('round-trips get and set with the page-fixed identity, never a frame-supplied key', async() => {
    const { bridge, frame, invoke } = makeBridge();
    await bridge.handle({ source: frame as any, data: { type: 'sulla-integration-panel:set-settings', values: { a: 1 }, key: 'vault.slack', extensionId: 'function:evil', panelId: 'x' } });
    expect(invoke).toHaveBeenLastCalledWith('extensions-ui:panel-settings-set', ref, { a: 1 });
    await bridge.handle({ source: frame as any, data: { type: 'sulla-integration-panel:get-settings', key: 'other' } });
    expect(invoke).toHaveBeenLastCalledWith('extensions-ui:panel-settings-get', ref);
    expect(frame.postMessage).toHaveBeenLastCalledWith({ type: 'sulla-integration-panel:settings', values: { a: 1 } }, '*');
  });

  it('reports store refusals and IPC failures back to the frame', async() => {
    const refused = makeBridge(vi.fn(async() => ({ ok: false, error: 'Panel settings are larger than 64 KB.' })));
    await refused.bridge.handle({ source: refused.frame as any, data: { type: 'sulla-integration-panel:set-settings', values: {} } });
    expect(refused.frame.postMessage).toHaveBeenCalledWith({ type: 'sulla-integration-panel:settings-error', error: 'Panel settings are larger than 64 KB.' }, '*');
    const broken = makeBridge(vi.fn(async() => { throw new Error('no handler') }));
    await broken.bridge.handle({ source: broken.frame as any, data: { type: 'sulla-integration-panel:get-settings' } });
    expect(broken.frame.postMessage).toHaveBeenCalledWith({ type: 'sulla-integration-panel:settings-error', error: 'Settings could not be saved.' }, '*');
  });

  it('clamps resize and ignores unknown message types', async() => {
    const { bridge, frame, invoke, onResize } = makeBridge();
    await bridge.handle({ source: frame as any, data: { type: 'sulla-integration-panel:resize', height: 99999 } });
    expect(onResize).toHaveBeenCalledWith(4000);
    await bridge.handle({ source: frame as any, data: { type: 'sulla-integration-panel:vault-read' } });
    expect(invoke).not.toHaveBeenCalled();
  });
});
