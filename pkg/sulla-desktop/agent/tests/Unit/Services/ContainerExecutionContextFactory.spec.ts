// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ContainerExecutionContextFactory, type AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';
import { deriveCapabilitySigningKey, issueCapabilityToken, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';

const binding: AgentContainerRuntimeBinding = {
  podId: 'pod-a', subject: 'user-a', orgId: 'org-a', agentId: 'worker-a', jobId: 'job-a',
  threadId: 'thread-a', deviceId: 'device-a', workspacePath: '/workspace/a',
};

describe('ContainerExecutionContextFactory', () => {
  it('binds the MCP capability to the explicit job and agent outside runtime ALS', () => {
    // risk: cross-job credential scope
    const factory = new ContainerExecutionContextFactory(() => undefined);
    const context = factory.create({ metadata: { allowedToolNames: ['meta/ping'], agent: { tools: ['github.git'] } } } as any, 60_000, binding);
    expect(context).toMatchObject({ pod_id: 'pod-a', job_id: 'job-a', agent_id: 'worker-a', sub: 'user-a', scopes: ['github.git'] });
  });

  it('leaves container tools unrestricted when the definition has no limit, regardless of graph projections', () => {
    // risk: permissions — default containers must not inherit non-definition graph allowlists.
    const factory = new ContainerExecutionContextFactory(() => undefined);
    const context = factory.create({ metadata: { allowedToolNames: ['files/search'], agent: { tools: [] } } } as any, 60_000, binding);
    expect(context?.scopes).toEqual(['*']);
  });

  it('lets the tools capability verify catalog calls across chat tool categories by default', async() => {
    // risk: permissions — a default container token must authorize browser, desktop, files, GitHub and Docker tools.
    const factory = new ContainerExecutionContextFactory(() => undefined);
    const context = factory.create({ metadata: { allowedToolNames: ['files/search'], agent: { tools: [] } } } as any, 60_000, binding)!;
    const key = deriveCapabilitySigningKey('synthetic-container-policy');
    const token = issueCapabilityToken({
      sub: context.sub, agent_id: context.agent_id, pod_id: context.pod_id, job_id: context.job_id,
      task_index: context.task_index, thread_id: context.thread_id, device_id: context.device_id,
      scopes: context.scopes, expiresInSeconds: 60,
    }, key);

    for (const [category, tool] of [
      ['browser', 'open'], ['desktop', 'snapshot'], ['files', 'search'], ['github', 'list_prs'], ['docker', 'ps'],
    ]) {
      await expect(verifyCapabilityToken(token, key, { category, tool })).resolves.toMatchObject({ scopes: ['*'] });
    }
  });

  it('rejects calls outside an explicit definition allowlist', async() => {
    // risk: permissions — a configured container limit must still deny other catalog tools.
    const factory = new ContainerExecutionContextFactory(() => undefined);
    const context = factory.create({ metadata: { agent: { tools: ['files/search'] } } } as any, 60_000, binding)!;
    const key = deriveCapabilitySigningKey('synthetic-container-policy');
    const token = issueCapabilityToken({
      sub: context.sub, agent_id: context.agent_id, pod_id: context.pod_id, job_id: context.job_id,
      task_index: context.task_index, thread_id: context.thread_id, device_id: context.device_id,
      scopes: context.scopes, expiresInSeconds: 60,
    }, key);

    await expect(verifyCapabilityToken(token, key, { category: 'files', tool: 'search' })).resolves.toMatchObject({ scopes: ['files/search'] });
    await expect(verifyCapabilityToken(token, key, { category: 'docker', tool: 'ps' })).rejects.toMatchObject({ code: 'scope' });
  });

  it('returns no capability when neither explicit binding nor runtime scope exists', () => {
    // risk: cross-job credential scope
    const factory = new ContainerExecutionContextFactory(() => undefined);
    expect(factory.create({ metadata: {} } as any, 60_000)).toBeUndefined();
  });
});
