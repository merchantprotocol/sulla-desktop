// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const TEST_IMAGE_NODE_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=2 --import=/opt/loadtest/TestOnlyEgressPreload.mjs';

const TEST_ONLY_FILES = Object.freeze([
  'TestOnlyEgressPreload.mjs',
  'TestOnlyEgressLoader.mjs',
  'TestOnlyEgressPolicy.mjs',
]);
const PINNED_IMAGE = /^ghcr\.io\/merchantprotocol\/sulla-vault(?::sha-[0-9a-f]{40}|@sha256:[0-9a-f]{64})$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const SAFE_PREFIX = /^[a-z0-9][a-z0-9_.-]{2,100}$/i;

/** Builds a local-only derived image without changing the packaged image or its bundle pin. */
export class DerivedVaultTestImage {
  tag(commitSha, namePrefix) {
    if (!FULL_SHA.test(commitSha ?? '')) throw new Error('Test image requires the full pinned Vault commit SHA');
    if (!SAFE_PREFIX.test(namePrefix ?? '')) throw new Error('Test image requires a safe run name prefix');
    return `sulla-vault-loadtest:${ commitSha.slice(0, 12) }-${ namePrefix }`;
  }

  renderDockerfile(baseImageRef) {
    if (!PINNED_IMAGE.test(baseImageRef ?? '')) throw new Error('Test image must be derived from a pinned Vault image');
    return [
      `FROM ${ baseImageRef }`,
      'COPY TestOnlyEgressPolicy.mjs /opt/loadtest/TestOnlyEgressPolicy.mjs',
      'COPY TestOnlyEgressLoader.mjs /opt/loadtest/TestOnlyEgressLoader.mjs',
      'COPY TestOnlyEgressPreload.mjs /opt/loadtest/TestOnlyEgressPreload.mjs',
      `ENV NODE_OPTIONS="${ TEST_IMAGE_NODE_OPTIONS }"`,
      '',
    ].join('\n');
  }

  async prepareContext(contextPath, baseImageRef, sourceDirectory) {
    await mkdir(contextPath, { recursive: true, mode: 0o755 });
    for (const file of TEST_ONLY_FILES) await copyFile(join(sourceDirectory, file), join(contextPath, file));
    const dockerfile = this.renderDockerfile(baseImageRef);
    await writeFile(join(contextPath, 'Dockerfile'), dockerfile, { mode: 0o644 });
    return dockerfile;
  }
}
