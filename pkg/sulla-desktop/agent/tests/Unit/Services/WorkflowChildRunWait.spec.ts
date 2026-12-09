// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ChildRunWaiter } from '../../../../../../services/sulla-workflows/src/childRunWaiter.js';

const managerUrl = 'https://workflow-manager.test';
const runToken = 'test-only-run-token';
const dayInMilliseconds = 24 * 60 * 60_000;

function responseFor(run: unknown, status = 200): Response {
  return new Response(JSON.stringify(run), { status });
}

afterEach(() => vi.restoreAllMocks());

describe('ChildRunWaiter', () => {
  it('keeps waiting past 24 simulated hours and returns the completed child result', async() => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(responseFor({ status: 'running' }))
      .mockResolvedValueOnce(responseFor({
        status: 'completed',
        playbook_state: {
          completedNodeIds: ['final'],
          nodeOutputs: { final: { result: { answer: 'child result' } } },
        },
      }));
    const wait = vi.fn(async(milliseconds: number) => { now += dayInMilliseconds + milliseconds; });
    const waiter = new ChildRunWaiter(fetcher, managerUrl, runToken, wait);

    await expect(waiter.waitForChild('child/one')).resolves.toEqual({ answer: 'child result' });

    expect(now).toBeGreaterThan(dayInMilliseconds);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1, `${ managerUrl }/v1/runs/child%2Fone`, {
      headers: { Authorization: `Bearer ${ runToken }` },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(1_000);
  });

  it('throws the child failure without retrying', async() => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(responseFor({ status: 'failed', error: 'child failed' }));
    const wait = vi.fn(async() => {});

    await expect(new ChildRunWaiter(fetcher, managerUrl, runToken, wait).waitForChild('child-1'))
      .rejects.toThrow('Child run child-1 failed: child failed');
    expect(wait).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'stopped', 'aborted'])('throws when the child ends with %s', async(status) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(responseFor({ status }));
    const wait = vi.fn(async() => {});

    await expect(new ChildRunWaiter(fetcher, managerUrl, runToken, wait).waitForChild('child-1'))
      .rejects.toThrow(`Child run child-1 ended ${ status }`);
    expect(wait).not.toHaveBeenCalled();
  });

  it('preserves the user-input suspension error', async() => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(responseFor({ status: 'suspended', wait_kind: 'user-input' }));
    const wait = vi.fn(async() => {});

    await expect(new ChildRunWaiter(fetcher, managerUrl, runToken, wait).waitForChild('child-1'))
      .rejects.toThrow('Child run child-1 requires user input');
    expect(wait).not.toHaveBeenCalled();
  });

  it('continues waiting for a suspended child that is not waiting for user input', async() => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(responseFor({ status: 'suspended', wait_kind: 'timer' }))
      .mockResolvedValueOnce(responseFor({
        status: 'completed',
        playbook_state: { completedNodeIds: ['final'], nodeOutputs: { final: { result: 'resumed' } } },
      }));
    const wait = vi.fn(async() => {});

    await expect(new ChildRunWaiter(fetcher, managerUrl, runToken, wait).waitForChild('child-1')).resolves.toBe('resumed');
    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(1_000);
  });

  it('throws on a non-ok lookup response', async() => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(responseFor({ error: 'not found' }, 404));
    const wait = vi.fn(async() => {});

    await expect(new ChildRunWaiter(fetcher, managerUrl, runToken, wait).waitForChild('missing'))
      .rejects.toThrow('Child run missing lookup failed (404)');
    expect(wait).not.toHaveBeenCalled();
  });
});
