// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { constants } from 'node:fs';
import { access, copyFile, link, mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
export const BACKUP_ROOT = '/var/lib/sulla-files-backups';
export function localBackupRoot(root) {
    if (typeof root !== 'string' || !root.startsWith(`${BACKUP_ROOT}/`) || root.includes('\\') || root.split('/').some(part => part === '.' || part === '..'))
        throw new Error('Local backups require a subfolder of the VM backup disk');
    const subdir = root.slice(BACKUP_ROOT.length + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(subdir) || subdir.startsWith('nas-'))
        throw new Error('Invalid local backup subfolder');
    return root;
}
export async function checkedBackupDirectory(root) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (await realpath(root) !== root)
        throw new Error('Backup directories cannot contain symbolic links');
    return root;
}
function safeKey(key) {
    const value = normalize(key).replaceAll('\\', '/');
    if (!value || isAbsolute(value) || value === '..' || value.startsWith('../'))
        throw new Error('Unsafe backup object key');
    return value;
}
export class LocalBackupObjectStore {
    root;
    cleanup;
    description;
    constructor(root, cleanup) {
        this.root = root;
        this.cleanup = cleanup;
        this.root = resolve(root);
        this.description = `local:${this.root}`;
    }
    path(key) {
        const result = resolve(this.root, safeKey(key));
        if (relative(this.root, result).startsWith('..'))
            throw new Error('Backup object escaped its destination');
        return result;
    }
    async has(key) { try {
        await access(this.path(key), constants.F_OK);
        return true;
    }
    catch (error) {
        if (error?.code === 'ENOENT')
            return false;
        throw error;
    } }
    async putImmutable(key, value) {
        const destination = this.path(key);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
        const handle = await open(temporary, 'wx', 0o600);
        try {
            await handle.writeFile(value);
            await handle.sync();
        }
        finally {
            await handle.close();
        }
        try {
            await link(temporary, destination);
        }
        catch (error) {
            if (error?.code !== 'EEXIST')
                throw error;
        }
        finally {
            await rm(temporary, { force: true });
        }
    }
    async putFileImmutable(key, source) {
        const destination = this.path(key);
        if (await this.has(key))
            return;
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`;
        await copyFile(source, temporary, constants.COPYFILE_EXCL);
        const handle = await open(temporary, 'r');
        try {
            await handle.sync();
        }
        finally {
            await handle.close();
        }
        try {
            await link(temporary, destination);
        }
        catch (error) {
            if (error?.code !== 'EEXIST')
                throw error;
        }
        finally {
            await rm(temporary, { force: true });
        }
    }
    get(key) { return readFile(this.path(key)); }
    remove(key) { return rm(this.path(key), { force: true }); }
    close() { return this.cleanup?.() ?? Promise.resolve(); }
}
class S3ObjectStore {
    config;
    transport;
    description;
    constructor(config, transport) {
        this.config = config;
        this.transport = transport;
        const endpoint = new URL(config.endpoint);
        if (endpoint.protocol !== 'https:')
            throw new Error('S3 backup destinations require HTTPS');
        this.description = `s3:${endpoint.origin}/${config.bucket}`;
    }
    key(key) { return [this.config.prefix?.replace(/^\/+|\/+$/g, ''), safeKey(key)].filter(Boolean).join('/'); }
    has(key) { return this.transport.head(this.config.bucket, this.key(key)); }
    putImmutable(key, value) { return this.transport.put(this.config.bucket, this.key(key), Buffer.isBuffer(value) ? value : Buffer.from(value)); }
    putFileImmutable(key, source) { return this.transport.putFile(this.config.bucket, this.key(key), source); }
    get(key) { return this.transport.get(this.config.bucket, this.key(key)); }
    remove(key) { return this.transport.delete(this.config.bucket, this.key(key)); }
    async close() { this.transport.close?.(); }
}
export async function openBackupDestination(config, dependencies = {}) {
    if (config.kind === 'local')
        return new LocalBackupObjectStore(await checkedBackupDirectory(localBackupRoot(config.root)));
    if (!dependencies.s3)
        throw new Error('S3 backup transport is not configured');
    return new S3ObjectStore(config, dependencies.s3);
}
