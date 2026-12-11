// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { stripVTControlCharacters } from 'node:util';

import type { IPty } from 'node-pty';

export function googleAuthorizationUrl(output: string): string | undefined {
  for (const [candidate] of stripVTControlCharacters(output).matchAll(/https:\/\/[^\s<>"']+(?=\s)/g)) {
    let url: URL;
    try { url = new URL(candidate) } catch { continue }
    if (url.origin === 'https://accounts.google.com' && !url.username && !url.password &&
        /^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname) && url.searchParams.has('client_id')) {
      return url.href;
    }
  }
  return undefined;
}

export function googleAccountChooser(authorizationUrl: string): string {
  const url = new URL(authorizationUrl);
  const prompts = new Set((url.searchParams.get('prompt') ?? '').split(' ').filter(Boolean));
  prompts.delete('none');
  prompts.add('select_account');
  url.searchParams.set('prompt', [...prompts].join(' '));
  return url.href;
}

export function antigravityLogoutSucceeded(output: string): boolean {
  return output.split('\n').some(line => {
    try {
      const response = JSON.parse(line);
      return response?.jsonrpc === '2.0' && response.id === 1 &&
        Object.hasOwn(response, 'result') && !response.error;
    } catch { return false }
  });
}

/** Google owns the sign-in exchange. Sulla forwards only the one-time code over the terminal. */
export class AntigravityLogin {
  private readonly challenge = Promise.withResolvers<string | undefined>();
  private readonly completion = Promise.withResolvers<boolean>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private ready = false;
  private submitted = false;
  private closed = false;

  constructor(private readonly terminal: IPty) {
    let output = '';
    const data = terminal.onData(chunk => {
      if (this.closed) return;
      output = (output + chunk).slice(-32_768);
      const url = googleAuthorizationUrl(output);
      if (!url) return;
      this.ready = true;
      data.dispose();
      this.challenge.resolve(url);
    });
    this.timer = setTimeout(() => this.cancel(), 5 * 60_000);
    this.timer.unref();
    terminal.onExit(({ exitCode }) => {
      data.dispose();
      this.finish(exitCode === 0);
    });
  }

  waitForBrowser(): Promise<string | undefined> { return this.challenge.promise }
  waitForExit(): Promise<boolean> { return this.completion.promise }

  submit(code: unknown): Promise<boolean> {
    if (!this.ready || this.closed || this.submitted) throw new Error('Start a new Antigravity sign-in to get a fresh code.');
    if (typeof code !== 'string' || !/^[A-Za-z0-9_./+~\-=]{6,512}$/.test(code.trim())) {
      throw new Error('Paste the authorization code shown by Google.');
    }
    this.submitted = true;
    this.terminal.write(`${ code.trim() }\r`);
    return this.waitForExit();
  }

  cancel(): void {
    if (this.closed) return;
    this.finish(false);
    try { this.terminal.kill() } catch { /* The terminal already exited. */ }
  }

  private finish(succeeded: boolean): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.challenge.resolve(undefined);
    this.completion.resolve(succeeded);
  }
}
