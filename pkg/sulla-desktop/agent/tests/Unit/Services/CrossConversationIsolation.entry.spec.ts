// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The entry points that hand a turn another conversation's container: the MCP session factory
 * (register/rebind with no explicit binding) and the Claude Code provider entry. Each must refuse
 * a foreign state through the real ownership guard, before any session or transport is touched.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

import { MCPServerHost } from '@pkg/main/MCPServerHost';
import { ClaudeCodeService } from '@pkg/agent/languagemodels/ClaudeCodeService';
import { withProviderExecutionTransport, type ProviderExecutionTransport } from '@pkg/agent/languagemodels/ProviderExecutionTransport';
import { withAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import type { AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { AgentContainerOwnershipError } from '@pkg/agent/services/AgentContainerOwnership';

const chatA: AgentContainerRuntimeBinding = {
  podId: 'pod-chat-A', subject: 'u', agentId: 'sulla-desktop', jobId: 'chat-thread-A', threadId: 'thread-A',
  deviceId: 'd', workspacePath: '/workspace',
};
const jobOwn: AgentContainerRuntimeBinding = { ...chatA, podId: 'pod-job-M', jobId: 'job-M', threadId: 'thread-job-M' };
const jobState = () => ({ messages: [], metadata: { threadId: 'thread-job-M', conversationId: 'thread-job-M', delegatedJobId: 'job-M' } }) as any;

/** A started host without binding a port: session registration only needs a non-zero port. */
class StartedHost {
  readonly host = new MCPServerHost();
  constructor() { (this.host as any).port = 43_210 }
}

describe('MCP session factory under another conversation\'s runtime', () => {
  // risk: tenant isolation. A job's MCP tools minted with chat A's pod identity.
  it('registerSession with no explicit binding refuses a foreign state', () => {
    const { host } = new StartedHost();
    expect(() => withAgentContainerRuntime(chatA, () => host.registerSession(jobState()))).toThrow(AgentContainerOwnershipError);
    const own = withAgentContainerRuntime(jobOwn, () => host.registerSession(jobState()));
    expect(own.id).toBeTruthy();
    own.revoke();
  });

  // risk: tenant isolation. A long-lived Codex/container token re-pointed at a foreign graph keeps chat A's pod.
  it('rebindSession with no explicit binding refuses a foreign state', () => {
    const { host } = new StartedHost();
    const own = withAgentContainerRuntime(jobOwn, () => host.registerSession(jobState()));
    expect(() => withAgentContainerRuntime(chatA, () => host.rebindSession(own.id, jobState()))).toThrow(AgentContainerOwnershipError);
    expect(() => withAgentContainerRuntime(jobOwn, () => host.rebindSession(own.id, jobState()))).not.toThrow();
    own.revoke();
  });
});

/** A container transport that records whether the provider entry reached it. */
class RecordingTransport {
  static readonly REACHED = 'transport context reached';
  readonly context = vi.fn(() => { throw new Error(RecordingTransport.REACHED) });
  readonly transport = {
    runtime: 'container',
    files:   { write: async() => ({ path: '/synthetic/system-prompt.md', dispose: () => {} }) },
    context: this.context,
    spawn:   () => { throw new Error('spawn must not be reached') },
    terminate: () => {},
  } as unknown as ProviderExecutionTransport;
}

const runClaudeUnder = (runtime: AgentContainerRuntimeBinding, recording: RecordingTransport) => {
  const service = new ClaudeCodeService() as any;
  service.getSession = async() => undefined;
  const messages = [{ role: 'system', content: 'synthetic' }, { role: 'user', content: 'hi' }];
  return withAgentContainerRuntime(runtime, () => withProviderExecutionTransport(recording.transport, () =>
    service.runClaude(messages, {}, { conversationId: 'thread-job-M', state: jobState() })));
};

describe('Claude Code provider entry under another conversation\'s runtime', () => {
  // risk: tenant isolation. A job turn reaching chat A's bridge, Claude home and credentials.
  it('refuses before transport.context()', async() => {
    const recording = new RecordingTransport();
    await expect(runClaudeUnder(chatA, recording)).rejects.toBeInstanceOf(AgentContainerOwnershipError);
    expect(recording.context).not.toHaveBeenCalled();
  });

  it('its own runtime proceeds to transport.context()', async() => {
    const recording = new RecordingTransport();
    await expect(runClaudeUnder(jobOwn, recording)).rejects.toThrow(RecordingTransport.REACHED);
    expect(recording.context).toHaveBeenCalledTimes(1);
  });
});
