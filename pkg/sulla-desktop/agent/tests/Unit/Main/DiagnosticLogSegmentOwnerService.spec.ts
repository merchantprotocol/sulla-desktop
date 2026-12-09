// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConversationDiagnosticLogPath } from '@pkg/agent/services/ConversationDiagnosticLogPath';
import {
  APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS,
  DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY,
} from '@pkg/utils/DiagnosticLogFileWriter';
import {
  DiagnosticLogSegmentOwnerService,
  type DiagnosticLogConversationOwner,
  type DiagnosticLogConversationOwnerRepository,
} from '@pkg/main/storageRetentionAdapters/DiagnosticLogSegmentOwnerService';
import type { DiagnosticLogPathSafety } from '@pkg/utils/DiagnosticLogPathSafety';

class SyntheticConversationOwners implements DiagnosticLogConversationOwnerRepository {
  constructor(public rows: readonly DiagnosticLogConversationOwner[]) {}
  async listDiagnosticLogOwners(): Promise<readonly DiagnosticLogConversationOwner[]> { return this.rows }
}

class SyntheticPathSafety implements DiagnosticLogPathSafety {
  open = false;
  mounted = false;
  onDescriptorRefresh?: () => void;
  hasOpenDescriptor(_filePath: string, refresh = false): boolean {
    if (refresh) this.onDescriptorRefresh?.();
    return this.open;
  }
  isMountedPath(): boolean { return this.mounted }
}

describe('DiagnosticLogSegmentOwnerService', () => {
  let tempRoot: string;
  let logsDir: string;
  let basename: string;
  let segmentDir: string;
  let logFile: string;
  let owners: SyntheticConversationOwners;
  let safety: SyntheticPathSafety;
  let service: DiagnosticLogSegmentOwnerService;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-diagnostic-retention-'));
    logsDir = path.join(tempRoot, 'conversation-logs');
    fs.mkdirSync(logsDir, { mode: 0o700 });
    basename = ConversationDiagnosticLogPath.basename('thread-1');
    segmentDir = path.join(logsDir, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, path.basename(basename, '.log'), '2026-11-01T00-00-00-000Z-segment-fixture');
    fs.mkdirSync(segmentDir, { recursive: true, mode: 0o700 });
    logFile = path.join(segmentDir, basename);
    fs.writeFileSync(logFile, 'synthetic diagnostics only\n', { mode: 0o600 });
    const old = new Date('2026-11-01T00:00:00.000Z');
    fs.utimesSync(logFile, old, old);
    owners = new SyntheticConversationOwners([{ id: 'thread-1', channel_id: null, status: 'closed', closed_at: '2026-11-01T00:00:00.000Z' }]);
    safety = new SyntheticPathSafety();
    service = new DiagnosticLogSegmentOwnerService({ applicationLogsDir: () => logsDir, conversationLogsDir: () => logsDir }, owners, safety);
  });

  afterEach(() => { fs.rmSync(tempRoot, { recursive: true, force: true }); });

  // risk: data retention — expiry may remove only a private, closed conversation diagnostic segment and must preserve transcript JSONL.
  it('expires the proven closed diagnostic segment while leaving its protected transcript untouched', async() => {
    const transcript = path.join(logsDir, 'conv_thread-1.jsonl');
    fs.writeFileSync(transcript, '{"protected":"transcript"}\n', { mode: 0o600 });
    const inventory = await service.inspect('conversation-logs');
    expect(inventory.complete).toBe(true);
    expect(inventory.candidates).toHaveLength(1);

    const result = await service.expireClosedDiagnosticSegment('conversation-logs', inventory.candidates[0]!, Date.parse('2026-11-08T00:00:00.000Z'));

    expect(result.removed).toBe(true);
    expect(fs.existsSync(logFile)).toBe(false);
    expect(fs.existsSync(transcript)).toBe(true);
  });

  // risk: permissions — active owners, mounted paths and open descriptors remain ineligible even when their bytes are old.
  it('fails closed for an active conversation, an open descriptor, or a mounted path', async() => {
    owners.rows = [{ ...owners.rows[0]!, status: 'active', closed_at: null }];
    expect((await service.inspect('conversation-logs')).candidates).toHaveLength(0);

    owners.rows = [{ ...owners.rows[0]!, status: 'running', closed_at: '2026-11-01T00:00:00.000Z' }];
    expect((await service.inspect('conversation-logs')).candidates).toHaveLength(0);

    owners.rows = [{ id: 'thread-1', channel_id: null, status: 'closed', closed_at: '2026-11-01T00:00:00.000Z' }];
    safety.open = true;
    expect((await service.inspect('conversation-logs')).candidates).toHaveLength(0);
    safety.open = false;
    safety.mounted = true;
    expect((await service.inspect('conversation-logs')).candidates).toHaveLength(0);
  });

  // risk: provenance — a segment without a unique database owner must block expiry, never be guessed closed.
  it('rejects an orphaned per-conversation segment with unknown provenance', async() => {
    owners.rows = [];

    const inventory = await service.inspect('conversation-logs');

    expect(inventory.complete).toBe(false);
    expect(inventory.candidates).toHaveLength(0);
    expect(fs.existsSync(logFile)).toBe(true);
  });

  // risk: permissions — symlinks are never followed or treated as writer-owned diagnostic segments.
  it('rejects a symlinked segment without touching its protected target', async() => {
    const protectedTranscript = path.join(logsDir, 'conv_thread-1.jsonl');
    fs.writeFileSync(protectedTranscript, '{"protected":"transcript"}\n', { mode: 0o600 });
    fs.unlinkSync(logFile);
    fs.symlinkSync(protectedTranscript, logFile);

    const inventory = await service.inspect('conversation-logs');

    expect(inventory.complete).toBe(false);
    expect(inventory.candidates).toHaveLength(0);
    expect(fs.readFileSync(protectedTranscript, 'utf8')).toBe('{"protected":"transcript"}\n');
  });

  // risk: permissions — a hard-link alias must not make protected transcript bytes eligible for expiry.
  it('rejects a segment inode with an additional hard-link name', async() => {
    const protectedTranscript = path.join(logsDir, 'protected-transcript.jsonl');
    fs.writeFileSync(protectedTranscript, 'protected transcript\n', { mode: 0o600 });
    fs.unlinkSync(logFile);
    fs.linkSync(protectedTranscript, logFile);

    const inventory = await service.inspect('conversation-logs');

    expect(inventory.complete).toBe(false);
    expect(inventory.candidates).toHaveLength(0);
    expect(fs.readFileSync(protectedTranscript, 'utf8')).toBe('protected transcript\n');
  });

  // risk: permissions — a symlinked root is an alias, not an owned diagnostic directory.
  it('rejects a symlinked diagnostic-log root', async() => {
    const alias = path.join(tempRoot, 'conversation-logs-alias');
    fs.symlinkSync(logsDir, alias, 'dir');
    service = new DiagnosticLogSegmentOwnerService(
      { applicationLogsDir: () => logsDir, conversationLogsDir: () => alias },
      owners,
      safety,
    );

    const inventory = await service.inspect('conversation-logs');

    expect(inventory.complete).toBe(false);
    expect(inventory.candidates).toHaveLength(0);
    expect(fs.existsSync(logFile)).toBe(true);
  });

  // risk: data retention — replacement between plan and expiry must leave the new inode and any unknown entry untouched.
  it('rejects a replaced inode immediately before expiry', async() => {
    const inventory = await service.inspect('conversation-logs');
    const unexpected = path.join(segmentDir, 'unexpected.log');
    fs.renameSync(logFile, unexpected);
    fs.writeFileSync(logFile, 'replacement diagnostics\n', { mode: 0o600 });

    const result = await service.expireClosedDiagnosticSegment('conversation-logs', inventory.candidates[0]!, Date.parse('2026-11-08T00:00:00.000Z'));

    expect(result.removed).toBe(false);
    expect(fs.existsSync(logFile)).toBe(true);
    expect(fs.existsSync(unexpected)).toBe(true);
  });

  // risk: data retention — a path swapped during the slow liveness probe must not unlink the replacement inode.
  it('rechecks the exact inode after liveness probes and before expiry', async() => {
    const inventory = await service.inspect('conversation-logs');
    const unexpected = path.join(segmentDir, 'unexpected.log');
    safety.onDescriptorRefresh = () => {
      fs.renameSync(logFile, unexpected);
      fs.writeFileSync(logFile, 'replacement during liveness probe\n', { mode: 0o600 });
      safety.onDescriptorRefresh = undefined;
    };

    const result = await service.expireClosedDiagnosticSegment('conversation-logs', inventory.candidates[0]!, Date.parse('2026-11-08T00:00:00.000Z'));

    expect(result.removed).toBe(false);
    expect(fs.readFileSync(logFile, 'utf8')).toBe('replacement during liveness probe\n');
    expect(fs.existsSync(unexpected)).toBe(true);
  });

  // risk: irreversible deletion — cancellation during a slow descriptor probe must leave the closed segment untouched.
  it('honors cancellation after liveness checks and immediately before unlink', async() => {
    const inventory = await service.inspect('conversation-logs');
    const cancellation = new AbortController();
    safety.onDescriptorRefresh = () => cancellation.abort();

    const result = await service.expireClosedDiagnosticSegment(
      'conversation-logs',
      inventory.candidates[0]!,
      Date.parse('2026-11-08T00:00:00.000Z'),
      () => !cancellation.signal.aborted,
    );

    expect(result.removed).toBe(false);
    expect(result.blockerCode).toBe('diagnostic-log-execution-stopped');
    expect(fs.existsSync(logFile)).toBe(true);
  });

  // risk: data retention — only safe, writer-owned application segments beyond the historical five-backup bound may expire.
  it('expires only the oldest safe application segment when a topic exceeds five closed backups', async() => {
    const applicationLogsDir = path.join(tempRoot, 'application-logs');
    fs.mkdirSync(applicationLogsDir, { mode: 0o700 });
    const topicRoot = path.join(applicationLogsDir, DIAGNOSTIC_LOG_SEGMENTS_DIRECTORY, 'background');
    const backupPaths: string[] = [];
    for (let index = 1; index <= APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1; index += 1) {
      const segmentId = `2026-11-0${ index }T00-00-00-000Z-segment-${ String(index).padStart(8, '0') }`;
      const directory = path.join(topicRoot, segmentId);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, 'background.log');
      fs.writeFileSync(file, `synthetic application segment ${ index }\n`, { mode: 0o600 });
      backupPaths.push(file);
    }
    service = new DiagnosticLogSegmentOwnerService(
      { applicationLogsDir: () => applicationLogsDir, conversationLogsDir: () => logsDir },
      owners,
      safety,
    );

    const inventory = await service.inspect('application-logs');
    expect(inventory.complete).toBe(true);
    expect(inventory.segments).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS + 1);
    expect(inventory.backupOverflowCandidates?.map(candidate => candidate.segmentId)).toEqual([
      '2026-11-01T00-00-00-000Z-segment-00000001',
    ]);

    const oldest = inventory.backupOverflowCandidates![0]!;
    safety.open = true;
    const openResult = await service.expireClosedDiagnosticSegment(
      'application-logs', oldest, null, undefined, APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS,
    );
    expect(openResult.removed).toBe(false);
    expect(fs.existsSync(backupPaths[0]!)).toBe(true);

    safety.open = false;
    const result = await service.expireClosedDiagnosticSegment(
      'application-logs', oldest, null, undefined, APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS,
    );

    expect(result.removed).toBe(true);
    expect(fs.existsSync(backupPaths[0]!)).toBe(false);
    expect((await service.inspect('application-logs')).segments).toHaveLength(APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS);
  });
});
