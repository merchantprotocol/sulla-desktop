// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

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

  it('syncs the VM token directly inside the VM with a read_file deny boundary and rejects unsafe container names', async() => {
    const execGuest = vi.fn().mockResolvedValue('');
    const service = new AntigravityDirectAuthService(execGuest);

    await expect(service.syncContainerHome('bad;name')).rejects.toThrow('Invalid Antigravity container name');
    expect(execGuest).not.toHaveBeenCalled();

    await service.syncContainerHome('sulla-agent-chat-1');
    expect(execGuest).toHaveBeenCalledOnce();
    const [script, args] = execGuest.mock.calls[0];
    expect(script).toContain('$HOME/.gemini/antigravity-cli/antigravity-oauth-token');
    expect(script).toContain('[ -s "/home/sulla/.gemini/antigravity-cli/antigravity-oauth-token" ] && ! grep -q "sulla-brokered"');
    expect(args?.[0]).toBe('sulla-agent-chat-1');
    expect(JSON.parse(args?.[1] ?? '{}')).toEqual({
      permissions: { deny: ['read_file(/home/sulla/.gemini)'] },
    });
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
