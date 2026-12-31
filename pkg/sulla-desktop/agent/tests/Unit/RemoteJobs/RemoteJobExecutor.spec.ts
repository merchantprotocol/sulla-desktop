// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentJobRemoteLinkRepository } from '../../../app/Services/remoteJobs/AgentJobRemoteLinkRepository';
import { RemoteCheckinForwarder } from '../../../app/Services/remoteJobs/RemoteCheckinForwarder';
import { RemoteJobInbox } from '../../../app/Services/remoteJobs/RemoteJobInbox';
import { RemoteJobInboxProcessor } from '../../../app/Services/remoteJobs/RemoteJobInboxProcessor';
import { RemoteJobInboxRepository } from '../../../app/Services/remoteJobs/RemoteJobInboxRepository';
import { RemoteJobExecutorRepository } from '../../../app/Services/remoteJobs/RemoteJobExecutorRepository';
import { RemoteJobServiceProvider } from '../../../app/Services/remoteJobs/RemoteJobServiceProvider';
import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import { TestDatabase } from '../../Support/TestDatabase';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('remote job executor (the Mac that runs the job)', () => {
  const database = new TestDatabase();
  // Same contract as PostgresClient.query: resolves to the rows array.
  const client = { query: (sql: string, values?: unknown[]) => database.query(sql, values) as Promise<any[]> };
  const links = new AgentJobRemoteLinkRepository(client);
  const inboxRows = new RemoteJobInboxRepository(client);
  const executorRepository = new RemoteJobExecutorRepository(client);

  let parent: LoopbackMacLink;
  let executor: LoopbackMacLink;
  let received: { type: string; id: string; body: any }[];
  let stored: Map<string, any>;
  let launched: string[];
  let stopped: string[];
  const cleanups: (() => void)[] = [];

  const save = (job: any) => database.query(
    'UPDATE agent_jobs SET tasks = $2::jsonb WHERE job_id = $1', [job.jobId, JSON.stringify(job.tasks)]);

  const jobs = {
    async createJob(tasks: any[], parentChannel: string, parentThreadId: string) {
      const job = { jobId: `exec-${ stored.size + 1 }`, status: 'running', tasks, taskCount: tasks.length, results: [], parentChannel, parentThreadId, createdAt: Date.now(), finishedAt: null };
      stored.set(job.jobId, job);
      await database.query(
        'INSERT INTO agent_jobs (job_id, task_count, parent_channel, parent_thread_id, tasks) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [job.jobId, tasks.length, parentChannel, parentThreadId, JSON.stringify(tasks)]);
      return job;
    },
    async getJob(jobId: string) { return stored.get(jobId) },
    async stopJobTask(jobId: string, taskIndex: number) {
      const job = stored.get(jobId);
      job.tasks[taskIndex].status = 'stopped';
      stopped.push(`${ jobId }#${ taskIndex }`);
      await save(job);
    },
    async stopJobCascade(jobId: string) { for (let i = 0; i < stored.get(jobId).tasks.length; i++) await jobs.stopJobTask(jobId, i) },
    async markTaskCompletionDelivered() {},
  };

  /** One "app run" on the executor Mac. The launcher never resolves, like a long agent run. */
  async function boot() {
    const processor = new RemoteJobInboxProcessor(inboxRows);
    const provider = new RemoteJobServiceProvider({
      jobs: jobs as any,
      links,
      executorRepository,
      processor,
      states: { onJobChange: () => () => {} },
      wrapUp: { request: async() => [] },
      delivery: { registerRemoteParentRouter: () => {} },
      recovery: { registerPendingCompletionSink: () => {} },
      launcher: { launch: (request: any) => { launched.push(request.job.jobId); return new Promise<void>(() => {}) } },
      messages: { route: async() => {} },
      agentResolver: { findBySlug: async() => ({}) },
      link: executor,
    } as any);
    const inbox = new RemoteJobInbox(inboxRows, executor);
    await provider.start();
    inbox.start(processor);
    const shutdown = () => { inbox.stop(); processor.stop(); provider.stop() };
    cleanups.push(shutdown);
    return { provider, shutdown };
  }

  const spawn = (requestId: string, from = parent) => from.send('E', 'jobs', 'job.spawn', {
    v: 1,
    requestId,
    parent: { deviceId: from.localDeviceId(), jobId: 'parent-job', taskIndex: 0, threadId: 'thread-p', depth: 0 },
    task: { taskIndex: 0, prompt: 'synthetic task' },
  }, { id: `spawn-${ from.localDeviceId() }-${ requestId }` });

  const stop = (from: LoopbackMacLink, stopId: string, target: { remoteJobId?: string; requestId?: string }) => from.send('E', 'jobs', 'job.stop', {
    v: 1, stopId, ...target, parentDeviceId: from.localDeviceId(), mode: 'now', reason: 'test', sentAt: new Date().toISOString(),
  }, { id: stopId });

  const replies = (type: string) => received.filter(message => message.type === type);
  const unprocessed = () => database.query('SELECT envelope_id, error FROM remote_job_inbox WHERE processed_at IS NULL');
  const drained = () => vi.waitFor(async() => {
    expect(await unprocessed()).toEqual([]);
  });

  beforeAll(async() => { await database.initialize() }, 60_000);
  beforeEach(async() => {
    await database.query('TRUNCATE agent_job_remote_links, remote_job_inbox, agent_jobs CASCADE');
    stored = new Map();
    launched = [];
    stopped = [];
    received = [];
    parent = new LoopbackMacLink('P');
    executor = new LoopbackMacLink('E');
    LoopbackMacLink.connect(parent, executor);
    parent.handle('jobs', async(envelope: any) => { received.push({ type: envelope.type, id: envelope.id, body: envelope.body }) });
  });
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() });
  afterAll(async() => database.dispose());

  // Story: Spawning on the iMac starts there and answers right away, without waiting for the run
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8
  // Catches: the link or the accept waiting for the agent run to finish, or a redelivered spawn starting twice
  it('saves and acks a spawn quickly, accepts it, and launches it once without waiting for the run', async() => {
    await boot();
    const started = Date.now();
    await spawn('req-1');
    await vi.waitFor(async() => expect(await executor.pending('P')).toBe(0), { interval: 5 });
    expect(Date.now() - started).toBeLessThan(200);

    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(1));
    expect(replies('job.accepted')[0].body).toMatchObject({ requestId: 'req-1', remoteJobId: 'exec-1' });
    await spawn('req-1');
    await drained();
    expect(launched).toEqual(['exec-1']);
    expect(stored.size).toBe(1);
  });

  // Story: A stop pressed before the iMac has accepted the job is still honoured
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: a late spawn starting an agent Jonathon already stopped
  it('rejects a spawn as stopped when the stop arrived first', async() => {
    await boot();
    await stop(parent, 'stop-1', { requestId: 'req-late' });
    await drained();
    await spawn('req-late');

    await vi.waitFor(() => expect(replies('job.rejected')).toHaveLength(1));
    expect(replies('job.rejected')[0].body).toMatchObject({ requestId: 'req-late', code: 'stopped' });
    expect(replies('job.accepted')).toEqual([]);
    expect(launched).toEqual([]);
    expect(stored.size).toBe(0);
  });

  // Story: Only the Mac that launched a job can stop it
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: another paired Mac stopping or pre-stopping this Mac's jobs
  it('ignores a stop from a paired Mac that is not the parent', async() => {
    const other = new LoopbackMacLink('X');
    LoopbackMacLink.connect(other, executor);
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(1));

    await stop(other, 'stop-x1', { remoteJobId: 'exec-1' });
    await stop(other, 'stop-x2', { requestId: 'req-2' });
    await drained();
    expect(stopped).toEqual([]);

    await spawn('req-2');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(2));
  });

  // Story: Unpairing a Mac stops the jobs it launched here, and leaves other Macs' jobs alone
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: a revoked Mac's agents continuing to run, or everyone's jobs being stopped
  it('stops the jobs of a revoked Mac only', async() => {
    const other = new LoopbackMacLink('X');
    LoopbackMacLink.connect(other, executor);
    other.handle('jobs', async() => {});
    await boot();
    await spawn('req-p');
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    await spawn('req-x', other);
    await vi.waitFor(() => expect(launched).toHaveLength(2));

    executor.revoke('P');

    await vi.waitFor(() => expect(stopped).toEqual(['exec-1#0']));
    expect(stored.get('exec-2').tasks[0].status).toBe('queued');
  });

  // Story: A check-in or result resent after a reconnect or restart shows up once here
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: resends getting new ids, so the parent gets duplicate check-ins and results
  it('resends check-ins and results under the same id so the parent gets each once', async() => {
    const { provider } = await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(1));
    const job = stored.get('exec-1');
    Object.assign(job.tasks[0], { status: 'completed', returnedAt: Date.now() });
    const result = { label: 'agent', status: 'completed', output: 'done', threadId: 't', contract: 'result' } as any;
    const receipt = {
      target: { jobId: 'exec-1', taskIndex: 0, parentThreadId: job.parentThreadId },
      checkin: { createdAt: 1_000, step: 1, summary: 'halfway', blockers: [], filesTouched: [] },
    } as any;

    // Two fresh forwarders stand for the app before and after a restart.
    for (let run = 0; run < 2; run++) {
      await new RemoteCheckinForwarder(links, provider.sender).forward(receipt);
      await provider.remoteCompletions.deliverPending(job, 0, result);
    }
    await vi.waitFor(async() => expect(await executor.pending('P')).toBe(0));
    await new Promise(resolve => setImmediate(resolve));

    expect(replies('job.checkin')).toHaveLength(1);
    expect(replies('job.result')).toHaveLength(1);
  });

  // Story: After the iMac app restarts, a job stopped before launch stays stopped
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10/AC11
  // Catches: restart recovery launching a tombstoned job, or forgetting a queued one
  it('relaunches queued jobs after a restart but never a stopped one', async() => {
    const first = await boot();
    await spawn('req-keep');
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    await spawn('req-stop');
    await vi.waitFor(() => expect(launched).toHaveLength(2));
    first.shutdown();
    // The stop was saved, then the app quit before acting on it.
    await inboxRows.insert({
      envelopeId: 'stop-saved', peerDeviceId: 'P', sequence: 99, type: 'job.stop', receivedAt: Date.now(),
      body: { v: 1, stopId: 'stop-saved', requestId: 'req-stop', parentDeviceId: 'P', mode: 'now', reason: 'test', sentAt: new Date().toISOString() },
    });
    launched = [];

    await boot();

    await vi.waitFor(() => expect(launched).toContain('exec-1'));
    await drained();
    expect(launched).toEqual(['exec-1']);
  });
});
