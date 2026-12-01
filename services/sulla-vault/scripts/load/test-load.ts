// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { registerHooks } from 'node:module';

// The service and the stream path are Node code; only Electron module loading
// gets a test stub, so accidental Electron-session use fails closed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return { url: new URL('./electron-stub.mjs', import.meta.url).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// Keep stdout machine-readable: DesktopVaultTransport's route-selection line is diagnostic only.
const originalInfo = console.info.bind(console);
console.info = (...values) => process.stderr.write(`${ values.map(value => String(value)).join(' ') }\n`);

try {
  const { LoadOptionsParser } = await import('./LoadOptions.js');
  const options = new LoadOptionsParser().parse(process.argv.slice(2));
  if (options.image) {
    // Part 2: image-backed break-it charter against a pinned, disposable Vault container.
    const { Part2LoadRunner } = await import('./Part2LoadRunner.js');
    await (await Part2LoadRunner.fromArgs(process.argv.slice(2))).run();
  } else {
    // Part 1: in-process synthetic Vault (unchanged).
    const { VaultLoadRunner } = await import('./LoadRunner.js');
    await (await VaultLoadRunner.fromArgs(process.argv.slice(2))).run();
  }
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown harness failure';
  process.stderr.write(`Vault load harness failed: ${ message }\n`);
  process.exitCode = 1;
} finally {
  console.info = originalInfo;
}
