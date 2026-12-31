// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { spawnFile } from '@pkg/utils/childProcess';

interface TailscaleVersionPin {
  version: string;
  commit: string;
  goVersion: string;
  goModuleSum: string;
  goModSum: string;
}

interface GoModuleDownload {
  Path: string;
  Version: string;
  Sum: string;
  GoModSum: string;
  Origin?: { Hash?: string };
}

interface TailscaleChecksumManifest {
  schema?: number;
  version?: string;
  commit?: string;
  goVersion?: string;
  target?: { os?: string, arch?: string };
  source?: { module?: string, version?: string, commit?: string, goModuleSum?: string, goModSum?: string };
  preSignBinaries?: Record<string, { sha256?: string, sizeBytes?: number }>;
  netshim?: {
    module?: string;
    sourceSha256?: string;
    tailscale?: { module?: string, version?: string, commit?: string, goModuleSum?: string, goModSum?: string };
  };
  license?: { path?: string, sha256?: string };
}

export interface GoCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  capture: boolean;
  /** Go executable to run; defaults to `go` on PATH. */
  goBinary?: string;
}

export interface TailscaleGoCommandRunner {
  run(args: string[], options: GoCommandOptions): Promise<string>;
}

class NodeTailscaleGoCommandRunner implements TailscaleGoCommandRunner {
  async run(args: string[], options: GoCommandOptions): Promise<string> {
    if (options.capture) {
      const { stdout } = await spawnFile(options.goBinary ?? 'go', args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      return stdout;
    }
    await spawnFile(options.goBinary ?? 'go', args, { cwd: options.cwd, env: options.env, stdio: 'inherit' });

    return '';
  }
}

/**
 * Finds the exact pinned Go toolchain for the Tailscale build without the human managing Go by hand.
 * Order: `go` on PATH when it is the pin, then ~/sdk/go<pin>/bin/go, then installs it through
 * golang.org/dl/go<pin> using whatever `go` is on PATH. Every probe runs with GOTOOLCHAIN=local so
 * the result is the exact pinned toolchain, never a silently downloaded or drifted one.
 */
export class PinnedGoToolchainResolver {
  constructor(
    private readonly runner: TailscaleGoCommandRunner,
    private readonly homeDirectory: string = os.homedir(),
    private readonly fileExists: (file: string) => boolean = file => fs.existsSync(file),
  ) {}

  /** Returns the Go executable to use for the pinned version, installing it when needed. */
  async resolve(goVersion: string, env: NodeJS.ProcessEnv): Promise<string> {
    const wanted = `go${ goVersion }`;
    const probeEnv = this.hostEnv(env);
    const pathVersion = await this.version('go', probeEnv);

    if (pathVersion === wanted) return 'go';

    const sdkGo = path.join(this.homeDirectory, 'sdk', wanted, 'bin', 'go');

    if (!this.fileExists(sdkGo)) {
      if (pathVersion === undefined) {
        throw new Error(`Go is not installed; the Mac build needs Go ${ goVersion }. Install it with: brew install go && go install golang.org/dl/${ wanted }@latest && ${ wanted } download`);
      }
      console.log(`Go on PATH is ${ pathVersion || 'unknown' }; installing pinned ${ wanted } with golang.org/dl.`);
      await this.install(wanted, probeEnv);
    } else if (pathVersion !== undefined) {
      console.log(`Go on PATH is ${ pathVersion || 'unknown' }; using pinned ${ sdkGo }.`);
    }

    const sdkVersion = this.fileExists(sdkGo) ? await this.version(sdkGo, probeEnv) : undefined;

    if (sdkVersion !== wanted) {
      throw new Error(`Go toolchain mismatch: expected ${ wanted } at ${ sdkGo }, got ${ sdkVersion || 'no version' }.`);
    }

    return sdkGo;
  }

  private async install(wanted: string, env: NodeJS.ProcessEnv): Promise<void> {
    await this.runner.run(['install', `golang.org/dl/${ wanted }@latest`], { cwd: this.homeDirectory, env, capture: false });
    const [goBin = '', goPath = ''] = (await this.runner.run(
      ['env', 'GOBIN', 'GOPATH'],
      { cwd: this.homeDirectory, env, capture: true },
    )).split(/\r?\n/).map(line => line.trim());
    const binDirectory = goBin || path.join(goPath.split(path.delimiter)[0] || path.join(this.homeDirectory, 'go'), 'bin');

    await this.runner.run(['download'], { cwd: this.homeDirectory, env, capture: false, goBinary: path.join(binDirectory, wanted) });
  }

  private async version(goBinary: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
    try {
      return (await this.runner.run(['env', 'GOVERSION'], { cwd: this.homeDirectory, env, capture: true, goBinary })).trim();
    } catch {
      return undefined;
    }
  }

  /** Host-native environment: installs the toolchain for this Mac, not the cross-compile target. */
  private hostEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const host: NodeJS.ProcessEnv = { ...env, GOTOOLCHAIN: 'local' };

    for (const variable of ['GOOS', 'GOARCH', 'CGO_ENABLED', 'GOWORK']) delete host[variable];

    return host;
  }
}

/** Builds the pinned Tailscale Go module for one macOS package architecture. */
export class TailscaleBinaryBundler {
  private readonly pinPath: string;
  private readonly licensePath: string;
  private readonly netshimDirectory: string;
  private readonly runner: TailscaleGoCommandRunner;
  private readonly goResolver: PinnedGoToolchainResolver;
  private readonly buildTags = 'ts_omit_captiveportal,ts_omit_clientupdate,ts_omit_logtail';

  constructor(private readonly root = process.cwd(), runner?: TailscaleGoCommandRunner, goResolver?: PinnedGoToolchainResolver) {
    this.pinPath = path.join(root, 'packaging', 'tailscale-version.json');
    this.licensePath = path.join(root, 'LICENSES', 'Tailscale-BSD-3-Clause.txt');
    this.netshimDirectory = path.join(root, 'packages', 'sulla-netshim');
    this.runner = runner ?? new NodeTailscaleGoCommandRunner();
    this.goResolver = goResolver ?? new PinnedGoToolchainResolver(this.runner);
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
    let moduleDirectory: string | undefined;

    try {
      moduleDirectory = await fs.promises.mkdtemp(path.join(resourceRoot, '.tailscale-module-'));
      await fs.promises.writeFile(path.join(moduleDirectory, 'go.mod'), [
        'module sulladesktop/tailscale-build',
        '',
        `go ${ pin.goVersion }`,
        '',
        `require tailscale.com ${ pin.version }`,
        '',
      ].join('\n'));
      const netshim = this.readNetshimModule(pin);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CGO_ENABLED: '0',
        GOARCH: targetArch,
        GOOS: 'darwin',
        GOWORK: 'off',
        GOPROXY: 'https://proxy.golang.org',
        GOSUMDB: 'sum.golang.org',
        GOTOOLCHAIN: 'local',
        GOENV: 'off',
      };
      for (const variable of ['GOFLAGS', 'GONOSUMDB', 'GONOSUMCHECK', 'GOPRIVATE', 'GOINSECURE', 'GONOPROXY']) {
        delete env[variable];
      }
      const goBinary = await this.goResolver.resolve(pin.goVersion, env);

      const goVersion = (await this.runner.run(
        ['env', 'GOVERSION'],
        { cwd: moduleDirectory, env, capture: true, goBinary },
      )).trim();
      if (goVersion !== `go${ pin.goVersion }`) {
        throw new Error(`Go toolchain mismatch: expected go${ pin.goVersion }, got ${ goVersion || 'no version' }.`);
      }
      const netshimGoVersion = (await this.runner.run(
        ['env', 'GOVERSION'],
        { cwd: this.netshimDirectory, env, capture: true, goBinary },
      )).trim();
      if (netshimGoVersion !== `go${ pin.goVersion }`) {
        throw new Error(`sulla-netd Go toolchain mismatch: expected go${ pin.goVersion }, got ${ netshimGoVersion || 'no version' }.`);
      }

      const moduleDownload = await this.runner.run(
        ['mod', 'download', '-json', `tailscale.com@${ pin.version }`],
        { cwd: moduleDirectory, env, capture: true, goBinary },
      );
      let source: GoModuleDownload;

      try {
        source = JSON.parse(moduleDownload) as GoModuleDownload;
      } catch (error) {
        throw new Error(`go mod download did not return valid JSON for Tailscale ${ pin.version }: ${ (error as Error).message }`);
      }
      if (source.Path !== 'tailscale.com' || source.Version !== pin.version ||
        source.Sum !== pin.goModuleSum || source.GoModSum !== pin.goModSum || source.Origin?.Hash !== pin.commit) {
        throw new Error(`Go checksum or origin metadata does not match the pinned Tailscale source ${ pin.version }.`);
      }

      // Resolve both commands' full dependency graph into the temp module. `go get` writes go.mod and
      // go.sum and verifies every module against GOSUMDB; without it the readonly build below fails.
      await this.runner.run(
        ['get', `tailscale.com/cmd/tailscale@${ pin.version }`, `tailscale.com/cmd/tailscaled@${ pin.version }`],
        { cwd: moduleDirectory, env, capture: false, goBinary },
      );

      const goSum = (await fs.promises.readFile(path.join(moduleDirectory, 'go.sum'), 'utf8'))
        .split(/\r?\n/)
        .map(line => line.trim().replace(/\s+/g, ' '));
      const expectedSums = [
        `tailscale.com ${ pin.version } ${ pin.goModuleSum }`,
        `tailscale.com ${ pin.version }/go.mod ${ pin.goModSum }`,
      ];
      if (!expectedSums.every(sum => goSum.includes(sum))) {
        throw new Error(`go.sum does not contain the exact pinned Tailscale module sums for ${ pin.version }.`);
      }

      const shortVersion = pin.version.slice(1);
      const longVersion = `${ shortVersion }-${ pin.commit }`;
      const ldflags = `-s -w -X tailscale.com/version.longStamp=${ longVersion } -X tailscale.com/version.shortStamp=${ shortVersion }`;

      for (const command of ['tailscale', 'tailscaled']) {
        await this.runner.run(
          ['build', `-tags=${ this.buildTags }`, '-trimpath', `-ldflags=${ ldflags }`, '-o', path.join(stage, command), `tailscale.com/cmd/${ command }`],
          { cwd: moduleDirectory, env, capture: false, goBinary },
        );
      }
      await this.runner.run(
        [
          'build', '-mod=readonly', `-tags=${ this.buildTags }`, '-trimpath', '-ldflags=-s -w',
          '-o', path.join(stage, 'sulla-netd'), './cmd/sulla-netd',
        ],
        { cwd: this.netshimDirectory, env, capture: false, goBinary },
      );

      const sourceLicense = await fs.promises.readFile(this.licensePath);
      const preSignBinaries = {
        tailscale: await this.binaryEntry(path.join(stage, 'tailscale')),
        tailscaled: await this.binaryEntry(path.join(stage, 'tailscaled')),
        'sulla-netd': await this.binaryEntry(path.join(stage, 'sulla-netd')),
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
        preSignBinaries,
        netshim: {
          module: netshim.module,
          sourceSha256: netshim.sourceSha256,
          tailscale: {
            module: 'tailscale.com',
            version: pin.version,
            commit: pin.commit,
            goModuleSum: pin.goModuleSum,
            goModSum: pin.goModSum,
          },
        },
        license: { path: 'LICENSE', sha256: licenseSha256 },
      };

      await fs.promises.copyFile(this.licensePath, path.join(stage, 'LICENSE'));
      const manifestContents = `${ JSON.stringify(manifest, null, 2) }\n`;
      await fs.promises.writeFile(path.join(stage, 'CHECKSUMS.json'), manifestContents);
      await fs.promises.writeFile(path.join(stage, `tailscale-checksums-${ targetArch }.json`), manifestContents);
      await fs.promises.writeFile(path.join(stage, 'NOTICE'), [
        `Tailscale ${ pin.version } (tailscale.com), built from the pinned upstream Go module.`,
        'This notice and LICENSE also cover sulla-netd, which links the pinned Tailscale module through packages/sulla-netshim.',
        'Source: https://github.com/tailscale/tailscale',
        `Upstream commit: ${ pin.commit }`,
        'License: BSD 3-Clause; see LICENSE (also tracked as LICENSES/Tailscale-BSD-3-Clause.txt).',
        `tailscale-checksums-${ targetArch }.json records Go checksum-database module sums, preSignBinaries SHA-256 digests before code signing, and the license digest (also copied to CHECKSUMS.json).`,
        '',
      ].join('\n'));

      const stageProblems = this.problems(path.dirname(stage), targetArch, stage);
      if (stageProblems.length) throw new Error(`Staged Tailscale assets are invalid: ${ stageProblems.join('; ') }`);
      await this.replaceBundle(stage, destination, path.join(resourceRoot, 'sulla-netd'));

      const total = Object.values(preSignBinaries).reduce((sum, binary) => sum + binary.sizeBytes, 0);
      console.log(`Built Tailscale ${ pin.version } darwin/${ targetArch }: ${ total } bytes across tailscale, tailscaled, and sulla-netd (pre-sign).`);
    } finally {
      await Promise.all([
        fs.promises.rm(stage, { recursive: true, force: true }),
        moduleDirectory ? fs.promises.rm(moduleDirectory, { recursive: true, force: true }) : Promise.resolve(),
      ]);
    }
  }

  problems(resourcesDarwin: string, arch: string, resourceDirectory?: string): string[] {
    const pin = this.readPin();
    const targetArch = this.goArch(arch);
    const directory = resourceDirectory ?? path.join(resourcesDarwin, 'tailscale');
    const problems: string[] = [];
    const manifestPath = path.join(directory, `tailscale-checksums-${ targetArch }.json`);
    const compatibilityManifestPath = path.join(directory, 'CHECKSUMS.json');
    let manifest: TailscaleChecksumManifest;
    let manifestContents: string;

    try {
      manifestContents = fs.readFileSync(manifestPath, 'utf8');
      manifest = JSON.parse(manifestContents);
    } catch {
      return [`tailscale-checksums-${ targetArch }.json is missing or invalid`];
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return [`tailscale-checksums-${ targetArch }.json is missing or invalid`];
    }
    try {
      if (fs.readFileSync(compatibilityManifestPath, 'utf8') !== manifestContents) {
        problems.push('tailscale/CHECKSUMS.json does not match the architecture-specific checksum manifest');
      }
    } catch {
      problems.push('tailscale/CHECKSUMS.json is missing');
    }
    let netshim: { module: string, sourceSha256: string } | undefined;
    try {
      netshim = this.readNetshimModule(pin);
    } catch (error) {
      problems.push(`sulla-netd source pin is invalid: ${ (error as Error).message }`);
    }
    if (manifest.schema !== 1 || manifest.version !== pin.version || manifest.commit !== pin.commit || manifest.goVersion !== pin.goVersion ||
      manifest.target?.os !== 'darwin' || manifest.target?.arch !== targetArch ||
      manifest.source?.module !== 'tailscale.com' || manifest.source?.version !== pin.version || manifest.source?.commit !== pin.commit ||
      manifest.source?.goModuleSum !== pin.goModuleSum || manifest.source?.goModSum !== pin.goModSum ||
      !netshim || manifest.netshim?.module !== netshim.module || manifest.netshim?.sourceSha256 !== netshim.sourceSha256 ||
      manifest.netshim?.tailscale?.module !== 'tailscale.com' || manifest.netshim?.tailscale?.version !== pin.version ||
      manifest.netshim?.tailscale?.commit !== pin.commit || manifest.netshim?.tailscale?.goModuleSum !== pin.goModuleSum ||
      manifest.netshim?.tailscale?.goModSum !== pin.goModSum) {
      problems.push(`tailscale-checksums-${ targetArch }.json does not match the pinned ${ pin.version } darwin/${ targetArch } build`);
    }

    const binaryTargets = [
      { name: 'tailscale', target: path.join(directory, 'tailscale'), label: 'tailscale/tailscale' },
      { name: 'tailscaled', target: path.join(directory, 'tailscaled'), label: 'tailscale/tailscaled' },
      {
        name: 'sulla-netd',
        target: resourceDirectory ? path.join(directory, 'sulla-netd') : path.join(resourcesDarwin, 'sulla-netd'),
        label: 'sulla-netd',
      },
    ];
    for (const { name, target, label } of binaryTargets) {
      const expected = manifest.preSignBinaries?.[name];

      if (!fs.existsSync(target)) {
        problems.push(`${ label } is missing`);
        continue;
      }
      const stat = fs.statSync(target);

      if (!stat.isFile() || stat.size < 1) {
        problems.push(`${ label } is not a non-empty regular file`);
        continue;
      }
      try {
        fs.accessSync(target, fs.constants.X_OK);
      } catch {
        problems.push(`${ label } is not executable`);
      }
      if (!expected || expected.sizeBytes !== stat.size || expected.sha256 !== this.sha256(fs.readFileSync(target))) {
        problems.push(`${ label } does not match its recorded SHA-256`);
      }
    }

    const license = path.join(directory, 'LICENSE');
    if (!fs.existsSync(license)) {
      problems.push('tailscale/LICENSE is missing');
    } else if (manifest.license?.path !== 'LICENSE' || manifest.license?.sha256 !== this.sha256(fs.readFileSync(license))) {
      problems.push('tailscale/LICENSE does not match its recorded SHA-256');
    }
    for (const file of ['NOTICE', `tailscale-checksums-${ targetArch }.json`]) {
      if (!fs.existsSync(path.join(directory, file))) problems.push(`tailscale/${ file } is missing`);
    }

    return problems;
  }

  private readPin(): TailscaleVersionPin {
    const pin = JSON.parse(fs.readFileSync(this.pinPath, 'utf8')) as TailscaleVersionPin;

    if (!/^v\d+\.\d+\.\d+$/.test(pin.version) || !/^[0-9a-f]{40}$/.test(pin.commit) ||
      !/^\d+\.\d+\.\d+$/.test(pin.goVersion) ||
      !/^h1:[A-Za-z0-9+/]{43}=$/.test(pin.goModuleSum) || !/^h1:[A-Za-z0-9+/]{43}=$/.test(pin.goModSum)) {
      throw new Error(`${ this.pinPath } must pin a Tailscale release tag, full commit SHA, exact Go toolchain version, and Go module sums.`);
    }

    return pin;
  }

  private readNetshimModule(pin: TailscaleVersionPin): { module: string, sourceSha256: string } {
    const goModPath = path.join(this.netshimDirectory, 'go.mod');
    const goSumPath = path.join(this.netshimDirectory, 'go.sum');
    let goMod: string;
    let goSum: string;

    try {
      goMod = fs.readFileSync(goModPath, 'utf8');
      goSum = fs.readFileSync(goSumPath, 'utf8');
    } catch (error) {
      throw new Error(`packages/sulla-netshim/go.mod and go.sum must exist: ${ (error as Error).message }`);
    }
    const module = goMod.match(/^module[ \t]+([^\s]+)[ \t]*$/m)?.[1];
    const requirements = [...goMod.matchAll(/^[ \t]*(?:require[ \t]+)?tailscale\.com[ \t]+(v\S+)[ \t]*(?:\/\/.*)?$/gm)]
      .map(match => match[1]);
    const sums = goSum.split(/\r?\n/).map(line => line.trim().replace(/[ \t]+/g, ' '));
    const expectedSums = [
      `tailscale.com ${ pin.version } ${ pin.goModuleSum }`,
      `tailscale.com ${ pin.version }/go.mod ${ pin.goModSum }`,
    ];

    if (!module || requirements.length !== 1 || requirements[0] !== pin.version ||
      /^[ \t]*(?:replace[ \t]+)?tailscale\.com(?:[ \t]+v\S+)?[ \t]+=>/m.test(goMod) ||
      !expectedSums.every(sum => sums.includes(sum))) {
      throw new Error(`packages/sulla-netshim/go.mod and go.sum must pin tailscale.com ${ pin.version } with the exact sums in packaging/tailscale-version.json and no replacement.`);
    }

    const sourceHash = createHash('sha256');
    for (const file of this.netshimSourceFiles(this.netshimDirectory)) {
      sourceHash.update(path.relative(this.netshimDirectory, file)).update('\0').update(fs.readFileSync(file)).update('\0');
    }

    return { module, sourceSha256: sourceHash.digest('hex') };
  }

  private netshimSourceFiles(directory: string): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)).flatMap(entry => {
      const file = path.join(directory, entry.name);
      return entry.isDirectory() ? this.netshimSourceFiles(file) : entry.isFile() ? [file] : [];
    });
  }

  private async replaceBundle(stage: string, destination: string, netdDestination: string): Promise<void> {
    const netdStaged = `${ netdDestination }.build-${ process.pid }-${ Date.now() }`;
    const backup = `${ destination }.previous-${ process.pid }-${ Date.now() }`;
    const netdBackup = `${ netdDestination }.previous-${ process.pid }-${ Date.now() }`;
    const destinationExists = await fs.promises.stat(destination).then(() => true, () => false);
    const netdExists = await fs.promises.stat(netdDestination).then(() => true, () => false);
    let destinationBackedUp = false;
    let netdBackedUp = false;
    let destinationInstalled = false;
    let netdInstalled = false;

    await fs.promises.rename(path.join(stage, 'sulla-netd'), netdStaged);
    try {
      if (destinationExists) {
        await fs.promises.rename(destination, backup);
        destinationBackedUp = true;
      }
      if (netdExists) {
        await fs.promises.rename(netdDestination, netdBackup);
        netdBackedUp = true;
      }
      await fs.promises.rename(stage, destination);
      destinationInstalled = true;
      await fs.promises.rename(netdStaged, netdDestination);
      netdInstalled = true;
    } catch (error) {
      if (netdInstalled) await fs.promises.rm(netdDestination, { force: true });
      if (destinationInstalled) await fs.promises.rm(destination, { recursive: true, force: true });
      if (netdBackedUp) await fs.promises.rename(netdBackup, netdDestination);
      if (destinationBackedUp) await fs.promises.rename(backup, destination);
      throw error;
    } finally {
      await fs.promises.rm(netdStaged, { force: true });
    }
    if (destinationBackedUp) await fs.promises.rm(backup, { recursive: true, force: true });
    if (netdBackedUp) await fs.promises.rm(netdBackup, { force: true });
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
}
