// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { SSEStreamReader } from '../../../languagemodels/SSEStreamReader';

describe('SSE stream reading', () => {
  it('parses complete provider events', async() => {
    // risk: changes to shared provider parsing drop or corrupt valid model output.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: message\ndata: {"content":"ok"}\n\n'));
        controller.close();
      },
    });
    const events = [];
    for await (const event of new SSEStreamReader().read(body)) events.push(event);

    expect(events).toEqual([{ event: 'message', data: '{"content":"ok"}' }]);
  });

  it('ends quietly and cancels a pending read when its caller aborts', async() => {
    // risk: a user stop mid-stream surfaces as an error, or leaves the provider reader locked and the run stuck.
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true } });
    const controller = new AbortController();
    const result = new SSEStreamReader().read(body, controller.signal).next();
    controller.abort(new DOMException('Operation aborted', 'AbortError'));

    await expect(result).resolves.toEqual({ done: true, value: undefined });
    expect(cancelled).toBe(true);
  });

  it('keeps events already received when the user stops mid-stream', async() => {
    // risk: data — a stop discards partial model text the user already saw streaming.
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller } });
    const controller = new AbortController();
    const events: string[] = [];
    const reading = (async() => {
      for await (const event of new SSEStreamReader().read(body, controller.signal)) {
        events.push(event.data);
        if (events.length === 1) setTimeout(() => controller.abort(), 0);
      }
    })();
    push.enqueue(new TextEncoder().encode('data: {"delta":"Hel"}\n\n'));

    await expect(reading).resolves.toBeUndefined();
    expect(events).toEqual(['{"delta":"Hel"}']);
  });

  it('treats a body error caused by the same stop as a quiet end, but still surfaces unrelated stream errors', async() => {
    // risk: real provider stream failures are swallowed as if the user had stopped.
    const stopped = new AbortController();
    const abortedBody = new ReadableStream<Uint8Array>({ pull: controller => { stopped.abort(); controller.error(new DOMException('aborted', 'AbortError')) } });
    const quiet: unknown[] = [];
    for await (const event of new SSEStreamReader().read(abortedBody, stopped.signal)) quiet.push(event);
    expect(quiet).toEqual([]);

    const brokenBody = new ReadableStream<Uint8Array>({ pull: controller => controller.error(new Error('connection reset')) });
    const failure = (async() => { for await (const _event of new SSEStreamReader().read(brokenBody, new AbortController().signal)) { /* none */ } })();
    await expect(failure).rejects.toThrow('connection reset');
  });
});
