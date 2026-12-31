// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { spawnFile } from '@pkg/utils/childProcess';

interface TailscaleVersionPin {
  version: string;
  commit: string;
  goVersion: string;
}

interface GoModuleDownload {
  Path: string;
  Version: string;
  Sum: string;
  GoModSum: string;
}

interface TailscaleChecksumManifest {
  schema?: number;
  version?: string;
  commit?: string;
  goVersion?: string;
  target?: { os?: string, arch?: string };
  source?: { module?: string, version?: string, commit?: string, goModuleSum?: string, goModSum?: string };
  binaries?: Record<string, { sha256?: string, sizeBytes?: number }>;
  license?: { path?: string, sha256?: string };
}

export interface GoCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  capture: boolean;
}

export interface TailscaleGoCommandRunner {
  run(args: string[], options: GoCommandOptions): Promise<string>;
}

class NodeTailscaleGoCommandRunner implements TailscaleGoCommandRunner {
  async run(args: string[], options: GoCommandOptions): Promise<string> {
    if (options.capture) {
      const { stdout } = await spawnFile('go', args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      return stdout;
    }
    await spawnFile('go', args, { cwd: options.cwd, env: options.env, stdio: 'inherit' });

    return '';
  }
}

/** Builds the pinned Tailscale Go module for one macOS package architecture. */
export class TailscaleBinaryBundler {
  private readonly pinPath: string;
  private readonly licensePath: string;
  private readonly runner: TailscaleGoCommandRunner;

  constructor(private readonly root = process.cwd(), runner?: TailscaleGoCommandRunner) {
    this.pinPath = path.join(root, 'packaging', 'tailscale-version.json');
    this.licensePath = path.join(root, 'LICENSES', 'Tailscale-BSD-3-Clause.txt');
    this.runner = runner ?? new NodeTailscaleGoCommandRunner();
  }

  async ensureBuilt(arch: string): Promise<void> {
    if (process.platform !== 'darwin') throw new Error('Tailscale app binaries can only be built on macOS packaging runners.');
    const targetArch = this.goArch(arch);
    const pin = this.readPin();
    const resourceRoot = path.join(this.root, 'resources', 'darwin');
    const destination = path.join(resourceRoot, 'tailscale');

    if (this.problems(resourceRoot, targetArch).length === 0) {
      console.log(`Tailscale ${ pin.version } darwin/${ targetArch } already staged and checksum-verified.`);
      return;
    }

    await fs.promises.mkdir(resourceRoot, { recursive: true });
    const stage = await fs.promises.mkdtemp(path.join(resourceRoot, '.tailscale-build-'));

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CGO_ENABLED: '0',
        GOARCH: targetArch,
        GOOS: 'darwin',
        GOWORK: 'off',
        GOBIN: stage,
        GOSUMDB: 'sum.golang.org',
        GOTOOLCHAIN: 'local',
      };
      const moduleDownload = await this.runner.run(
        ['mod', 'download', '-json', `tailscale.com@${ pin.version }`],
        { cwd: this.root, env, capture: true },
      );
      let source: GoModuleDownload;

      try {
        source = JSON.parse(moduleDownload) as GoModuleDownload;
      } catch (error) {
        throw new Error(`go mod download did not return valid JSON for Tailscale ${ pin.version }: ${ (error as Error).message }`);
      }
      if (source.Path !== 'tailscale.com' || source.Version !== pin.version || !source.Sum?.startsWith('h1:') || !source.GoModSum?.startsWith('h1:')) {
        throw new Error(`Go checksum database did not verify the pinned Tailscale module ${ pin.version }.`);
      }

      const shortVersion = pin.version.slice(1);
      const longVersion = `${ shortVersion }-${ pin.commit }`;
      const ldflags = `-s -w -X tailscale.com/version.longStamp=${ longVersion } -X tailscale.com/version.shortStamp=${ shortVersion }`;

      for (const command of ['tailscale', 'tailscaled']) {
        await this.runner.run(
          ['install', '-trimpath', `-ldflags=${ ldflags }`, `tailscale.com/cmd/${ command }@${ pin.version }`],
          { cwd: this.root, env, capture: false },
        );
      }

      const sourceLicense = await fs.promises.readFile(this.licensePath);
      const binaries = {
        tailscale: await this.binaryEntry(path.join(stage, 'tailscale')),
        tailscaled: await this.binaryEntry(path.join(stage, 'tailscaled')),
      };
      const licenseSha256 = this.sha256(sourceLicense);
      const manifest = {
        schema: 1,
        version: pin.version,
        commit: pin.commit,
        goVersion: pin.goVersion,
        target: { os: 'darwin', arch: targetArch },
        source: {
          module: 'tailscale.com',
          version: pin.version,
          commit: pin.commit,
          goModuleSum: source.Sum,
          goModSum: source.GoModSum,
        },
        binaries,
        license: { path: 'LICENSE', sha256: licenseSha256 },
      };

      await fs.promises.copyFile(this.licensePath, path.join(stage, 'LICENSE'));
      await fs.promises.writeFile(path.join(stage, 'CHECKSUMS.json'), `${ JSON.stringify(manifest, null, 2) }\n`);
      await fs.promises.writeFile(path.join(stage, 'NOTICE'), [
        `Tailscale ${ pin.version } (tailscale.com), built from the pinned upstream Go module.`,
        'Source: https://github.com/tailscale/tailscale',
        `Upstream commit: ${ pin.commit }`,
        'License: BSD 3-Clause; see LICENSE (also tracked as LICENSES/Tailscale-BSD-3-Clause.txt).',
        'CHECKSUMS.json records the Go checksum-database module sums and SHA-256 digests of the pre-sign binaries and license.',
        '',
      ].join('\n'));

      const stageProblems = this.problems(path.dirname(stage), targetArch, stage);
      if (stageProblems.length) throw new Error(`Staged Tailscale assets are invalid: ${ stageProblems.join('; ') }`);
      await this.replaceDirectory(stage, destination);

      const total = binaries.tailscale.sizeBytes + binaries.tailscaled.sizeBytes;
      console.log(`Built Tailscale ${ pin.version } darwin/${ targetArch }: ${ total } bytes across tailscale and tailscaled (pre-sign).`);
    } finally {
      await fs.promises.rm(stage, { recursive: true, force: true });
    }
  }

  problems(resourcesDarwin: string, arch: string, resourceDirectory?: string): string[] {
    const pin = this.readPin();
    const targetArch = this.goArch(arch);
    const directory = resourceDirectory ?? path.join(resourcesDarwin, 'tailscale');
    const problems: string[] = [];
    const manifestPath = path.join(directory, 'CHECKSUMS.json');
    let manifest: TailscaleChecksumManifest;

    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      return ['tailscale/CHECKSUMS.json is missing or invalid'];
    }
    if (manifest.schema !== 1 || manifest.version !== pin.version || manifest.commit !== pin.commit || manifest.goVersion !== pin.goVersion ||
      manifest.target?.os !== 'darwin' || manifest.target?.arch !== targetArch ||
      manifest.source?.module !== 'tailscale.com' || manifest.source?.version !== pin.version || manifest.source?.commit !== pin.commit ||
      !manifest.source?.goModuleSum?.startsWith('h1:') || !manifest.source?.goModSum?.startsWith('h1:')) {
      problems.push(`tailscale/CHECKSUMS.json does not match the pinned ${ pin.version } darwin/${ targetArch } build`);
    }

    for (const file of ['tailscale', 'tailscaled']) {
      const target = path.join(directory, file);
      const expected = manifest.binaries?.[file];

      if (!fs.existsSync(target)) {
        problems.push(`tailscale/${ file } is missing`);
        continue;
      }
      const stat = fs.statSync(target);

      if (!stat.isFile() || stat.size < 1) problems.push(`tailscale/${ file } is not a non-empty regular file`);
      try {
        fs.accessSync(target, fs.constants.X_OK);
      } catch {
        problems.push(`tailscale/${ file } is not executable`);
      }
      if (expected?.sizeBytes !== stat.size || expected?.sha256 !== this.sha256(fs.readFileSync(target))) {
        problems.push(`tailscale/${ file } does not match its recorded SHA-256`);
      }
    }

    const license = path.join(directory, 'LICENSE');
    if (!fs.existsSync(license)) {
      problems.push('tailscale/LICENSE is missing');
    } else if (manifest.license?.path !== 'LICENSE' || manifest.license?.sha256 !== this.sha256(fs.readFileSync(license))) {
      problems.push('tailscale/LICENSE does not match its recorded SHA-256');
    }
    for (const file of ['NOTICE', 'CHECKSUMS.json']) {
      if (!fs.existsSync(path.join(directory, file))) problems.push(`tailscale/${ file } is missing`);
    }

    return problems;
  }

  private readPin(): TailscaleVersionPin {
    const pin = JSON.parse(fs.readFileSync(this.pinPath, 'utf8')) as TailscaleVersionPin;

    if (!/^v\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{40}$/.test(pin.commit) || !/^\d+\.\d+\.\d+$/.test(pin.goVersion)) {
      throw new Error(`${ this.pinPath } must pin a Tailscale release tag, full commit SHA, and exact Go toolchain version.`);
    }

    return pin;
  }

  private goArch(arch: string): 'arm64' | 'amd64' {
    switch (arch) {
    case 'arm64': case 'aarch64': return 'arm64';
    case 'x64': case 'x86_64': case 'amd64': return 'amd64';
    default: throw new Error(`Tailscale binary packaging does not support macOS architecture ${ arch }.`);
    }
  }

  private async binaryEntry(file: string): Promise<{ sha256: string, sizeBytes: number }> {
    const stat = await fs.promises.stat(file).catch(() => undefined);

    if (!stat?.isFile() || stat.size < 1) throw new Error(`Go did not produce a non-empty binary at ${ file }.`);
    await fs.promises.chmod(file, 0o755);
    await this.assertMinimumMacOSVersion(file);

    return { sha256: this.sha256(await fs.promises.readFile(file)), sizeBytes: stat.size };
  }

  private async assertMinimumMacOSVersion(file: string): Promise<void> {
    const { stdout } = await spawnFile('xcrun', ['vtool', '-show-build', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const minimums = stdout.split('\n').flatMap(line => {
      const match = line.match(/^\s*minos\s+(\d+)\.(\d+)(?:\.(\d+))?\s*$/);

      return match ? [{ major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0), version: match[0].trim().replace(/^minos\s+/, '') }] : [];
    });

    if (minimums.length === 0) throw new Error(`Could not read LC_BUILD_VERSION minos with vtool for ${ file }.`);
    const unsupported = minimums.find(minimum => minimum.major > 13 ||
      (minimum.major === 13 && (minimum.minor > 0 || (minimum.minor === 0 && minimum.patch > 0))));

    if (unsupported) throw new Error(`${ file } requires macOS ${ unsupported.version }; Sulla supports macOS 13.0 and later.`);
  }

  private sha256(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
  }

  private async replaceDirectory(stage: string, destination: string): Promise<void> {
    const backup = `${ destination }.previous-${ process.pid }-${ Date.now() }`;
    const destinationExists = await fs.promises.stat(destination).then(() => true, () => false);

    if (destinationExists) await fs.promises.rename(destination, backup);
    try {
      await fs.promises.rename(stage, destination);
    } catch (error) {
      if (destinationExists) await fs.promises.rename(backup, destination);
      throw error;
    }
    if (destinationExists) await fs.promises.rm(backup, { recursive: true, force: true });
  }
}
