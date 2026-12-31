// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { TailscaleBinaryBundler } from '../../../../../../scripts/lib/tailscale-bundler';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
let resources = '';

afterEach(() => fs.rmSync(resources, { recursive: true, force: true }));

describe('bundled Tailscale packaging check (C1)', () => {
  // Story: Each Mac build ships its own architecture's pinned Tailscale with the license notices
  // Asked: 2026-12-30 · Source: Epic C brief C1
  // Catches: packaging accepting the other architecture's binaries, tampered binaries or missing notices
  it('accepts the pinned build for its arch and rejects wrong-arch, tampered or notice-less assets', () => {
    const pin = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'packaging', 'tailscale-version.json'), 'utf8'));

    resources = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bundle-'));
    const directory = path.join(resources, 'tailscale');

    fs.mkdirSync(directory);
    const write = (name: string, value: string) => fs.writeFileSync(path.join(directory, name), value, { mode: 0o755 });
    const entry = (name: string) => ({ sha256: sha(`synthetic ${ name }`), sizeBytes: `synthetic ${ name }`.length });

    write('tailscale', 'synthetic tailscale');
    write('tailscaled', 'synthetic tailscaled');
    write('LICENSE', 'license');
    write('NOTICE', 'notice');
    write('CHECKSUMS.json', JSON.stringify({
      schema:          1,
      version:         pin.version,
      commit:          pin.commit,
      goVersion:       pin.goVersion,
      target:          { os: 'darwin', arch: 'arm64' },
      source:          { module: 'tailscale.com', version: pin.version, commit: pin.commit, goModuleSum: pin.goModuleSum, goModSum: pin.goModSum },
      preSignBinaries: { tailscale: entry('tailscale'), tailscaled: entry('tailscaled') },
      license:         { path: 'LICENSE', sha256: sha('license') },
    }));
    const bundler = new TailscaleBinaryBundler(process.cwd());

    expect(bundler.problems(resources, 'arm64')).toEqual([]);
    expect(bundler.problems(resources, 'x64')).not.toEqual([]);

    write('tailscaled', 'synthetic tampered!!');
    expect(bundler.problems(resources, 'arm64').join()).toContain('tailscaled');

    write('tailscaled', 'synthetic tailscaled');
    fs.rmSync(path.join(directory, 'NOTICE'));
    expect(bundler.problems(resources, 'arm64').join()).toContain('NOTICE');
  });
});
