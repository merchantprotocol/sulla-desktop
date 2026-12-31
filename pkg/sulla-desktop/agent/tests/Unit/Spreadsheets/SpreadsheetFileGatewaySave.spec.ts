// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story (Jonathon, 2026-12-30, Brief B · Spreadsheets, B11/B15): every spreadsheet save is a new
 * version, and a save made from a stale copy is refused instead of overwriting the newer one.
 * Runs the real gateway, desktop port and main-process save handler; only Files HTTP is faked.
 */
import { describe, expect, it, vi } from 'vitest';

import { SullaFilesIpcSpreadsheetHandlers } from '@pkg/main/SullaFilesIpcSpreadsheetHandlers';
import { DesktopSpreadsheetFileIoPort } from '@pkg/pages/files/spreadsheet/io/DesktopSpreadsheetFileIoPort';
import { SpreadsheetFileGateway } from '@pkg/pages/files/spreadsheet/io/SpreadsheetFileGateway';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ isAgentWindowSender: () => true }));
vi.mock('@pkg/main/sullaFilesClient', () => ({ FilesApiError: class extends Error {} }));

const id = (digit: number) => `${ String(digit).repeat(8) }-1111-4111-8111-111111111111`;
const OPENED = id(3);
const NEWER = id(4);
const SAVED = id(5);
const fileRef = { fileId: id(1), collectionId: id(2), path: 'Budget/q1.xlsx' };
// Not valid UTF-8, so a text route would corrupt it.
const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0xfe, 0x80]);

/** A gateway wired to the real desktop save path, answering each upload with one Files reply. */
class SavePath {
  readonly requests: { url: URL; init: { method?: string; body?: unknown } }[] = [];
  readonly gateway: SpreadsheetFileGateway;

  constructor(status: number, reply: Record<string, unknown>) {
    const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
    const api = {
      client: {
        request: (endpoint: string, init: { method?: string; body?: unknown }) => {
          this.requests.push({ url: new URL(endpoint, 'https://files.invalid'), init });

          return Promise.resolve(new Response(JSON.stringify(reply), { status }));
        },
      },
    };
    const mainFrame = {};
    const event = { sender: { id: 1, mainFrame }, senderFrame: mainFrame };

    new SullaFilesIpcSpreadsheetHandlers(api as any).register({
      handle: (channel: string, listener: any) => { handlers.set(channel, listener) },
    });
    const ipc = { invoke: async(channel: string, input: unknown) => handlers.get(channel)!(event, input) };

    this.gateway = new SpreadsheetFileGateway(new DesktopSpreadsheetFileIoPort(ipc as any));
  }

  save(baseVersionId: string) {
    return this.gateway.save({ fileRef, bytes, baseVersionId, message: 'Edited one cell' });
  }
}

describe('spreadsheet save path', () => {
  it('uploads the exact bytes against the opened version and returns the new one', async() => {
    const path = new SavePath(201, { current_version_id: SAVED });

    await expect(path.save(OPENED)).resolves.toEqual({ version: SAVED });

    expect(path.requests).toHaveLength(1);
    const { url, init } = path.requests[0];

    expect([init.method, url.pathname]).toEqual(['PUT', '/v1/files/upload']);
    expect(url.searchParams.get('baseVersionId')).toBe(OPENED);
    expect(Buffer.from(init.body as Uint8Array).equals(Buffer.from(bytes))).toBe(true);
  });

  it.each([undefined, ''])('refuses a save whose base version is %j and uploads nothing', async(baseVersionId) => {
    const path = new SavePath(201, { current_version_id: SAVED });

    await expect(path.save(baseVersionId as string)).rejects.toThrow();
    expect(path.requests).toHaveLength(0);
  });

  it('reports a stale save as a conflict and never retries over the newer version', async() => {
    // The body FileContentWriteRoutes sends for a stale upload.
    const path = new SavePath(409, {
      code:             'VERSION_CONFLICT',
      error:            'The Files version this upload was based on is no longer current.',
      currentVersionId: NEWER,
    });

    await expect(path.save(OPENED)).resolves.toEqual({ conflict: { currentVersion: NEWER } });
    await expect(path.save(OPENED)).resolves.toEqual({ conflict: { currentVersion: NEWER } });

    expect(path.requests.map(request => request.url.searchParams.get('baseVersionId'))).toEqual([OPENED, OPENED]);
  });
});
