// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Merchant Protocol LLC, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * This module is a helper for the build & dev scripts.
 */

import childProcess from 'child_process';
import fs from 'fs';
import path from 'path';
import util from 'util';

import spawn from 'cross-spawn';
import _ from 'lodash';
import webpack from 'webpack';

import babelConfig from 'babel.config.cjs';

import { EMITTED_NATIVE_NAME } from './foreign-arch-excludes';
import { BuildIdentityResolver } from './build-identity';

/**
 * A promise that is resolved when the child exits.
 */
type SpawnResult = Promise<void> & {
  child: childProcess.ChildProcess;
};

export default {
  /**
   * Determine if we are building for a development build.
   */
  isDevelopment: true,

  get serial() {
    return process.argv.includes('--serial');
  },

  sleep: util.promisify(setTimeout),

  /**
   * Get the root directory of the repository.
   */
  get rootDir() {
    return path.resolve(import.meta.dirname, '..', '..');
  },

  get rendererSrcDir() {
    return path.resolve(this.rootDir, `${ process.env.SULLA_ENV_PLUGINS_DEV ? '' : 'pkg/sulla-desktop' }`);
  },

  /**
   * Get the directory where all of the build artifacts should reside.
   */
  get distDir() {
    return path.resolve(this.rootDir, 'dist');
  },

  /**
   * Get the directory holding the generated files.
   */
  get appDir() {
    return path.resolve(this.distDir, 'app');
  },

  /** The package.json metadata. */
  get packageMeta() {
    const raw = fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf-8');

    return JSON.parse(raw);
  },

  /** Resolves identity before either Webpack bundle is launched. */
  prepareBuildIdentity(): void {
    const identity = new BuildIdentityResolver(this.rootDir).resolve();

    process.env.SULLA_BUILD_COMMIT = identity.commitSha;
    process.env.SULLA_EXPECTED_VAULT_IMAGE = identity.expectedVaultImage;
  },

  /**
  * Spawn a new process, returning the child process.
  * @param command The executable to spawn.
  * @param args Arguments to the executable. The last argument may be
  *                        an Object holding options for child_process.spawn().
  */
  spawn(command: string, ...args: any[]): SpawnResult {
    const options: childProcess.SpawnOptions = {
      cwd:   this.rootDir,
      stdio: 'inherit',
    };

    if (args.concat().pop() instanceof Object) {
      Object.assign(options, args.pop());
    }

    const child = spawn(command, args, options);

    const promise = new Promise<void>((resolve, reject) => {
      child.on('exit', (code, signal) => {
        if (signal && signal !== 'SIGTERM') {
          reject(new Error(`Process exited with signal ${ signal }`));
        } else if (code !== 0 && code !== null) {
          reject(new Error(`Process exited with code ${ code }`));
        }
      });
      child.on('error', (error) => {
        reject(error);
      });
      child.on('close', resolve);
    });

    return Object.assign(promise, { child });
  },

  /**
   * Execute the passed-in array of tasks and wait for them to finish.  By
   * default, all tasks are executed in parallel.  The user may pass `--serial`
   * on the command line to causes the tasks to be executed serially instead.
   * @param tasks Tasks to execute.
   */
  async wait(...tasks: (() => Promise<void>)[]) {
    if (this.serial) {
      for (const task of tasks) {
        await task();
      }
    } else {
      await Promise.all(tasks.map(t => t()));
    }
  },

  /**
   * Get the webpack configuration for the main process.
   */
  get webpackConfig(): webpack.Configuration {
    const mode = this.isDevelopment ? 'development' : 'production';

    const config: webpack.Configuration = {
      mode,
      target: 'electron-main',
      node:   {
        __dirname:  false,
        __filename: false,
      },
      entry:       {
        background:            path.resolve(this.rootDir, 'bootstrapEntry'),
        // Electron utilityProcess for on-device voice inference (Silero, Smart Turn, Whisper).
        voiceInferenceProcess: path.resolve(this.rootDir, 'pkg', 'sulla-desktop', 'main', 'voice', 'inference', 'voiceInferenceProcess.ts'),
        speakerEmbeddingProcess: path.resolve(this.rootDir, 'pkg', 'sulla-desktop', 'main', 'voice', 'inference', 'SpeakerEmbeddingProcess.ts'),
      },
      experiments: { outputModule: true },
      externals:   [
        // The MCP SDK needs its own nested Ajv 8 (+ ajv-formats). Externalizing
        // `ajv` by name would load the app's root Ajv 6 at runtime, and
        // `new McpServer()` then throws "Cannot read properties of undefined
        // (reading 'code')". Bundle Ajv for requests that come from the SDK.
        ({ context, request }: { context?: string; request?: string }, callback: (error?: Error | null, result?: string) => void) => {
          if (request && /^ajv(\/|$)/.test(request) && /[\\/]@modelcontextprotocol[\\/]sdk[\\/]/.test(context ?? '')) {
            return callback();
          }
          // sherpa-onnx-node stays external: its platform package includes native .node
          // bindings and is resolved from the app / app.asar.unpacked at runtime.
          const external = [
            ...Object.keys(this.packageMeta.dependencies),
            'pg-native', 'ws', 'bufferutil', 'utf-8-validate',
          ].includes(request ?? '') || /^fast-glob/.test(request ?? '');

          return external ? callback(null, request) : callback();
        },
      ],
      devtool:     this.isDevelopment ? 'source-map' : false,
      resolve:     {
        // posix-node is only used on Linux; on macOS its addons would be bundled and signed for nothing.
        alias:      { '@pkg': path.resolve(this.rootDir, 'pkg', 'sulla-desktop'), '@sulla/vault-crypto$': path.resolve(this.rootDir, 'packages', 'vault-crypto', 'src', 'index.ts'), ...(process.platform === 'darwin' ? { 'posix-node': false } : {}) },
        extensions: ['.ts', '.js', '.json', '.node'],
        // ESM-style './x.js' imports of TypeScript sources (packages/vault-crypto).
        extensionAlias: { '.js': ['.ts', '.js'] },
        modules:    ['node_modules'],
      },
      output: {
        filename:      '[name].js',
        library:  { type: 'modern-module' },
        path:          this.appDir,
      },
      module: {
        rules: [
          {
            test: /\.ts$/,
            use:  {
              loader:  'ts-loader',
              options: { transpileOnly: this.isDevelopment, onlyCompileBundledFiles: true },
            },
          },
          {
            test: /\.js$/,
            use:  {
              loader:  'babel-loader',
              options: {
                ...babelConfig,
                cacheDirectory: true,
              },
            },
            exclude: [/node_modules/, this.distDir],
          },
          {
            test:    /\.ya?ml$/,
            exclude: [/(?:^|[/\\])assets[/\\]scripts[/\\]/, this.distDir],
            use:     {
              loader:  'js-yaml-loader',
              options: { multi: true },
            },
          },
          {
            test: /\.node$/,
            // Basename plus content hash (not the hash alone) so packaging can
            // tell which CPU an emitted addon is for without two same-named
            // addons colliding; see ForeignArchExcludes.
            use:  { loader: 'node-loader', options: { name: EMITTED_NATIVE_NAME } },
          },
          {
            test: /(?:^|[/\\])assets[/\\]scripts[/\\]/,
            use:  { loader: 'raw-loader' },
          },
          {
            test: /(?:^|[/\\])agent[/\\]prompts[/\\].*\.md$/,
            use:  { loader: 'raw-loader' },
          },
        ],
      },
      plugins: [
        new webpack.EnvironmentPlugin({ NODE_ENV: mode }),
        new webpack.DefinePlugin({
          __SULLA_BUILD_COMMIT__: JSON.stringify(process.env.SULLA_BUILD_COMMIT || 'unknown'),
          __SULLA_EXPECTED_VAULT_IMAGE__: JSON.stringify(process.env.SULLA_EXPECTED_VAULT_IMAGE || 'unavailable'),
        }),
      ],
      stats: {
        warnings:       false,
        warningsFilter: /DeprecationWarning|export.*was not found|Critical dependency|Module not found/,
      },
    };

    return config;
  },

  /**
   * WebPack configuration for the preload script
   */
  get webpackPreloadConfig(): webpack.Configuration {
    const overrides: webpack.Configuration = {
      target: 'electron-preload',
      output: {
        filename: '[name].js',
        library:  { type: 'commonjs2' },
        path:     path.join(this.rootDir, 'resources'),
      },
      experiments: { outputModule: false },
    };

    const result = Object.assign({}, this.webpackConfig, overrides);
    const rules = (result.module?.rules ?? []).filter(
      (rule): rule is webpack.RuleSetRule => !!rule && typeof rule === 'object',
    );
    const tsLoader = rules.find((rule) => {
      const { use } = rule;

      if (!use || typeof use !== 'object' || Array.isArray(use)) {
        return false;
      }

      return use.loader === 'ts-loader';
    });

    if (!tsLoader) {
      console.log('rules', util.inspect(rules, false, null, true));
      throw new Error('failed to find TS loader');
    } else if (!tsLoader.use || typeof tsLoader.use !== 'object' || Array.isArray(tsLoader.use)) {
      throw new Error(`Unexpected TS loader config ${ util.inspect(tsLoader, false, null, true) }`);
    }

    tsLoader.use.options = _.merge({}, tsLoader.use.options, { compilerOptions: { noEmit: false } });

    result.entry = {
      browserTabPreload: path.resolve(this.rendererSrcDir, 'window', 'browserTabPreload.ts'),
      pluginGuestPreload: path.resolve(this.rendererSrcDir, 'main', 'plugins', 'pluginGuestPreload.ts'),
    };

    return result;
  },

  /**
   * sulla CLI and daemon are plain shell scripts in resources/{platform}/bin/.
   * No webpack compilation needed — just ensure they are executable.
   */

  /**
   * Build the main process JavaScript code.
   */
  buildJavaScript(config: webpack.Configuration): Promise<void> {
    return new Promise((resolve, reject) => {
      webpack(config).run((err, stats) => {
        if (err) {
          return reject(err);
        }
        if (stats?.hasErrors()) {
          return reject(new Error(stats.toString({ colors: true, errorDetails: true })));
        }
        console.log(stats?.toString({ colors: true }));
        resolve();
      });
    });
  },

  get arch(): NodeJS.Architecture {
    // CLI override: `--arch=x64` or `--arch=arm64` forces the target arch
    // regardless of the host CPU. Lets us cross-build Intel DMGs from an
    // Apple Silicon box (the release builds prior to this flag accidentally
    // shipped arm64 binaries under the x86_64 filename because they were
    // all cut from the host's native arch).
    for (const arg of process.argv.slice(2)) {
      if (arg === '--arch=x64' || arg === '--x64') return 'x64';
      if (arg === '--arch=arm64' || arg === '--arm64') return 'arm64';
    }
    // Legacy: M1=1 env var forces arm64, kept for existing CI scripts.
    return process.env.M1 ? 'arm64' : process.arch;
  },

  /**
   * Build the preload script.
   */
  async buildPreload(): Promise<void> {
    await this.buildJavaScript(this.webpackPreloadConfig);
  },

  /**
   * Ensure sulla CLI and daemon shell scripts are executable.
   * The scripts live in resources/{platform}/bin/ and are tracked in git.
   */
  async buildCli(): Promise<void> {
    const binDir = path.join(this.rootDir, 'resources', process.platform, 'bin');
    for (const name of ['sulla', 'sulla-daemon']) {
      try {
        fs.chmodSync(path.join(binDir, name), 0o755);
      } catch { /* best effort */ }
    }
  },

  /**
   * Build the main process code.
   */
  async buildMain(): Promise<void> {
    await this.wait(() => this.buildJavaScript(this.webpackConfig));
    this.copyTrayPanelAssets();
    this.copyWindowAssets();
  },

  /**
   * Copy tray panel static assets (HTML, CSS, JS) into dist/app/trayPanel/.
   * These files are not bundled by webpack — they're loaded at runtime by
   * the tray panel BrowserWindow.
   */
  copyTrayPanelAssets(): void {
    const src = path.join(this.rootDir, 'pkg', 'sulla-desktop', 'main', 'trayPanel');
    const dest = path.join(this.appDir, 'trayPanel');

    if (!fs.existsSync(src)) {
      return;
    }

    // Recursively copy entire trayPanel directory (HTML, CSS, JS, renderer/)
    const copyDir = (srcDir: string, destDir: string) => {
      fs.mkdirSync(destDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        const srcPath = path.join(srcDir, entry.name);
        const destPath = path.join(destDir, entry.name);
        if (entry.isDirectory()) {
          copyDir(srcPath, destPath);
        } else {
          fs.copyFileSync(srcPath, destPath);
        }
      }
    };

    copyDir(src, dest);
    console.log('[build-utils] Copied tray panel assets to dist/app/trayPanel/');
  },

  /**
   * Copy standalone HTML window assets (teleprompter, heartbeat notification, etc.)
   * into dist/app/assets/. These files are loaded at runtime by BrowserWindows
   * via app.getAppPath() + 'assets/'.
   */
  copyWindowAssets(): void {
    const src = path.join(this.rootDir, 'pkg', 'sulla-desktop', 'assets');
    const dest = path.join(this.appDir, 'assets');

    if (!fs.existsSync(src)) {
      return;
    }

    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry.endsWith('.html')) {
        fs.copyFileSync(path.join(src, entry), path.join(dest, entry));
      }
    }
    console.log('[build-utils] Copied window assets to dist/app/assets/');
  },

  /**
   * Copy audio-driver native platform assets (Swift scripts, C binary) into dist/app/.
   * These are runtime-executed scripts/binaries, not bundled by webpack.
   * The TS code references them via __dirname which resolves to dist/app/ at runtime.
   */
  copyAudioDriverNativeAssets(): void {
    const src = path.join(this.rootDir, 'pkg', 'sulla-desktop', 'main', 'audio-driver', 'platform', 'darwin');
    const dest = path.join(this.appDir, 'audio-driver', 'platform', 'darwin');

    if (!fs.existsSync(src)) {
      return;
    }

    fs.mkdirSync(dest, { recursive: true });

    for (const entry of fs.readdirSync(src)) {
      // Copy .swift scripts, .c/.cpp source, and compiled binaries (not .ts files)
      if (entry.endsWith('.swift') || entry.endsWith('.c') || entry.endsWith('.cpp') ||
          entry === 'create-mirror' || entry === 'capture-loopback') {
        fs.copyFileSync(path.join(src, entry), path.join(dest, entry));
      }
    }
    console.log('[build-utils] Copied audio-driver native assets to dist/app/audio-driver/platform/darwin/');
  },

};
