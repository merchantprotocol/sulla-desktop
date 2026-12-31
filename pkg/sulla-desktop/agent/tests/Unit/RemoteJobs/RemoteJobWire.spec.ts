// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { RemoteCompletionForwarder } from '../../../app/Services/remoteJobs/RemoteCompletionForwarder';
import { RemoteJobPayloadCodec } from '../../../app/Services/remoteJobs/RemoteJobPayloadCodec';
import { RemoteJobProtocol, type RemoteJobBody } from '../../../app/Services/remoteJobs/RemoteJobProtocol';
import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import { MAC_LINK_MAX_BODY_BYTES, MacLinkError, type LinkEnvelope } from '../../../../main/macLink/MacLinkContract';

const codec = new RemoteJobPayloadCodec();
const spawn = {
  v:         1,
  requestId: 'req-1',
  parent:    { deviceId: 'P', jobId: 'job-p', taskIndex: 0, threadId: 'thread-p', depth: 0 },
  task:      { taskIndex: 0, prompt: 'synthetic brief', agentId: 'worker' },
};
const result = (output: unknown) => ({
  v: 1, remoteJobId: 'job-e', taskIndex: 0, status: 'completed', summary: 'done', output, returnedAt: '2026-12-30T00:00:00.000Z',
});

describe('jobs channel wire format', () => {
  // Story: Jonathon can get a sub-agent's full result back from the other Mac, however large
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9
  // Catches: a result over the link's size limit being dropped, corrupted or throwing
  it('carries a result larger than one link message from the executor Mac to the parent Mac intact', async() => {
    const parent = new LoopbackMacLink('P');
    const executor = new LoopbackMacLink('E');
    LoopbackMacLink.connect(parent, executor);
    const received: RemoteJobBody[] = [];
    parent.handle('jobs', (envelope: LinkEnvelope) => {
      const body = RemoteJobProtocol.parse(envelope.type, envelope.body);
      if (body) received.push(body);
    });
    const output = { report: 'é synthetic line\n'.repeat(Math.ceil(MAC_LINK_MAX_BODY_BYTES / 8)) };

    for (const message of codec.encode('job.result', result(output))) {
      await executor.send('P', 'jobs', message.type, message.body);
    }
    await new Promise(resolve => setImmediate(resolve));

    expect(received.length).toBeGreaterThan(1);
    const restored = codec.reassemble([...received].reverse()) as { output?: unknown } | undefined;
    expect(restored?.output).toEqual(output);
  });

  // Story: Jonathon's secrets never travel between Macs
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC13
  // Catches: chunking hiding a large result from the link's secret guard, which reads message bodies
  it('leaves the text of a large result readable by the link secret guard', () => {
    const marker = 'SYNTHETIC-CREDENTIAL-MARKER';
    let parts: ReturnType<RemoteJobPayloadCodec['encode']>;
    try {
      parts = codec.encode('job.result', result(`${ marker } ${ 'x'.repeat(MAC_LINK_MAX_BODY_BYTES) }`));
    } catch (error) {
      // Refusing the payload is also safe, but a crash is not a refusal.
      expect((error as Error).message).toMatch(/secret/i);
      return;
    }
    expect(parts.some(part => JSON.stringify(part.body).includes(marker))).toBe(true);
  });

  // Story: Jonathon's secrets never travel between Macs
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC13
  // Catches: environment, token or vault fields on a caller object being copied onto the wire
  it('sends only the protocol fields of a spawn request', () => {
    const marker = 'SYNTHETIC-PRIVATE-VALUE';
    const [message] = codec.encode('job.spawn', {
      ...spawn,
      env:    { TOKEN: marker },
      parent: { ...spawn.parent, apiKey: marker },
      task:   { ...spawn.task, vaultRef: marker, workspacePath: marker },
    });

    expect(JSON.stringify(message.body)).not.toContain(marker);
    expect(message.body).toEqual(spawn);
  });

  // Story: Only a well-formed request from a paired Mac can act on jobs
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: an unknown message type, version or malformed stop/spawn being acted on
  it.each([
    ['job.exec', spawn],
    ['job.spawn', { ...spawn, v: 2 }],
    ['job.spawn', { ...spawn, task: { taskIndex: 0, prompt: '  ' } }],
    ['job.spawn', { ...spawn, parent: { ...spawn.parent, deviceId: '' } }],
    ['job.stop', { v: 1, stopId: 's', mode: 'now', reason: 'r', sentAt: 't' }],
    ['job.stop', { v: 1, stopId: 's', remoteJobId: 'j', mode: 'kill', reason: 'r', sentAt: 't' }],
  ])('refuses a bad %s body', (type, body) => {
    expect(RemoteJobProtocol.parse(type, body)).toBeUndefined();
  });

  // Story: Stopping a remote agent works even while its spawn is still launching
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: a stop that only knows the request id (no remote job id yet) being rejected
  it('accepts a stop addressed by request id before the job was accepted', () => {
    const [message] = codec.encode('job.stop', {
      v: 1, stopId: 's', requestId: 'req-1', parentDeviceId: 'P', mode: 'now', reason: 'stop', sentAt: 't',
    });
    expect(RemoteJobProtocol.parse('job.stop', message.body)).toMatchObject({ requestId: 'req-1', parentDeviceId: 'P' });
  });
});

describe('a result the link refuses as sensitive', () => {
  // Story: Secrets never cross between Macs, and the parent still hears that its job ended
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC13
  // Catches: the secret being retried across the link, or the parent waiting forever for a result
  it('sends a withheld-result notice instead of the credential', async() => {
    const delivered: any[] = [];
    // Results go out on the jobs reply channel, so only sendReply exists on this fake.
    const sender = { sendReply: async(_peer: string, _type: string, body: any) => {
      if (JSON.stringify(body).includes('SYNTHETIC-CREDENTIAL')) throw new MacLinkError('secret_detected', 'blocked');
      delivered.push(body);
      return true;
    } };
    const links = { findByLocalTask: async() => ({ role: 'executor', peerDeviceId: 'P' }) };
    const marked: string[] = [];
    const forwarder = new RemoteCompletionForwarder(links as any, sender as any, {
      markTaskCompletionDelivered: async(jobId: string) => { marked.push(jobId) },
    });
    const job = {
      jobId: 'exec-1', parentChannel: 'remote', parentThreadId: 'remote-parent:P:parent-job:0',
      tasks: [{ label: 'agent', status: 'completed', returnedAt: 1_000, summary: 'SYNTHETIC-CREDENTIAL' }],
    };

    await forwarder.forward(job as any, 0, { label: 'agent', status: 'completed', output: 'SYNTHETIC-CREDENTIAL', threadId: 't' } as any);

    expect(delivered).toEqual([expect.objectContaining({ remoteJobId: 'exec-1', taskIndex: 0, status: 'error' })]);
    expect(JSON.stringify(delivered)).not.toContain('SYNTHETIC-CREDENTIAL');
    expect(marked).toEqual(['exec-1']);
  });
});
