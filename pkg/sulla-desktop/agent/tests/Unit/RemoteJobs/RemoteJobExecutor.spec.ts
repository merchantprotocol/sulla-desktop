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
import { RemoteJobExecutorRepository } from '../../../app/Repositories/RemoteJobExecutorRepository';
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
  let cascaded: string[];
  let routed: { jobId: string; messageId: string; text: string }[];
  let holdClaims: boolean;
  let duringClaim: (() => Promise<void>) | undefined;
  const cleanups: (() => void)[] = [];
  /** Whether each paired Mac may use the executor Mac. undefined: its record has no grants field. */
  let useThisMac: Map<string, boolean | undefined>;

  /** Adds this Mac's one-way grant to the peer records the executor reads. Granted unless a test says otherwise. */
  function withGrants(link: LoopbackMacLink) {
    const read = link.peer.bind(link);
    const list = link.peers.bind(link);
    const decorate = (peer: any) => {
      const allowed = useThisMac.has(peer.deviceId) ? useThisMac.get(peer.deviceId) : true;
      return { ...peer, grants: allowed === undefined ? {} : { useThisMac: allowed } };
    };
    link.peer = id => { const peer = read(id); return peer && decorate(peer) };
    link.peers = () => list().map(decorate);
  }

  /** What the link does after the human changes a paired Mac's permissions. */
  const changeGrant = (deviceId: string, allowed: boolean) => {
    useThisMac.set(deviceId, allowed);
    (executor as any).emit({ type: 'peer-updated', peer: executor.peer(deviceId) });
  };

  const save = (job: any) => database.query(
    'UPDATE agent_jobs SET tasks = $2::jsonb WHERE job_id = $1', [job.jobId, JSON.stringify(job.tasks)]);

  /** The executor provider's job-change listener, as AgentStateService would call it. */
  let jobChanged: ((previous: any, next: any) => void) | undefined;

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
    // Same contract as JobStopService.stopCascade + AgentStateService.stopCascade: a settled job is left
    // alone, and the attribution and reason are recorded on the job only, never on its tasks.
    async stopJobCascade(jobId: string, principal?: { component?: string }, reason?: string) {
      cascaded.push(jobId);
      const job = stored.get(jobId);
      if (!['running', 'parked'].includes(job.status)) return 'already-finished';
      const previous = structuredClone(job);
      Object.assign(job, { status: 'stopped', stoppedBy: { system: principal?.component }, stopReason: reason });
      for (let i = 0; i < job.tasks.length; i++) {
        if (['queued', 'running', 'parked'].includes(job.tasks[i].status)) await jobs.stopJobTask(jobId, i);
      }
      // Only the grant path needs the state forwarder to hear about the stop.
      if (principal?.component === 'peer-grant-revoked') jobChanged?.(previous, job);
      return 'stopped';
    },
    async markTaskCompletionDelivered() {},
    // Same contract as AgentJobService: only a queued task can be claimed for launch.
    async claimQueuedRemoteTaskLaunch(jobId: string, taskIndex: number) {
      const job = stored.get(jobId);
      if (holdClaims || job.tasks[taskIndex].status !== 'queued') return undefined;
      job.tasks[taskIndex].status = 'running';
      await save(job);
      await duringClaim?.();
      return job;
    },
    ensureTaskAbortSignal() {},
    async failJob(_jobId: string, message: string) { throw new Error(message) },
  };

  /** One "app run" on the executor Mac. The launcher never resolves, like a long agent run. */
  async function boot(
    linkSource: () => LoopbackMacLink = () => executor,
    findBySlug: (slug: string) => Promise<any> = async slug => ({ slug, enabled: true, status: 'production' }),
  ) {
    const processor = new RemoteJobInboxProcessor(inboxRows);
    const provider = new RemoteJobServiceProvider({
      jobs: jobs as any,
      links,
      executorRepository,
      processor,
      states: { onJobChange: (listener: typeof jobChanged) => { jobChanged = listener; return () => {} } },
      wrapUp: { request: async() => [] },
      delivery: { registerRemoteParentRouter: () => {} },
      recovery: { registerPendingCompletionSink: () => {} },
      launcher: { launch: (request: any) => { launched.push(request.job.jobId); return new Promise<void>(() => {}) } },
      messages: { route: async(input: any) => { routed.push(input) } },
      agentResolver: { findBySlug },
      link: linkSource,
    } as any);
    const inbox = new RemoteJobInbox(inboxRows, linkSource);
    await provider.start();
    inbox.start(processor);
    const shutdown = () => { inbox.stop(); processor.stop(); provider.stop() };
    cleanups.push(shutdown);
    /** What AgentJobServiceProvider does on each later use of the remote-job services. */
    const rebind = async() => { await provider.start(); inbox.start(processor) };
    return { provider, shutdown, rebind };
  }

  /**
   * The stand-in link strands an envelope sent while the previous one is still being
   * handled, so each send waits until the executor has saved and consumed it.
   */
  const consumed = async(from: LoopbackMacLink) => vi.waitFor(
    async() => expect(await executor.pending(from.localDeviceId())).toBe(0), { interval: 5 });
  const deliver = async(from: LoopbackMacLink, type: string, body: object, options: { id: string }) => {
    await from.send('E', 'jobs', type, body, options);
    await consumed(from);
  };

  const spawn = (requestId: string, from = parent) => deliver(from, 'job.spawn', {
    v: 1,
    requestId,
    parent: { deviceId: from.localDeviceId(), jobId: 'parent-job', taskIndex: 0, threadId: 'thread-p', depth: 0 },
    task: { taskIndex: 0, prompt: 'synthetic task' },
  }, { id: `spawn-${ from.localDeviceId() }-${ requestId }` });

  const stop = (from: LoopbackMacLink, stopId: string, target: { remoteJobId?: string; requestId?: string }) => deliver(from, 'job.stop', {
    v: 1, stopId, ...target, parentDeviceId: from.localDeviceId(), mode: 'now', reason: 'test', sentAt: new Date().toISOString(),
  }, { id: stopId });

  const replies = (type: string) => received.filter(message => message.type === type);
  const unprocessed = () => database.query('SELECT envelope_id, error FROM remote_job_inbox WHERE processed_at IS NULL');
  const drained = () => vi.waitFor(async() => {
    expect(await unprocessed()).toEqual([]);
  });

  /** The pairing proof the inbox saved for the parent Mac's envelopes. */
  async function binding() {
    const [row] = await database.query('SELECT peer_epoch FROM remote_job_inbox WHERE peer_device_id = $1 LIMIT 1', ['P']);
    const peer = executor.peer('P')!;
    return { peerDeviceId: 'P', peerEpoch: row.peer_epoch as string, peerKeyFingerprint: peer.keyFingerprint, peerPairedAt: peer.pairedAt };
  }

  const message = (from: LoopbackMacLink, messageId: string, requestId: string, extra: object = {}) => deliver(from, 'job.message', {
    v: 1, parentDeviceId: from.localDeviceId(), requestId, messageId, text: `synthetic ${ messageId }`, fromLabel: 'parent', ...extra,
  }, { id: messageId });

  beforeAll(async() => { await database.initialize() }, 60_000);
  beforeEach(async() => {
    await database.query('TRUNCATE agent_job_remote_links, remote_job_inbox, agent_jobs CASCADE');
    stored = new Map();
    launched = [];
    stopped = [];
    cascaded = [];
    received = [];
    routed = [];
    holdClaims = false;
    duringClaim = undefined;
    parent = new LoopbackMacLink('P');
    executor = new LoopbackMacLink('E');
    useThisMac = new Map();
    withGrants(executor);
    LoopbackMacLink.connect(parent, executor);
    parent.handle('jobs.reply', async(envelope: any) => { received.push({ type: envelope.type, id: envelope.id, body: envelope.body }) });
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

  // Story: Spawning on the iMac without naming an agent uses the default agent, like a local spawn
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8
  // Catches: the built-in default agent being rejected as unknown because it has no stored definition
  it('runs the default agent when no agent is named and it has no stored definition', async() => {
    await boot(undefined, async slug => slug === 'sulla-desktop' ? null : { slug, enabled: true, status: 'production' });
    await spawn('req-default');
    await drained();

    await vi.waitFor(() => expect(launched).toEqual(['exec-1']));
    expect(replies('job.rejected')).toEqual([]);
    expect(replies('job.accepted')).toHaveLength(1);
    expect(stored.get('exec-1').tasks[0].agentId).toBe('sulla-desktop');
  });

  // Story: The iMac never starts a second Heartbeat for a paired Mac
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8
  // Catches: the default-agent fallback also letting a named Heartbeat through
  it('still refuses a named Heartbeat when the default agent has no stored definition', async() => {
    await boot(undefined, async slug => slug === 'sulla-desktop' ? null : { slug, enabled: true, status: 'production' });
    await deliver(parent, 'job.spawn', {
      v: 1,
      requestId: 'req-heartbeat',
      parent: { deviceId: 'P', jobId: 'parent-job', taskIndex: 0, threadId: 'thread-p', depth: 0 },
      task: { taskIndex: 0, prompt: 'synthetic task', agentId: 'heartbeat' },
    }, { id: 'spawn-P-req-heartbeat' });
    await drained();

    await vi.waitFor(() => expect(replies('job.rejected')).toHaveLength(1));
    expect(replies('job.rejected')[0].body).toMatchObject({ requestId: 'req-heartbeat', code: 'heartbeat_singleton' });
    expect(launched).toEqual([]);
    expect(stored.size).toBe(0);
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
    other.handle('jobs.reply', async() => {});
    await boot();
    await spawn('req-p');
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    await spawn('req-x', other);
    await vi.waitFor(() => expect(launched).toHaveLength(2));

    executor.revoke('P');

    await vi.waitFor(() => expect(stopped).toEqual(['exec-1#0']));
    expect(stored.get('exec-2').tasks[0].status).toBe('running');
  });

  // Story: A paired Mac can't run agents here until this Mac's owner allows it
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: pairing alone, or a record saved without the grants field, letting a peer launch work here
  it.each([['switched off', false], ['missing', undefined]])('rejects a spawn as not_granted when the grant is %s', async(_name, allowed) => {
    useThisMac.set('P', allowed);
    await boot();
    await spawn('req-1');
    await drained();

    await vi.waitFor(() => expect(replies('job.rejected')).toHaveLength(1));
    expect(replies('job.rejected')[0].body).toMatchObject({ requestId: 'req-1', code: 'not_granted' });
    expect(replies('job.accepted')).toEqual([]);
    expect(launched).toEqual([]);
    expect(stored.size).toBe(0);
  });

  // Story: A paired Mac without the grant can't steer, stop or read back jobs here
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: only spawn being gated, so message, stop or sync still reach a job
  it('refuses message, stop and sync from a Mac that is not granted', async() => {
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    stored.get('exec-1').tasks[0].status = 'completed';
    useThisMac.set('P', false);

    await message(parent, 'm-1', 'req-1');
    await stop(parent, 'stop-1', { remoteJobId: 'exec-1', requestId: 'req-1' } as any);
    await deliver(parent, 'job.sync', {
      v: 1, requestId: 'req-1', remoteJobId: 'exec-1', parentDeviceId: 'P', parentJobId: 'parent-job', parentTaskIndex: 0,
    }, { id: 'sync-1' });
    await drained();

    expect(routed).toEqual([]);
    expect(stopped).toEqual([]);
    expect(replies('job.result')).toEqual([]);
    expect(replies('job.sync')).toEqual([]);
    expect(replies('job.rejected').length).toBeGreaterThan(0);
    expect(replies('job.rejected').every(m => m.body.requestId === 'req-1' && m.body.code === 'not_granted')).toBe(true);
  });

  // Story: Switching a Mac's permission off stops what it is running here
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: a revoked grant only blocking new spawns while the running agent carries on
  it('stops the running job when the grant is revoked, tells the parent once, and refuses later commands', async() => {
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toHaveLength(1));

    changeGrant('P', false);
    changeGrant('P', false);
    await vi.waitFor(() => expect(stopped).toEqual(['exec-1#0']));

    // #4971: the withdrawal reaches the parent as a not_granted rejection (it was a 'lost' state before).
    const told = () => replies('job.rejected').filter(m => String(m.body.message).includes('withdrew its grant'));
    await vi.waitFor(() => expect(told()).toHaveLength(1));
    expect(told()[0].body).toMatchObject({ requestId: 'req-1', code: 'not_granted' });

    await message(parent, 'm-after', 'req-1');
    await spawn('req-2');
    await drained();
    expect(routed).toEqual([]);
    expect(launched).toEqual(['exec-1']);
    expect(replies('job.rejected').map(m => m.body.code)).toContain('not_granted');
    expect(told()).toHaveLength(1);
    expect(replies('job.stopped')).toEqual([]);
    expect(replies('job.result')).toEqual([]);
  });

  // Story: Letting the iMac use this Mac doesn't let this Mac use the iMac
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: the grant being read from the sender's side, or treated as two-way
  it('does not take the sender granting this Mac as permission in the other direction', async() => {
    useThisMac.set('P', false);
    const read = parent.peer.bind(parent);
    parent.peer = id => { const peer = read(id); return peer && ({ ...peer, grants: { useThisMac: true } } as any) };
    await boot();
    await spawn('req-1');
    await drained();

    await vi.waitFor(() => expect(replies('job.rejected')).toHaveLength(1));
    expect(replies('job.rejected')[0].body).toMatchObject({ code: 'not_granted' });
    expect(launched).toEqual([]);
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
    holdClaims = true; // the app quits before either job reaches the runner
    const first = await boot();
    await spawn('req-keep');
    await spawn('req-stop');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(2));
    await drained();
    first.shutdown();
    // The stop was saved, then the app quit before acting on it.
    await inboxRows.insert({
      envelopeId: 'stop-saved', ...await binding(), sequence: 99, type: 'job.stop', receivedAt: Date.now(),
      body: { v: 1, stopId: 'stop-saved', requestId: 'req-stop', parentDeviceId: 'P', mode: 'now', reason: 'test', sentAt: new Date().toISOString() },
    });
    holdClaims = false;

    await boot();

    await vi.waitFor(() => expect(launched).toContain('exec-1'));
    await drained();
    expect(launched).toEqual(['exec-1']);
  });

  // Story: A Mac that was unpaired or re-paired cannot use work it saved under the old pairing
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: a saved spawn, message or stop acting after the pairing key or pairing time changed
  it.each([
    ['key fingerprint', { peerKeyFingerprint: 'fp-old' }],
    ['pairing time', { peerPairedAt: 1 }],
    ['epoch', { peerEpoch: 'epoch-old' }],
  ])('ignores saved work whose %s does not match the pairing', async(label, stale) => {
    const first = await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toEqual(['exec-1']));
    const current = await binding();
    first.shutdown();
    const save = (type: string, envelopeId: string, sequence: number, body: object) => inboxRows.insert({
      envelopeId, ...current, ...stale, sequence, type, receivedAt: Date.now(), body: { v: 1, parentDeviceId: 'P', requestId: 'req-1', ...body },
    });
    await save('job.message', `stale-message-${ label }`, 97, { messageId: 'm-stale', text: 'synthetic', fromLabel: 'parent' });
    await save('job.stop', `stale-stop-${ label }`, 98, { stopId: 'stop-stale', mode: 'now', reason: 'test', sentAt: new Date().toISOString() });

    await boot();
    await drained();

    expect(routed).toEqual([]);
    expect(stopped).toEqual([]);
    expect(replies('job.stopped')).toEqual([]);
  });

  // Story: A spawn id can never be reused to run different work
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: a replayed request id with another brief launching a second agent or being silently accepted
  it('rejects a different brief under the same request id as request_conflict', async() => {
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toEqual(['exec-1']));

    await deliver(parent, 'job.spawn', {
      v: 1,
      requestId: 'req-1',
      parent: { deviceId: 'P', jobId: 'parent-job', taskIndex: 0, threadId: 'thread-p', depth: 0 },
      task: { taskIndex: 0, prompt: 'different synthetic task' },
    }, { id: 'spawn-replayed-differently' });

    await vi.waitFor(() => expect(replies('job.rejected')).toHaveLength(1));
    expect(replies('job.rejected')[0].body).toMatchObject({ requestId: 'req-1', code: 'request_conflict' });
    await drained();
    expect(launched).toEqual(['exec-1']);
    expect(stored.size).toBe(1);
    expect(replies('job.accepted')).toHaveLength(1);
  });

  // Story: A message or stop from the parent reaches the one job it was meant for
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9/AC11
  // Catches: steering or stopping a sibling job, another Mac's job, or losing the stop receipt
  it('routes a message and a stop to the job named by the parent and request id', async() => {
    const other = new LoopbackMacLink('X');
    LoopbackMacLink.connect(other, executor);
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    await spawn('req-2');
    await vi.waitFor(() => expect(launched).toHaveLength(2));

    await message(other, 'm-other', 'req-2');
    await message(parent, 'm-wrong-job', 'req-2', { remoteJobId: 'exec-1' });
    await message(parent, 'm-good', 'req-2');
    await vi.waitFor(() => expect(routed).toEqual([expect.objectContaining({ jobId: 'exec-2', messageId: 'm-good', text: 'synthetic m-good' })]));
    await drained();
    expect(routed).toHaveLength(1);

    await stop(parent, 'stop-2', { requestId: 'req-2' });
    await vi.waitFor(() => expect(replies('job.stopped')).toHaveLength(1));
    expect(replies('job.stopped')[0].body).toMatchObject({ stopId: 'stop-2', requestId: 'req-2', remoteJobId: 'exec-2' });
    expect(stopped).toEqual(['exec-2#0']);
    expect(stored.get('exec-1').tasks[0].status).toBe('running');
  });

  // Story: A stop that lands while the job is being started still prevents the agent from running
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: the agent launching after Jonathon already pressed stop
  it('does not launch a job whose stop arrives during the queued to running claim', async() => {
    await boot();
    duringClaim = async() => {
      duringClaim = undefined;
      await inboxRows.insert({
        envelopeId: 'stop-racing', ...await binding(), sequence: 99, type: 'job.stop', receivedAt: Date.now(),
        body: { v: 1, stopId: 'stop-racing', requestId: 'req-1', parentDeviceId: 'P', mode: 'now', reason: 'test', sentAt: new Date().toISOString() },
      });
    };

    await spawn('req-1');

    await vi.waitFor(() => expect(stopped).toEqual(['exec-1#0']));
    await new Promise(resolve => setImmediate(resolve));
    expect(launched).toEqual([]);
  });

  // Story: A "stop now" from this Mac also stops the sub-agents the iMac agent started
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, parent-stop cascade
  // Catches: a stop that names a task index ending only that task and orphaning its children
  it('stops the whole job tree on the iMac when the stop names a task', async() => {
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(1));

    await parent.send('E', 'jobs', 'job.stop', {
      v: 1, stopId: 'stop-tree', requestId: 'req-1', remoteJobId: 'exec-1', taskIndex: 0,
      parentDeviceId: 'P', mode: 'now', reason: 'test', sentAt: new Date().toISOString(),
    }, { id: 'stop-tree' });

    await vi.waitFor(() => expect(replies('job.stopped')).toHaveLength(1));
    expect(cascaded).toEqual(['exec-1']);
  });

  // Story: After this Mac restarts, a job the iMac no longer has is reported, not waited on forever
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: the iMac staying silent about a vanished job, leaving the parent parked for good
  it('answers a sync for a job it no longer has with known:false', async() => {
    await boot();
    await spawn('req-1');
    await vi.waitFor(() => expect(replies('job.accepted')).toHaveLength(1));
    stored.delete('exec-1');

    await parent.send('E', 'jobs', 'job.sync', {
      v: 1, requestId: 'req-1', remoteJobId: 'exec-1', parentDeviceId: 'P', parentJobId: 'parent-job', parentTaskIndex: 0,
    }, { id: 'sync-1' });

    await vi.waitFor(() => expect(replies('job.sync')).toHaveLength(1));
    expect(replies('job.sync')[0].body).toMatchObject({ requestId: 'req-1', parentJobId: 'parent-job', known: false });
  });

  // Story: Unpairing still stops remote work when the Mac link is installed after the app has started
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: listeners left bound to the placeholder link, so spawns and revocation on the real link are ignored
  it('moves its listeners to the link installed after startup', async() => {
    let current = new LoopbackMacLink('E');
    const { rebind } = await boot(() => current);
    current = executor;
    await rebind();

    await spawn('req-1');
    await vi.waitFor(() => expect(launched).toEqual(['exec-1']));
    executor.revoke('P');

    await vi.waitFor(() => expect(stopped).toEqual(['exec-1#0']));
  });
});
