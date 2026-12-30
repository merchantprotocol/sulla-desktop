// SPDX-License-Identifier: GPL-2.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/sullaFilesClient', () => ({
  FilesApiError: class FilesApiError extends Error { constructor(message: string, readonly status: number) { super(message) } },
  getSullaFilesClient: () => ({}),
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => ({}) }));

import { SullaFilesIpcUploadService } from '@pkg/main/SullaFilesIpcUploadService';

const COLLECTION = '11111111-1111-4111-8111-111111111111';

describe('SullaFilesIpcUploadService after the server commits an upload', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-upload-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  // Story: A recording that was saved by Files is never reported as "Nothing was uploaded" because the source changed afterwards
  // Asked: 2026-12-29 · Source: Product Owner review round (upload service post-commit change = warning, not failure)
  // Catches: a committed upload being shown as failed, prompting duplicate re-uploads
  it('counts the file as imported and reports a warning when the source changes after commit', async() => {
    const source = path.join(dir, 'screen.webm');

    fs.writeFileSync(source, 'original bytes');
    const request = vi.fn(async() => {
      fs.writeFileSync(source, 'completely different and longer bytes');
      return new Response('{}', { status: 200 });
    });
    const progress = vi.fn();
    const service = new SullaFilesIpcUploadService({ request } as any);

    await expect(service.importPaths([source], '', progress, COLLECTION)).resolves.toBe(1);
    const last = progress.mock.calls[progress.mock.calls.length - 1][0];

    expect(last).toMatchObject({ done: true, percent: 100 });
    expect(String(last.warning)).toContain('Files accepted');
  });

  // Story: Normal uploads stay warning-free
  // Asked: 2026-12-29 · Source: Product Owner review round
  // Catches: spurious warnings on every upload
  it('reports no warning when the source is unchanged', async() => {
    const source = path.join(dir, 'ok.webm');

    fs.writeFileSync(source, 'stable');
    const progress = vi.fn();
    const service = new SullaFilesIpcUploadService({ request: vi.fn(async() => new Response('{}', { status: 200 })) } as any);

    await expect(service.importPaths([source], '', progress, COLLECTION)).resolves.toBe(1);
    expect(progress.mock.calls[progress.mock.calls.length - 1][0].warning).toBeUndefined();
  });
});
