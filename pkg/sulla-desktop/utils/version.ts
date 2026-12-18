// SPDX-License-Identifier: GPL-2.0-or-later
import { spawnFile } from '@pkg/utils/childProcess';

type SpawnFile = (command: string, args: string[], options: { stdio: ['ignore', 'pipe', 'inherit'] }) => Promise<{ stdout: string }>;

interface ElectronModuleLike {
  app?:     ElectronAppVersionPort;
  default?: {
    app?: ElectronAppVersionPort;
  };
}

/** Minimal Electron `app` surface needed to read the packaged app version. */
export interface ElectronAppVersionPort {
  getVersion(): string;
  readonly isPackaged: boolean;
  /** Optional async warm-up for ESM/Vitest runtimes where `require('electron')` is not intercepted. */
  resolve?(): Promise<void>;
}

/**
 * Loads Electron's `app` lazily inside try/catch so importing `@pkg/utils/version`
 * in non-Electron Node runtimes never evaluates `'electron'` at module load time.
 */
export class LazyElectronAppVersionPort implements ElectronAppVersionPort {
  private resolvedApp: ElectronAppVersionPort | undefined;
  private asyncLoadAttempted = false;

  constructor(
    private readonly loadSync: () => unknown = LazyElectronAppVersionPort.loadElectronSync,
    private readonly loadAsync: () => Promise<unknown> = LazyElectronAppVersionPort.loadElectronAsync,
  ) {}

  getApp(): ElectronAppVersionPort | undefined {
    if (this.resolvedApp) {
      return this.resolvedApp;
    }

    try {
      const app = LazyElectronAppVersionPort.extractApp(this.loadSync());

      if (app) {
        this.resolvedApp = app;
      }

      return app;
    } catch {
      return undefined;
    }
  }

  async resolve(): Promise<void> {
    if (this.getApp() || this.asyncLoadAttempted) {
      return;
    }
    this.asyncLoadAttempted = true;

    try {
      const app = LazyElectronAppVersionPort.extractApp(await this.loadAsync());

      if (app) {
        this.resolvedApp = app;
      }
    } catch {
      // Non-Electron Node runtime: leave resolvedApp undefined so callers fall back cleanly.
    }
  }

  get isPackaged(): boolean {
    try {
      return this.getApp()?.isPackaged === true;
    } catch {
      return false;
    }
  }

  getVersion(): string {
    const app = this.getApp();

    if (!app) {
      throw new Error('Electron app is unavailable');
    }

    return app.getVersion();
  }

  private static extractApp(loaded: unknown): ElectronAppVersionPort | undefined {
    if (!loaded || typeof loaded !== 'object') {
      return undefined;
    }
    const record = loaded as ElectronModuleLike;
    const directApp = 'app' in record ? record.app : undefined;

    if (directApp && typeof directApp.getVersion === 'function') {
      return directApp;
    }

    const defaultExport = 'default' in record ? record.default : undefined;
    const candidate = defaultExport && typeof defaultExport === 'object' && 'app' in defaultExport
      ? defaultExport.app
      : undefined;

    if (!candidate || typeof candidate.getVersion !== 'function') {
      return undefined;
    }

    return candidate;
  }

  private static loadElectronSync(): unknown {
    if (typeof require !== 'function') {
      return undefined;
    }

    return require('electron') as unknown;
  }

  private static loadElectronAsync(): Promise<unknown> {
    return import('electron');
  }
}

/** Reads the running app's version (packaged, dev git tag or mock) and maps it to a docs version. */
export class AppVersionService {
  private static sharedInstance: AppVersionService | undefined;

  static get shared(): AppVersionService {
    AppVersionService.sharedInstance ??= new AppVersionService();

    return AppVersionService.sharedInstance;
  }

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly runFile: SpawnFile = (command, args, options) => spawnFile(command, args, options),
    private readonly electronApp: ElectronAppVersionPort = new LazyElectronAppVersionPort(),
  ) {}

  getProductionVersion(): string {
    try {
      return this.electronApp.getVersion();
    } catch (err) {
      console.log(`Can't get app version: ${ err }`);

      return '?';
    }
  }

  async getDevVersion(): Promise<string> {
    try {
      const { stdout } = await this.runFile('git', ['describe', '--tags'], { stdio: ['ignore', 'pipe', 'inherit'] });

      return stdout.trim();
    } catch (err) {
      console.log(`Can't get app version: ${ err }`);

      return '?';
    }
  }

  async getVersion(): Promise<string> {
    if (this.env.SULLA_MOCK_VERSION) {
      return this.env.SULLA_MOCK_VERSION;
    }

    await this.electronApp.resolve?.();

    if (this.isPackaged() || this.env.SULLA_MOCK_FOR_SCREENSHOTS) {
      return this.getProductionVersion();
    }

    return await this.getDevVersion();
  }

  /** Packaged builds have no git checkout, so they must read the app version rather than run git describe. */
  private isPackaged(): boolean {
    try {
      return this.electronApp.isPackaged === true;
    } catch {
      return false;
    }
  }

  parseDocsVersion(version: string): string {
    // Match '1.9.0-tech-preview' (returns '1.9-tech-preview'), but not '1.9.0-123-g1234567' (returns 'next')
    const releasePattern = /^v?(\d+\.\d+)\.\d+(-[a-z].*)?$/;
    const matches = releasePattern.exec(version);

    if (matches) {
      if (matches[2]) {
        return matches[1].concat(matches[2]);
      }

      return matches[1];
    }

    return 'next';
  }
}

/** @deprecated use AppVersionService.shared.getProductionVersion */
export function getProductionVersion() {
  return AppVersionService.shared.getProductionVersion();
}

/** @deprecated use AppVersionService.shared.getVersion */
export function getVersion() {
  return AppVersionService.shared.getVersion();
}

/** @deprecated use AppVersionService.shared.parseDocsVersion */
export function parseDocsVersion(version: string) {
  return AppVersionService.shared.parseDocsVersion(version);
}
