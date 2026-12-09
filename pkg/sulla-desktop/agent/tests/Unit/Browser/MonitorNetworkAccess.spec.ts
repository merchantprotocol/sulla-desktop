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

import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { MonitorNetworkWorker } from '../../../tools/browser/monitor_network';

class MonitorNetworkProbe extends MonitorNetworkWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input); }
}

describe('monitor_network caller-scoped requests', () => {
  beforeEach(() => {
    ports.webContentsByAssetId.clear();
    ports.webContentsByAssetId.set('network-a-own', { id: 3101 });
    ports.webContentsByAssetId.set('network-b-private', { id: 3102 });
    ports.webContentsByAssetId.set('network-human', { id: 3103 });
  });

  it('returns the caller\'s requests but drops foreign, human, and non-tab events in both modes', async() => {
    // risk: tenant isolation — a process-wide observer must not disclose URLs from tabs outside this caller's registry view.
    const sessions = {
      listForCaller: async(caller: TabCaller) => caller.threadId === 'network-agent-a'
        ? [{ snapshot: { sessionId: 'network-a-own', status: 'idle' } } as any]
        : [],
      getWebContents: (sessionId: string) => ports.webContentsByAssetId.get(sessionId) ?? null,
      runAction: async(_sessionId: string, _description: string, operation: () => Promise<unknown>) => operation(),
    };
    const worker = new MonitorNetworkProbe(undefined, sessions);
    worker.setState({ metadata: { threadId: 'network-agent-a' } });

    const capturePromise = worker.run({ action: 'capture', durationSeconds: 0.01 });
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
    expect(capture.responseString).not.toContain('foreign.example.test');
    expect(capture.responseString).not.toContain('human.example.test');
    expect(capture.responseString).not.toContain('non-tab.example.test');

    const errorsPromise = worker.run({ action: 'watch_errors', durationSeconds: 0.01 });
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
    expect(errors.responseString).not.toContain('foreign.example.test');
    expect(errors.responseString).not.toContain('human.example.test');
    expect(errors.responseString).not.toContain('non-tab.example.test');
  });
});
