// SPDX-License-Identifier: GPL-2.0-or-later
import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../../services/sulla-files/src/backup/s3.js', () => ({
  AwsS3BackupClient: class AwsS3BackupClientStub {},
}));

import { createApp } from '../../../../../../services/sulla-files/src/app.js';
import { loadConfig } from '../../../../../../services/sulla-files/src/config.js';

import type { Config } from '../../../../../../services/sulla-files/src/config.js';
import type pg from 'pg';

class DesktopFilesHttpServer {
  private server?: http.Server;
  private baseUrl = '';

  async start(config: Config): Promise<void> {
    const database = { query: async() => ({ rows: [], rowCount: 0 }) } as unknown as pg.Pool;
    this.server = http.createServer(createApp(database, config));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', resolve);
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Files test server did not bind');
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async health(): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
      const request = http.get(new URL('/healthz', this.baseUrl), response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => text += chunk);
        response.on('end', () => {
          let json: unknown = text;
          try { json = JSON.parse(text) } catch { /* non-JSON body */ }
          resolve({ status: response.statusCode ?? 0, json });
        });
      });
      request.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    if (!this.server.listening) {
      this.server = undefined;
      return;
    }
    await new Promise<void>((resolve, reject) => this.server!.close(error => error ? reject(error) : resolve()));
    this.server = undefined;
  }
}

describe('Desktop Files runtime config', () => {
  let server: DesktopFilesHttpServer | undefined;
  afterEach(async() => {
    await server?.stop();
    server = undefined;
    vi.unstubAllEnvs();
  });

  it('rejects the retired server mode instead of starting as a hosted Files service', () => {
    // risk: tenant isolation — a Desktop Files binary must never run with server authority
    baseEnv();
    vi.stubEnv('SULLA_FILES_MODE', 'server');

    expect(() => loadConfig()).toThrow(/SULLA_FILES_MODE must be desktop/);
  });

  it('starts the real Files HTTP app in desktop mode when the mode is unset', async() => {
    // risk: availability — removing server mode must not prevent normal Desktop Files startup
    baseEnv();
    vi.stubEnv('SULLA_FILES_MODE', undefined);
    vi.stubEnv('SULLA_FILES_STORED_ONLY', '1');
    const config = loadConfig();
    server = new DesktopFilesHttpServer();
    await server.start(config);

    expect(config.mode).toBe('desktop');
    await expect(server.health()).resolves.toEqual({
      status: 200,
      json: expect.objectContaining({ ok: true, mode: 'desktop', locked: true }),
    });
  });

  it('loads desktop config and preserves remote server roots', () => {
    // risk: data access — Desktop must remain the local Files service even when
    // old server deployment variables are present, without losing client sync.
    vi.stubEnv('SULLA_FILES_DATABASE_URL', 'postgres://localhost/files');
    vi.stubEnv('SULLA_FILES_CAPABILITY_SIGNING_KEY', 'x'.repeat(32));
    vi.stubEnv('SULLA_FILES_MODE', 'desktop');
    vi.stubEnv('SULLA_FILES_MASTER_KEY', 'legacy-server-master-key');
    vi.stubEnv('SULLA_FILES_SERVER_URL', 'https://files.example.test');
    vi.stubEnv('SULLA_FILES_FOLDER', '/tmp/sulla-files-test-root');

    const config = loadConfig();

    expect(config.mode).toBe('desktop');
    expect(config.serverUrl).toBe('https://files.example.test');
    expect(config.fileRoots?.[0]).toMatchObject({ syncMode: 'server', path: '/tmp/sulla-files-test-root' });
    expect('serverMasterKey' in config).toBe(false);
  });

  const baseEnv = () => {
    vi.stubEnv('SULLA_FILES_DATABASE_URL', 'postgres://localhost/files');
    vi.stubEnv('SULLA_FILES_CAPABILITY_SIGNING_KEY', 'x'.repeat(32));
    vi.stubEnv('SULLA_FILES_MODE', '');
    vi.stubEnv('SULLA_FILES_FOLDER', '/tmp/sulla-files-test-root');
  };

  it('stays desktop with no mode variable at all and has no hosted-only config', () => {
    // risk: data access — mode must never be derived from env
    baseEnv();
    vi.stubEnv('SULLA_FILES_MODE', undefined);
    const config = loadConfig() as unknown as Record<string, unknown>;

    expect(config.mode).toBe('desktop');
    expect(config.serverMasterKey).toBeUndefined();
    expect(config.serverUiEnabled).toBeUndefined();
  });

  it('keeps a local root and a syncMode=server client root side by side from SULLA_FILES_ROOTS_JSON', () => {
    // risk: data access — Desktop-as-client roots must survive the server-mode removal
    baseEnv();
    vi.stubEnv('SULLA_FILES_MODE', 'desktop');
    vi.stubEnv('SULLA_FILES_ROOTS_JSON', JSON.stringify([
      { id: 'org', name: 'Org', path: '/tmp/sulla-org-root', syncMode: 'server' },
      { id: 'scratch', name: 'Scratch', path: '/tmp/sulla-scratch-root', syncMode: 'local', paused: true },
    ]));
    const config = loadConfig();

    expect(config.mode).toBe('desktop');
    const roots = config.fileRoots!;
    expect(roots.map(r => r.id)).toEqual(['default', 'org', 'scratch']);
    expect(roots.find(r => r.id === 'org')).toMatchObject({ syncMode: 'server', primary: false });
    expect(roots.find(r => r.id === 'scratch')).toMatchObject({ syncMode: 'local', paused: true });
    expect(roots.find(r => r.id === 'default')?.primary).toBe(true);
  });

  it('rejects overlapping root paths', () => {
    // risk: data integrity — two roots must never share a directory tree
    baseEnv();
    vi.stubEnv('SULLA_FILES_ROOTS_JSON', JSON.stringify([
      { id: 'a', name: 'A', path: '/tmp/sulla-files-test-root/inner', syncMode: 'local' },
    ]));

    expect(() => loadConfig()).toThrow(/overlap/);
  });
});
