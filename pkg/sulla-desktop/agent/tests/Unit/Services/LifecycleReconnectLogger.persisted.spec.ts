// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: after a reset, chats reconnect silently and one secret-free diagnostic line per
// reconnect is written to the persisted app log.
// Asked by Jonathon 2026-12-28, ACCEPTANCE R6 of "Chats keep Sulla tools after reset".

import fs from 'node:fs';

import { afterAll, describe, expect, it, vi } from 'vitest';

const logRoot = vi.hoisted(() => {
  const nodeFs = require('node:fs') as typeof import('node:fs');
  const nodeOs = require('node:os') as typeof import('node:os');
  const nodePath = require('node:path') as typeof import('node:path');

  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'sulla-reconnect-log-'));
});

vi.mock('@pkg/utils/paths', () => ({ default: { logs: logRoot, sullaHome: logRoot } }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: async() => true, onMessage: () => () => {}, connect: async() => {} }) }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import Logging from '@pkg/utils/logging';
import { LifecycleReconnectLogger } from '../../../services/AgentLifecycleLivenessVerifier';

afterAll(() => fs.rmSync(logRoot, { recursive: true, force: true }));

const MARKER = 'Silent lifecycle reconnect';
const persistedLines = async() => {
  await Logging.background.sync();

  return fs.readFileSync(Logging.background.path, 'utf8').split('\n').filter(line => line.includes(MARKER));
};

describe('persisted lifecycle reconnect diagnostic (R6)', () => {
  it('the default logger writes exactly one line per reconnect to the background log file', async() => {
    // risk: the line only reaches console, which the packaged app never persists.
    const before = (await persistedLines()).length;
    const logger = new LifecycleReconnectLogger();

    logger.logReconnect({ reason: 'container-vanished', threadId: 'r6-thread-a', previousContainer: 'old-c', container: 'new-c', runRotated: true } as any);
    expect(await persistedLines()).toHaveLength(before + 1);
    logger.logReconnect({ reason: 'container-vanished', threadId: 'r6-thread-b', previousContainer: 'old-c', container: 'new-c2', runRotated: false } as any);

    const lines = await persistedLines();
    expect(lines).toHaveLength(before + 2);
    expect(lines.at(-2)).toContain('threadId=r6-thread-a');
    expect(lines.at(-1)).toContain('container=new-c2 runRotated=false');
  });

  it('BackendGraphWebSocketService reconnect sink is the persisted background log, not console', async() => {
    // risk: the service wires console again and the diagnostic silently stops persisting.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const service: any = new BackendGraphWebSocketService(undefined, {
      inboxRepository: {} as any, inboxReceiverResolver: {} as any, inboxRunGuard: {} as any,
      chatRunLoopGuard: {} as any, parentInputWaitRecorderProvider: { get: () => ({}), getConsumedInputRegistry: () => ({}) } as any,
      heartbeatWakeRequester: {} as any,
    });
    const sink = service.lifecycleReconnectLogger.log;
    const before = (await persistedLines()).length;

    expect(sink).not.toBe(console);
    expect(sink).toBe(Logging.background);
    service.lifecycleReconnectLogger.logReconnect({ reason: 'service-wired', previousContainer: 'p', container: 'c', runRotated: true } as any);
    expect(await persistedLines()).toHaveLength(before + 1);
  });

  it('never writes token, jti, nonce or capability material', async() => {
    // risk: secret leak into a log file that is retained on disk.
    const secret = 'SECRET-VALUE-9f3a1c';
    const entry: any = {
      reason: 'capability-liveness-lost', detail: 'mirror-missing', threadId: 't1', jobId: 'j1',
      previousContainer: 'old', container: 'new', runRotated: true,
      jti: secret, capabilityJti: secret, capabilityToken: secret, token: secret, nonce: secret, runNonce: secret, capabilityRun: secret, capability: secret,
    };
    new LifecycleReconnectLogger().logReconnect(entry);

    const line = (await persistedLines()).at(-1)!;
    expect(line).toContain('reason=capability-liveness-lost');
    expect(line).not.toContain(secret);
    expect(line).not.toMatch(/jti|token|nonce|capability=|capabilityRun/i);
  });
});
