// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createServer } from 'node:http';
import { join } from 'node:path';
import pg from 'pg';

import { createApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import { LocalFilesManager } from '../../src/localManager.js';
import { Store } from '../../src/store.js';

// Standalone entry point, not a Vitest worker. Run real HTTP routes, repositories and blob I/O
// without the Desktop/Vault bootstrap; only the collection key provider is synthetic.
class FilesRestartService {
  start():void {
    const { TEST_DATABASE_URL, TEST_SCHEMA, TEST_COLLECTION_ID, TEST_STORAGE_ROOT } = process.env;
    if (!process.send || !TEST_DATABASE_URL || !TEST_SCHEMA?.match(/^files_restart_[a-f0-9]{32}$/) ||
      !TEST_COLLECTION_ID || !TEST_STORAGE_ROOT) throw new Error('Missing isolated Files restart test configuration');

    const pool = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 4, options: `-csearch_path=${ TEST_SCHEMA },public` });
    const keys = async() => ({ data: Buffer.alloc(32, 1), dedup: Buffer.alloc(32, 2) });
    // Check the fixture's limited key API without bootstrapping a real keyring.
    const keyring = { unlocked: true, keys, keysFresh: keys } satisfies
      Pick<NonNullable<Config['keyring']>, 'unlocked' | 'keys' | 'keysFresh'>;
    const filesRoot = join(TEST_STORAGE_ROOT, 'files');
    const config:Config = {
      port: 0, databaseUrl: TEST_DATABASE_URL, dataRoot: TEST_STORAGE_ROOT, filesRoot,
      chunkRoot: join(TEST_STORAGE_ROOT, 'chunks'), modelDir: TEST_STORAGE_ROOT, caseInsensitiveRoot: false,
      capabilitySigningKey: Buffer.alloc(32, 7), localToken: 'test-local', mode: 'desktop',
      deviceId: 'restart-device', userId: 'restart-user', cloudUrl: '', paused: true, fuseExperiment: true,
      keyring: keyring as unknown as Config['keyring'],
      fileRoots: [{ id: 'default', name: 'Files', path: filesRoot, syncMode: 'local', paused: true, exclusions: [], primary: true }],
    };
    const store = new Store(config.chunkRoot);
    const manager = new LocalFilesManager(pool, config, undefined, undefined, store, undefined, undefined,
      new Map([['default', TEST_COLLECTION_ID]]));
    const server = createServer(createApp(pool, config, manager, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, store));
    process.once('disconnect', () => process.exit(0));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Files restart test failed to bind a TCP port');
      process.send!(address.port);
    });
  }
}

new FilesRestartService().start();
