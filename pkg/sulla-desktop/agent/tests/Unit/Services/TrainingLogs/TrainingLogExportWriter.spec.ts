// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/config/settingsImpl', () => ({ getSettings: () => undefined }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { on: () => undefined } }));

import type { TrainingLogsState } from '@pkg/agent/services/TrainingLogsPreference';
import { TrainingLogExportWriter, type TrainingLogsPreferenceSource } from '@pkg/agent/services/trainingLogs/TrainingLogExportWriter';
import { NodeTrainingLogFileSystem, type TrainingLogFileSystem } from '@pkg/agent/services/trainingLogs/TrainingLogFileSystem';

/** The saved Training logs choice; save() is what the Preferences page does. */
class FakePreference implements TrainingLogsPreferenceSource {
  private readonly listeners = new Set<(state: TrainingLogsState) => void>();

  constructor(private state: TrainingLogsState, private readonly defaultDirectory: string) {}

  snapshot(): TrainingLogsState {
    return { ...this.state };
  }

  onChange(listener: (state: TrainingLogsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isDefaultDirectory(directory: string): boolean {
    return path.resolve(directory) === path.resolve(this.defaultDirectory);
  }

  save(state: TrainingLogsState): void {
    this.state = { ...state };
    for (const listener of this.listeners) listener({ ...state });
  }
}

/** Real disk, except folders marked read-only refuse writes (CI may run as root, where chmod does not stop writes). */
class RecordingFileSystem implements TrainingLogFileSystem {
  readonly createdDirectories: string[] = [];
  readonly readOnly = new Set<string>();
  private readonly disk = new NodeTrainingLogFileSystem();

  async append(filePath: string, text: string): Promise<void> {
    this.refuseIfReadOnly(path.dirname(filePath));
    await this.disk.append(filePath, text);
  }

  async checkWritableDirectory(directory: string): Promise<void> {
    this.refuseIfReadOnly(directory);
    await this.disk.checkWritableDirectory(directory);
  }

  async createDirectory(directory: string): Promise<void> {
    this.createdDirectories.push(directory);
    await this.disk.createDirectory(directory);
  }

  private refuseIfReadOnly(directory: string): void {
    if (this.readOnly.has(path.resolve(directory))) {
      throw Object.assign(new Error(`EACCES: permission denied, open '${ directory }'`), { code: 'EACCES' });
    }
  }
}

const quiet = { warn: () => undefined, info: () => undefined };
const roots: string[] = [];
const writers: TrainingLogExportWriter[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'training-export-'));
  roots.push(root);
  return root;
}

function writerFor(preference: FakePreference, fileSystem: TrainingLogFileSystem): TrainingLogExportWriter {
  const writer = new TrainingLogExportWriter(preference, fileSystem, undefined, undefined, undefined, quiet);
  writers.push(writer);
  return writer;
}

/** Let queued async appends reach the disk. */
async function settle(): Promise<void> {
  for (let round = 0; round < 10; round += 1) await new Promise(resolve => setTimeout(resolve, 5));
}

function filesUnder(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[]).map(entry => path.join(root, entry)).filter(entry => fs.statSync(entry).isFile());
}

function readRecords(filePath: string): Record<string, unknown>[] {
  return fs.readFileSync(filePath, 'utf-8').trim().split('\n').map(line => JSON.parse(line));
}

let clock = 0;
function event(type: string, fields: Record<string, unknown> = {}) {
  clock += 1;
  return { ts: new Date(Date.UTC(2026, 11, 15, 18, 0, clock)).toISOString(), type, ...fields };
}

function request(messages: unknown[]) {
  return event('llm_call', { direction: 'request', model: 'synthetic-model', system: 'Synthetic system prompt.', tools: [{ name: 'echo' }], messages });
}

afterEach(() => {
  for (const writer of writers.splice(0)) writer.dispose();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('TrainingLogExportWriter', () => {
  // Human story: a user who never turned Training logs on gets no conv_*.jsonl files and no logs folder created, so ~/sulla/logs stops filling their disk.
  // Requested: 2026-12-15 17:32 PT
  // Source: TRAINING-LOGS-BRIEF.md (Jonathon quote) · ACCEPTANCE-training-logs.md L1
  // Regression caught: the export writing or creating the default folder while the switch is off.
  it('writes nothing and creates no folder while the switch is off', async () => {
    const root = tempRoot();
    const defaultDir = path.join(root, 'sulla', 'logs');
    const fileSystem = new RecordingFileSystem();
    const writer = writerFor(new FakePreference({ enabled: false, directory: defaultDir }, defaultDir), fileSystem);

    expect(writer.write('conv-off', request([{ role: 'user', content: 'hi' }]))).toBe(false);
    expect(writer.write('conv-off', event('tool_call', { toolCallId: 'call-1', toolName: 'echo', args: { text: 'x' } }))).toBe(false);
    expect(writer.write('conv-off', event('assistant_message', { content: 'done' }))).toBe(false);
    await settle();

    expect(filesUnder(root)).toEqual([]);
    expect(fs.existsSync(defaultDir)).toBe(false);
    expect(fileSystem.createdDirectories).toEqual([]);
  });

  // Human story: a user flips Training logs on mid-session and new activity is written right away; flipping it off stops writing at once and leaves existing files in place.
  // Requested: 2026-12-15 17:32 PT
  // Source: ACCEPTANCE-training-logs.md L6
  // Regression caught: a flip that only applies after restart, writing that continues after "off", an existing file deleted/truncated on "off", or the first call after re-enabling written as a delta with no prompt.
  it('starts and stops writing the moment the switch flips, keeping existing files', async () => {
    const root = tempRoot();
    const chosen = path.join(root, 'chosen');
    fs.mkdirSync(chosen);
    const preference = new FakePreference({ enabled: false, directory: chosen }, path.join(root, 'default'));
    const writer = writerFor(preference, new RecordingFileSystem());
    const file = path.join(chosen, 'conv_conv-flip.jsonl');

    writer.write('conv-flip', event('assistant_message', { content: 'before on' }));
    preference.save({ enabled: true, directory: chosen });
    expect(writer.write('conv-flip', request([{ role: 'user', content: 'first' }]))).toBe(true);
    writer.write('conv-flip', event('assistant_message', { content: 'while on' }));
    await settle();

    expect(readRecords(file).map(record => record.type)).toEqual(['prompt_snapshot', 'llm_call', 'assistant_message']);

    preference.save({ enabled: false, directory: chosen });
    expect(writer.write('conv-flip', event('assistant_message', { content: 'after off' }))).toBe(false);
    await settle();

    const afterOff = readRecords(file);
    expect(afterOff).toHaveLength(3);
    expect(JSON.stringify(afterOff)).not.toContain('after off');
    expect(JSON.stringify(afterOff)).not.toContain('before on');

    // On again: the next call must carry its full prompt so the file stays rebuildable.
    preference.save({ enabled: true, directory: chosen });
    writer.write('conv-flip', request([{ role: 'user', content: 'first' }, { role: 'assistant', content: 'second' }]));
    await settle();

    expect(readRecords(file).slice(3).map(record => record.type)).toEqual(['prompt_snapshot', 'llm_call']);
  });

  // Human story: a user picks a different folder in Preferences and new training logs go there with no restart.
  // Requested: 2026-12-15 17:36 PT
  // Source: TRAINING-LOGS-BRIEF.md Change 2026-12-15 17:37 PT · ACCEPTANCE-training-logs.md L13
  // Regression caught: new events still going to the old folder after a folder change.
  it('sends new events to a newly chosen folder at once', async () => {
    const root = tempRoot();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const preference = new FakePreference({ enabled: true, directory: first }, path.join(root, 'default'));
    const writer = writerFor(preference, new RecordingFileSystem());

    writer.write('conv-move', event('assistant_message', { content: 'to first' }));
    await settle();
    preference.save({ enabled: true, directory: second });
    writer.write('conv-move', event('assistant_message', { content: 'to second' }));
    await settle();

    expect(readRecords(path.join(first, 'conv_conv-move.jsonl')).map(record => record.content)).toEqual(['to first']);
    expect(readRecords(path.join(second, 'conv_conv-move.jsonl')).map(record => record.content)).toEqual(['to second']);
  });

  // Human story: a user's chosen folder is on an unplugged drive; Sulla writes nothing anywhere else, never recreates the folder, and agents keep working.
  // Requested: 2026-12-15 17:36 PT
  // Source: TRAINING-LOGS-BRIEF.md Change 2026-12-15 17:37 PT · ACCEPTANCE-training-logs.md L13
  // Regression caught: mkdir of the missing chosen folder, a fallback write into the default folder, write() throwing into the agent, or a missing status warning.
  it('writes nothing anywhere and never creates a missing chosen folder', async () => {
    const root = tempRoot();
    const defaultDir = path.join(root, 'default');
    const unplugged = path.join(root, 'unplugged-drive', 'logs');
    const fileSystem = new RecordingFileSystem();
    const writer = writerFor(new FakePreference({ enabled: true, directory: unplugged }, defaultDir), fileSystem);

    for (let index = 0; index < 5; index += 1) {
      expect(() => writer.write('conv-missing', event('assistant_message', { content: `message ${ index }` }))).not.toThrow();
    }
    await settle();

    expect(fs.existsSync(path.join(root, 'unplugged-drive'))).toBe(false);
    expect(fs.existsSync(defaultDir)).toBe(false);
    expect(filesUnder(root)).toEqual([]);
    expect(fileSystem.createdDirectories).toEqual([]);
    expect(writer.status().state).toBe('unavailable');
  });

  // Human story: a user's chosen folder is read-only; nothing is written there or anywhere else, and Preferences can show a warning.
  // Requested: 2026-12-15 17:36 PT
  // Source: ACCEPTANCE-training-logs.md L13
  // Regression caught: a read-only folder falling back to the default folder, a folder created elsewhere, or status claiming logs are being saved.
  it('writes nothing anywhere when the chosen folder is read-only', async () => {
    const root = tempRoot();
    const defaultDir = path.join(root, 'default');
    const readOnly = path.join(root, 'read-only');
    fs.mkdirSync(readOnly);
    const fileSystem = new RecordingFileSystem();
    fileSystem.readOnly.add(path.resolve(readOnly));
    const writer = writerFor(new FakePreference({ enabled: true, directory: readOnly }, defaultDir), fileSystem);

    writer.write('conv-ro', request([{ role: 'user', content: 'hello' }]));
    writer.write('conv-ro', event('assistant_message', { content: 'reply' }));
    await settle();

    expect(filesUnder(root)).toEqual([]);
    expect(fs.existsSync(defaultDir)).toBe(false);
    expect(fileSystem.createdDirectories).toEqual([]);
    expect(writer.status().state).toBe('unavailable');
  });

  // Human story: crypto-wallet data never leaves the wallet, including into a training-log file the user turned on.
  // Requested: standing seal (crypto-wallet data is sealed)
  // Source: TRAINING-LOGS-BRIEF.md constraints · user story 11 in the epic brief
  // Regression caught: a wallet tool call, its result, or a wallet call embedded in a later prompt written to conv_<id>.jsonl.
  it('keeps wallet tool calls and their results out of the export, even when the call was logged while off', async () => {
    const root = tempRoot();
    const chosen = path.join(root, 'chosen');
    fs.mkdirSync(chosen);
    const preference = new FakePreference({ enabled: false, directory: chosen }, path.join(root, 'default'));
    const writer = writerFor(preference, new RecordingFileSystem());
    const walletArgs = { command: 'curl http://localhost:4777/api/synthetic-wallet' };

    // Called while off, result arrives after the switch turns on.
    writer.write('conv-wallet', event('tool_call', { toolCallId: 'wallet-early', toolName: 'exec', args: walletArgs }));
    preference.save({ enabled: true, directory: chosen });
    writer.write('conv-wallet', event('tool_result', { toolCallId: 'wallet-early', result: 'SYNTHETIC-WALLET-SECRET-1' }));
    writer.write('conv-wallet', event('tool_call', { toolCallId: 'wallet-late', toolName: 'exec', args: walletArgs }));
    writer.write('conv-wallet', event('tool_result', { toolCallId: 'wallet-late', result: 'SYNTHETIC-WALLET-SECRET-2' }));
    writer.write('conv-wallet', request([
      { role: 'user', content: 'check it' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'wallet-late', name: 'exec', input: walletArgs }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wallet-late', content: 'SYNTHETIC-WALLET-SECRET-2' }] },
    ]));
    writer.write('conv-wallet', event('tool_call', { toolCallId: 'plain', toolName: 'echo', args: { text: 'ordinary' } }));
    await settle();

    const text = fs.readFileSync(path.join(chosen, 'conv_conv-wallet.jsonl'), 'utf-8');

    expect(text).not.toContain('4777');
    expect(text).not.toContain('SYNTHETIC-WALLET-SECRET');
    expect(text).not.toContain('wallet-early');
    expect(text).toContain('ordinary');
  });
});
