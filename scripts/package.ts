// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * This script builds the distributable packages. It assumes that we have _just_
 * built the JavaScript parts.
 */

'use strict';

import fs from 'fs';
import { createHash } from 'crypto';
import os from 'os';
import * as path from 'path';

import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { findIdentity } from 'app-builder-lib/out/codeSign/macCodeSign';
import { log } from 'builder-util';
import {
  AfterPackContext, Arch, build, CliOptions, Configuration,
} from 'electron-builder';
import _ from 'lodash';
import plist from 'plist';
import yaml from 'yaml';

import { bundledAssetProblems, fetchBundledAssets, skippedParts } from './fetch-bundled-assets';
import buildUtils from './lib/build-utils';
import { ForeignArchExcludes, UnusedMacAddonExcludes } from './lib/foreign-arch-excludes';
import { NativeAbiAudit, NodeAbiElectronSource, PackagedAppNativeGate, StaleRebuildMarkerRepair } from './lib/native-abi';
import { ElectronRebuildCliLocator, NativeRebuildCommand, NativeRebuildModules } from './lib/native-rebuild';
import { MachOArchitectureAudit } from './lib/macho-architecture-audit';
import {
  PackageTargetAssetManifest, PackageTargetNativeBinaryAuditor, PackageTargetNativeDependencyManifest, PackageTargetPreparationService, PackageTargetProvenance, PackageTargetSpec, RuntimeArtifactSourceValidator, StagedRuntimeInstaller,
  type PackageTargetAssetFetcher,
} from './lib/package-target';

import { spawnFile } from '@pkg/utils/childProcess';
import { ReadWrite } from '@pkg/utils/typeUtils';

class BundledPackageTargetAssetFetcher implements PackageTargetAssetFetcher {
  async fetch(target: PackageTargetSpec): Promise<void> { await fetchBundledAssets(target.uname); }
}

class Builder {
  protected async replaceRuntimeArtifacts(source: string, target: PackageTargetSpec): Promise<void> {
    const sourcePath = path.resolve(source);
    const requestedTarget = path.resolve(process.cwd(), 'resources', 'darwin', 'sulla-runtime');
    if (!(await fs.promises.stat(sourcePath).then(stat => stat.isDirectory(), () => false))) throw new Error('SULLA_RUNTIME_ARTIFACTS_DIR must be an existing directory.');
    const sourceRealPath = await fs.promises.realpath(sourcePath);
    const targetPathCandidate = path.join(await fs.promises.realpath(path.dirname(requestedTarget)), path.basename(requestedTarget));
    const targetPath = await fs.promises.realpath(targetPathCandidate).catch(() => targetPathCandidate);
    if (sourceRealPath === targetPath || sourceRealPath.startsWith(`${ targetPath }${ path.sep }`) || targetPath.startsWith(`${ sourceRealPath }${ path.sep }`)) {
      throw new Error('SULLA_RUNTIME_ARTIFACTS_DIR must be separate from resources/darwin/sulla-runtime.');
    }
    const sourceProblems = await new RuntimeArtifactSourceValidator().problems(sourcePath);
    if (sourceProblems.length) throw new Error(`Invalid SULLA_RUNTIME_ARTIFACTS_DIR: ${ sourceProblems.join('; ') }`);
    const parent = path.dirname(targetPath);
    const stage = await fs.promises.mkdtemp(path.join(parent, '.sulla-runtime-stage-'));
    const staged = path.join(stage, 'runtime');
    let installStarted = false;
    try {
      await fs.promises.cp(sourcePath, staged, { recursive: true });
      const stagedRoot = path.join(stage, 'resources');
      await fs.promises.mkdir(path.join(stagedRoot, 'darwin'), { recursive: true });
      await fs.promises.rename(staged, path.join(stagedRoot, 'darwin', 'sulla-runtime'));
      for (const relative of ['darwin/sulla-runtime/sulla-runtime', 'darwin/sulla-runtime/guest/vmlinuz', 'darwin/sulla-runtime/guest/initramfs.img', 'darwin/sulla-runtime/guest/usr.erofs']) {
        if (!await fs.promises.stat(path.join(stagedRoot, relative)).then(stat => stat.isFile(), () => false)) throw new Error(`Invalid staged runtime: missing ${ relative }`);
      }
      const architectureProblems = new PackageTargetNativeBinaryAuditor().problems(process.cwd(), stagedRoot, target);
      if (architectureProblems.some(problem => problem.includes('darwin/sulla-runtime/sulla-runtime'))) {
        throw new Error(`Runtime artifact does not match ${ target.key }: ${ architectureProblems.join('; ') }`);
      }
      installStarted = true;
      await new StagedRuntimeInstaller().install(path.join(stagedRoot, 'darwin', 'sulla-runtime'), targetPath, stage);
    } finally {
      // Earlier staging failures have no recovery backup to preserve.
      if (!installStarted) await fs.promises.rm(stage, { recursive: true, force: true });
    }
  }

  protected async verifyMacSigningIdentity() {
    if (process.platform !== 'darwin') {
      return;
    }

    // CI imports its Developer ID certificate from CSC_LINK when electron-builder
    // packages the app. On a developer Mac, fail before packaging if keychain
    // auto-discovery would otherwise silently produce an unsigned app.
    if (process.env.CSC_LINK?.trim()) {
      return;
    }

    // electron-builder rejects a CSC_NAME that carries the certificate-type
    // prefix and picks the right type itself, so compare and pin bare names.
    const prefix = 'Developer ID Application:';
    const bareName = (name: string) => name.startsWith(prefix) ? name.slice(prefix.length).trim() : name;
    const explicitIdentity = process.env.CSC_NAME?.trim() ? bareName(process.env.CSC_NAME.trim()) : undefined;

    if (!explicitIdentity && process.env.CSC_IDENTITY_AUTO_DISCOVERY?.toLowerCase() === 'false') {
      throw new Error('Mac packaging requires CSC_LINK, CSC_NAME, or enabled keychain identity auto-discovery.');
    }

    const { stdout } = await spawnFile('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { stdio: 'pipe' });
    const identities = stdout.split('\n').filter(line => line.includes('"Developer ID Application:'));
    const identityNames = [...new Set(identities
      .map(line => /"([^"]+)"\s*$/.exec(line)?.[1])
      .filter((name): name is string => Boolean(name))
      .map(bareName))];

    if (!identityNames.length) {
      throw new Error(
        'Mac packaging requires a Developer ID Application certificate. Install it in the login keychain or set CSC_LINK (and CSC_KEY_PASSWORD when needed).',
      );
    }

    if (explicitIdentity && !identityNames.includes(explicitIdentity)) {
      throw new Error(`CSC_NAME does not match a valid Developer ID Application identity in the keychain: ${ explicitIdentity }`);
    }

    if (!explicitIdentity && identityNames.length > 1) {
      throw new Error('Multiple Developer ID Application identities are installed. Set CSC_NAME to the identity that should sign every build.');
    }

    // Pin keychain auto-discovery to the sole valid Developer ID identity so
    // subsequent builds keep the same signing requirement for macOS privacy grants.
    process.env.CSC_NAME = explicitIdentity ?? identityNames[0];
    log.info('Found a valid Developer ID Application identity for macOS packaging.');
  }

  async replaceInFile(srcFile: string, pattern: string | RegExp, replacement: string, dstFile?: string) {
    dstFile = dstFile || srcFile;
    await fs.promises.stat(srcFile);
    const data = await fs.promises.readFile(srcFile, 'utf8');

    await fs.promises.writeFile(dstFile, data.replace(pattern, replacement));
  }

  protected get electronBinary() {
    const platformPath = {
      darwin: [`mac-${ buildUtils.arch }`, 'Sulla Desktop.app/Contents/MacOS/Sulla Desktop'],
    }[process.platform as string];

    if (!platformPath) {
      throw new Error('Failed to find platform-specific Electron binary');
    }

    return path.join(buildUtils.distDir, ...platformPath);
  }

  /**
   * Flip the Electron fuses so that the app can't be used as a node runtime.
   * @see https://www.electronjs.org/docs/latest/tutorial/fuses
   */
  protected async flipFuses(context: AfterPackContext) {
    const extension = {
      darwin: '.app',
    }[context.electronPlatformName] ?? '';
    const exeName = `${ context.packager.appInfo.productFilename }${ extension }`;
    const exePath = path.join(context.appOutDir, exeName);
    const resetAdHocDarwinSignature = context.arch === Arch.arm64;
    const integrityEnabled = context.electronPlatformName === 'darwin';

    await flipFuses(
      exePath,
      {
        version:                                               FuseVersion.V1,
        resetAdHocDarwinSignature,
        [FuseV1Options.RunAsNode]:                             false,
        [FuseV1Options.EnableCookieEncryption]:                false,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]:  false,
        [FuseV1Options.EnableNodeCliInspectArguments]:         false,
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: integrityEnabled,
        [FuseV1Options.OnlyLoadAppFromAsar]:                   true,
      },
    );
  }

  /**
   * Edit the application's `Info.plist` file to remove the UsageDescription
   * keys that Electron adds by default, while preserving any that were
   * explicitly declared in extendInfo.
   */
  protected async removeMacUsageDescriptions(context: AfterPackContext) {
    const { MacPackager } = await import('app-builder-lib/out/macPackager');
    const { packager } = context;
    const config = packager.config.mac;

    if (!(packager instanceof MacPackager) || !config) {
      return;
    }

    const extendInfo = config.extendInfo ?? {};
    const { productFilename } = packager.appInfo;
    const appPath = path.join(context.appOutDir, `${ productFilename }.app`);
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    const plistContents = await fs.promises.readFile(plistPath, 'utf-8');
    const plistData = plist.parse(plistContents);

    if (typeof plistData !== 'object' || !('CFBundleName' in plistData)) {
      return;
    }
    const plistCopy: Record<string, plist.PlistValue> = structuredClone(plistData);

    for (const key in plistData) {
      if (/^NS.*UsageDescription$/.test(key) && !(key in extendInfo)) {
        delete plistCopy[key];
      }
    }
    await fs.promises.writeFile(plistPath, plist.build(plistCopy), 'utf-8');

    // Because we modified the Info.plist, we need to re-sign the app.  This is
    // just using ad-hoc signing.  Note that this will fail on x86_64, so ignore
    // it there.
    if (context.arch !== Arch.x64) {
      await spawnFile('codesign', ['--sign', '-', '--force', '--verbose', appPath], { stdio: 'inherit' });
    }
  }

  protected async afterPack(context: AfterPackContext) {
    // flipFuses disabled temporarily: investigating whether it's the
    // cause of the Electron Framework binary going missing from the
    // packaged .app (Versions/A/Electron Framework is absent after
    // packaging, breaking codesign --deep and Gatekeeper). If builds
    // succeed without it we'll reinstate it as a separate step that
    // runs before codesign, not inside afterPack.
    // await this.flipFuses(context);
    await this.buildMacNativeExtensions(context);
    await this.embedSullaRuntime(context);
    await this.checkBundledAssets(context);
    this.checkNativeArchitectures(context);
    this.checkNativeAbi(context);
    await this.signTailscaleBinaries(context);
  }

  /** Node ABI of the Electron being packaged; resolved once, before electron-builder rebuilds native modules. */
  protected expectedNativeAbi = 0;

  /**
   * Every addon in the packaged app must match the Electron runtime's Node ABI.
   * A Node-22 better-sqlite3 (ABI 127) is a valid x64 Mach-O that Electron 40
   * (ABI 143) refuses to load, so the file-search worker dies at runtime.
   */
  protected checkNativeAbi(context: AfterPackContext): void {
    if (context.electronPlatformName !== 'darwin') return;
    const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
    const audit = new NativeAbiAudit();
    const problems = audit.packagedProblems(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked'), this.expectedNativeAbi);

    if (problems.length) throw new Error(`Native addons do not match Electron's Node ABI ${ this.expectedNativeAbi }: ${ problems.join('; ') }`);
  }

  /**
   * Finishes the package gate on the FINAL (signed) app: loads every
   * native addon inside the packaged Electron with ELECTRON_RUN_AS_NODE, so no
   * window opens and the primary app is untouched.
   */
  protected checkSignedAppLoadsNativeAddons(target: PackageTargetSpec, productName: string): void {
    const appPath = path.join(buildUtils.distDir, target.arch === 'arm64' ? 'mac-arm64' : 'mac', `${ productName }.app`);
    const problems = new PackagedAppNativeGate().problems(appPath, productName, target.nativeDependencyPaths, this.expectedNativeAbi);

    if (problems.length) throw new Error(`The signed ${ target.key } app fails the native gate: ${ problems.join('; ') }`);
  }

  /** Clears @electron/rebuild markers that disagree with the binary beside them, so the rebuild is real. */
  protected async repairStaleRebuildMarkers(): Promise<void> {
    const electronVersion = JSON.parse(await fs.promises.readFile(path.join('node_modules', 'electron', 'package.json'), 'utf8')).version as string;
    this.expectedNativeAbi = new NodeAbiElectronSource().abiFor(electronVersion);
    const repair = new StaleRebuildMarkerRepair();
    const removed = repair.repair(repair.discover(path.join(process.cwd(), 'node_modules')), this.expectedNativeAbi);

    for (const marker of removed) log.warn({ marker }, 'Removed a stale @electron/rebuild marker so the native module is rebuilt for Electron');
  }

  /**
   * Rebuilds native modules for this Electron and CPU in a plain Node subprocess
   * (@electron/rebuild cannot be imported under tsx), then proves the rebuilt
   * required addons carry Electron's ABI before electron-builder runs.
   */
  protected rebuildNativeModules(target: PackageTargetSpec): void {
    const root = process.cwd();
    const electronVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version as string;
    const modules = new NativeRebuildModules(root).list();

    log.info({ modules, electronVersion, arch: target.arch }, 'Rebuilding native modules for Electron');
    new NativeRebuildCommand(root, new ElectronRebuildCliLocator(root).locate()).run(modules, electronVersion, target.arch);
    const required = NativeAbiAudit.REQUIRED_ADDONS.map(rel => path.join(root, 'node_modules', rel));
    const problems = new NativeAbiAudit().problems(required, this.expectedNativeAbi);

    if (problems.length) throw new Error(`Native rebuild finished but the addons do not match Electron's Node ABI ${ this.expectedNativeAbi }: ${ problems.join('; ') }`);
  }

  /**
   * Every Mach-O in the whole .app (main executable, Frameworks, helpers and
   * Resources) must hold the CPU being packaged: a stale fixed-architecture
   * tool or a prebuild the `files` exclusions missed fails the build here
   * instead of shipping.
   */
  protected checkNativeArchitectures(context: AfterPackContext): void {
    if (context.electronPlatformName !== 'darwin') return;
    const target = PackageTargetSpec.resolve('darwin', context.arch === Arch.x64 ? 'x64' : context.arch === Arch.arm64 ? 'arm64' : String(context.arch));
    const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
    const problems = new MachOArchitectureAudit().problems(appPath, target.arch);

    if (problems.length) {
      throw new Error(`The ${ target.arch } app contains binaries for another CPU: ${ problems.join('; ') }`);
    }
  }

  /**
   * The app must carry every service image, the whisper model and binary, and
   * the loopback driver installer, so nothing is downloaded after install.
   * SULLA_BUNDLE_SKIP lets a dev build leave parts out; it says so loudly.
   */
  protected async checkBundledAssets(context: AfterPackContext): Promise<void> {
    if (context.electronPlatformName !== 'darwin') return;
    const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
    const target = PackageTargetSpec.resolve('darwin', context.arch === Arch.x64 ? 'x64' : context.arch === Arch.arm64 ? 'arm64' : String(context.arch));
    const resourcesRoot = path.join(appPath, 'Contents', 'Resources', 'resources');
    const targetProblems = new PackageTargetAssetManifest().problems(resourcesRoot);
    const packagedFingerprint = new PackageTargetAssetManifest().fingerprint(resourcesRoot);
    targetProblems.push(...new PackageTargetAssetManifest().packagedScriptProblems(resourcesRoot));
    const provenancePath = path.join(buildUtils.distDir, 'package-target-provenance.json');
    targetProblems.push(...new PackageTargetProvenance().problems(provenancePath, target, packagedFingerprint));
    targetProblems.push(...new PackageTargetNativeDependencyManifest().packagedProblems(path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules'), target));
    if (targetProblems.length) {
      throw new Error(`The packaged app does not match ${ target.key }: ${ targetProblems.join('; ') }`);
    }
    const skip = skippedParts();
    const problems = bundledAssetProblems(path.join(resourcesRoot, 'darwin'), target.assetHostArch, skip);

    if (problems.length) {
      throw new Error(`The app is missing bundled assets: ${ problems.join('; ') }. Run scripts/fetch-bundled-assets.ts for this architecture.`);
    }
    if (skip.size) log.warn(`This app was packaged without: ${ [...skip].join(', ') } (SULLA_BUNDLE_SKIP). It will download them after install; do not release it.`);
  }

  /**
   * Places the native Sulla runtime (the macOS VM) in
   * resources/darwin/sulla-runtime/ and signs the host binary with the
   * Virtualization entitlement it needs. The files come from
   * SULLA_RUNTIME_ARTIFACTS_DIR (CI artifacts) or from resources/ (built by
   * scripts/build-sulla-runtime.sh). electron-builder skips the binary (via
   * signIgnore) so this signature survives; the app seal covers it. A Mac
   * build without the runtime fails: Desktop cannot boot without it.
   */
  protected async embedSullaRuntime(context:AfterPackContext):Promise<void> {
    const { MacPackager } = await import('app-builder-lib/out/macPackager');

    if (context.electronPlatformName !== 'darwin' || !(context.packager instanceof MacPackager)) return;
    const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
    const target = path.join(appPath, 'Contents', 'Resources', 'resources', 'darwin', 'sulla-runtime');
    const source = process.env.SULLA_RUNTIME_ARTIFACTS_DIR?.trim();

    // External artifacts were validated and safely staged before electron-builder.
    // Refuse to use an unmaterialized/mismatched source rather than replacing output here.
    if (source) {
      const sourceBinary = path.join(path.resolve(source), 'sulla-runtime');
      const targetBinary = path.join(target, 'sulla-runtime');
      const [sourceBytes, targetBytes] = await Promise.all([fs.promises.readFile(sourceBinary), fs.promises.readFile(targetBinary)]);
      if (!sourceBytes.equals(targetBytes)) throw new Error('Packaged runtime differs from SULLA_RUNTIME_ARTIFACTS_DIR.');
    }
    const binary = path.join(target, 'sulla-runtime');
    // Compare the copied packaged bytes with the pre-sign source. The signature
    // changes these bytes, so this must happen before codesign below.
    const sourceBinary = path.join(process.cwd(), 'resources', 'darwin', 'sulla-runtime', 'sulla-runtime');
    const sourceDigest = createHash('sha256').update(await fs.promises.readFile(sourceBinary)).digest('hex');
    const packagedDigest = createHash('sha256').update(await fs.promises.readFile(binary)).digest('hex');
    const provenance = JSON.parse(await fs.promises.readFile(path.join(buildUtils.distDir, 'package-target-provenance.json'), 'utf8'));
    if (!sourceDigest || sourceDigest !== packagedDigest || provenance.runtimeFingerprint !== sourceDigest) {
      throw new Error('Packaged runtime bytes do not match the pre-sign source and recorded runtime provenance.');
    }
    const required = [binary, ...['vmlinuz', 'initramfs.img', 'usr.erofs'].map(file => path.join(target, 'guest', file))];
    const missing: string[] = [];

    for (const file of required) {
      if (!await fs.promises.access(file).then(() => true, () => false)) missing.push(path.relative(appPath, file));
    }
    if (missing.length) {
      throw new Error(`Sulla runtime not embedded (missing ${ missing.join(', ') }). Run scripts/fetch-sulla-runtime.sh (the published build), scripts/build-sulla-runtime.sh, or set SULLA_RUNTIME_ARTIFACTS_DIR.`);
    }
    await fs.promises.chmod(binary, 0o755);
    const { keychainFile } = await context.packager.codeSigningInfo.value;
    const identity = await findIdentity('Developer ID Application', context.packager.platformSpecificBuildOptions.identity, keychainFile);
    const entitlements = path.join(process.cwd(), 'src', 'runtime-host', 'macos', 'sulla-runtime.entitlements');
    const args = identity
      ? ['--force', '--options', 'runtime', '--timestamp', '--sign', identity.hash!, ...(keychainFile ? ['--keychain', keychainFile] : [])]
      : ['--force', '--sign', '-'];

    if (!identity) log.warn('No Developer ID identity; the Sulla runtime is ad-hoc signed and only runs on this Mac.');
    await spawnFile('codesign', [...args, '--entitlements', entitlements, binary], { stdio: 'inherit' });
  }

  /** Pre-sign the bundled Tailscale tools and Sulla net daemon before electron-builder seals the app. */
  protected async signTailscaleBinaries(context:AfterPackContext):Promise<void> {
    const { MacPackager } = await import('app-builder-lib/out/macPackager');

    if (context.electronPlatformName !== 'darwin' || !(context.packager instanceof MacPackager)) return;
    const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
    const resourcesDirectory = path.join(appPath, 'Contents', 'Resources', 'resources', 'darwin');
    const binaries = [
      ...['tailscale', 'tailscaled'].map(file => path.join(resourcesDirectory, 'tailscale', file)),
      path.join(resourcesDirectory, 'sulla-netd'),
    ];
    const entitlements = path.join(process.cwd(), 'packaging', 'entitlements.tailscale.plist');
    const { keychainFile } = await context.packager.codeSigningInfo.value;
    const identity = await findIdentity('Developer ID Application', context.packager.platformSpecificBuildOptions.identity, keychainFile);
    const signingArgs = identity
      ? ['--force', '--options', 'runtime', '--timestamp', '--sign', identity.hash!, ...(keychainFile ? ['--keychain', keychainFile] : [])]
      : ['--force', '--options', 'runtime', '--sign', '-'];

    if (!identity) log.warn('No Developer ID identity; bundled Tailscale tools and sulla-netd are ad-hoc signed for this local build.');
    for (const binary of binaries) {
      await spawnFile('codesign', [...signingArgs, '--entitlements', entitlements, binary], { stdio: 'inherit' });
      await spawnFile('codesign', ['--verify', '--strict', '--verbose=2', binary], { stdio: 'inherit' });
    }
  }

  /**
   * Builds and signs SullaFinderSync.appex, SullaFileProvider.appex and
   * SullaFileProviderHelper with scripts/build-macos-native.sh, then embeds
   * them. electron-builder skips Contents/PlugIns and (via signIgnore) the
   * helper, so these signatures survive; the app seal covers them.
   */
  protected async buildMacNativeExtensions(context:AfterPackContext):Promise<void> {
    const { MacPackager } = await import('app-builder-lib/out/macPackager');

    if (context.electronPlatformName !== 'darwin' || !(context.packager instanceof MacPackager)) return;
    const { keychainFile } = await context.packager.codeSigningInfo.value;
    const identity = await findIdentity('Developer ID Application', context.packager.platformSpecificBuildOptions.identity, keychainFile);
    const output = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sulla-macos-native-'));
    try {
      const args = [output];
      if (identity) {
        args.push('--sign', identity.name || identity.hash!);
        if (process.env.SULLA_MAC_PROVISIONING_PROFILE_APP) args.push('--profile-app', process.env.SULLA_MAC_PROVISIONING_PROFILE_APP);
        if (process.env.SULLA_MAC_PROVISIONING_PROFILE_FILE_PROVIDER) args.push('--profile-fp', process.env.SULLA_MAC_PROVISIONING_PROFILE_FILE_PROVIDER);
      } else {
        log.warn('No Developer ID identity; native macOS extensions are ad-hoc signed and will not load outside development.');
      }
      await spawnFile(path.join(process.cwd(), 'scripts/build-macos-native.sh'), args, {
        stdio: 'inherit',
        env:   {
          ...process.env,
          SULLA_NATIVE_ARCHS: context.arch === Arch.x64 ? 'x86_64' : context.arch === Arch.universal ? 'arm64 x86_64' : 'arm64',
          ...(keychainFile ? { SULLA_CODESIGN_KEYCHAIN: keychainFile } : {}),
        },
      });
      const appPath = path.join(context.appOutDir, `${ context.packager.appInfo.productFilename }.app`);
      const plugins = path.join(appPath, 'Contents', 'PlugIns');
      await fs.promises.mkdir(plugins, { recursive: true });
      for (const appex of ['SullaFinderSync.appex', 'SullaFileProvider.appex']) {
        await fs.promises.cp(path.join(output, appex), path.join(plugins, appex), { recursive: true, verbatimSymlinks: true });
      }
      await fs.promises.cp(path.join(output, 'SullaFileProviderHelper'), path.join(appPath, 'Contents', 'MacOS', 'SullaFileProviderHelper'));
    } finally {
      await fs.promises.rm(output, { recursive: true, force: true });
    }
  }

  /**
   * With SULLA_MAC_PROVISIONING_PROFILE_APP set, the app embeds that Developer ID
   * profile and claims its application identifier. Without it the app is signed
   * exactly as before (app group only; Team-ID-prefixed groups need no profile).
   */
  protected async configureMacProvisioning(config:ReadWrite<Configuration>):Promise<void> {
    const mac = (config.mac ??= {}) as ReadWrite<NonNullable<Configuration['mac']>>;
    const ignored = mac.signIgnore ? [mac.signIgnore].flat() : [];
    mac.signIgnore = [
      ...ignored, '/Contents/MacOS/SullaFileProviderHelper$', '/Contents/Resources/resources/darwin/sulla-runtime/sulla-runtime$',
      // Data, not code: container image blobs, the whisper model and the
      // vendor-signed driver installer. The app's resource seal covers them;
      // codesigning each one would only add extended attributes.
      '/Contents/Resources/resources/darwin/images/', '/Contents/Resources/resources/darwin/whisper/',
      '/Contents/Resources/resources/darwin/audio-driver/[^/]+\\.pkg$',
      // Pre-signed with an empty plist in afterPack; keep electron-builder's
      // inherited full app entitlements off these user-space tools.
      '/Contents/Resources/resources/darwin/tailscale/(tailscale|tailscaled)$',
      '/Contents/Resources/resources/darwin/sulla-netd$',
    ];
    const profile = process.env.SULLA_MAC_PROVISIONING_PROFILE_APP?.trim();
    if (!profile) return;
    const { stdout } = await spawnFile('/usr/bin/security', ['cms', '-D', '-i', profile], { stdio: ['ignore', 'pipe', 'inherit'] });
    const decoded = plist.parse(stdout) as Record<string, any>;
    const teamId = decoded.TeamIdentifier?.[0];
    const applicationIdentifier = decoded.Entitlements?.['com.apple.application-identifier'];
    if (typeof teamId !== 'string' || applicationIdentifier !== `${ teamId }.${ config.appId }`) {
      throw new Error(`SULLA_MAC_PROVISIONING_PROFILE_APP is not a profile for ${ config.appId }`);
    }
    const base = plist.parse(await fs.promises.readFile(mac.entitlements ?? 'packaging/entitlements.mac.plist', 'utf-8')) as Record<string, plist.PlistValue>;
    const entitlements = path.join(buildUtils.distDir, 'entitlements.mac.provisioned.plist');
    await fs.promises.writeFile(entitlements, plist.build({ ...base, 'com.apple.application-identifier': applicationIdentifier, 'com.apple.developer.team-identifier': teamId }), 'utf-8');
    mac.entitlements = entitlements;
    mac.provisioningProfile = profile;
    log.info({ applicationIdentifier }, 'Embedding the Developer ID provisioning profile in the app');
  }


  async package(): Promise<CliOptions> {
    log.info('Packaging...');

    // Resolve the supported OS/CPU pair before signing, downloads, build scripts,
    // config writes, or electron-builder can produce target-specific side effects.
    const target = PackageTargetSpec.resolve(process.platform, buildUtils.arch);
    // Cheap identity check first: fail on a missing signing identity before runtime
    // builds, artifact restores, asset fetches, or config writes can run.
    await this.verifyMacSigningIdentity();
    // Build the electron builder configuration to include the version data.
    // The version is sourced from package.json, which the CI workflow stamps
    // before packaging (tag pushes → clean semver; non-tag builds →
    // `<last-tag>-dev.<short-sha>`). Local dev builds use whatever is
    // committed in package.json.
    if (process.env.SULLA_RUNTIME_BUILD === '1') {
      // Builds resources/darwin/sulla-runtime/ before electron-builder copies resources/.
      await spawnFile(path.join(process.cwd(), 'scripts', 'build-sulla-runtime.sh'), [target.uname], { stdio: 'inherit' });
    }
    // Restore the externally supplied runtime into the real resource tree first,
    // so pre-pack validation fingerprints and CPU-audits the bytes we will embed.
    const runtimeArtifacts = process.env.SULLA_RUNTIME_ARTIFACTS_DIR?.trim();
    if (runtimeArtifacts) {
      await this.replaceRuntimeArtifacts(runtimeArtifacts, target);
    }
    // Reject bad target inputs before writing packaging config or invoking electron-builder.
    const preparation = new PackageTargetPreparationService();
    const preparationProblems = await preparation.prepareAndRecord(
      process.cwd(), path.join(process.cwd(), 'resources'), target, new BundledPackageTargetAssetFetcher(),
      path.join(buildUtils.distDir, 'package-target-provenance.json'), new PackageTargetProvenance(),
    );
    if (preparationProblems.length) {
      throw new Error(`The prepared ${ target.key } assets are invalid: ${ preparationProblems.join('; ') }`);
    }
    log.warn('Native ABI compatibility is not independently decoded; target Mach-O CPU and packaged dependency presence checks do not prove Node/Electron ABI compatibility.');
    const config: ReadWrite<Configuration> = yaml.parse(await fs.promises.readFile('packaging/electron-builder.yml', 'utf-8'));
    const extraResources = config.extraResources ??= [];
    const configPath = path.join(buildUtils.distDir, 'electron-builder.yaml');
    const pkgJson = JSON.parse(await fs.promises.readFile('package.json', 'utf-8'));
    const finalBuildVersion: string = pkgJson.version;

    const electronPlatform = target.builderPlatform;

    // When there are files (e.g., extraFiles or extraResources) specified at both
    // the top-level and platform-specific levels, we need to combine them
    // and place the combined list at the top level. This approach enables us to have
    // platform-specific exclusions, since the two lists are initially processed
    // separately and then merged together afterward.
    for (const key of ['files', 'extraFiles', 'extraResources'] as const) {
      const section = config[electronPlatform];
      const items = config[key];
      const overrideItems = section?.[key];

      if (!section || !Array.isArray(items) || !Array.isArray(overrideItems)) {
        continue;
      }
      config[key] = items.concat(overrideItems);
      delete section[key];
    }

    // Leave the other CPU's native prebuilds out of this architecture's app
    // (appended to the merged top-level list above).
    config.files = [...(Array.isArray(config.files) ? config.files : []), ...new ForeignArchExcludes().globsFor(target.arch), ...new UnusedMacAddonExcludes().globs()];

    await this.configureMacProvisioning(config);
    _.set(config, 'extraMetadata.version', finalBuildVersion);
    await fs.promises.writeFile(configPath, yaml.stringify(config), 'utf-8');

    config.afterPack = this.afterPack.bind(this);

    const options: CliOptions = {
      config,
      publish: 'never',
      arm64:   target.arch === 'arm64',
      x64:     target.arch === 'x64',
    };

    if (process.argv.includes('--zip')) {
      options[electronPlatform] = ['zip'];
    } else {
      const rawTarget = config[electronPlatform]?.target ?? [];
      const target = Array.isArray(rawTarget) ? rawTarget : [rawTarget];

      options[electronPlatform] = target.map(t => typeof t === 'string' ? t : t.target);
    }

    await this.repairStaleRebuildMarkers();
    this.rebuildNativeModules(target);
    // The explicit rebuild above succeeded and was verified; electron-builder must not run a second, marker-trusting one.
    config.npmRebuild = false;
    await build(options);
    this.checkSignedAppLoadsNativeAddons(target, String(config.productName));

    return options;
  }

  async run() {
    await this.package();
  }
}

(new Builder()).run().catch((e) => {
  console.error(e);
  process.exit(1);
});
