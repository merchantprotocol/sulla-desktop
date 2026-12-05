// SPDX-License-Identifier: GPL-2.0-or-later
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const root = path.dirname(fileURLToPath(import.meta.url));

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
    reporters: ['github-actions'],
    silent: true,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
