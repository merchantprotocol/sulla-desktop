// SPDX-License-Identifier: GPL-2.0-or-later
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';
import type { Reporter } from 'vitest/reporters';

const root = path.dirname(fileURLToPath(import.meta.url));

// Keep Vitest's generic reporters from printing raw exceptions, paths, or
// stacks. The fixture emits only its fixed, redacted Actions notices directly;
// Vitest still controls its normal process exit code for failed assertions.
class SilentReporter implements Reporter {}

export default defineConfig({
  resolve: {
    alias: {
      '@pkg': path.join(root, 'pkg/sulla-desktop'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'pkg/sulla-desktop/agent/tests/Unit/ModelRouting/GuestCliVersionParity.spec.ts',
      'pkg/sulla-desktop/agent/tests/Unit/ModelRouting/ProviderCliSelection.spec.ts',
    ],
    reporters: [new SilentReporter()],
    silent: true,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
