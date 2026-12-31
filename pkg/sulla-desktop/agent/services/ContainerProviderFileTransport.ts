// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import * as path from 'node:path';

import {
  chmodGuestPath,
  createGuestRuntimeDirectory,
  ensureGuestRuntimeDirectory,
  GUEST_PROVIDER_FILES_ROOT,
  removeGuestPathAtomic,
  writeGuestFileAtomic,
} from './GuestRuntimeTransport';
import type { GuestRuntimeIdentity } from './GuestRuntimeTransport';
import { ContainerLifecycleLostError } from '../languagemodels/cliFaultRecovery';

import type {
  ProviderFileRef,
  ProviderFileRequest,
  ProviderFileTransport,
} from '../languagemodels/ProviderExecutionTransport';

export const CONTAINER_PROVIDER_FILES_PATH = '/run/sulla-provider-files';

export function assertWorkspacePath(root: string, candidate: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolved);

  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
    throw new Error(`Container provider path escaped its bounded root: ${ candidate }`);
  }
  return resolved;
}

/**
 * Stores provider inputs in the Sulla guest, outside the container-writable
 * workspace. The source directory is mounted read-only inside the container,
 * so a container cannot redirect a Desktop write by replacing a parent path
 * with a symlink. No host-home path is used as a Docker bind source.
 */
export class ContainerProviderFileTransport implements ProviderFileTransport {
  readonly bindMount:   string;
  /** Where the provider sees `storageRoot` inside the container. */
  readonly containerPath: string;
  private readonly storageRoot: string;
  /** Content-addressed files live for the container lifecycle. This makes an
   * unchanged system prompt a zero-I/O cache hit on subsequent turns. */
  private readonly contentFiles = new Map<string, Promise<{ storageTarget: string; providerTarget: string }>>();
  private disposed = false;

  private constructor(
    storageRoot: string,
    containerPath: string = CONTAINER_PROVIDER_FILES_PATH,
    private readonly owner?: GuestRuntimeIdentity,
  ) {
    this.storageRoot = storageRoot;
    this.containerPath = containerPath;
    this.bindMount = `${ this.storageRoot }:${ this.containerPath }:ro`;
  }

  /**
   * Default (per-agent container): a `container-*` dir under the guest root,
   * bind-mounted on its own at `/run/sulla-provider-files`.
   *
   * Shared workspace session: pass the workspace's provider-files parent
   * (already bind-mounted read-only into the workspace container at
   * `containerParent`) and a session prefix. The provider then sees this
   * session's files at `<containerParent>/<dir>`; `bindMount` is unused.
   */
  static async create(
    storageParent = GUEST_PROVIDER_FILES_ROOT,
    options: { containerParent?: string; prefix?: string; owner?: GuestRuntimeIdentity } = {},
  ): Promise<ContainerProviderFileTransport> {
    const storageRoot = await createGuestRuntimeDirectory(storageParent, options.prefix ?? 'container-', {
      // Shared workspace containers run provider processes as per-session uids;
      // preserve a traversable parent while the trusted guest uid creates files.
      ...(options.containerParent ? { parentMode: 0o711 } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
    });
    // A single-agent provider uses the container's separate uid, so allow
    // traversal without directory listing. Shared-session directories stay
    // owner-only for the provider's session uid; both binds are read-only.
    if (!options.owner) await chmodGuestPath(storageRoot, 0o711);
    if (!options.containerParent) return new ContainerProviderFileTransport(storageRoot, undefined, options.owner);
    const containerPath = path.posix.join(options.containerParent, path.posix.basename(storageRoot));
    assertWorkspacePath(options.containerParent, containerPath);
    return new ContainerProviderFileTransport(storageRoot, containerPath, options.owner);
  }

  /** Reopens the exact bind source of a retained container after the guest was restarted. */
  static async reopen(storageRoot: string): Promise<ContainerProviderFileTransport> {
    if (path.posix.dirname(storageRoot) !== GUEST_PROVIDER_FILES_ROOT) {
      throw new Error('Retained provider-file storage is outside its guest root');
    }
    const restored = await ensureGuestRuntimeDirectory(GUEST_PROVIDER_FILES_ROOT, path.posix.basename(storageRoot));
    if (restored !== storageRoot) throw new Error('Retained provider-file storage path changed during resume');
    await chmodGuestPath(restored, 0o711);
    return new ContainerProviderFileTransport(restored);
  }

  async write(request: ProviderFileRequest): Promise<ProviderFileRef> {
    // The storage root is gone once the lifecycle ends. A late writer (a
    // background observer that outlived the job) gets the lifecycle loss, not
    // a shell "nonexistent directory" that reads as a model failure.
    if (this.disposed) {
      throw new ContainerLifecycleLostError(new Error('Container provider files were released when the agent container lifecycle ended'));
    }
    // Shared session files are owner-readable only; sibling UIDs share a GID
    // and must not inherit read access to another session's bearer material.
    const mode = this.owner ? 0o400 : ((request.mode ?? 0o600) & 0o700) | 0o044;
    // Only the system prompt repeats turn after turn; attachments and MCP
    // configs are one-off and keep their delete-on-dispose lifetime.
    if (request.purpose !== 'system-prompt') return this.writeOnce(request, mode);

    const digest = crypto.createHash('sha256').update(request.data).digest('hex');
    const cacheKey = `${ mode.toString(8) }:${ digest }`;
    let cached = this.contentFiles.get(cacheKey);
    if (!cached) {
      cached = (async() => {
        const { storageTarget, providerTarget } = this.targetsFor(`${ digest }-system-prompt.md`);
        await writeGuestFileAtomic(storageTarget, request.data, mode, this.owner);
        return { storageTarget, providerTarget };
      })();
      this.contentFiles.set(cacheKey, cached);
      cached.catch(() => this.contentFiles.delete(cacheKey));
    }
    const file = await cached;
    // Cached prompts are immutable and owned by this transport; dispose() of
    // the transport wipes the bounded storage root when the lifecycle ends.
    return { path: file.providerTarget, dispose() {} };
  }

  private targetsFor(name: string): { storageTarget: string; providerTarget: string } {
    return {
      storageTarget:  assertWorkspacePath(this.storageRoot, path.join(this.storageRoot, name)),
      providerTarget: assertWorkspacePath(this.containerPath, path.posix.join(this.containerPath, name)),
    };
  }

  private async writeOnce(request: ProviderFileRequest, mode: number): Promise<ProviderFileRef> {
    const safeName = request.suggestedName.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 120) || 'provider-file';
    const { storageTarget, providerTarget } = this.targetsFor(`${ crypto.randomUUID() }-${ safeName }`);
    await writeGuestFileAtomic(storageTarget, request.data, mode, this.owner);
    const asRoot = Boolean(this.owner);
    let disposed = false;

    return {
      path: providerTarget,
      dispose() {
        if (disposed) return;
        disposed = true;
        removeGuestPathAtomic(storageTarget, { asRoot }).catch(() => { /* already removed */ });
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.contentFiles.clear();
    await removeGuestPathAtomic(this.storageRoot, { asRoot: Boolean(this.owner) });
  }
}
