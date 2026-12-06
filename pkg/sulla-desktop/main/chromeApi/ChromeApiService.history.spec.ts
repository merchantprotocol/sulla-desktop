// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { on: vi.fn(), off: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const BrowserWindow = { fromWebContents: vi.fn(() => null) };
  const WebContentsView = vi.fn();
  return { default: { app, BrowserWindow, WebContentsView }, app, BrowserWindow, WebContentsView };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));

import { CredentialFilledDocumentGuard } from '../browserTabs/CredentialFilledDocumentGuard';
import { ChromeApiService } from './ChromeApiService';

describe('ChromeApiService credential-filled history', () => {
  it('stores only the origin and a fixed title for a tainted tab (V15)', () => {
    const service = Object.create(ChromeApiService.prototype) as any;
    service.webNavBeforeNavigate = { emit: vi.fn() };
    service.webNavCommitted = { emit: vi.fn() };
    service.webNavCompleted = { emit: vi.fn() };
    service.webNavErrorOccurred = { emit: vi.fn() };
    service.recordHistoryVisit = vi.fn();

    const wc = new EventEmitter() as any;
    wc.getURL = () => 'https://login.example.test/path/synthetic-user?password=synthetic-secret-marker#token';
    wc.getTitle = () => 'synthetic-secret-marker in page title';
    service.attachWebNavigationListeners('synthetic-tab', wc);
    CredentialFilledDocumentGuard.forWebContents(wc).markCredentialFilled();
    wc.emit('did-finish-load');

    expect(service.recordHistoryVisit).toHaveBeenCalledWith('https://login.example.test', 'Credential-filled page');
    expect(JSON.stringify(service.recordHistoryVisit.mock.calls)).not.toContain('synthetic-secret-marker');
  });
});
