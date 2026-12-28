// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../../Support/TestHomeEnv';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { TranscriptReadInput, TranscriptReadPage, TranscriptReadRow } from '../../../../app/Services/TranscriptReadService';
import { CheckAgentJobsWorker } from '../../../../tools/agents/check_agent_jobs';
import { ReadTranscriptWorker } from '../../../../tools/agents/read_transcript';

// The relay rejects any tool result over 1 MiB; the default budget is 256 KiB.
const DEFAULT_MAX = 262_144;
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

function row(id: number, rawLine: string): TranscriptReadRow {
  return {
    id: String(id), threadId: 'thread-1', fileIdentity: 'f', sourceOffset: String(id), lineSha256: 'x', eventAt: null, eventType: 'message',
    role: 'assistant', jobId: 'job-1', taskIndex: 0, agentId: 'a', model: null, provider: null, rawEvent: null, rawEventError: null,
    rawLine, createdAt: '2026-12-28T00:00:00.000Z',
  };
}

/** Same paging contract as TranscriptReadService: ids ascending, afterId exclusive, limit rows. */
class FakeTranscripts {
  constructor(private readonly rows: TranscriptReadRow[]) {}
  async read(input: TranscriptReadInput): Promise<TranscriptReadPage> {
    const after = BigInt(input.afterId ?? '0');
    const limit = input.limit ?? 200;
    const matching = this.rows.filter(candidate => BigInt(candidate.id) > after);
    const page = matching.slice(0, limit);
    const done = matching.length <= limit;
    return { rows: page, nextAfterId: page.at(-1)?.id ?? null, done };
  }
}

function transcriptTool(rows: TranscriptReadRow[]) {
  const tool = new ReadTranscriptWorker(new FakeTranscripts(rows) as any);
  return async(input: Record<string, unknown>) => {
    const response = await (tool as any)._validatedCall({ threadId: 'thread-1', ...input });
    expect(response.successBoolean).toBe(true);
    return { text: response.responseString as string, body: JSON.parse(response.responseString) };
  };
}

describe('read_transcript stays under the relay result cap', () => {
  // Story: Jonathon's agents can read any transcript without the result being rejected for exceeding the 1 MiB relay cap
  // Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 2, PR #4711)
  // Catches: a page of large rows (or one huge row) exceeding the byte budget so the read fails outright
  it('pages 200 rows of ~20 KB without any page over the budget, returning every row exactly once', async() => {
    const rows = Array.from({ length: 200 }, (_, index) => row(index + 1, `${ index }:` + 'a'.repeat(20_000)));
    const read = transcriptTool(rows);
    const seen: string[] = [];
    let afterId: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const { text, body } = await read({ limit: 200, ...(afterId ? { afterId } : {}) });
      expect(bytes(text)).toBeLessThanOrEqual(DEFAULT_MAX);
      seen.push(...body.rows.map((r: TranscriptReadRow) => r.id));
      if (body.done) break;
      afterId = body.nextAfterId;
    }
    expect(seen).toEqual(rows.map(r => r.id));
  });

  // Catches: one oversized row blowing the cap, or its truncation not telling the caller how to fetch the rest
  it('shrinks a single 1.2 MB row to fit and names the rowId/fieldPath call that reads it in full', async() => {
    const read = transcriptTool([row(1, 'z'.repeat(1_200_000))]);
    const { text, body } = await read({ limit: 1 });
    expect(bytes(text)).toBeLessThanOrEqual(DEFAULT_MAX);
    expect(body.rows).toHaveLength(1);
    expect(body.truncatedFields.map((f: any) => f.path)).toContain('/rows/0/rawLine');
    expect(body.rows[0].rawLine).toContain('read_transcript');
    expect(body.rows[0].rawLine).toContain('"rowId":"1"');
    expect(body.rows[0].rawLine).toContain('"fieldPath":"/rawLine"');
  });

  // Catches: a caller-supplied maxBytes escaping the allowed range (tiny budget unusable, huge budget over the relay cap)
  it('clamps maxBytes to 16384..786432', async() => {
    const read = transcriptTool([row(1, 'q'.repeat(2_000_000))]);
    const tiny = await read({ limit: 1, maxBytes: 100 });
    const huge = await read({ limit: 1, maxBytes: 50_000_000 });
    expect(tiny.body.maxBytes).toBe(16_384);
    expect(bytes(tiny.text)).toBeLessThanOrEqual(16_384);
    expect(huge.body.maxBytes).toBe(786_432);
    expect(bytes(huge.text)).toBeLessThanOrEqual(786_432);
  });

  // Catches: field windows that drop, repeat or split multi-byte characters, so a large row cannot be read back exactly
  it('rebuilds a large multi-byte row exactly from fieldOffset windows', async() => {
    const original = 'héllo 日本語 🚀 "quoted"\n'.repeat(4_000);
    const read = transcriptTool([row(7, original)]);
    let rebuilt = '';
    let fieldOffset = 0;
    for (let guard = 0; guard < 1_000; guard++) {
      const { text, body } = await read({ rowId: '7', fieldPath: '/rawLine', fieldOffset, maxBytes: 16_384 });
      expect(bytes(text)).toBeLessThanOrEqual(16_384);
      rebuilt += body.text;
      if (body.done) break;
      fieldOffset = body.nextFieldOffset;
    }
    expect(rebuilt).toBe(original);
  });
});

function job(jobId: string, result: string) {
  return {
    jobId, status: 'completed', createdAt: '2026-12-28T00:00:00.000Z', finishedAt: null, parentThreadId: 'root', parentJobId: null, parentTaskIndex: null, rootThreadId: 'root',
    tasks: [{ taskIndex: 0, agentId: 'a', label: jobId, status: 'completed', state: 'done', returned: true, result }],
  };
}

function jobsTool(jobs: ReturnType<typeof job>[]) {
  const fleet = { list: async() => jobs, job: async(id: string) => jobs.find(candidate => candidate.jobId === id) };
  const tool = new CheckAgentJobsWorker(fleet as any);
  return async(input: Record<string, unknown>) => {
    const response = await (tool as any)._validatedCall(input);
    expect(response.successBoolean).toBe(true);
    return { text: response.responseString as string, body: JSON.parse(response.responseString) };
  };
}

describe('check_agent_jobs stays under the relay result cap', () => {
  // Story: Jonathon can list and inspect agent jobs even when workers returned very large results
  // Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 2, PR #4711)
  // Catches: the job list or one job's detail exceeding the byte budget, jobs lost between pages, or long fields unreadable
  it('lists large jobs in capped pages with cursor paging that returns each job once', async() => {
    const jobs = Array.from({ length: 60 }, (_, index) => job(`job-${ index }`, 'r'.repeat(20_000)));
    const call = jobsTool(jobs);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const { text, body } = await call({ limit: 100, ...(cursor ? { cursor } : {}) });
      expect(bytes(text)).toBeLessThanOrEqual(DEFAULT_MAX);
      expect(body.total).toBe(60);
      for (const listed of body.jobs) {
        seen.push(listed.jobId);
        const result: string = listed.tasks[0].result;
        expect(bytes(result)).toBeLessThan(4_096); // strings capped near 2 KiB in list mode
        expect(result).toContain('check_agent_jobs');
        expect(result).toContain(`"jobId":"${ listed.jobId }"`);
      }
      if (!body.hasMore) { expect(body.nextCursor).toBeNull(); break }
      cursor = body.nextCursor;
    }
    expect(seen).toEqual(jobs.map(j => j.jobId));
  });

  // Catches: by-id detail of a job with a 1.2 MB result exceeding the budget, or its full result not being readable via jobId+fieldPath
  it('fits a 1.2 MB by-id detail and reads the full result back through jobId + fieldPath', async() => {
    const original = 'ünï 日本 result line\n'.repeat(60_000);
    const call = jobsTool([job('big', original)]);
    const detail = await call({ jobId: 'big' });
    expect(bytes(detail.text)).toBeLessThanOrEqual(DEFAULT_MAX);
    expect(detail.body.truncatedFields.map((f: any) => f.path)).toContain('/tasks/0/result');

    let rebuilt = '';
    let fieldOffset = 0;
    for (let guard = 0; guard < 1_000; guard++) {
      const { text, body } = await call({ jobId: 'big', fieldPath: '/tasks/0/result', fieldOffset });
      expect(bytes(text)).toBeLessThanOrEqual(DEFAULT_MAX);
      rebuilt += body.text;
      if (body.done) break;
      fieldOffset = body.nextFieldOffset;
    }
    expect(rebuilt).toBe(original);
  });
});
