// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentContainerCliSelfCheck, AgentCliSelfCheckError, BackgroundAgentContainerCliSelfCheck,
  type BackgroundAgentContainerCliSelfCheckInput,
} from '../../../services/AgentContainerCliSelfCheck';

// Story: An agent starts working immediately even when the workspace tool check is slow or broken,
//        and the human only gets a visible "workspace tools are broken" blocker when it really is.
// Asked: 2026-12-30 · Source: card 6d505b7b (condition for keeping the startup self-check), PR #4910
// Catches: launch waiting on or dying from the check, missed or bogus blockers, leaked credentials

const SUMMARY = 'Workspace tools are broken: container CLI self-check failed';
const ARGS = ['-i', 'pod'];
const ok = (stdout: string) => ({ stdout, stderr: '' });
const failure = (props: { exitCode?: number; stderr?: string }) => Object.assign(new Error('exec failed'), props);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function input(extra: Partial<BackgroundAgentContainerCliSelfCheckInput> = {}): BackgroundAgentContainerCliSelfCheckInput {
  return { dockerExecArgs: () => ARGS, threadId: 'thread', containerName: 'box', jobId: 'job', taskIndex: 0, ...extra };
}

function harness(exec: (...args: any[]) => Promise<{ stdout: string; stderr: string }>) {
  const reporter = { raise: vi.fn(async() => true) };
  const warn = vi.fn();
  const run = vi.fn(exec);
  const check = new AgentContainerCliSelfCheck(run, async() => undefined);
  return { run, reporter, warn, background: new BackgroundAgentContainerCliSelfCheck(check, reporter, warn) };
}

afterEach(() => { vi.useRealTimers() });

describe('BackgroundAgentContainerCliSelfCheck', () => {
  it('returns at once and lets the first turn proceed while the CLI hangs for 30 seconds', async() => {
    vi.useFakeTimers();
    let settled = false;
    const h = harness(() => new Promise(resolve => setTimeout(() => { settled = true; resolve(ok('{"success":true}')) }, 30_000)));
    const order: string[] = [];

    expect(h.background.start(input())).toBeUndefined();
    order.push('first turn');
    expect(h.run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(order).toEqual(['first turn']);
    expect(h.reporter.raise).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(h.reporter.raise).not.toHaveBeenCalled();
  });

  it('warns and raises exactly one redacted blocker when the CLI fails', async() => {
    const h = harness(async() => { throw failure({ exitCode: 1, stderr: 'no lease for lease-secret-value' }) });
    h.background.start(input({ secrets: ['lease-secret-value'] }));
    await vi.waitFor(() => expect(h.reporter.raise).toHaveBeenCalled());
    await flush();

    expect(h.reporter.raise).toHaveBeenCalledExactlyOnceWith('thread', SUMMARY, 'no lease for [redacted]');
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('no lease for [redacted]'));
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('lease-secret-value');
  });

  it('caps a huge CLI error so the blocker stays readable', async() => {
    const h = harness(async() => { throw failure({ exitCode: 1, stderr: 'x'.repeat(20_000) }) });
    h.background.start(input());
    await vi.waitFor(() => expect(h.reporter.raise).toHaveBeenCalled());
    expect((h.reporter.raise.mock.calls[0] as unknown as string[])[2].length).toBeLessThanOrEqual(500);
  });

  it('never throws when building the exec args throws, and raises one blocker', async() => {
    const h = harness(async() => ok('{"success":true}'));
    expect(() => h.background.start(input({ dockerExecArgs: () => { throw new Error('Invalid exec workdir') } }))).not.toThrow();
    await vi.waitFor(() => expect(h.reporter.raise).toHaveBeenCalled());
    await flush();
    expect(h.reporter.raise).toHaveBeenCalledExactlyOnceWith('thread', SUMMARY, expect.any(String));
    expect(h.run).not.toHaveBeenCalled();
  });

  it('does nothing when cancelled before start', async() => {
    const h = harness(async() => { throw failure({ exitCode: 1 }) });
    h.background.start(input({ signal: AbortSignal.abort() }));
    await flush();
    expect(h.run).not.toHaveBeenCalled();
    expect(h.reporter.raise).not.toHaveBeenCalled();
  });

  it('does nothing when cancelled before the scheduled check runs', async() => {
    const h = harness(async() => { throw failure({ exitCode: 1 }) });
    const controller = new AbortController();
    h.background.start(input({ signal: controller.signal }));
    controller.abort();
    await flush();
    expect(h.run).not.toHaveBeenCalled();
    expect(h.reporter.raise).not.toHaveBeenCalled();
  });

  it('raises no blocker when cancelled while the CLI call is pending', async() => {
    let fail!: (error: Error) => void;
    const h = harness(() => new Promise((_resolve, reject) => { fail = reject }));
    const controller = new AbortController();
    h.background.start(input({ signal: controller.signal }));
    await vi.waitFor(() => expect(h.run).toHaveBeenCalled());
    controller.abort();
    fail(failure({ exitCode: 1, stderr: 'container gone' }));
    await flush();
    await flush();
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.reporter.raise).not.toHaveBeenCalled();
  });

  it('stops waiting to retry as soon as it is cancelled, without a blocker', async() => {
    vi.useFakeTimers();
    const exec = vi.fn(async() => { throw failure({ exitCode: 1 }) });
    const controller = new AbortController();
    const self = new AgentContainerCliSelfCheck(exec);
    const outcome = self.run(ARGS, [], controller.signal).then(() => 'passed', e => (e as Error).name);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(outcome).resolves.toBe('AbortError');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  // vitest fails the run on any unhandled rejection, so these also prove nothing escapes.
  it('swallows a rejecting reporter and a throwing logger', async() => {
    const h = harness(async() => { throw failure({ exitCode: 77, stderr: 'refused' }) });
    h.reporter.raise.mockRejectedValue(new Error('database down'));
    h.warn.mockImplementation(() => { throw new Error('logger down') });
    expect(() => h.background.start(input())).not.toThrow();
    await vi.waitFor(() => expect(h.reporter.raise).toHaveBeenCalledTimes(1));
    await flush();
  });

  it('swallows a scheduler that throws', () => {
    const background = new BackgroundAgentContainerCliSelfCheck(
      { run: vi.fn() }, { raise: vi.fn() }, () => { throw new Error('logger down') }, () => { throw new Error('no scheduler') });
    expect(() => background.start(input())).not.toThrow();
  });
});

describe('AgentContainerCliSelfCheck verdicts', () => {
  const check = (exec: () => Promise<{ stdout: string; stderr: string }>, wait = vi.fn(async(_ms: number) => undefined)) => {
    const run = vi.fn(exec);
    return { run, wait, self: new AgentContainerCliSelfCheck(run, wait) };
  };
  const cliError = async(self: AgentContainerCliSelfCheck, secrets: string[] = []) => {
    const error = await self.run(ARGS, secrets).then(() => undefined, e => e);
    expect(error).toBeInstanceOf(AgentCliSelfCheckError);
    return (error as AgentCliSelfCheckError).cliError;
  };

  it.each([
    '{"success":true}',
    ...['scope', 'credential_scope', 'tool_execution_failed', 'deadline_exceeded']
      .map(code => JSON.stringify({ success: false, error: { code } })),
  ])('passes an authenticated reply: %s', async(reply) => {
    await expect(check(async() => ok(reply)).self.run(ARGS)).resolves.toBeUndefined();
  });

  it.each([
    '', 'not json', '"text"', '42', 'null', '{}', '{"success":"true"}',
    '{"success":false,"error":{"code":"unauthorized"}}', '{"success":false}',
  ])('fails closed on: %j', async(reply) => {
    await cliError(check(async() => ok(reply)).self);
  });

  it('retries a timeout after 1s and 3s, then reports it as a timeout', async() => {
    const c = check(async() => { throw failure({ exitCode: 124 }) });
    expect(await cliError(c.self)).toBe('the call timed out');
    expect(c.run).toHaveBeenCalledTimes(3);
    expect(c.wait.mock.calls.map(call => call[0])).toEqual([1_000, 3_000]);
  });

  it('does not retry the CLI\'s own refusal (exit 77)', async() => {
    const c = check(async() => { throw failure({ exitCode: 77, stderr: 'bad session directory' }) });
    expect(await cliError(c.self)).toBe('bad session directory');
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(c.wait).not.toHaveBeenCalled();
  });

  it.each([
    ['explicit secret', 'lease is opaque-lease-1', 'opaque-lease-1'],
    ['Bearer header', 'Authorization: Bearer abc.def-123', 'abc.def-123'],
    ['token assignment', 'token=plainvalue99', 'plainvalue99'],
    ['signed token', 'got aaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccc', 'bbbbbbbbbbbbbbbbbbbb'],
    ['sk- key', 'key sk-abcdefgh12345678 rejected', 'sk-abcdefgh12345678'],
    ['GitHub token', 'ghp_abcdefgh12345678 rejected', 'ghp_abcdefgh12345678'],
  ])('redacts a %s from the error text', async(_name, stderr, secret) => {
    const text = await cliError(check(async() => { throw failure({ exitCode: 77, stderr }) }).self, ['opaque-lease-1']);
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(secret);
  });
});
