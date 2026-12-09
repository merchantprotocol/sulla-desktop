// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { AntigravityLogin, googleAuthorizationUrl } from '@pkg/main/antigravityLogin';

import type { IPty } from 'node-pty';

function fakeTerminal() {
  let onData: (chunk: string) => void = () => {};
  let onExit: (result: { exitCode: number }) => void = () => {};
  const dispose = vi.fn();
  const terminal = {
    onData: vi.fn(handler => { onData = handler; return { dispose } }),
    onExit: vi.fn(handler => { onExit = handler }),
    write: vi.fn(),
    kill: vi.fn(),
  };
  return { terminal, login: new AntigravityLogin(terminal as unknown as IPty), data: (chunk: string) => onData(chunk), exit: (exitCode: number) => onExit({ exitCode }) };
}

const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=example';

describe('Antigravity Google sign-in', () => {
  it('opens only the Google authorization endpoint', () => {
    expect(googleAuthorizationUrl(`Visit ${ url }\n`)).toBe(url);
    expect(googleAuthorizationUrl(`Visit ${ url.replace('accounts.google.com', 'accounts.google.com.example.org') }\n`)).toBeUndefined();
    expect(googleAuthorizationUrl(`Visit ${ url.replace('/o/oauth2/v2/auth', '/somewhere-else') }\n`)).toBeUndefined();
  });

  it('accepts a split terminal prompt and forwards a single code to the CLI', async() => {
    const { login, terminal, data, exit } = fakeTerminal();
    data(`Visit \u001B[1m${ url.slice(0, 42) }`);
    data(`${ url.slice(42) }\u001B[0m\r\n`);
    expect(await login.waitForBrowser()).toBe(url);
    expect(() => login.submit('fake-code\nextra')).toThrow('Paste the authorization code');
    const connected = login.submit('4/mock-google-code');
    expect(() => login.submit('4/second-code')).toThrow('Start a new Antigravity sign-in');
    expect(terminal.write).toHaveBeenCalledExactlyOnceWith('4/mock-google-code\r');
    exit(0);
    await expect(connected).resolves.toBe(true);
  });

  it('releases a canceled terminal without completing a connection', async() => {
    const { login, terminal } = fakeTerminal();
    login.cancel();
    expect(terminal.kill).toHaveBeenCalledOnce();
    await expect(login.waitForBrowser()).resolves.toBeUndefined();
    await expect(login.waitForExit()).resolves.toBe(false);
  });
});
