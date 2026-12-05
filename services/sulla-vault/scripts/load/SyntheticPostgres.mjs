// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const POSTGRES_IMAGE = 'postgres:16-alpine';
const POSTGRES_PORT = 55_432;

/** A fresh tmpfs-only PostgreSQL service containing only synthetic test-vault data. */
export class SyntheticPostgres {
  constructor(runtime, name, workdir) {
    runtime.assertOwnedName(name);
    this.runtime = runtime;
    this.name = name;
    this.sqlDir = join(workdir, 'sql');
    this.password = randomBytes(24).toString('base64url');
    this.counter = 0;
    mkdirSync(this.sqlDir, { recursive: true, mode: 0o755 });
    chmodSync(this.sqlDir, 0o755);
  }

  get url() { return `postgresql://loadtest:${ this.password }@127.0.0.1:${ POSTGRES_PORT }/vault_test`; }

  async start() {
    this.runtime.ensurePostgresImage();
    if (this.runtime.containerNames().has(this.name)) throw new Error('Load harness refused to reuse an existing PostgreSQL container');
    this.runtime.startAnchor(this.name, [
      '-e', 'POSTGRES_USER=loadtest', '-e', `POSTGRES_PASSWORD=${ this.password }`,
      '-e', 'POSTGRES_DB=vault_test', '-e', `PGPORT=${ POSTGRES_PORT }`,
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,nodev,size=512m',
    ], POSTGRES_IMAGE);
    for (let attempt = 0; attempt < 60; attempt++) {
      try { if (this.query('SELECT 1') === '1') return; }
      catch { /* pg is still initializing inside its isolated tmpfs */ }
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
    throw new Error('Synthetic PostgreSQL did not become ready');
  }

  query(sql) {
    const file = `query-${ ++this.counter }.sql`;
    writeFileSync(join(this.sqlDir, file), `${ sql };\n`, { mode: 0o644 });
    return this.runtime.runOnce(
      ['-v', `${ this.sqlDir }:/load-sql:ro`, '-e', `PGPASSWORD=${ this.password }`],
      POSTGRES_IMAGE,
      ['psql', '-h', '127.0.0.1', '-p', String(POSTGRES_PORT), '-U', 'loadtest', '-d', 'vault_test', '-v', 'ON_ERROR_STOP=1', '-At', '-f', `/load-sql/${ file }`],
    );
  }
}
