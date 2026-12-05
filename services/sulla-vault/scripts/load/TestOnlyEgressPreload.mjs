// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readFile } from 'node:fs/promises';
import { register } from 'node:module';

import { TestOnlyEgressPolicy } from './TestOnlyEgressPolicy.mjs';

const REQUIRED_OPTIONS = '--max-old-space-size=256 --max-semi-space-size=2 --import=/opt/loadtest/TestOnlyEgressPreload.mjs';
const REQUIRED_MEMORY_BYTES = 768 * 1024 * 1024;
const PRELOAD_PATH = '/opt/loadtest/TestOnlyEgressPreload.mjs';

/** Validates the synthetic image environment and installs the narrowly scoped ESM load hook. */
export class TestOnlyEgressPreload {
  constructor(
    environment = process.env,
    nodeRuntime = process,
    readText = path => readFile(path, 'utf8'),
    registerLoader = register,
    writeOutput = line => process.stdout.write(line),
  ) {
    this.environment = environment;
    this.nodeRuntime = nodeRuntime;
    this.readText = readText;
    this.registerLoader = registerLoader;
    this.writeOutput = writeOutput;
  }

  async install() {
    const policy = new TestOnlyEgressPolicy(this.environment.LOADTEST_SYNTHETIC_UPSTREAM);
    const memoryLimitBytes = await this.readMemoryLimitBytes();
    if (!/^v24\./.test(this.nodeRuntime.version) || this.environment.NODE_OPTIONS !== REQUIRED_OPTIONS ||
      this.environment.UV_THREADPOOL_SIZE !== '16' || memoryLimitBytes !== REQUIRED_MEMORY_BYTES) {
      throw new Error('Test-only preload refused: Node runtime, options, or 768 MiB container limit do not match the load harness');
    }
    this.registerLoader('./TestOnlyEgressLoader.mjs', import.meta.url);
    this.writeOutput(`[sulla-vault-loadtest] active upstream=${ policy.host }:${ policy.port } node=${ this.nodeRuntime.version } memoryLimitBytes=${ REQUIRED_MEMORY_BYTES } uvThreadpoolSize=16\n`);
  }

  async readMemoryLimitBytes() {
    for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const value = (await this.readText(path)).trim();
        if (!/^\d+$/.test(value)) throw new Error('Test-only preload requires a finite container memory limit');
        const bytes = Number(value);
        if (!Number.isSafeInteger(bytes)) throw new Error('Test-only preload requires a finite container memory limit');
        return bytes;
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
    }
    throw new Error('Test-only preload requires an observable container memory limit');
  }
}

if (process.env.LOADTEST_SYNTHETIC_UPSTREAM !== undefined) {
  await new TestOnlyEgressPreload().install();
} else if ((process.env.NODE_OPTIONS ?? '').includes(PRELOAD_PATH)) {
  throw new Error('Test-only preload refused: the configured synthetic upstream allowlist is missing');
}
