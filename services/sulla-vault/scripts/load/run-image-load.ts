// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { lstat, mkdir, readdir, rm, rmdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { SyntheticPostgres } from '../../../../scripts/vault-upgrade-smoke/repositories/SyntheticPostgres.mjs';
import { SullaToolRuntime } from '../../../../scripts/vault-upgrade-smoke/runtime.mjs';
import { MachineCapacityGuard } from './TestAssets.js';
import { ImageLoadCommandParser, VaultImageManifest } from './ImageLoadCommand.js';
import { ImageBackedTestVaultInstance } from './ImageBackedTestVaultInstance.js';
import { VaultLoadRunner } from './LoadRunner.js';

class ImageLoadCommand {
  async run(argv: string[]): Promise<void> {
    const command = new ImageLoadCommandParser().parse(argv);
    const scratchRoot = join('/mnt/worktrees/_scratch', command.jobId);
    const metadataPath = join(scratchRoot, 'sulla-vault-base-image.json');
    if (resolve(command.metadataPath) !== metadataPath) throw new Error('T1 metadata must be the CI artifact in this job scratch directory');
    const metadataStat = await lstat(metadataPath);
    if (!metadataStat.isFile() || metadataStat.isSymbolicLink()) throw new Error('T1 metadata must be a regular CI artifact file');
    const entries = await readdir(scratchRoot);
    if (entries.length !== 1 || entries[0] !== 'sulla-vault-base-image.json') throw new Error('T1 job scratch must contain only its downloaded CI metadata artifact before running');
    const manifest = await VaultImageManifest.read(metadataPath, command.expectedCommitSha);
    const capacity = await new MachineCapacityGuard().check();
    const scratch = join(scratchRoot, 'runtime');
    await mkdir(scratch, { mode: 0o700 });

    const runtime = new SullaToolRuntime();
    const database = new SyntheticPostgres(runtime, `${ command.jobId }-postgres`, scratch);
    let vault: ImageBackedTestVaultInstance | undefined;
    try {
      const runner = new VaultLoadRunner(command.loadOptions, capacity, scratch, options => {
        vault = new ImageBackedTestVaultInstance(options, {
          imageRef: manifest.imageRef,
          expectedCommitSha: command.expectedCommitSha,
          jobId: command.jobId,
          runtime,
          database,
        });
        return vault;
      });
      await runner.run();
    } finally {
      if (vault) await vault.stop().catch(() => undefined);
      // The harness already removes this exact runtime directory after teardown; this retry only
      // cleans the job-owned path, then removes the exact CI artifact and empty directory.
      await rm(scratch, { recursive: true, force: true });
      await unlink(metadataPath).catch(() => undefined);
      await rmdir(scratchRoot).catch(() => undefined);
    }
  }
}

try {
  await new ImageLoadCommand().run(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown failure';
  process.stderr.write(`Vault exact-image load refused or failed: ${ message }\n`);
  process.exitCode = 1;
}
