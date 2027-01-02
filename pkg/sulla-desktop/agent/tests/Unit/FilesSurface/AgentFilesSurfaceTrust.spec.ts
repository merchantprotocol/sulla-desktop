// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, it, expect, vi } from 'vitest';
vi.mock('electron', () => ({ default: { BrowserWindow: { fromWebContents: () => null } } }));
vi.mock('@pkg/window', () => ({ windowMapping: {} }));
vi.mock('@pkg/window/internalTabViewManager', () => ({ InternalTabViewManager: { getInstance: () => ({ isAgentFilesSurface: (sender: any) => sender.surface === true, resolveOwner: () => null }) } }));
import { isAgentWindowSenderForChannel } from '@pkg/window/agentWindowTrust';
describe('agent Files connected-page capabilities', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: hidden editors unable to connect pages or gaining publishing authority
  it('allows bridge lifecycle IPC but denies publishing, revocation and unrelated senders', () => {
    const surface = { surface: true } as any;
    for (const channel of ['sheetdb:page:open','sheetdb:page:request','sheetdb:page:close']) {
      expect(isAgentWindowSenderForChannel(surface, channel)).toBe(true);
      expect(isAgentWindowSenderForChannel({} as any, channel)).toBe(false);
    }
    for (const channel of ['files-ui:publish-sheet-page','files-ui:revoke-sheet-page']) {
      expect(isAgentWindowSenderForChannel(surface, channel)).toBe(false);
    }
  });
});
