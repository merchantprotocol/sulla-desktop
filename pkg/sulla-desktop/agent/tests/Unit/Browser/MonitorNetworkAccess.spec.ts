// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const event = () => {
    const listeners = new Set<(details: any) => void>();
    return {
      addListener: (listener: (details: any) => void) => listeners.add(listener),
      removeListener: (listener: (details: any) => void) => listeners.delete(listener),
      emit: (details: any) => { for (const listener of listeners) listener(details) },
    };
  };
  return {
    webContentsByAssetId: new Map<string, { id: number }>(),
    chrome: { webRequest: { onCompleted: event(), onErrorOccurred: event() } },
  };
});

vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => ports.chrome }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  HUMAN_CLOSED_BROWSER_MESSAGE: 'The human closed the browser card.',
  inlineBrowserSessionService: {},
}));

import { MonitorNetworkWorker } from '../../../tools/browser/monitor_network';

class MonitorNetworkProbe extends MonitorNetworkWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input); }
}

describe('monitor_network requests from open inline sessions', () => {
  beforeEach(() => {
    ports.webContentsByAssetId.clear();
    ports.webContentsByAssetId.set('network-a-own', { id: 3101 });
    ports.webContentsByAssetId.set('network-b-private', { id: 3102 });
    ports.webContentsByAssetId.set('network-human', { id: 3103 });
  });

  it('returns requests from every open inline session and drops events unrelated to those sessions', async() => {
    // risk: caller scope hides open browser activity that the single-user agent needs to inspect.
    const sessions = {
      listForAgents: async() => [
        { snapshot: { sessionId: 'network-a-own', status: 'idle' } } as any,
        { snapshot: { sessionId: 'network-b-private', status: 'idle' } } as any,
        { snapshot: { sessionId: 'network-human', status: 'idle' } } as any,
      ],
      getWebContents: (sessionId: string) => ports.webContentsByAssetId.get(sessionId) ?? null,
      runAction: async(_sessionId: string, _description: string, operation: () => Promise<unknown>) => operation(),
    };
    const worker = new MonitorNetworkProbe(undefined, sessions as ConstructorParameters<typeof MonitorNetworkWorker>[1]);

    const capturePromise = worker.run({ action: 'capture', durationSeconds: 0.01 });
    await new Promise(resolve => setTimeout(resolve, 0));
    for (const [webContentsId, url] of [
      [3101, 'https://own.example.test/api/own'],
      [3102, 'https://foreign.example.test/api/private'],
      [3103, 'https://human.example.test/api/private'],
      [undefined, 'https://non-tab.example.test/api/private'],
    ] as const) {
      ports.chrome.webRequest.onCompleted.emit({ webContentsId, url, method: 'GET', statusCode: 200, type: 'xmlhttprequest' });
    }
    const capture = await capturePromise;
    expect(capture.responseString).toContain('https://own.example.test/api/own');
    expect(capture.responseString).toContain('https://foreign.example.test/api/private');
    expect(capture.responseString).toContain('https://human.example.test/api/private');
    expect(capture.responseString).not.toContain('non-tab.example.test');

    const errorsPromise = worker.run({ action: 'watch_errors', durationSeconds: 0.01 });
    await new Promise(resolve => setTimeout(resolve, 0));
    for (const [webContentsId, url] of [
      [3101, 'https://own.example.test/api/own-error'],
      [3102, 'https://foreign.example.test/api/private-error'],
      [3103, 'https://human.example.test/api/private-error'],
      [undefined, 'https://non-tab.example.test/api/private-error'],
    ] as const) {
      ports.chrome.webRequest.onErrorOccurred.emit({ webContentsId, url, method: 'POST', error: 'net::ERR_FAILED', type: 'xmlhttprequest' });
      ports.chrome.webRequest.onCompleted.emit({ webContentsId, url, method: 'POST', statusCode: 503, type: 'xmlhttprequest' });
    }
    const errors = await errorsPromise;
    expect(errors.responseString).toContain('https://own.example.test/api/own-error');
    expect(errors.responseString).toContain('https://foreign.example.test/api/private-error');
    expect(errors.responseString).toContain('https://human.example.test/api/private-error');
    expect(errors.responseString).not.toContain('non-tab.example.test');
  });
});
