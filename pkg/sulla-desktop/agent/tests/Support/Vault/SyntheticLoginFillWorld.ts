// SPDX-License-Identifier: GPL-2.0-or-later

import { createContext, runInContext } from 'node:vm';
import { TextDecoder } from 'node:util';

/** A persistent isolated-world global and a minimal login DOM with native-style setters. */
export class SyntheticLoginFillWorld {
  private readonly context;
  private submissions = 0;

  get submissionCount(): number { return this.submissions; }

  constructor(fields: { username: string; password: string }, url: string, crypto?: unknown) {
    const form = {
      querySelectorAll: (selector: string) => selector === 'input' ? inputs : [],
      requestSubmit: () => { this.submissions++; },
      submit: () => { this.submissions++; },
    };
    class SyntheticInput {
      constructor(readonly type: string, readonly name: 'username' | 'password', readonly formOwner = form) {}
      get form() { return this.formOwner; }
      get value(): string { return fields[this.name]; }
      set value(next: string) { fields[this.name] = next; }
      getAttribute(): null { return null; }
      setAttribute(): void {}
      getClientRects(): unknown[] { return [{}]; }
      dispatchEvent(): boolean { return true; }
    }
    const inputs = [new SyntheticInput('email', 'username'), new SyntheticInput('password', 'password')];
    const world = {
      location: new URL(url), crypto, atob: globalThis.atob, TextDecoder,
      document: form, HTMLInputElement: SyntheticInput,
      Event: class { constructor(readonly type: string) {} },
      getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    };
    this.context = createContext(Object.assign(world, { window: world }));
  }

  run(code: string): unknown { return runInContext(code, this.context); }
}
