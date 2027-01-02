// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

const { browserWindowFromWebContents } = vi.hoisted(() => ({ browserWindowFromWebContents: vi.fn(() => null) }));
vi.mock('electron', () => ({
  default: { session: { fromPartition: () => ({}) }, app: { isPackaged: true } },
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: browserWindowFromWebContents },
  WebContentsView: class {
    webContents = { loadURL: vi.fn().mockResolvedValue(undefined), on: vi.fn(), isDestroyed: () => false, close: vi.fn(), send: vi.fn(), setBackgroundThrottling: vi.fn() };
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
    setVisible = vi.fn();
  },
}));
vi.mock('@pkg/window', () => ({ windowMapping: {} }));

import { InternalTabViewManager } from './internalTabViewManager';
import { agentWindowFromSender, isAgentFilesSurfaceSender, isAgentWindowSender, isAgentWindowSenderForChannel, isTrustedStartupSender } from './agentWindowTrust';

describe('agent window trust for hosted tabs', () => {
  it('resolves a registered tab-host sender to its owning agent window', () => {
    // risk: vault and other trusted agent IPC must work from a hosted renderer
    const manager = InternalTabViewManager.getInstance() as any;
    const owner = { id: 71, isDestroyed: () => false, once: vi.fn(), webContents: { send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
    manager.activate(owner, `trust-${Date.now()}`, 'main', { x: 0, y: 0, width: 20, height: 20 });
    const sender = manager.tabs.get([...manager.tabs.keys()].at(-1)).view.webContents;
    expect(isAgentWindowSender(sender)).toBe(true);
    expect(agentWindowFromSender(sender)).toBe(owner);
  });

  it('rejects an unknown renderer', () => {
    // risk: unregistered renderer cannot impersonate an agent window
    const sender = { id: -999 } as Electron.WebContents;
    expect(isAgentWindowSender(sender)).toBe(false);
    expect(agentWindowFromSender(sender)).toBeNull();
  });

  it('accepts an owned app tab host with the matching startup tuple', () => {
    // risk: chat renderer readiness must be authorized only for this app boot and window
    const manager = InternalTabViewManager.getInstance() as any;
    const owner = { id: 72, isDestroyed: () => false, once: vi.fn(), webContents: { send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
    manager.activate(owner, `startup-${Date.now()}`, 'main', { x: 0, y: 0, width: 20, height: 20 });
    const sender = manager.tabs.get([...manager.tabs.keys()].at(-1)).view.webContents;
    sender.getURL = () => 'app://./agent.html?tabHost=1&windowKey=main&startupId=boot-1';
    sender.session = {};
    expect(isTrustedStartupSender(sender, 'main', 'boot-1', {} as Electron.Session)).toBe(true);
  });

  it('rejects browser-session content and unknown senders even with an app-looking URL', () => {
    // risk: untrusted browser content cannot invoke startup readiness
    const manager = InternalTabViewManager.getInstance() as any;
    const owner = { id: 73, isDestroyed: () => false, once: vi.fn(), webContents: { send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
    manager.activate(owner, `browser-${Date.now()}`, 'main', { x: 0, y: 0, width: 20, height: 20 });
    const sender = manager.tabs.get([...manager.tabs.keys()].at(-1)).view.webContents;
    sender.getURL = () => 'app://./agent.html?tabHost=1&windowKey=main&startupId=boot-1';
    const browserSession = {} as Electron.Session;
    sender.session = browserSession;
    expect(isTrustedStartupSender(sender, 'main', 'boot-1', browserSession)).toBe(false);
    expect(isTrustedStartupSender({ getURL: sender.getURL, session: {} } as Electron.WebContents, 'main', 'boot-1', browserSession)).toBe(false);
  });
});

describe('agent window trust for hidden Files surfaces', () => {
  function ownerWindow(id: number) {
    return { id, isDestroyed: () => false, once: vi.fn(), on: vi.fn(), focus: vi.fn(), getContentBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
      webContents: { send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
  }
  function surface(owner: ReturnType<typeof ownerWindow>) {
    const manager = InternalTabViewManager.getInstance() as any;
    const id = `surface-${ owner.id }-${ Date.now() }`;
    const contents = manager.createAgentFilesSurface(owner, id, 'main', { mode: 'paper' }, { width: 1440, height: 900 });
    return { manager, contents, id };
  }
  function humanTab(owner: ReturnType<typeof ownerWindow>) {
    const manager = InternalTabViewManager.getInstance() as any;
    manager.activate(owner, `human-${ owner.id }-${ Date.now() }`, 'main', { x: 0, y: 0, width: 20, height: 20 });
    return manager.tabs.get([...manager.tabs.keys()].at(-1)).view.webContents;
  }

  // Story: S1 the hidden surface is never treated as the human's window
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2): agentWindowTrust treated the surface as the human window
  // Catches: the surface renderer passing agent-window trust and reaching vault, chat, tab and dialog IPC owned by the human's window
  it('refuses agent-window trust and owner resolution for a surface renderer', () => {
    // risk: permissions (hidden agent renderer impersonating the human window)
    const owner = ownerWindow(81);
    const { manager, contents } = surface(owner);
    expect(isAgentFilesSurfaceSender(contents)).toBe(true);
    expect(isAgentWindowSender(contents)).toBe(false);
    expect(agentWindowFromSender(contents)).toBeNull();
    expect(manager.resolveOwner(contents)).toBeNull();
  });

  // Story: S1/S2 the real editor still loads and saves inside the surface, but nothing else is reachable
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: the allowlist missing a document data channel (editor breaks) or admitting a channel that opens native UI or shares data
  it('admits only the Files document data channels from a surface renderer', () => {
    // risk: permissions + irreversible side effects (share, upload, native pickers)
    const { contents } = surface(ownerWindow(82));
    for (const channel of ['sulla-files:preview-read', 'sulla-files:save-content', 'sulla-files:spreadsheet-save-bytes', 'sulla-files:live-join']) {
      expect(isAgentWindowSenderForChannel(contents, channel)).toBe(true);
    }
    for (const channel of ['files-ui:pick-reference', 'sulla-files:upload', 'sulla-files:share-file', 'sulla-files:trash', 'files-ui:capture-screenshot', 'vault:get']) {
      expect(isAgentWindowSenderForChannel(contents, channel)).toBe(false);
    }
  });

  // Story: S1 nothing changes for the human's own tabs
  // Asked: 2026-12-31 · Source: Opus epic re-review must-fix (#5022 round 2)
  // Catches: the surface allowlist accidentally applied to ordinary hosted tabs, breaking uploads/shares for the human
  it('keeps full trust for an ordinary hosted tab on any channel', () => {
    // risk: permissions regression for the human
    const owner = ownerWindow(83);
    surface(owner);
    const sender = humanTab(owner);
    expect(isAgentFilesSurfaceSender(sender)).toBe(false);
    expect(isAgentWindowSenderForChannel(sender, 'sulla-files:upload')).toBe(true);
    expect(agentWindowFromSender(sender)).toBe(owner);
  });
});
