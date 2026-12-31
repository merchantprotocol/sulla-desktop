// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AntigravityDirectAuthService } from '../../../languagemodels/AntigravityDirectAuthService';

describe('AntigravityDirectAuthService', () => {
  it('issues a direct-auth lease with no HTTP proxy capability and scrubs the persistent token on close', async() => {
    const execGuest = vi.fn().mockResolvedValue('');
    const service = new AntigravityDirectAuthService(execGuest);
    const lease = service.createLease({
      antigravityHome: '/mnt/data/sulla/runtime/conversations/conv-1/home/antigravity',
    });

    expect(lease.config.baseUrl).toBe('https://daily-cloudcode-pa.googleapis.com');
    expect(lease.config.environment).toEqual({});
    expect(lease.signal.aborted).toBe(false);

    await lease.close();
    expect(lease.signal.aborted).toBe(true);
    expect(execGuest).toHaveBeenCalledOnce();
    expect(execGuest.mock.calls[0][1]).toEqual(['/mnt/data/sulla/runtime/conversations/conv-1/home/antigravity']);
    expect(execGuest.mock.calls[0][0]).toContain('rm -f -- "$target"');
  });

  it('refuses to scrub paths outside the private conversations root', async() => {
    const execGuest = vi.fn().mockResolvedValue('');
    const service = new AntigravityDirectAuthService(execGuest);

    await service.scrubPersistentHomeToken('/etc');
    expect(execGuest).not.toHaveBeenCalled();
  });

  // Story: a shared-workspace agent gets its own Google Antigravity login, and no other agent can read it
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: the token landing in the common home, readable by others, or copied as the wrong user; a hostile name reaching the shell
  it.each([
    ['its own container', undefined],
    ['a shared-workspace session', { user: '10001:1000' }],
  ])('copies the token privately into %s and denies reading it', async(_name, session) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sulla-agy-'));
    try {
      const home = path.join(root, 'session-home');
      const bin = path.join(root, 'bin');
      const source = path.join(root, '.gemini/antigravity-cli');
      mkdirSync(source, { recursive: true });
      mkdirSync(bin);
      writeFileSync(path.join(source, 'antigravity-oauth-token'), 'synthetic-token');
      // `docker exec` runs here; the default container home moves into the temp dir.
      writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nshift\nwhile :; do case "$1" in --user) echo "$2" >> "$ROOT/users"; shift 2;; --env) shift 2;; --interactive) shift;; *) break;; esac; done\nshift\nexec "$@"\n', { mode: 0o755 });
      const runGuest = async(script: string, args: readonly string[] = []) => execFileSync('sh', [
        '-c', script, 'agy', ...args.map(a => a.replaceAll('/home/sulla', home)),
      ], { env: { PATH: `${ bin }:${ process.env.PATH }`, HOME: root, ROOT: root }, encoding: 'utf8' });
      const service = new AntigravityDirectAuthService(runGuest);

      await service.syncContainerHome('sulla-ws-acme--widgets', session && { ...session, homeDirectory: home });

      const token = path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
      expect(readFileSync(token, 'utf8')).toBe('synthetic-token');
      expect(statSync(token).mode & 0o077).toBe(0);
      const settings = JSON.parse(readFileSync(path.join(home, '.gemini/antigravity-cli/settings.json'), 'utf8'));
      expect(settings.permissions.deny).toEqual([`read_file(${ home }/.gemini)`]);
      const users = existsSync(path.join(root, 'users')) ? readFileSync(path.join(root, 'users'), 'utf8').trim().split('\n') : [];
      expect(users).toEqual(session ? ['10001:1000', '10001:1000', '10001:1000'] : []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects unsafe container names, homes and users before anything runs', async() => {
    const execGuest = vi.fn().mockResolvedValue('');
    const service = new AntigravityDirectAuthService(execGuest);
    await expect(service.syncContainerHome('bad;name')).rejects.toThrow('Invalid Antigravity container name');
    for (const [homeDirectory, user] of [['/a b', '10001:1000'], ['/a\'b', '10001:1000'], ['/a/../b', '10001:1000'], ['/a', '0:0'], ['/a', 'root']]) {
      await expect(service.syncContainerHome('ok', { homeDirectory, user })).rejects.toThrow('Invalid Antigravity shared-session home');
    }
    expect(execGuest).not.toHaveBeenCalled();
  });

  it('purges copied tokens from retained conversation directories and running agent containers', async() => {
    const execGuest = vi.fn().mockResolvedValue('');
    const service = new AntigravityDirectAuthService(execGuest);

    await service.purgeAllContainerTokens();
    expect(execGuest).toHaveBeenCalledOnce();
    const [script] = execGuest.mock.calls[0];
    expect(script).toContain('*/home/antigravity/antigravity-cli/antigravity-oauth-token*');
    expect(script).toContain('label=com.sulla.workload=agent');
  });
});
