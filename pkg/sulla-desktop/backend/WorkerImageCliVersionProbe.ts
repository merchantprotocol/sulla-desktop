// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface WorkerImageCommandResult { stdout: string; stderr: string; exitCode: number }

export interface WorkerImageCliVersionProbeDependencies {
  /** True when this provider's CLI is baked into the worker image. */
  supports(provider: string): boolean;
  imageRef(): Promise<string>;
  /** Run `<cli> --version` in a throwaway worker-image container in the VM. */
  run(provider: string, image: string): Promise<WorkerImageCommandResult>;
  normalize(output: string): string | undefined;
}

export class WorkerImageCliVersionError extends Error {
  constructor(provider: string, detail: string) {
    super(`the ${ provider } CLI version check in the worker image failed: ${ detail }`);
    this.name = 'WorkerImageCliVersionError';
  }
}

/**
 * Reads the CLI version baked into the worker image, never the VM helper.
 * A verified version is remembered per image reference for the life of the
 * process (bundled refs are immutable `sha-` tags), so routing does not start
 * a container on every turn. Failures are never cached and carry their reason.
 */
export class WorkerImageCliVersionProbe {
  private readonly verified = new Map<string, string>();

  constructor(private readonly deps: WorkerImageCliVersionProbeDependencies) {}

  async read(provider: string): Promise<string | undefined> {
    if (!this.deps.supports(provider)) return undefined;
    const image = await this.deps.imageRef();
    const key = `${ provider } ${ image }`;
    const cached = this.verified.get(key);
    if (cached) return cached;
    const result = await this.deps.run(provider, image);
    const output = (result.stdout || result.stderr).trim();
    if (result.exitCode !== 0) {
      throw new WorkerImageCliVersionError(provider, `exit ${ result.exitCode }${ output ? `: ${ output.split('\n').slice(-2).join(' ').slice(0, 300) }` : '' }`);
    }
    const version = this.deps.normalize(output);
    if (!version) throw new WorkerImageCliVersionError(provider, 'no version in its output');
    this.verified.set(key, version);
    return version;
  }
}
