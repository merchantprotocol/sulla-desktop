// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
/** The migration files shipped with this build: their SQL, digest and the tables/extensions they create. */
export class MigrationCatalog {
    directory;
    static defaultDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');
    constructor(directory = MigrationCatalog.defaultDirectory) {
        this.directory = directory;
    }
    async installed() {
        const installed = new Map();
        for (const name of (await readdir(this.directory)).filter(value => /^\d+_[a-z0-9_]+\.sql$/.test(value))) {
            const sql = await readFile(resolve(this.directory, name), 'utf8');
            installed.set(name, {
                sql,
                hash: createHash('sha256').update(sql).digest('hex'),
                tables: MigrationCatalog.tablesCreatedBy(sql),
                extensions: MigrationCatalog.extensionsCreatedBy(sql),
            });
        }
        return installed;
    }
    static tablesCreatedBy(sql) {
        const names = new Set();
        const pattern = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?["']?([a-z][a-z0-9_]*)["']?/gi;
        for (const match of sql.matchAll(pattern))
            names.add(match[1]);
        return [...names];
    }
    static extensionsCreatedBy(sql) {
        const names = new Set();
        const pattern = /CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([a-z][a-z0-9_]*)"?/gi;
        for (const match of sql.matchAll(pattern))
            names.add(match[1]);
        return [...names];
    }
}
