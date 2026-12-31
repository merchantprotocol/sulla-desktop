// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story (Jonathon, 2026-12-30, Brief B · Spreadsheets, B11/B15): every spreadsheet save is a new
 * version, and a save made from a stale copy is refused. So a save always names the version it
 * started from, and workbook bytes never travel the text save route.
 * Skipped until SpreadsheetFileGateway exists.
 */
import { describe, expect, it } from 'vitest';

interface SaveRequest { path: string; bytes: Uint8Array; baseVersionId?: string; message: string }
interface Gateway { save(request: SaveRequest): Promise<unknown> }
type GatewayClass = new (transport: unknown) => Gateway;

// @ts-ignore -- import.meta.glob is provided by Vitest
const modules: Record<string, Record<string, unknown>> = import.meta.glob(
  '../../../../pages/files/spreadsheet/io/**/SpreadsheetFileGateway.ts', { eager: true });

/** Stands in for whatever the gateway is given to reach Files, and records every call. */
class RecordingTransport {
  readonly calls: { method: string; args: unknown[] }[] = [];

  get proxy(): unknown {
    return new Proxy({}, {
      get: (_target, property) => property === 'then'
        ? undefined
        : (...args: unknown[]) => {
          this.calls.push({ method: String(property), args });

          return Promise.resolve({});
        },
    });
  }

  get usedTextRoute(): boolean {
    return this.calls.some(call => call.method === 'saveContent' || call.args.includes('sulla-files:save-content'));
  }

  /** Calls that hand over these exact bytes, as binary. */
  carrying(bytes: Uint8Array) {
    return this.calls.filter(call => this.values(call.args).some(value =>
      value instanceof Uint8Array && Buffer.from(value).equals(Buffer.from(bytes))));
  }

  values(value: unknown): unknown[] {
    if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return [value];

    return Object.values(value).flatMap(item => this.values(item));
  }
}

describe.skipIf(Object.keys(modules).length === 0)('SpreadsheetFileGateway save', () => {
  // Not valid UTF-8, so a text route would corrupt it.
  const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x80]);
  const request = { path: 'Budget/q1.xlsx', bytes, message: 'Edited one cell' };
  const gateway = (transport: RecordingTransport) => {
    const type = Object.values(modules)[0].SpreadsheetFileGateway as GatewayClass;

    return new type(transport.proxy);
  };

  it('sends the exact bytes with the base version, never over the text route', async() => {
    const transport = new RecordingTransport();

    // The stub answers with an empty object; only what was sent is under test.
    await gateway(transport).save({ ...request, baseVersionId: 'version-1' }).catch(() => undefined);

    const sent = transport.carrying(bytes);

    expect(sent).toHaveLength(1);
    expect(transport.values(sent[0].args)).toContain('version-1');
    expect(transport.usedTextRoute).toBe(false);
  });

  it.each([undefined, ''])('refuses a save whose base version is %j and sends nothing', async(baseVersionId) => {
    const transport = new RecordingTransport();
    const outcome = await gateway(transport).save({ ...request, baseVersionId })
      .then(value => value as { ok?: boolean } | undefined, () => ({ ok: false }));

    expect(outcome?.ok).toBe(false);
    expect(transport.carrying(bytes)).toHaveLength(0);
    expect(transport.usedTextRoute).toBe(false);
  });
});
