// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Exited agent containers are cleaned up: every spawn or wake creates a new
// sulla-agent-<job>-<task>-<gen> container, and the replaced generations used
// to stay forever and fill the VM data disk. A full lifecycle pass (real
// pruner, policy, supersession index, gated remover and git-safety gate) over
// a fake Docker. The agent checkout and its unpushed commits live in the
// container's writable layer, so `docker rm -v` would destroy them: a
// container is only removed when its own git-state receipt proves every repo
// clean. Unpushed, missing, stale or foreign receipts keep the container.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKSPACE_GIT_STATE_RECEIPT_VERSION } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentContainerGitSafetyGate } from '@pkg/main/agentContainerPrune/AgentContainerGitSafetyGate';
import type { AgentContainerInventoryPort } from '@pkg/main/agentContainerPrune/AgentContainerInventory';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import { AgentContainerOwnerLivenessGuard, type AgentContainerOwnerLivenessSources } from '@pkg/main/agentContainerPrune/AgentContainerOwnerLivenessGuard';
import type { AgentContainerDependencyReclaimerPort, AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';
import { AgentContainerPruneConfig } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import {
  AgentContainerRecoveryBackupBackoffStore,
  type AgentContainerRecoveryBackupBackoffPort,
} from '@pkg/main/agentContainerPrune/AgentContainerPrunePersistence';
import { AgentContainerPruner, type AgentContainerPruneLogger } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import type {
  AgentContainerInventoryItem,
  AgentContainerJobState,
  AgentWorkspaceGitState,
  AgentWorkspaceGitStateReading,
  DiskUsageSnapshot,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentContainerRemover, type AgentContainerRecoveryBackupPort } from '@pkg/main/agentContainerPrune/AgentContainerRemover';
import { AgentContainerRecoveryBackupError } from '@pkg/main/agentContainerPrune/AgentContainerRecoveryBackup';
import { StoppedAgentContainerRunAnswerCache } from '@pkg/main/agentContainerPrune/StoppedAgentContainerRunAnswerCache';
import type { StoppedAgentContainerGitStatePort } from '@pkg/main/agentContainerPrune/StoppedAgentContainerGitStateProbe';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const GB = 1024 ** 3;
const TOTAL = 100 * GB;
const RUNNING: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'running' };
const PARKED: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'parked' };
const COMPLETED: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'completed' };
const FAILED: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };
const STOPPED: AgentContainerJobState = { status: 'found', jobStatus: 'stopped', taskStatus: 'stopped' };
const BLOCKED: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'blocked' };
const LOST: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'lost' };
const SETTINGS: AgentContainerLifecycleSettings = {
  enabled:                   true,
  idleRetentionMs:           24 * HOUR,
  lowDiskTriggerFreeBytes:   8 * GB,
  lowDiskTargetFreeBytes:    15 * GB,
  terminalGraceMs:           6 * HOUR,
  recoveryGraceMs:           6 * HOUR,
  lowDiskGraceMs:            1 * HOUR,
  supersededGraceMs:         6 * HOUR,
  lowDiskTriggerUsedPercent: 85,
};

/** One generation of an agent container, exited `idleMs` ago unless overridden. */
function generation(id: string, jobId: string, idleMs: number, overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  const hash = createHash('sha256').update(jobId).digest('hex').slice(0, 32);
  return {
    id,
    name:   `sulla-agent-${ jobId }-0-${ id }`,
    labels: {
      'com.sulla.workload':    'agent', 'com.sulla.job-id': jobId, 'com.sulla.task-index': '0',
      'com.sulla.thread-id':   `thread-${ jobId }`, 'com.sulla.launch-kind': 'delegated',
      'com.sulla.persistence-hash': hash,
      'com.sulla.subject':     'user-1', 'com.sulla.device-id': 'device-1', 'com.sulla.agent-id': 'sonnet-worker',
      'com.sulla.workspace-mode': 'container-local-v1', 'com.sulla.capability-jti': `jti-${ id }`,
    },
    running:         false,
    status:          'exited',
    finishedAtMs:    NOW - idleMs,
    createdAtMs:     NOW - idleMs - MIN,
    startedAt:       new Date(NOW - idleMs - MIN).toISOString(),
    finishedAt:      new Date(NOW - idleMs).toISOString(),
    sizeRwBytes:     GB,
    persistenceHash: hash,
    ...overrides,
  };
}

/** One generation of a top-level chat container: job `chat-<thread>`, launch kind chat, thread label = thread id. */
function chatGeneration(id: string, threadId: string, idleMs: number, overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  const base = generation(id, `chat-${ threadId }`, idleMs);
  return {
    ...base,
    labels: { ...base.labels, 'com.sulla.thread-id': threadId, 'com.sulla.launch-kind': 'chat', 'com.sulla.persistence-kind': 'conversation' },
    ...overrides,
  };
}

function live(id: string, jobId: string, createdAgoMs: number): AgentContainerInventoryItem {
  return generation(id, jobId, 0, { running: true, status: 'running', finishedAtMs: null, finishedAt: null, createdAtMs: NOW - createdAgoMs });
}

/**
 * Docker + guest stand-in: removing a container frees its writable layer on the VM disk, and
 * `<conversations>/<hash>/.workspace-git-state.json` holds one receipt per persistence hash (the
 * last generation of that hash to stop wrote it).
 */
class FakeDocker implements AgentContainerInventoryPort, AgentContainerOwnerLivenessSources {
  readonly containers = new Map<string, AgentContainerInventoryItem>();
  /** Epic B live-runtime signals the R0 guard reads (empty = nothing live in memory). */
  readonly liveJtis = new Set<string>();
  readonly boundThreads = new Set<string>();
  readonly boundJobs = new Set<string>();
  readonly recoveringThreads = new Set<string>();
  readonly executingThreads = new Set<string>();
  /** The runtime registry is still rehydrating after an app start. */
  rehydrating = false;
  livenessFails = false;
  readonly jobs = new Map<string, AgentContainerJobState>();
  readonly threads = new Map<string, AgentContainerJobState>();
  /** Chat threads that still own a nonterminal delegated job. */
  readonly activeChatThreads = new Set<string>();
  /** Chat threads whose activity lookup throws (Postgres unavailable). */
  readonly failingChatThreads = new Set<string>();
  readonly receipts = new Map<string, AgentWorkspaceGitStateReading>();
  readonly removed: string[] = [];
  readonly reclaimed: string[] = [];
  freeBytes = 60 * GB;
  onInspect?: (id: string) => void;
  onRemove?: (id: string) => void;

  hasLiveLifecycle(jti: string): boolean {
    if (this.livenessFails) throw new Error('liveness source unavailable');
    return this.liveJtis.has(jti);
  }

  runtimeBound(owner: { jobId: string } | { threadId: string }): boolean | undefined {
    if (this.rehydrating) return undefined;
    return 'jobId' in owner ? this.boundJobs.has(owner.jobId) : this.boundThreads.has(owner.threadId);
  }

  isRecovering(threadId: string): boolean {
    return this.recoveringThreads.has(threadId);
  }

  async isExecutionOwned(threadId: string): Promise<boolean> {
    return this.executingThreads.has(threadId);
  }

  /** The receipt `container` writes when it stops, with every repo clean unless overridden. */
  receipt(container: AgentContainerInventoryItem, overrides: Partial<AgentWorkspaceGitState> = {}): this {
    const hash = container.persistenceHash ?? '';
    this.receipts.set(hash, {
      gitState: {
        version:         WORKSPACE_GIT_STATE_RECEIPT_VERSION,
        checkedAt:       container.finishedAtMs ?? NOW,
        containerName:   container.name,
        jobId:           container.labels['com.sulla.job-id'] ?? null,
        taskIndex:       0,
        persistenceKind: 'delegated',
        repos:           [{ path: '/workspace/repo', branch: 'feature', head: 'abc123', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/feature' }],
        error:           null,
        ...overrides,
      },
    });
    return this;
  }

  /** Adds the container with a clean receipt of its own. */
  addClean(container: AgentContainerInventoryItem, state?: AgentContainerJobState): this {
    return this.add(container, state).receipt(container);
  }

  async readGitStates(hashes: string[]): Promise<Map<string, AgentWorkspaceGitStateReading>> {
    return new Map(hashes.flatMap(hash => (this.receipts.has(hash) ? [[hash, this.receipts.get(hash)!] as const] : [])));
  }

  add(container: AgentContainerInventoryItem, state?: AgentContainerJobState): this {
    this.containers.set(container.id, container);
    if (state) this.jobs.set(container.labels['com.sulla.job-id'], state);
    return this;
  }

  async listAgentContainers(): Promise<AgentContainerInventoryItem[]> {
    return [...this.containers.values()].filter(item => item.labels['com.sulla.workload'] === 'agent').map(item => ({ ...item }));
  }

  async inspect(id: string): Promise<AgentContainerInventoryItem> {
    this.onInspect?.(id);
    const found = this.containers.get(id);
    if (!found) throw new Error(`No such container: ${ id }`);
    return { ...found };
  }

  async removeStopped(id: string): Promise<void> {
    this.onRemove?.(id);
    const found = this.containers.get(id);
    if (!found) throw new Error(`No such container: ${ id }`);
    if (found.running) throw new Error(`cannot remove running container ${ id }`);
    this.containers.delete(id);
    this.removed.push(id);
    this.freeBytes += found.sizeRwBytes ?? 0;
  }

  snapshot(): DiskUsageSnapshot {
    const reading = { ok: true as const, reading: { usedPercent: 100 * (1 - this.freeBytes / TOTAL), totalBytes: TOTAL, freeBytes: this.freeBytes } };
    return { vmData: reading, dockerRoot: reading, macData: { ok: true, reading: { usedPercent: 40, totalBytes: TOTAL, freeBytes: 60 * GB } } };
  }
}

const silent = { info: () => {}, warn: () => {}, error: () => {} };

/** Dependency reclaim stand-in: frees `bytesPerContainer` from each stopped container's caches. */
function reclaimer(docker: FakeDocker, bytesPerContainer: number): AgentContainerDependencyReclaimerPort {
  return {
    reclaim: async target => {
      docker.reclaimed.push(target.containerName);
      docker.freeBytes += bytesPerContainer;
      return { bytesFreed: bytesPerContainer, removedPaths: bytesPerContainer ? ['/workspace/repo/node_modules'] : [] };
    },
  };
}

function pruner(
  docker: FakeDocker,
  settings: AgentContainerLifecycleSettings = SETTINGS,
  reclaim?: AgentContainerDependencyReclaimerPort,
  stoppedProbe?: Partial<StoppedAgentContainerGitStatePort>,
  recoveryBackup?: AgentContainerRecoveryBackupPort,
  options: {
    now?: () => number;
    logger?: AgentContainerPruneLogger;
    recoveryBackupBackoff?: AgentContainerRecoveryBackupBackoffPort;
  } = {},
): AgentContainerPruner {
  // Default offline port: the docker-diff listing finds exactly the receipt's repos (so a clean receipt cross-checks), and the full probe proves nothing.
  const port: StoppedAgentContainerGitStatePort = {
    probe:        stoppedProbe?.probe ?? (async() => ({ state: 'unknown' as const, detail: 'no offline proof in this test' })),
    listGitRoots: stoppedProbe?.listGitRoots ?? (async container => ({
      state: 'listed' as const,
      roots: (docker.receipts.get(container.persistenceHash ?? '')?.gitState?.repos ?? []).map(repo => repo.path),
    })),
  };
  const logger = options.logger ?? silent;
  const now = options.now ?? (() => NOW);
  const gitSafety = new AgentContainerGitSafetyGate({ directories: docker, stoppedProbe: port });
  const remover = new AgentContainerRemover({
    inventory: docker,
    gate: new AgentWorkspaceRemovalGate(),
    logger,
    gitSafety,
    recoveryBackup,
    recoveryBackupBackoff: options.recoveryBackupBackoff,
  });
  let held = false;
  return new AgentContainerPruner({
    inventory: docker,
    jobs:      {
      getTaskState:         async jobId => docker.jobs.get(jobId) ?? { status: 'unknown' },
      getTaskStateByThread: async threadId => docker.threads.get(threadId) ?? { status: 'unknown' },
      hasActiveChildJob:    async threadId => {
        if (docker.failingChatThreads.has(threadId)) throw new Error('postgres unavailable');
        return docker.activeChatThreads.has(threadId);
      },
    },
    policy:    new AgentContainerPruneEligibilityPolicy(settings.idleRetentionMs),
    usage:     { read: async() => docker.snapshot() },
    results:   { read: async() => undefined, save: async() => {} },
    lock:      { tryAcquire: async() => (held ? false : (held = true)), release: async() => { held = false } },
    logger,
    config:    new AgentContainerPruneConfig(settings.idleRetentionMs, 90),
    now,
    lifecycle: { settings, policy: new AgentContainerLifecyclePolicy(settings), remover, reclaimer: reclaim, concurrency: 2 },
    liveness:  new AgentContainerOwnerLivenessGuard(docker),
  });
}

let docker: FakeDocker;
beforeEach(() => { docker = new FakeDocker() });

describe('superseded generations are removed only with their own clean receipt', () => {
  // risk: disk full — a replaced generation whose own receipt proves it clean is never resumed and goes, even though its job is running.
  // risk: data loss — an older generation whose receipt was overwritten by a newer one may hold the only copy of its work; kept.
  it('removes a clean replaced generation, keeps one whose receipt belongs to a newer generation', async() => {
    const g1 = generation('g1', 'agent-job-1', 8 * HOUR);
    const g2 = generation('g2', 'agent-job-1', 7 * HOUR);
    docker.add(g1).add(g2).receipt(g2).add(live('g3', 'agent-job-1', HOUR), RUNNING);
    docker.jobs.set('agent-job-1', COMPLETED);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['g2']);
    expect(docker.containers.has('g1')).toBe(true);
    expect(docker.containers.has('g3')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['superseded']);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
  });

  // risk: data loss — chat generations share one hash; the older one's receipt is the newer one's, so its git state is
  // unknown and, with no recovery backup wired, it stays; the newest chat container is still inside its grace.
  it('keeps a replaced chat generation whose receipt was overwritten, and the young newest chat container', async() => {
    const c2 = chatGeneration('c2', 'thread_1', 30 * MIN);
    docker.add(chatGeneration('c1', 'thread_1', 7 * HOUR)).addClean(c2);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
    expect(result.skippedCounts['idle-chat-grace-not-met']).toBe(1);
  });

  // risk: data loss — a replacement that never started (created) or a generation still in its grace does not unseat the resumable one.
  it('keeps a generation whose replacement never started, and one inside the superseded grace', async() => {
    docker
      .addClean(generation('p1', 'agent-job-2', 2 * HOUR), PARKED)
      .add(generation('p2', 'agent-job-2', 0, { status: 'created', startedAt: '0001-01-01T00:00:00Z', createdAtMs: NOW - MIN, finishedAtMs: NOW - MIN }))
      .addClean(generation('q1', 'agent-job-3', 5 * MIN))
      .add(live('q2', 'agent-job-3', MIN), RUNNING);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['job-not-terminal']).toBe(1);
  });

  // risk: data loss — a "newer" generation of a different subject/device/agent/org is not the same agent; recovery would still resume the older one.
  it.each([
    ['subject', { 'com.sulla.subject': 'user-2' }],
    ['device', { 'com.sulla.device-id': 'device-2' }],
    ['agent', { 'com.sulla.agent-id': 'opus-worker' }],
    ['org', { 'com.sulla.org-id': 'org-2' }],
    ['legacy workspace mode', { 'com.sulla.workspace-mode': 'legacy' }],
    ['missing capability jti', { 'com.sulla.capability-jti': '' }],
  ])('does not treat a newer generation with a different %s as a replacement', async(_label, labels) => {
    const old = generation('old', 'agent-job-4', 2 * HOUR);
    const newer = live('new', 'agent-job-4', HOUR);
    docker.addClean(old, PARKED).add({ ...newer, labels: { ...newer.labels, ...labels } });

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['job-parked']).toBe(1);
  });

  // risk: data loss — the index is built at pass start; if the replacement is gone by removal time, the older chat
  // generation is the resumable one again and its thread is busy, so it is kept.
  it('re-checks under the gate that the replacing chat generation still exists', async() => {
    docker.addClean(chatGeneration('old', 'thread_5', 7 * HOUR)).add(live('new', 'chat-thread_5', HOUR));
    docker.containers.set('new', { ...docker.containers.get('new')!, labels: { ...chatGeneration('new', 'thread_5', 0).labels } });
    docker.activeChatThreads.add('thread_5');
    docker.onInspect = id => { if (id === 'old') docker.containers.delete('new') };

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('old')).toBe(true);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
  });
});

describe('top-level chat containers are removed once idle or superseded, with the same Git safety', () => {
  const backups = (log: string[], fail = false): AgentContainerRecoveryBackupPort => ({
    create: async container => {
      log.push(`backup:${ container.id }`);
      if (fail) throw new Error('disk full while writing the bundle');
      return { path: `/mnt/data/sulla-agent-recovery-backups/${ container.id }`, repositories: 1 };
    },
    discard: async path => { log.push(`discard:${ path.split('/').pop() }`) },
  });

  // risk: disk full — an exited chat container whose thread owns no live work is removed after the 6 h grace; data loss — not before.
  it('removes an idle chat container exited 7 h and keeps one exited 5 h', async() => {
    docker.addClean(chatGeneration('old', 'thread_old', 7 * HOUR)).addClean(chatGeneration('young', 'thread_young', 5 * HOUR));

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['old']);
    expect(result.removed).toEqual([expect.objectContaining({ id: 'old', jobId: 'chat-thread_old', reason: 'idle-chat' })]);
    expect(result.skippedCounts['idle-chat-grace-not-met']).toBe(1);
  });

  // risk: data loss — a chat whose delegated job is still running will be woken by its result; its container stays however old.
  it('keeps the exited container of a chat that still owns a nonterminal delegated job', async() => {
    docker.addClean(chatGeneration('busy', 'thread_busy', 30 * HOUR));
    docker.activeChatThreads.add('thread_busy');

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['chat-thread-active']).toBe(1);
  });

  // risk: data loss — when the thread's activity cannot be read (Postgres down) or its labels disagree, nothing is removed.
  it('keeps chat containers whose thread state is unreadable or mislabelled', async() => {
    docker.addClean(chatGeneration('unread', 'thread_unread', 30 * HOUR));
    const mislabelled = chatGeneration('mis', 'thread_mis', 30 * HOUR);
    docker.addClean({ ...mislabelled, labels: { ...mislabelled.labels, 'com.sulla.thread-id': 'another-thread' } });
    docker.failingChatThreads.add('thread_unread');

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['chat-thread-state-unknown']).toBe(2);
  });

  // risk: disk full — older generations of one thread are never resumed again, so they go after the grace even while
  // the thread is busy in its newest container; data loss — their unproven Git work is backed up first.
  it('removes older duplicate generations of a busy thread after a verified backup and keeps the running one', async() => {
    const log: string[] = [];
    docker.onRemove = id => { log.push(`rm:${ id }`) };
    docker.add(chatGeneration('g1', 'thread_dup', 9 * HOUR)).add(chatGeneration('g2', 'thread_dup', 8 * HOUR));
    docker.add({ ...chatGeneration('g3', 'thread_dup', 0), running: true, status: 'running', finishedAtMs: null, finishedAt: null, createdAtMs: NOW - HOUR });
    docker.activeChatThreads.add('thread_dup');

    const result = await pruner(docker, SETTINGS, undefined, undefined, backups(log)).runScheduledPass();

    expect([...docker.removed].sort()).toEqual(['g1', 'g2']);
    expect(docker.containers.has('g3')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['superseded', 'superseded']);
    expect(result.removed.every(item => item.backupPath?.startsWith('/mnt/data/sulla-agent-recovery-backups/'))).toBe(true);
    for (const id of ['g1', 'g2']) expect(log.indexOf(`backup:${ id }`)).toBeLessThan(log.indexOf(`rm:${ id }`));
    expect(result.skippedCounts['container-running']).toBe(1);
  });

  // risk: data loss — an idle chat with unpushed commits is backed up (and verified) before docker rm -v.
  it('backs up an idle chat container with unpushed work before removing it', async() => {
    const log: string[] = [];
    docker.onRemove = id => { log.push(`rm:${ id }`) };
    const container = chatGeneration('dirty', 'thread_dirty', 7 * HOUR);
    docker.add(container).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'b', dirtyFiles: 0, unpushedCommits: 2, upstream: 'origin/feature' }],
    });

    const result = await pruner(docker, SETTINGS, undefined, undefined, backups(log)).runScheduledPass();

    expect(log).toEqual(['backup:dirty', 'rm:dirty']);
    expect(result.removed).toEqual([expect.objectContaining({ id: 'dirty', backupPath: '/mnt/data/sulla-agent-recovery-backups/dirty' })]);
  });

  // risk: data loss — a failed backup never authorises removal of unpushed chat work.
  it('keeps an idle chat container with unpushed work when the backup fails', async() => {
    const log: string[] = [];
    const container = chatGeneration('dirty', 'thread_dirty', 7 * HOUR);
    docker.add(container).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'b', dirtyFiles: 3, unpushedCommits: 0, upstream: 'origin/feature' }],
    });

    const result = await pruner(docker, SETTINGS, undefined, undefined, backups(log, true)).runScheduledPass();

    expect(log).toEqual(['backup:dirty']);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty')).toBe(true);
    expect(result.skippedCounts['recovery-backup-failed']).toBe(1);
  });

  // risk: data loss — a running chat container is never removed, idle thread or not.
  it('never removes a running chat container', async() => {
    docker.freeBytes = 3 * GB;
    docker.add({ ...chatGeneration('live', 'thread_live', 0), running: true, status: 'running', finishedAtMs: null, finishedAt: null });

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['container-running']).toBe(1);
  });
});

describe('terminal jobs wait their grace, then need a clean receipt', () => {
  // risk: data loss — a completed job's writable container layer stays for the full six-hour recovery window.
  it('removes a clean completed job container idle 7 h and keeps one idle 5 h', async() => {
    docker.addClean(generation('old', 'agent-job-old', 7 * HOUR), COMPLETED).addClean(generation('young', 'agent-job-young', 5 * HOUR), COMPLETED);

    await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['old']);
    expect(docker.containers.has('young')).toBe(true);
  });

  // risk: data loss — blocked, failed, lost and stopped tasks are recovery sources: kept for 6 h so a human can act, then only removed when clean.
  it.each([['failed', FAILED], ['stopped', STOPPED]] as const)(
    'keeps a %s task container idle 5 h and removes a clean one idle 7 h', async(_label, state) => {
      docker.addClean(generation('old', 'agent-job-old', 7 * HOUR), state).addClean(generation('young', 'agent-job-young', 5 * HOUR), state);

      await pruner(docker).runScheduledPass();

      expect(docker.removed).toEqual(['old']);
      expect(docker.containers.has('young')).toBe(true);
    });

  // risk: disk full — a job row deleted by retention (only ever terminal, settled jobs) would otherwise pin its container forever;
  // data loss — it is trusted only after the full 24 h idle retention.
  it('removes a clean container whose job row is gone after 24 h idle and keeps one idle 10 h', async() => {
    const missing: AgentContainerJobState = { status: 'missing-job' };
    docker.addClean(generation('gone', 'agent-job-gone', 30 * HOUR), missing).addClean(generation('recent', 'agent-job-recent', 10 * HOUR), missing);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['gone']);
    expect(result.skippedCounts['job-record-missing-too-young']).toBe(1);
  });

  // risk: recovery data loss — a returned-blocked container becomes reapable after its longer recovery grace.
  it('reaps a returned-blocked container after recovery grace', async() => {
    const settings = { ...SETTINGS, terminalGraceMs: HOUR, recoveryGraceMs: 6 * HOUR };
    docker.addClean(generation('blocked-done', 'agent-job-blocked-done', 7 * HOUR), BLOCKED);

    const result = await pruner(docker, settings).runScheduledPass();

    expect(docker.removed).toEqual(['blocked-done']);
    expect(result.removed[0]).toMatchObject({ reason: 'finished' });
  });

  // risk: recovery data loss — the returned-blocked task is not removed on the shorter completed grace.
  it('keeps a returned-blocked container inside recovery grace', async() => {
    const settings = { ...SETTINGS, terminalGraceMs: HOUR, recoveryGraceMs: 6 * HOUR };
    docker.addClean(generation('blocked-young', 'agent-job-blocked-young', 2 * HOUR), BLOCKED);

    const result = await pruner(docker, settings).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['finished-grace-not-met']).toBe(1);
  });

  // risk: data loss — a lost job rollup is not terminal and still can be resumed or acted on.
  it('keeps a lost job even after 30 h', async() => {
    const state = LOST;
    docker.addClean(generation('still-open', 'agent-job-open', 30 * HOUR), state);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('still-open')).toBe(true);
    expect(result.skippedCounts['job-not-terminal']).toBe(1);
  });

  // risk: data loss — pressure shortens the six-hour terminal grace to one hour but never removes immediately.
  it('uses the 6 h normal grace and the 1 h low-disk grace', () => {
    const candidate = generation('grace', 'agent-job-grace', 2 * HOUR);
    const policy = new AgentContainerLifecyclePolicy(SETTINGS);

    expect(policy.assess(candidate, COMPLETED, NOW, 'timer')).toMatchObject({ action: 'keep', reason: 'finished-grace-not-met' });
    expect(policy.assess(candidate, COMPLETED, NOW, 'low-disk')).toMatchObject({ action: 'remove', reason: 'low-disk' });
  });

  // risk: recovery data loss — a returned-blocked task is terminal only with its terminal job and must get recovery, not completion, grace.
  it('reaps a returned-blocked task only after the recovery grace', () => {
    const policy = new AgentContainerLifecyclePolicy({ ...SETTINGS, terminalGraceMs: HOUR, recoveryGraceMs: 6 * HOUR });
    const withinRecoveryGrace = generation('blocked-young', 'agent-job-blocked', 2 * HOUR);
    const pastRecoveryGrace = generation('blocked-old', 'agent-job-blocked', 7 * HOUR);

    expect(policy.assess(withinRecoveryGrace, BLOCKED, NOW, 'timer'))
      .toMatchObject({ action: 'keep', reason: 'finished-grace-not-met' });
    expect(policy.assess(pastRecoveryGrace, BLOCKED, NOW, 'timer'))
      .toMatchObject({ action: 'remove', state: 'finished', reason: 'finished' });
  });

  // risk: data loss — returned-blocked work remains protected while the job is parked or nonterminal.
  it.each([
    ['parked', { status: 'found', jobStatus: 'parked', taskStatus: 'blocked' }, 'job-parked'],
    ['running', { status: 'found', jobStatus: 'running', taskStatus: 'blocked' }, 'job-not-terminal'],
  ] as const)('keeps a blocked task when its job is %s', (_label, evidence, reason) => {
    const policy = new AgentContainerLifecyclePolicy(SETTINGS);

    expect(policy.assess(generation('blocked-open', 'agent-job-blocked-open', 30 * HOUR), evidence, NOW, 'timer'))
      .toMatchObject({ action: 'keep', reason });
  });

  // risk: disk full — L2: free space exactly at the trigger is low disk for the pass too, as it is for the scheduler that started it
  it('runs in low-disk mode when VM free space equals the trigger exactly', async() => {
    const settings = { ...SETTINGS, lowDiskTriggerUsedPercent: undefined };
    docker.freeBytes = settings.lowDiskTriggerFreeBytes;
    // Past the 1 h low-disk grace, inside the 6 h terminal grace: only a low-disk pass removes it.
    docker.addClean(generation('at-trigger', 'agent-job-at-trigger', 2 * HOUR), COMPLETED);

    await pruner(docker, settings).runScheduledPass();

    expect(docker.removed).toEqual(['at-trigger']);
  });

  // risk: data loss — backup must be fully verified before docker rm can destroy unpushed or dirty work.
  it('verifies a recovery backup before removing a terminal container with unpushed work', async() => {
    const order: string[] = [];
    const container = generation('needs-backup', 'agent-job-backup', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc123', dirtyFiles: 1, unpushedCommits: 2, upstream: 'origin/feature' }],
    });
    docker.onRemove = () => { order.push('remove') };
    const recoveryBackup: AgentContainerRecoveryBackupPort = {
      create: async() => {
        order.push('backup-verified');
        return { path: '/mnt/data/sulla-agent-recovery-backups/agent-job-backup-copy', repositories: 1 };
      },
      discard: async() => { order.push('discarded') },
    };

    const result = await pruner(docker, SETTINGS, undefined, undefined, recoveryBackup).runScheduledPass();

    expect(order).toEqual(['backup-verified', 'remove']);
    expect(docker.removed).toEqual(['needs-backup']);
    expect(result.removed[0]?.backupPath).toContain('/mnt/data/sulla-agent-recovery-backups/');
  });

  /** A recovery backup that records each verified copy and each discard, in order. */
  function recordingBackup(events: string[]): AgentContainerRecoveryBackupPort {
    return {
      create:  async container => { events.push(`backup:${ container.id }`); return { path: `/mnt/data/sulla-agent-recovery-backups/${ container.id }`, repositories: 1 } },
      discard: async path => { events.push(`discard:${ path.split('/').pop() }`) },
    };
  }

  function unpushed(id: string, jobId: string): AgentContainerInventoryItem {
    const container = generation(id, jobId, 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc123', dirtyFiles: 1, unpushedCommits: 2, upstream: 'origin/feature' }],
    });
    return container;
  }

  // risk: irreversible side effect — H2: a job that resumes after the first under-gate check, before docker rm -v, keeps its container
  it('keeps a backed-up container whose job resumes between the under-gate check and docker rm -v', async() => {
    const events: string[] = [];
    const container = unpushed('resumes', 'agent-job-resumes');
    let inspects = 0;
    // The final reinspect is the last await before removal: the resume lands there, after the first stillRemovable passed.
    docker.onInspect = id => { if (id === 'resumes' && ++inspects === 2) docker.executingThreads.add(container.labels['com.sulla.thread-id']) };

    const result = await pruner(docker, SETTINGS, undefined, undefined, recordingBackup(events)).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('resumes')).toBe(true);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
    // M4: the kept container still holds its work, so the copy made for removing it is deleted.
    expect(events).toEqual(['backup:resumes', 'discard:resumes']);
  });

  // risk: irreversible side effect — H2: a clean chat that resumes during the under-gate git re-read keeps its container
  it('keeps a clean container whose chat resumes during the under-gate git re-read', async() => {
    const container = chatGeneration('clean-resume', 'thread_resume', 30 * HOUR);
    docker.addClean(container);
    const read = docker.readGitStates.bind(docker);
    let reads = 0;
    docker.readGitStates = async hashes => {
      if (++reads === 2) docker.executingThreads.add('thread_resume');
      return read(hashes);
    };

    await pruner(docker).runScheduledPass();

    expect(reads).toBe(2);
    expect(docker.removed).toEqual([]);
  });

  // risk: disk full — H2 control: with nothing resuming, a backed-up container is removed and no git re-check runs under the gate
  it('removes a backed-up container without re-running the git check under the gate', async() => {
    const events: string[] = [];
    unpushed('backed-up', 'agent-job-backed-up');
    const read = docker.readGitStates.bind(docker);
    let reads = 0;
    docker.readGitStates = async hashes => { reads++; return read(hashes) };

    await pruner(docker, SETTINGS, undefined, undefined, recordingBackup(events)).runScheduledPass();

    expect(docker.removed).toEqual(['backed-up']);
    expect(events).toEqual(['backup:backed-up']);
    expect(reads).toBe(1);
  });

  // risk: disk full — M4: a container that is live before the backup is never copied to the data disk
  it('takes no recovery backup of a container whose job is live when the backup would start', async() => {
    const events: string[] = [];
    const container = unpushed('live-before-backup', 'agent-job-live-before-backup');
    docker.readGitStates = (read => async (hashes: string[]) => {
      docker.recoveringThreads.add(container.labels['com.sulla.thread-id']);
      return read(hashes);
    })(docker.readGitStates.bind(docker));

    await pruner(docker, SETTINGS, undefined, undefined, recordingBackup(events)).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(events).toEqual([]);
  });

  // risk: data loss — an unverifiable bundle must leave the only original container layer intact.
  it('keeps an unpushed-work container when the recovery backup cannot be verified', async() => {
    const container = generation('backup-fails', 'agent-job-backup-fails', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc123', dirtyFiles: 1, unpushedCommits: 1, upstream: null }],
    });

    const result = await pruner(docker, SETTINGS, undefined, undefined, { create: async() => { throw new Error('bundle verification failed') }, discard: async() => {} }).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('backup-fails')).toBe(true);
    expect(result.skippedCounts['recovery-backup-failed']).toBe(1);
  });

  // Story: A parked job's container is never removed, however long it idles, because the job can wake into it (Product Owner rule, B2)
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: a parked or waiting job's workspace being deleted after 24 h or under low disk
  it.each([['parked task', PARKED], ['waiting task', { status: 'found', jobStatus: 'running', taskStatus: 'waiting' }], ['parked job', { status: 'found', jobStatus: 'parked', taskStatus: 'completed' }]] as const)(
    'keeps a %s container idle 30 h, even on a full disk', async(_label, state) => {
      docker.freeBytes = 3 * GB;
      docker.addClean(generation('pk', 'agent-job-pk', 30 * HOUR), state);

      const result = await pruner(docker).runScheduledPass();

      expect(docker.removed).toEqual([]);
      expect(docker.containers.has('pk')).toBe(true);
      expect(result.skippedCounts['job-parked']).toBe(1);
    });
});

describe('git safety gate keeps any container whose work is not proven pushed', () => {
  // risk: data loss — unpushed commits or dirty files in the writable layer would be destroyed by docker rm -v.
  it.each([
    ['unpushed commits', { unpushedCommits: 2, dirtyFiles: 0 }],
    ['dirty files', { unpushedCommits: 0, dirtyFiles: 3 }],
  ])('keeps a completed job container with %s', async(_label, counts) => {
    const container = generation('w', 'agent-job-w', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      repos: [
        { path: '/workspace/clean', branch: 'main', head: 'a', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/main' },
        { path: '/workspace/repo', branch: 'feature', head: 'b', upstream: 'origin/feature', ...counts },
      ],
    });

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['unpushed-work']).toBe(1);
  });

  // risk: data loss — no proof is not proof: a missing, failed, stale or foreign receipt counts as unknown and keeps the container.
  it.each([
    ['no receipt', (_docker: FakeDocker, _c: AgentContainerInventoryItem) => {}],
    ['a receipt the recorder failed to write', (d: FakeDocker, c: AgentContainerInventoryItem) => { d.receipt(c, { error: 'git timed out', repos: [] }) }],
    ['an unreadable receipt', (d: FakeDocker, c: AgentContainerInventoryItem) => { d.receipts.set(c.persistenceHash!, { gitState: null, gitStateError: 'receipt unreadable' }) }],
    ['a receipt from before this run started', (d: FakeDocker, c: AgentContainerInventoryItem) => { d.receipt(c, { checkedAt: Date.parse(c.startedAt!) - MIN }) }],
    ['a receipt written by another container', (d: FakeDocker, c: AgentContainerInventoryItem) => { d.receipt(c, { containerName: 'sulla-agent-agent-job-w-0-other' }) }],
  ])('keeps a completed job container with %s', async(_label, arrange) => {
    const container = generation('w', 'agent-job-w', 7 * HOUR);
    docker.add(container, COMPLETED);
    arrange(docker, container);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
  });

  // risk: data loss — a receipt read that throws (guest unreachable) must not be read as clean.
  it('keeps the container when the receipt read fails', async() => {
    docker.addClean(generation('w', 'agent-job-w', 7 * HOUR), COMPLETED);
    docker.readGitStates = async() => { throw new Error('guest unreachable') };

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
  });

  // risk: data loss — a remover wired without a git-safety check (any legacy caller) keeps everything instead of deleting blind.
  it('keeps every container when the remover has no git-safety check', async() => {
    docker.addClean(generation('w', 'agent-job-w', 7 * HOUR), COMPLETED);
    const remover = new AgentContainerRemover({ inventory: docker, gate: new AgentWorkspaceRemovalGate(), logger: silent });

    const outcome = await remover.remove({ container: docker.containers.get('w')!, reason: 'finished', stillRemovable: async() => true });

    expect(outcome).toEqual({ status: 'skipped', reason: 'git-state-unknown' });
    expect(docker.containers.has('w')).toBe(true);
  });
});

describe('never removed', () => {
  // risk: data loss — a running container and the only container of a running job are kept even on a full disk.
  it('keeps a running container and the exited container of a running job, even at 97% used', async() => {
    docker.freeBytes = 3 * GB;
    docker.add(live('run', 'agent-job-run', HOUR), RUNNING).add(generation('solo', 'agent-job-solo', 30 * HOUR), RUNNING);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['container-running']).toBe(1);
    expect(result.skippedCounts['job-not-terminal']).toBe(1);
  });

  // risk: deleting someone else's container — no agent label or no sulla-agent- name is never touched, even superseded-looking.
  it('keeps containers without the agent label or the sulla-agent- name', async() => {
    docker.freeBytes = 3 * GB;
    const base = generation('x1', 'agent-job-x', 30 * HOUR);
    docker
      .add({ ...base, id: 'nolabel', labels: { ...base.labels, 'com.sulla.workload': 'service' } }, COMPLETED)
      .add({ ...base, id: 'badname', name: 'sulla_postgres' }, COMPLETED)
      .add(live('x2', 'agent-job-x', MIN));

    await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('nolabel')).toBe(true);
    expect(docker.containers.has('badname')).toBe(true);
  });
});

describe('disk pressure removes the oldest clean idle containers first', () => {
  // risk: disk full — at 88% used (still 12 GB free, above the 10 GB trigger) clean idle containers go oldest first until under 85%.
  it('enters low-disk mode at 85% used and stops once usage is back under it', async() => {
    docker.freeBytes = 12 * GB;
    docker
      .addClean(generation('pa', 'agent-job-pa', 1 * HOUR, { sizeRwBytes: 2 * GB }), FAILED)
      .addClean(generation('pb', 'agent-job-pb', 3 * HOUR, { sizeRwBytes: 2 * GB }), FAILED)
      .addClean(generation('pc', 'agent-job-pc', 2 * HOUR, { sizeRwBytes: 2 * GB }), FAILED);
    docker.jobs.set('agent-job-pa', FAILED).set('agent-job-pb', FAILED).set('agent-job-pc', FAILED);

    const result = await pruner(docker).runScheduledPass();

    // 88% -> pb (3 h) 86% -> pc (2 h) 84% < 85%: stop before pa.
    expect(docker.removed).toEqual(['pb', 'pc']);
    expect(docker.containers.has('pa')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['low-disk', 'low-disk']);
  });

  // risk: disk full — without a used-percent trigger the same 88% disk removes nothing idle (the old gap).
  it('leaves idle containers alone at 88% used when no percent trigger is configured', async() => {
    docker.freeBytes = 12 * GB;
    docker.add(generation('pa', 'agent-job-pa', 3 * HOUR), FAILED);

    await pruner(docker, { ...SETTINGS, lowDiskTriggerUsedPercent: undefined }).runScheduledPass();

    expect(docker.removed).toEqual([]);
  });

  // risk: data loss — under pressure an idle container without clean proof is never removed; only its rebuildable caches are reclaimed,
  // and the pass still finishes when the space is held by non-agent data.
  it('never removes unproven idle containers at 97% used, reclaims their caches and finishes', async() => {
    docker.freeBytes = 3 * GB;
    const unpushed = generation('pu', 'agent-job-pu', 30 * HOUR);
    docker
      .add(unpushed, FAILED).receipt(unpushed, { repos: [{ path: '/workspace/repo', branch: 'wip', head: 'c', dirtyFiles: 0, unpushedCommits: 4, upstream: null }] })
      .add(generation('pn', 'agent-job-pn', 40 * HOUR), FAILED);

    const result = await pruner(docker, SETTINGS, reclaimer(docker, 0)).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.reclaimed.sort()).toEqual([unpushed.name, generation('pn', 'agent-job-pn', 0).name].sort());
    expect(result.status).toBe('completed');
    expect(result.skippedCounts['unpushed-work']).toBe(1);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
  });
});

describe('S5 · dead containers of finished jobs are removed; parked, chat and unproven ones never are', () => {
  const spawnedJob = 'chat-spawn-agent-abc-0-1';
  const SPAWN_THREAD = 'spawn-agent-abc-0-1';

  // Story: A zero-repository receipt alone never lets a dead container be removed; the offline probe decides (F1 data-loss fix)
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5 + F1 follow-up
  // Catches: "0 repositories clean" deleting a container whose real checkout in /workspace was never scanned
  it.each([
    ['clean', async() => ({ state: 'clean' as const, detail: 'no repositories' }), ['zr'], undefined],
    ['unpushed work', async() => ({ state: 'unpushed-work' as const, detail: '/workspace/sulla-agents/h/repo 3 unpushed' }), [], 'unpushed-work'],
    ['unknown', async() => ({ state: 'unknown' as const, detail: 'diff unavailable' }), [], 'git-state-unknown'],
  ])('a v2 receipt with repos=[] and error=null plus an offline probe saying %s', async(_label, probe, removed, skipReason) => {
    const container = generation('zr', 'agent-job-zr', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, { repos: [], error: null });

    const result = await pruner(docker, SETTINGS, undefined, { probe }).runScheduledPass();

    expect(docker.removed).toEqual(removed);
    if (skipReason) expect(result.skippedCounts[skipReason]).toBe(1);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: a zero-repo receipt or an old-schema receipt being trusted without the offline probe
  it('keeps a container whose zero-repo receipt has no probe to confirm it', async() => {
    const container = generation('zn', 'agent-job-zn', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, { repos: [] });

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: a receipt from the old recorder (schema v1) being trusted as clean proof
  it('sends a clean-looking v1 receipt to the offline probe and keeps the container when it finds unpushed work', async() => {
    const container = generation('v1', 'agent-job-v1', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, { version: 1 as never });
    const probe = vi.fn(async() => ({ state: 'unpushed-work' as const, detail: 'repo 1 unpushed' }));

    const result = await pruner(docker, SETTINGS, undefined, { probe }).runScheduledPass();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['unpushed-work']).toBe(1);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: an errored or old-schema receipt that still lists unpushed commits being overruled by a clean probe
  it.each([
    ['errored', { error: 'git repository scan did not finish' }],
    ['old schema (v1)', { version: 1 as never }],
    ['errored and old schema', { error: 'scan failed', version: 1 as never }],
  ])('keeps a container whose %s receipt still shows unpushed commits, even if the probe says clean', async(_label, extra) => {
    const container = generation('ue', 'agent-job-ue', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      ...extra,
      repos: [{ path: '/workspace/repo', branch: 'wip', head: 'a', dirtyFiles: 0, unpushedCommits: 1, upstream: null }],
    });
    const probe = vi.fn(async() => ({ state: 'clean' as const, detail: 'clean' }));

    const result = await pruner(docker, SETTINGS, undefined, { probe }).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    expect(result.skippedCounts['unpushed-work']).toBe(1);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F2/M2)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F2)
  // Catches: a clean receipt for one repo hiding a second repo (deeper than the scan depth or under /var/tmp) that docker diff shows
  it('keeps a container whose v2 receipt lists one clean repo when the offline cross-check finds another repo with unpushed commits', async() => {
    const container = generation('m2', 'agent-job-m2', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, {
      repos: [{ path: '/workspace/repo', branch: 'main', head: 'a', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/main' }],
    });
    const probe = vi.fn(async() => ({ state: 'unpushed-work' as const, detail: '/var/tmp/deep/a/b/c/d/repo branch wip 2 unpushed commits/stashes, 0 dirty files' }));
    const listGitRoots = vi.fn(async() => ({ state: 'listed' as const, roots: ['/workspace/repo', '/var/tmp/deep/a/b/c/d/repo'] }));

    const result = await pruner(docker, SETTINGS, undefined, { probe, listGitRoots }).runScheduledPass();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['unpushed-work']).toBe(1);
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F2/M2)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F2)
  // Catches: a clean receipt being trusted when docker diff lists a repo the receipt never scanned
  it('keeps a container whose clean v2 receipt does not cover a repo the offline listing found, and removes it when every listed repo is covered', async() => {
    const clean = { branch: 'main', head: 'a', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/main' };
    const uncovered = generation('uc', 'agent-job-uc', 7 * HOUR);
    const covered = generation('cv', 'agent-job-cv', 7 * HOUR);
    docker.add(uncovered, COMPLETED).receipt(uncovered, { repos: [{ path: '/workspace/repo', ...clean }] });
    docker.add(covered, COMPLETED).receipt(covered, { repos: [{ path: '/workspace/repo', ...clean }] });
    const listGitRoots = vi.fn(async (c: AgentContainerInventoryItem) => ({
      state: 'listed' as const,
      roots: c.name === uncovered.name ? ['/workspace/repo', '/var/tmp/other'] : ['/workspace/repo'],
    }));
    const probe = vi.fn(async() => ({ state: 'unknown' as const, detail: 'cannot prove' }));

    const result = await pruner(docker, SETTINGS, undefined, { probe, listGitRoots }).runScheduledPass();

    expect(docker.removed).toEqual(['cv']);
    expect(docker.containers.has('uc')).toBe(true);
    expect(result.skippedCounts['git-state-unknown']).toBe(1);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  // Story: Cleanup never deletes a stopped agent container that was started again while its git state was being checked (F1)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F1)
  // Catches: docker rm -v on a container that woke up during the minutes-long offline probe
  it('skips removal as recheck-not-removable when the container restarts during the git check', async() => {
    const container = generation('rs', 'agent-job-rs', 7 * HOUR);
    docker.add(container, COMPLETED);
    const probe = {
      probe: async() => {
        docker.containers.set('rs', { ...docker.containers.get('rs')!, startedAt: new Date(NOW - MIN).toISOString(), running: true });
        return { state: 'clean' as const, detail: 'clean' };
      },
    };

    const result = await pruner(docker, SETTINGS, undefined, probe).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('rs')).toBe(true);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
  });

  // Story: A dead container with no usable receipt is removed only when the offline probe proves it clean
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: unpushed work lost (probe says unpushed/unknown/fails but the container is removed), or dead containers never reclaimed (clean probe ignored)
  it.each([
    ['clean', async() => ({ state: 'clean', detail: 'no repositories' }), ['pr'], undefined],
    ['unpushed work', async() => ({ state: 'unpushed-work', detail: '/workspace/repo 2 unpushed' }), [], 'unpushed-work'],
    ['unknown', async() => ({ state: 'unknown', detail: 'diff unavailable' }), [], 'git-state-unknown'],
    ['a failure', async() => { throw new Error('guest unreachable') }, [], 'git-state-unknown'],
  ] as const)('with no receipt, an offline probe saying %s', async(_label, probe, removed, skipReason) => {
    docker.add(generation('pr', 'agent-job-pr', 7 * HOUR), COMPLETED);

    const result = await pruner(docker, SETTINGS, undefined, { probe: probe as never }).runScheduledPass();

    expect(docker.removed).toEqual(removed);
    if (skipReason) expect(result.skippedCounts[skipReason]).toBe(1);
  });

  // Story: Unpushed work recorded in a receipt keeps the container even if the offline probe would call it clean
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: the probe overriding a receipt that proves unpushed work
  it('never asks the offline probe to overrule a receipt that proves unpushed work', async() => {
    const container = generation('up', 'agent-job-up', 7 * HOUR);
    docker.add(container, COMPLETED).receipt(container, { repos: [{ path: '/workspace/repo', branch: 'wip', head: 'a', dirtyFiles: 0, unpushedCommits: 2, upstream: null }] });
    const probe = { probe: async() => ({ state: 'clean' as const, detail: 'clean' }) };

    const result = await pruner(docker, SETTINGS, undefined, probe).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['unpushed-work']).toBe(1);
  });

  // Story: A spawned tab lead (chat-spawn-*) container follows its delegated job: finished is removed, parked is kept, unknown is kept
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: spawned leads treated as plain chats (never removed), or removed while their job is parked or unreadable
  it('removes the container of a finished spawned lead, keeps parked and unreadable ones', async() => {
    const done = generation('sd', `${ spawnedJob }-done`, 7 * HOUR);
    const parked = generation('sp', `${ spawnedJob }-parked`, 30 * HOUR);
    const unknown = generation('su', `${ spawnedJob }-unknown`, 30 * HOUR);
    docker.addClean(done).addClean(parked).addClean(unknown);
    docker.threads.set(`${ SPAWN_THREAD }-done`, COMPLETED).set(`${ SPAWN_THREAD }-parked`, PARKED);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['sd']);
    expect(result.skippedCounts['job-parked']).toBe(1);
  });

  // Story: An idle chat's exited container is removed after the pressure grace; a busy chat's is kept
  // Asked: 2026-12-26 · Source: PR #4513 brief (57 stale sulla-agent-chat-* containers filled /mnt/data)
  // Catches: chat containers kept forever on a full disk, or removed while their thread still owns live work
  it('at 97% used removes an idle chat container idle 30 h and keeps a busy one', async() => {
    docker.freeBytes = 3 * GB;
    docker.addClean(chatGeneration('ch', 'thread_9', 30 * HOUR)).addClean(chatGeneration('busy', 'thread_busy', 30 * HOUR));
    docker.activeChatThreads.add('thread_busy');

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['ch']);
    expect(result.skippedCounts['chat-thread-active']).toBe(1);
  });

  // Story: Running containers are never removed
  // Asked: 2026-12-15 · Source: wake-never-bursts C2'/C4' agent-container rules, restated in epic brief (#4047) S5
  // Catches: a running container removed because its job record looks finished
  it('keeps a running container of a finished job', async() => {
    docker.freeBytes = 3 * GB;
    docker.addClean(live('rn', 'agent-job-rn', HOUR), COMPLETED);

    await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
  });
});

// Story: A live chat's or job's container is never removed by any cleanup (low disk, timer, startup)
// Asked: 2026-12-27 · Source: Feature Brief "Chats keep Sulla tools after reset" ACCEPTANCE R0; PR #4513 hold until the
// reaper reads epic B's liveness (LauncherCapabilityLiveSet, AgentContainerRuntimeRegistry, ActiveContainerRecoveryRegistry,
// BackendGraphWebSocketService execution ownership) through one guard
// Catches: the reaper removing an exited container whose chat or job is still live in memory because durable state,
// age or supersession alone said it was removable — the 2026-12-26 revoked-chat incident at 91% disk
describe('R0 · a live chat or job keeps its exited container on every cleanup path', () => {
  type Mode = 'timer' | 'low-disk';
  const modes: Mode[] = ['timer', 'low-disk'];
  const run = (mode: Mode) => {
    if (mode === 'low-disk') docker.freeBytes = 3 * GB;
    return pruner(docker).runScheduledPass();
  };

  // risk: irreversible side effect — a job whose lifecycle hold is still open (row already says completed) loses its container
  it.each(modes)('%s: keeps a finished-looking job container whose capability lifecycle is still open', async(mode) => {
    const container = generation('jl', 'agent-job-jl', 30 * HOUR);
    docker.addClean(container, COMPLETED);
    docker.liveJtis.add('jti-jl');

    const result = await run(mode);

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['owner-live']).toBe(1);
  });

  // risk: irreversible side effect — the container exited during a restart while its job's thread is still running a turn
  it.each(modes)('%s: keeps a job container that just exited while its thread still owns a running turn', async(mode) => {
    docker.addClean(generation('jr', 'agent-job-jr', 30 * HOUR), STOPPED);
    docker.executingThreads.add('thread-agent-job-jr');

    const result = await run(mode);

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['owner-live']).toBe(1);
  });

  // risk: irreversible side effect — a job mid-rebuild (ActiveContainerRecoveryRegistry hold) loses the container it resumes from
  it.each(modes)('%s: keeps a terminal-looking job container while its thread is rebuilding its lifecycle', async(mode) => {
    docker.addClean(generation('jb', 'agent-job-jb', 30 * HOUR), FAILED);
    docker.recoveringThreads.add('thread-agent-job-jb');

    await run(mode);

    expect(docker.removed).toEqual([]);
  });

  // risk: irreversible side effect — supersession and low disk bypass the chat's thread check; a live chat is still kept
  it.each(modes)('%s: keeps a superseded chat generation that just exited while its thread is still active', async(mode) => {
    const older = chatGeneration('co', 'thread_live', 30 * HOUR);
    docker.addClean(older).add(chatGeneration('cn', 'thread_live', 29 * HOUR));
    docker.executingThreads.add('thread_live');

    const result = await run(mode);

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['owner-live']).toBe(2);
  });

  // risk: irreversible side effect — a chat whose runtime is still bound (a turn on a replacement generation) is kept
  it.each(modes)('%s: keeps an idle-looking chat container whose thread still has a bound runtime', async(mode) => {
    docker.addClean(chatGeneration('cb', 'thread_bound', 30 * HOUR));
    docker.boundThreads.add('thread_bound');

    await run(mode);

    expect(docker.removed).toEqual([]);
  });

  // risk: irreversible side effect — the startup sweep runs before the runtime registry has rebound live containers
  it('startup: keeps every container while the runtime registry is still rehydrating, even at 97% used', async() => {
    docker.freeBytes = 3 * GB;
    docker.addClean(generation('s1', 'agent-job-s1', 30 * HOUR), COMPLETED).addClean(chatGeneration('s2', 'thread_s2', 30 * HOUR));
    docker.rehydrating = true;

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['owner-live']).toBe(2);
  });

  // risk: irreversible side effect — H1: a container with an empty thread label is not exempt from the rehydration hold or the job-id probe
  it('startup: keeps thread-less containers while rehydrating, and a job-id-bound one after, even at 97% used', async() => {
    docker.freeBytes = 3 * GB;
    const unlabelled = (item: AgentContainerInventoryItem) => ({ ...item, labels: { ...item.labels, 'com.sulla.thread-id': '' } });
    docker.addClean(unlabelled(generation('t1', 'agent-job-t1', 30 * HOUR)), COMPLETED).addClean(unlabelled(generation('t2', 'agent-job-t2', 30 * HOUR)), COMPLETED);
    docker.rehydrating = true;

    await pruner(docker).runScheduledPass();
    expect(docker.removed).toEqual([]);

    docker.rehydrating = false;
    docker.boundJobs.add('agent-job-t1');
    await pruner(docker).runScheduledPass();
    expect(docker.removed).toEqual(['t2']);
  });

  // risk: disk full — once rehydrated with nothing live, the same idle containers go (control: the guard is not a blanket keep)
  it('startup: removes the same idle containers once the registry has rehydrated and nothing is live', async() => {
    docker.addClean(generation('s1', 'agent-job-s1', 30 * HOUR), COMPLETED).addClean(chatGeneration('s2', 'thread_s2', 30 * HOUR));

    await pruner(docker).runScheduledPass();

    expect([...docker.removed].sort()).toEqual(['s1', 's2']);
  });

  // risk: irreversible side effect — a durably running job is kept at startup when memory holds nothing yet
  it.each(modes)('%s: keeps the exited container of a durably running or parked job when memory has nothing live', async(mode) => {
    docker.addClean(generation('dr', 'agent-job-dr', 30 * HOUR), RUNNING).addClean(generation('dp', 'agent-job-dp', 30 * HOUR), PARKED);

    await run(mode);

    expect(docker.removed).toEqual([]);
  });

  // risk: irreversible side effect — an unreadable liveness source fails closed
  it.each(modes)('%s: keeps every container when a liveness source throws', async(mode) => {
    docker.addClean(generation('lf', 'agent-job-lf', 30 * HOUR), COMPLETED);
    docker.livenessFails = true;

    const result = await run(mode);

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['owner-live']).toBe(1);
  });

  // risk: irreversible side effect — a turn that starts between planning and removal is seen by the under-gate recheck
  it('keeps a planned container when its thread starts a turn before the gated removal', async() => {
    const container = chatGeneration('cr', 'thread_wakes', 30 * HOUR);
    docker.addClean(container);
    docker.onInspect = () => { docker.executingThreads.add('thread_wakes') };

    await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('cr')).toBe(true);
  });
});

// Story: A failing recovery backup backs off exponentially per stopped container run and persists across restarts
// Asked: 2026-12-28 · Source: production agent-prune.log (sulla-agent-chat-* retried recovery backup 12+ times every 5m)
// Catches: repeated CPU/disk churn and log spam every 5-minute pass, backoff lost across app restart, backoff not
// resetting when a container restarts, or a failed backup ever authorizing removal of an unsafe container
describe('recovery-backup failure backoff', () => {
  let stateDir: string;
  let backoffFile: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-backup-backoff-'));
    backoffFile = path.join(stateDir, 'agent-container-recovery-backup-backoff.json');
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function dirtyChat(id: string, threadId: string, idleMs: number, overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
    const container = chatGeneration(id, threadId, idleMs, overrides);
    docker.add(container).receipt(container, {
      repos: [{ path: '/tmp/sd', branch: 'main', head: 'abc123', dirtyFiles: 8010, unpushedCommits: 0, upstream: 'origin/main' }],
    });
    return container;
  }

  function makeLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  // risk: CPU/disk churn + data loss — no retry and no repeated warning inside the 6 h window, container stays kept
  it('does not retry or re-log inside the backoff window and still keeps the container', async() => {
    let clock = NOW;
    const logger = makeLogger();
    dirtyChat('dirty-1', 'thread_dirty_1', 7 * HOUR);
    const create = vi.fn(async() => { throw new Error('git bundle create failed for /tmp/sd (exit 128): fatal: Refusing to create empty bundle.') });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    const first = await runPass();
    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty-1')).toBe(true);
    expect(first.skippedCounts['recovery-backup-failed']).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain('git bundle create failed for /tmp/sd');

    // 5 minutes later and 5h 59m later: still inside the 6 h backoff window.
    clock += 5 * MIN;
    const second = await runPass();
    clock = NOW + 6 * HOUR - 1;
    const third = await runPass();

    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty-1')).toBe(true);
    expect(second.skippedCounts['recovery-backup-backoff']).toBe(1);
    expect(third.skippedCounts['recovery-backup-backoff']).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  // risk: CPU/disk churn + eventual recovery — retries after 6 h, doubles to 12 h, caps at 24 h, logs once per reason, and clears on success
  it('retries after the backoff window, doubles up to the 24 h cap, and removes once backup succeeds', async() => {
    let clock = NOW;
    const logger = makeLogger();
    dirtyChat('dirty-2', 'thread_dirty_2', 7 * HOUR);
    let mode: 'fail-same' | 'fail-new' | 'succeed' = 'fail-same';
    const create = vi.fn(async() => {
      if (mode === 'fail-same') throw new Error('git status failed for /tmp/sd (exit 128): fatal: index file corrupt');
      if (mode === 'fail-new') throw new Error('git status timed out after 120s for /tmp/sd');
      return { path: '/mnt/data/sulla-agent-recovery-backups/dirty-2', repositories: 1 };
    });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    // Failure #1 at t = 0 -> 6 h window, logged once.
    await runPass();
    expect(create).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Retry #2 at t = 6 h with same error -> 12 h window (until 18 h), not re-logged for the same run/reason.
    clock = NOW + 6 * HOUR;
    await runPass();
    expect(create).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Still backed off at t = 17 h 59 m.
    clock = NOW + 18 * HOUR - 1;
    const skipped12h = await runPass();
    expect(create).toHaveBeenCalledTimes(2);
    expect(skipped12h.skippedCounts['recovery-backup-backoff']).toBe(1);

    // Retry #3 at t = 18 h with a different error -> 24 h window (until 42 h), logged because reason changed.
    mode = 'fail-new';
    clock = NOW + 18 * HOUR;
    await runPass();
    expect(create).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1][0]).toContain('git status timed out after 120s');

    // Retry #4 at t = 42 h -> still capped at 24 h (until 66 h, not 48 h).
    clock = NOW + 42 * HOUR;
    await runPass();
    expect(create).toHaveBeenCalledTimes(4);
    clock = NOW + 66 * HOUR - 1;
    await runPass();
    expect(create).toHaveBeenCalledTimes(4);

    // Retry #5 at t = 66 h succeeds -> container removed and backoff entry cleared.
    mode = 'succeed';
    clock = NOW + 66 * HOUR;
    const finalResult = await runPass();
    expect(create).toHaveBeenCalledTimes(5);
    expect(docker.removed).toEqual(['dirty-2']);
    expect(finalResult.removed).toEqual([expect.objectContaining({ id: 'dirty-2', backupPath: '/mnt/data/sulla-agent-recovery-backups/dirty-2' })]);
    const persisted = JSON.parse(fs.readFileSync(backoffFile, 'utf8'));
    expect(persisted.entries['dirty-2']).toBeUndefined();
  });

  // risk: CPU/disk churn — an app restart must not wipe persisted backoff and trigger immediate retries
  it('persists backoff across a restart of the pruner/store', async() => {
    let clock = NOW;
    dirtyChat('dirty-persist', 'thread_dirty_persist', 7 * HOUR);
    const create = vi.fn(async() => { throw new Error('copy of /tmp/sd exceeds the 1073741824-byte backup bound') });

    const beforeRestart = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, recoveryBackupBackoff: beforeRestart,
    }).runScheduledPass();
    expect(create).toHaveBeenCalledTimes(1);

    // Brand-new store and pruner instances reading the same userData file after restart.
    clock = NOW + 1 * HOUR;
    const loggerAfterRestart = makeLogger();
    const afterRestart = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const afterResult = await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger: loggerAfterRestart, recoveryBackupBackoff: afterRestart,
    }).runScheduledPass();

    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty-persist')).toBe(true);
    expect(afterResult.skippedCounts['recovery-backup-backoff']).toBe(1);
    expect(loggerAfterRestart.warn).not.toHaveBeenCalled();

    // After the persisted 6 h window elapses, the restarted instance retries.
    clock = NOW + 6 * HOUR;
    await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger: loggerAfterRestart, recoveryBackupBackoff: afterRestart,
    }).runScheduledPass();
    expect(create).toHaveBeenCalledTimes(2);
  });

  // risk: stale backoff — restarting the container starts a new run and resets backoff immediately
  it('resets backoff when the container has a new startedAt/finishedAt run', async() => {
    let clock = NOW;
    const logger = makeLogger();
    const run1 = dirtyChat('dirty-restart', 'thread_dirty_restart', 7 * HOUR);
    const create = vi.fn(async() => { throw new Error('git bundle verify failed for /tmp/sd (exit 128): bad checksum') });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    await runPass();
    expect(create).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Container restarted with a new StartedAt/FinishedAt (still idle > 6 h relative to new clock, but within run1's 6 h window).
    clock = NOW + 2 * HOUR;
    const restarted: AgentContainerInventoryItem = {
      ...run1,
      startedAt:    new Date(NOW - 8 * HOUR).toISOString(),
      finishedAt:   new Date(NOW - 5 * HOUR).toISOString(),
      finishedAtMs: NOW - 5 * HOUR,
    };
    docker.containers.set(restarted.id, restarted);
    docker.receipt(restarted, {
      checkedAt: restarted.finishedAtMs!,
      repos:     [{ path: '/tmp/sd', branch: 'main', head: 'def456', dirtyFiles: 12, unpushedCommits: 0, upstream: 'origin/main' }],
    });

    const result = await runPass();

    expect(create).toHaveBeenCalledTimes(2);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty-restart')).toBe(true);
    expect(result.skippedCounts['recovery-backup-failed']).toBe(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[1][0]).toContain('attempt #1');
  });

  // risk: disk full + R0 — a headroom refusal is transient and uses the short 5m->30m window, never 6h, while still keeping the container
  it('uses a short 5m->30m backoff for typed headroom refusals instead of 6h', async() => {
    let clock = NOW;
    const logger = makeLogger();
    docker.freeBytes = 3 * GB;
    dirtyChat('dirty-headroom', 'thread_dirty_headroom', 7 * HOUR);
    let succeed = false;
    // Deliberately omit "headroom" from the message text to prove typed failureCode drives the policy.
    const create = vi.fn(async() => {
      if (!succeed) throw new AgentContainerRecoveryBackupError('VM disk temporarily full', 'headroom');
      return { path: '/mnt/data/sulla-agent-recovery-backups/dirty-headroom', repositories: 1 };
    });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    // Attempt #1 at t = 0 -> 5m short window, container kept.
    const first = await runPass();
    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('dirty-headroom')).toBe(true);
    expect(first.skippedCounts['recovery-backup-failed']).toBe(1);

    // At t = 2m: inside the 5m short window -> backed off quietly.
    clock = NOW + 2 * MIN;
    const backedOff = await runPass();
    expect(create).toHaveBeenCalledTimes(1);
    expect(backedOff.skippedCounts['recovery-backup-backoff']).toBe(1);

    // At t = 5m (next pass interval, well under 6h): retries -> 10m window (until 15m).
    clock = NOW + 5 * MIN;
    await runPass();
    expect(create).toHaveBeenCalledTimes(2);

    // At t = 15m -> 20m window (until 35m); at t = 35m -> capped at 30m (until 65m).
    clock = NOW + 15 * MIN;
    await runPass();
    expect(create).toHaveBeenCalledTimes(3);
    clock = NOW + 35 * MIN;
    await runPass();
    expect(create).toHaveBeenCalledTimes(4);
    clock = NOW + 65 * MIN - 1;
    await runPass();
    expect(create).toHaveBeenCalledTimes(4);

    // Once disk frees up and backup succeeds at t = 65m, container is removed.
    succeed = true;
    clock = NOW + 65 * MIN;
    await runPass();
    expect(create).toHaveBeenCalledTimes(5);
    expect(docker.removed).toEqual(['dirty-headroom']);
  });

  // risk: disk full + CPU churn — deadline-only timeouts use the short window during low-disk passes, 6h during timer passes, while hard errors keep 6h even on low disk
  it('uses short backoff for deadline timeouts during low-disk passes, 6h during timer passes, and 6h for hard failures on low disk', async() => {
    let clock = NOW;
    const logger = makeLogger();
    dirtyChat('to-lowdisk', 'thread_to_lowdisk', 7 * HOUR);
    dirtyChat('hard-lowdisk', 'thread_hard_lowdisk', 7 * HOUR);
    const create = vi.fn(async (container: AgentContainerInventoryItem) => {
      if (container.id === 'to-lowdisk') {
        throw new AgentContainerRecoveryBackupError('recovery backup passed its 270s deadline during copying /tmp/sd', 'timeout');
      }
      throw new AgentContainerRecoveryBackupError('git bundle create failed for /tmp/sd (exit 128)', 'bundle-create');
    });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, logger, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    // Pass 1 in normal timer mode: both timeout and bundle-create get 6h backoff.
    docker.freeBytes = 60 * GB;
    await runPass();
    expect(create).toHaveBeenCalledTimes(2);

    // 10 min later still in timer mode: both remain backed off.
    clock = NOW + 10 * MIN;
    const timerSkip = await runPass();
    expect(create).toHaveBeenCalledTimes(2);
    expect(timerSkip.skippedCounts['recovery-backup-backoff']).toBe(2);

    // Disk drops to low-disk: timeout retries immediately (short window elapsed), while bundle-create stays backed off for 6h.
    docker.freeBytes = 3 * GB;
    await runPass();
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][0].id).toBe('to-lowdisk');

    // 5 min later still in low-disk: timeout retries again; bundle-create is still backed off.
    clock = NOW + 15 * MIN;
    await runPass();
    expect(create).toHaveBeenCalledTimes(4);
    expect(create.mock.calls[3][0].id).toBe('to-lowdisk');
    expect(docker.removed).toEqual([]);
  });

  // risk: stale/infinite backoff + R0 — oversized windows are clamped to maxBackoffMs and future-skewed timestamps are dropped on load and activeFor
  it('clamps oversized backoff spans and drops clock-skewed future entries on load and activeFor', async() => {
    let clock = NOW;
    const clampedContainer = dirtyChat('clamped', 'thread_clamped', 7 * HOUR);
    const futureContainer = dirtyChat('future-skew', 'thread_future_skew', 7 * HOUR);
    const runtimeSkewContainer = dirtyChat('runtime-skew', 'thread_runtime_skew', 7 * HOUR);

    // Seed file with: (1) a 1-year nextRetryAtMs window, and (2) a future lastFailedAtMs (+2h clock skew).
    fs.writeFileSync(backoffFile, JSON.stringify({
      version: 1,
      entries: {
        clamped: {
          runKey:         StoppedAgentContainerRunAnswerCache.runKey(clampedContainer),
          failures:       1,
          lastFailedAtMs: NOW - 1 * HOUR,
          nextRetryAtMs:  NOW + 365 * 24 * HOUR,
          reason:         'corrupt far-future nextRetryAtMs',
          failureCode:    'status',
        },
        'future-skew': {
          runKey:         StoppedAgentContainerRunAnswerCache.runKey(futureContainer),
          failures:       1,
          lastFailedAtMs: NOW + 2 * HOUR,
          nextRetryAtMs:  NOW + 8 * HOUR,
          reason:         'future clock skew on disk',
          failureCode:    'status',
        },
      },
    }));

    const create = vi.fn(async(_container: AgentContainerInventoryItem) => { throw new Error('still failing') });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    const runPass = () => pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    // Pass 1 at t = 0: future-skew was dropped on load -> retries; runtime-skew has no entry -> tries; clamped was clamped to NOW + 23h -> backed off.
    await runPass();
    expect(create.mock.calls.map(call => call[0].id).sort()).toEqual(['future-skew', 'runtime-skew']);

    // Clock jumps backward by 10 minutes (beyond 5m slack) while store is live in memory: runtime-skew's entry is now in the future -> dropped by activeFor and retried.
    clock = NOW - 10 * MIN;
    await runPass();
    expect(create.mock.calls.slice(2).map(call => call[0].id)).toEqual(['future-skew', 'runtime-skew'].sort());

    // Advance to NOW + 23h (lastFailedAtMs was NOW - 1h, maxBackoffMs is 24h): clamped container retries instead of waiting 1 year!
    clock = NOW + 23 * HOUR;
    const beforeCount = create.mock.calls.length;
    await runPass();
    expect(create.mock.calls.slice(beforeCount).map(call => call[0].id)).toContain('clamped');
    expect(docker.removed).toEqual([]);
  });

  // risk: unbounded backoff file growth — stale entries for vanished containers are pruned after inventory, and clean removals clear persisted backoff
  it('prunes stale backoff entries for vanished containers and clears backoff on any successful removal', async() => {
    let clock = NOW;
    const kept = dirtyChat('still-present', 'thread_still_present', 7 * HOUR);
    const cleanNow = chatGeneration('now-clean', 'thread_now_clean', 7 * HOUR);
    docker.addClean(cleanNow);

    fs.writeFileSync(backoffFile, JSON.stringify({
      version: 1,
      entries: {
        'vanished-container': {
          runKey:         'vanished-container|2026-12-16T00:00:00.000Z|2026-12-16T01:00:00.000Z',
          failures:       2,
          lastFailedAtMs: NOW - HOUR,
          nextRetryAtMs:  NOW + 11 * HOUR,
          reason:         'old container already gone',
          failureCode:    'status',
        },
        'still-present': {
          runKey:         StoppedAgentContainerRunAnswerCache.runKey(kept),
          failures:       1,
          lastFailedAtMs: NOW - HOUR,
          nextRetryAtMs:  NOW + 5 * HOUR,
          reason:         'still backed off',
          failureCode:    'status',
        },
        'now-clean': {
          runKey:         StoppedAgentContainerRunAnswerCache.runKey(cleanNow),
          failures:       1,
          lastFailedAtMs: NOW - HOUR,
          nextRetryAtMs:  NOW + 5 * HOUR,
          reason:         'previous failure before clean receipt',
          failureCode:    'status',
        },
      },
    }));

    const create = vi.fn(async() => { throw new Error('should not run') });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => clock);
    await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => clock, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    expect(create).not.toHaveBeenCalled();
    expect(docker.removed).toEqual(['now-clean']);
    const persisted = JSON.parse(fs.readFileSync(backoffFile, 'utf8'));
    expect(Object.keys(persisted.entries)).toEqual(['still-present']);
  });

  // risk: R0 data loss — a corrupt or garbage backoff file must still keep the container and retry the backup
  it.each([
    ['invalid JSON', '{not valid json!!!'],
    ['malformed schema', JSON.stringify({ version: 1, entries: { 'corrupt-file': { runKey: 123, failures: 'bad' } } })],
  ])('keeps the container and retries when the backoff file contains %s', async(_label, rawContent) => {
    fs.writeFileSync(backoffFile, rawContent);
    dirtyChat('corrupt-file', 'thread_corrupt_file', 7 * HOUR);
    const create = vi.fn(async() => { throw new Error('git status failed for /tmp/sd (exit 128)') });
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => NOW);

    const result = await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => NOW, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('corrupt-file')).toBe(true);
    expect(result.skippedCounts['recovery-backup-failed']).toBe(1);
  });

  // risk: R0 data loss — backoff store exceptions in activeFor or recordFailure must never authorize container removal
  it.each([
    ['activeFor throws', true, false],
    ['recordFailure throws', false, true],
    ['both activeFor and recordFailure throw', true, true],
  ])('keeps the container when %s', async(_label, failActiveFor, failRecordFailure) => {
    const logger = makeLogger();
    dirtyChat('throw-backoff', 'thread_throw_backoff', 7 * HOUR);
    const create = vi.fn(async() => { throw new Error('backup failed') });
    const throwingBackoff: AgentContainerRecoveryBackupBackoffPort = {
      activeFor: async() => {
        if (failActiveFor) throw new Error('disk read EIO');
        return undefined;
      },
      recordFailure: async(container, reason) => {
        if (failRecordFailure) throw new Error('disk write ENOSPC');
        return {
          runKey:         StoppedAgentContainerRunAnswerCache.runKey(container),
          failures:       1,
          lastFailedAtMs: NOW,
          nextRetryAtMs:  NOW + 6 * HOUR,
          reason,
          alreadyLogged:  false,
        };
      },
      clear: async() => {},
    };

    const result = await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => NOW, logger, recoveryBackupBackoff: throwingBackoff,
    }).runScheduledPass();

    expect(create).toHaveBeenCalledTimes(1);
    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('throw-backoff')).toBe(true);
    expect(result.skippedCounts['recovery-backup-failed']).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  // risk: R0 live owner — a chat that resumes while backoff is active must be kept as recheck-not-removable without consulting backoff
  it('keeps a resumed chat as recheck-not-removable without consulting active backoff', async() => {
    const container = dirtyChat('live-backed-off', 'thread_live_backed_off', 7 * HOUR);
    const create = vi.fn(async() => ({ path: '/mnt/data/sulla-agent-recovery-backups/live-backed-off', repositories: 1 }));
    const backoff = new AgentContainerRecoveryBackupBackoffStore(backoffFile, 6 * HOUR, 24 * HOUR, () => NOW);
    await backoff.recordFailure(container, 'git status failed for /tmp/sd (exit 128)', { failureCode: 'status' });
    const activeForSpy = vi.spyOn(backoff, 'activeFor');

    // Simulate the chat resuming after candidate planning, right before prepareSafety checks stillRemovable.
    const originalReadGitStates = docker.readGitStates.bind(docker);
    docker.readGitStates = async hashes => {
      docker.executingThreads.add('thread_live_backed_off');
      return originalReadGitStates(hashes);
    };

    const result = await pruner(docker, SETTINGS, undefined, undefined, { create, discard: async() => {} }, {
      now: () => NOW + 5 * MIN, recoveryBackupBackoff: backoff,
    }).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('live-backed-off')).toBe(true);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
    expect(result.skippedCounts['recovery-backup-backoff']).toBeUndefined();
    expect(activeForSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
