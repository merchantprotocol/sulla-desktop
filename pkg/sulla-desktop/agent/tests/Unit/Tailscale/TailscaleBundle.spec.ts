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

function netshimSourceSha256(): string {
  const sourceRoot = path.join(process.cwd(), 'packages', 'sulla-netshim');
  const sourceFiles = (directory: string): string[] => fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap(entry => {
      const file = path.join(directory, entry.name);

      return entry.isDirectory() ? sourceFiles(file) : entry.isFile() ? [file] : [];
    });
  const digest = createHash('sha256');
  for (const file of sourceFiles(sourceRoot)) {
    digest.update(path.relative(sourceRoot, file)).update('\0').update(fs.readFileSync(file)).update('\0');
  }

  return digest.digest('hex');
}

afterEach(() => fs.rmSync(resources, { recursive: true, force: true }));

describe('bundled Sulla network packaging check (E1b, E4)', () => {
  // Risk: network isolation — the bundle must contain the pinned netd and compile out external telemetry paths.
  it('requires the pinned netd artifact and rejects wrong-arch, tampered, or notice-less assets', () => {
    const pin = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'packaging', 'tailscale-version.json'), 'utf8'));

    resources = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bundle-'));
    const directory = path.join(resources, 'tailscale');

    fs.mkdirSync(directory);
    fs.mkdirSync(resources, { recursive: true });
    const write = (name: string, value: string) => fs.writeFileSync(path.join(directory, name), value, { mode: 0o755 });
    const entry = (name: string) => ({ sha256: sha(`synthetic ${ name }`), sizeBytes: `synthetic ${ name }`.length });

    write('tailscale', 'synthetic tailscale');
    write('tailscaled', 'synthetic tailscaled');
    fs.writeFileSync(path.join(resources, 'sulla-netd'), 'synthetic sulla-netd', { mode: 0o755 });
    write('LICENSE', 'license');
    write('NOTICE', 'notice');
    const manifest = JSON.stringify({
      schema:          1,
      version:         pin.version,
      commit:          pin.commit,
      goVersion:       pin.goVersion,
      target:          { os: 'darwin', arch: 'arm64' },
      source:          { module: 'tailscale.com', version: pin.version, commit: pin.commit, goModuleSum: pin.goModuleSum, goModSum: pin.goModSum },
      preSignBinaries: {
        tailscale: entry('tailscale'),
        tailscaled: entry('tailscaled'),
        'sulla-netd': { sha256: sha('synthetic sulla-netd'), sizeBytes: 'synthetic sulla-netd'.length },
      },
      netshim: {
        module: 'github.com/praxeic/sulla-desktop/packages/sulla-netshim',
        sourceSha256: netshimSourceSha256(),
        tailscale: { module: 'tailscale.com', version: pin.version, commit: pin.commit, goModuleSum: pin.goModuleSum, goModSum: pin.goModSum },
      },
      license:         { path: 'LICENSE', sha256: sha('license') },
    });
    write('CHECKSUMS.json', manifest);
    write('tailscale-checksums-arm64.json', manifest);
    const bundler = new TailscaleBinaryBundler(process.cwd());

    expect(bundler.problems(resources, 'arm64')).toEqual([]);
    expect(bundler.problems(resources, 'x64')).not.toEqual([]);

    write('tailscaled', 'synthetic tampered!!');
    expect(bundler.problems(resources, 'arm64').join()).toContain('tailscaled');

    write('tailscaled', 'synthetic tailscaled');
    fs.rmSync(path.join(directory, 'NOTICE'));
    expect(bundler.problems(resources, 'arm64').join()).toContain('NOTICE');

    fs.writeFileSync(path.join(directory, 'NOTICE'), 'notice');
    fs.writeFileSync(path.join(resources, 'sulla-netd'), 'tampered netd', { mode: 0o755 });
    expect(bundler.problems(resources, 'arm64').join()).toContain('sulla-netd');
  });

  it('builds tailscale, tailscaled, and sulla-netd with all external Tailscale feature tags omitted', () => {
    const bundlerSource = fs.readFileSync(path.join(process.cwd(), 'scripts', 'lib', 'tailscale-bundler.ts'), 'utf8');

    expect(bundlerSource).toContain('ts_omit_captiveportal,ts_omit_clientupdate,ts_omit_logtail');
    expect(bundlerSource).toContain("'./cmd/sulla-netd'");
    expect(bundlerSource).toContain("path.join(resourcesDarwin, 'sulla-netd')");
  });
});
