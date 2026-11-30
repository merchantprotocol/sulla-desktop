// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readFile } from 'node:fs/promises';
import { LoadOptionsParser, type LoadOptions } from './LoadOptions.js';

const FULL_SHA = /^[0-9a-f]{40}$/;
const JOB_ID = /^agent-job-[A-Za-z0-9-]{8,80}$/;
const VAULT_IMAGE = 'ghcr.io/merchantprotocol/sulla-vault';
const REPOSITORY = 'merchantprotocol/sulla-desktop';

export interface VaultImageMetadata {
  schemaVersion: 1;
  source: { repository: string; commit: string };
  image: string;
  digest: string;
  platforms: string[];
}

/** Validates the exact CI metadata artifact before any image pull or container access. */
export class VaultImageManifest {
  constructor(readonly metadata: VaultImageMetadata, readonly expectedCommitSha: string, readonly platform: string) {}

  static async read(path: string, expectedCommitSha: string, platform = `linux/${ process.arch === 'x64' ? 'amd64' : process.arch }`): Promise<VaultImageManifest> {
    if (!FULL_SHA.test(expectedCommitSha)) throw new Error('T1 refused: expected commit must be a full 40-character SHA');
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<VaultImageMetadata>;
    if (raw.schemaVersion !== 1 || raw.source?.repository !== REPOSITORY || raw.source.commit !== expectedCommitSha ||
      raw.image !== VAULT_IMAGE || !/^sha256:[0-9a-f]{64}$/.test(raw.digest ?? '') ||
      !Array.isArray(raw.platforms) || !raw.platforms.includes(platform)) {
      throw new Error('T1 refused: CI image artifact does not bind the requested commit to a supported exact vault digest');
    }
    return new VaultImageManifest(raw as VaultImageMetadata, expectedCommitSha, platform);
  }

  get imageRef(): string { return `${ this.metadata.image }@${ this.metadata.digest }`; }
}

export interface ImageLoadCommand {
  metadataPath: string;
  expectedCommitSha: string;
  jobId: string;
  loadOptions: LoadOptions;
}

/** Parses a bounded T1 invocation and rejects accidental weaker/non-C13 settings before any resource starts. */
export class ImageLoadCommandParser {
  parse(argv: string[]): ImageLoadCommand {
    let metadataPath: string | undefined;
    let expectedCommitSha: string | undefined;
    let jobId: string | undefined;
    let rampLevel = false;
    const loadArgs: string[] = [];
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      const value = argv[index + 1];
      if (flag === '--ramp-level') {
        if (rampLevel) throw new Error('T1 ramp level may only be specified once');
        rampLevel = true;
        continue;
      }
      if (flag === '--metadata' || flag === '--expected-commit' || flag === '--job-id') {
        if (!value || value.startsWith('--')) throw new Error(`T1 requires a value for ${ flag }`);
        if (flag === '--metadata') metadataPath = value;
        else if (flag === '--expected-commit') expectedCommitSha = value;
        else jobId = value;
        index++;
      } else loadArgs.push(flag);
    }
    if (!metadataPath) throw new Error('T1 requires --metadata pointing at the downloaded CI image metadata artifact');
    if (!expectedCommitSha || !FULL_SHA.test(expectedCommitSha)) throw new Error('T1 requires the full expected merged commit SHA');
    if (!jobId || !JOB_ID.test(jobId)) throw new Error('T1 requires the active agent-job ID for isolated resource names');
    const loadOptions = new LoadOptionsParser().parse(loadArgs);
    if (rampLevel) {
      const expectedProfile = new Map<number, { holdSeconds: number; cancelCount: number }>([
        [25, { holdSeconds: 20, cancelCount: 0 }],
        [100, { holdSeconds: 20, cancelCount: 0 }],
        [300, { holdSeconds: 60, cancelCount: 100 }],
      ]).get(loadOptions.concurrency);
      if (!expectedProfile || loadOptions.holdSeconds !== expectedProfile.holdSeconds || loadOptions.cancelCount !== expectedProfile.cancelCount ||
        loadOptions.bodyKb !== 350 || loadOptions.durationSeconds !== 0) {
        throw new Error('T1 ramp requires 25/100 streams at 20s or 300 at 60s, 350 KB bodies, no cancellation below 300, 100 at 300, and no extra soak');
      }
    } else if (loadOptions.concurrency !== 300 || loadOptions.holdSeconds < 60 || loadOptions.cancelCount !== 100 ||
      loadOptions.bodyKb !== 350 || loadOptions.durationSeconds !== 0) {
      throw new Error('T1 requires 300 concurrent streams, a 60-second hold, 100 cancellations, 350 KB bodies, and no extra soak');
    }
    return { metadataPath, expectedCommitSha, jobId, loadOptions };
  }
}
