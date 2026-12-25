// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import { CONTAINER_PROVIDER_FILES_PATH } from './ContainerProviderFileTransport';
import { ensureGuestRuntimeDirectory, GUEST_PROVIDER_FILES_ROOT, GUEST_RUNTIME_ROOT } from './GuestRuntimeTransport';
import { CONTAINER_GIT_CACHE_ROOT, VM_GIT_CACHE_ROOT } from './gitCache/GitCachePaths';
import { ANTIGRAVITY_CONTAINER_BIN_DIR, ANTIGRAVITY_CONTAINER_GEMINI_DIR } from '../languagemodels/antigravityCliConfig';

import { SULLA_FILES_GUEST_CONTAINER_BIND, SULLA_FILES_GUEST_PARENT_PATH } from '@pkg/backend/guestMountInfo';
import { AGENT_CA_MOUNT, THREAT_PROXY_PUBLIC_DIR } from '@pkg/backend/threatProxyEgress';
import type { ContainerSpec } from '@pkg/runtime/containerRuntime';
import { providerCliPrefix } from '@pkg/shared/providerCliSelection';

export type AgentContainerProfile = 'standard' | 'subconscious-writer';

export interface AgentContainerResourceLimits {
  memory?: string;
  cpus?:   string;
}

export interface AgentContainerWorkspacePolicyOptions {
  profile?: AgentContainerProfile;
}

export interface AgentContainerMountDescriptor {
  sourceClass: 'files-anchor' | 'agent-secret' | 'provider-input' | 'memory-seed' | 'git-cache' |
    'threat-proxy-ca' | 'provider-cli' | 'antigravity-cli' | 'custom-bind' | 'docker-runtime-metadata' | 'container-tmpfs';
  target:    string;
  mode:      string;
  access:    'read-only' | 'read-write' | 'container-local';
  lifecycle: string;
}

/** A worker container cannot start or resume until every effective mount is classified. */
export class AgentContainerMountCompatibilityError extends Error {
  constructor(target: string, reason: string) {
    super(`Agent container mount policy refused ${ target || 'an unknown target' } (${ reason }).`);
    this.name = 'AgentContainerMountCompatibilityError';
  }
}

interface ParsedBind {
  source: string;
  target: string;
  mode:   string;
}

interface InspectedMount {
  Type?:        string;
  Source?:      string;
  Destination?: string;
  Mode?:        string;
  RW?:          boolean;
  Propagation?: string;
}

/** Owns the storage boundary shared by both worker-container launch paths. */
export class AgentContainerWorkspacePolicy {
  static readonly WORKSPACE_ROOT = '/workspace';
  static readonly GIT_CACHE_HOST_PATH = VM_GIT_CACHE_ROOT;
  static readonly GIT_CACHE_CONTAINER_PATH = CONTAINER_GIT_CACHE_ROOT;
  private static readonly PROVIDER_HOME_TMPFS_TARGETS = [
    '/home/sulla/.claude', '/home/sulla/.codex', ANTIGRAVITY_CONTAINER_GEMINI_DIR,
  ] as const;

  private static readonly SUBCONSCIOUS_WRITER_ALLOWED_BIND_CLASSES: ReadonlySet<AgentContainerMountDescriptor['sourceClass']> = new Set([
    'agent-secret',
    'provider-input',
    'provider-cli',
    'antigravity-cli',
    'threat-proxy-ca',
  ]);

  constructor(private readonly ensureRuntimeDirectory: typeof ensureGuestRuntimeDirectory = ensureGuestRuntimeDirectory) {}

  runtimeEnvironment(): Record<string, string> {
    return {
      HOME:                  '/home/sulla',
      TMPDIR:                '/tmp',
      TMP:                   '/tmp',
      TEMP:                  '/tmp',
      XDG_CACHE_HOME:        '/tmp/.cache',
      XDG_CONFIG_HOME:       '/tmp/.config',
      npm_config_cache:      '/tmp/.npm',
      NPM_CONFIG_CACHE:      '/tmp/.npm',
      PIP_CACHE_DIR:         '/tmp/.cache/pip',
      UV_CACHE_DIR:          '/tmp/.cache/uv',
      POETRY_CACHE_DIR:      '/tmp/.cache/pypoetry',
      // The worker-image wrapper clears this private Yarn Classic cache after
      // each command. Do not point untrusted workers at a shared writable cache.
      YARN_CACHE_FOLDER:     '/tmp/.cache/yarn',
      COREPACK_HOME:         '/tmp/.cache/corepack',
      PNPM_HOME:             '/tmp/.local/share/pnpm',
      npm_config_store_dir:  '/tmp/.cache/pnpm/store',
      pnpm_config_store_dir: '/tmp/.cache/pnpm/store',
      CARGO_HOME:            '/tmp/.cargo',
      GOCACHE:               '/tmp/.cache/go-build',
      GOMODCACHE:            '/tmp/.cache/go-mod',
      DENO_DIR:              '/tmp/.cache/deno',
      GRADLE_USER_HOME:      '/tmp/.gradle',
      GEM_HOME:              '/tmp/.gem',
      BUNDLE_PATH:           '/tmp/.bundle',
      COMPOSER_CACHE_DIR:    '/tmp/.cache/composer',
      CLAUDE_CONFIG_DIR:     '/home/sulla/.claude',
      CLAUDE_CODE_TMPDIR:    '/tmp',
      CODEX_HOME:            '/home/sulla/.codex',
    };
  }

  gitCacheBind(): string {
    return `${ AgentContainerWorkspacePolicy.GIT_CACHE_HOST_PATH }:${ AgentContainerWorkspacePolicy.GIT_CACHE_CONTAINER_PATH }:ro`;
  }

  /** A bind mount's host source must exist before Docker creates the worker. */
  async createAfterGitCacheReady<T>(create: () => Promise<T>): Promise<T> {
    await this.ensureRuntimeDirectory(GUEST_RUNTIME_ROOT, 'git-cache');
    return await create();
  }

  /**
   * Classify explicit mounts without exposing source paths (which can contain
   * per-agent identifiers). This is also the launcher's audit matrix.
   */
  describeEffectiveBinds(binds: readonly string[]): AgentContainerMountDescriptor[] {
    const targets = new Set<string>();
    return binds.map(bind => {
      const parsed = this.parseBind(bind);
      const descriptor = this.describeBind(parsed);
      if (targets.has(parsed.target)) throw new AgentContainerMountCompatibilityError(parsed.target, 'duplicate explicit target');
      targets.add(parsed.target);
      return descriptor;
    });
  }

  /** Validate effective mounts before starting either a fresh or retained worker. */
  assertContainerMounts(details: unknown, options?: AgentContainerWorkspacePolicyOptions): void {
    const profile: AgentContainerProfile = options?.profile ?? 'standard';
    const inventory = details as {
      Id?:             unknown;
      HostsPath?:      unknown;
      HostnamePath?:   unknown;
      ResolvConfPath?: unknown;
      HostConfig?:     { Binds?: unknown; Tmpfs?: unknown };
      Mounts?:         unknown;
    } | null;
    if (!Array.isArray(inventory?.HostConfig?.Binds) || !inventory.HostConfig.Tmpfs ||
      typeof inventory.HostConfig.Tmpfs !== 'object' || Array.isArray(inventory.HostConfig.Tmpfs) || !Array.isArray(inventory.Mounts)) {
      throw new AgentContainerMountCompatibilityError('', 'effective mount inventory is unavailable');
    }

    const configuredBinds = inventory.HostConfig.Binds as string[];
    const containerId = inventory.Id;
    const configured = this.describeEffectiveBinds(configuredBinds).map((descriptor, index) => ({
      ...descriptor,
      source: this.parseBind(configuredBinds[index]).source,
    }));
    const seen = new Set<string>();
    const effectiveTargets = new Set<string>();
    const configuredTmpfs = inventory.HostConfig.Tmpfs as Record<string, unknown>;
    const tmpfsTargets = new Set<string>();
    const effective: { source: string; target: string; descriptor: AgentContainerMountDescriptor }[] = [];

    for (const [target, options] of Object.entries(configuredTmpfs)) {
      if (!this.isContainerLocalTmpfsTarget(target) || typeof options !== 'string' || !options.split(',').includes('rw')) {
        throw new AgentContainerMountCompatibilityError(target, 'unapproved configured tmpfs target or mode');
      }
      tmpfsTargets.add(target);
      effective.push({
        source:     'tmpfs',
        target,
        descriptor: {
          sourceClass: 'container-tmpfs', target, mode: options, access: 'container-local', lifecycle: 'container lifetime only',
        },
      });
    }

    for (const mount of inventory.Mounts as InspectedMount[]) {
      const target = mount?.Destination ?? '';
      if (!target || effectiveTargets.has(target)) {
        throw new AgentContainerMountCompatibilityError(target, 'missing or duplicate effective mount target');
      }
      effectiveTargets.add(target);
      if (mount?.Type === 'tmpfs') {
        if (!this.isContainerLocalTmpfsTarget(target) || mount.RW !== true) {
          throw new AgentContainerMountCompatibilityError(target, 'unexpected container-local tmpfs target');
        }
        if (!tmpfsTargets.has(target)) {
          tmpfsTargets.add(target);
          effective.push({
            source:     'tmpfs',
            target,
            descriptor: {
              sourceClass: 'container-tmpfs', target, mode: mount.Mode || 'rw', access: 'container-local', lifecycle: 'container lifetime only',
            },
          });
        }
        continue;
      }
      if (tmpfsTargets.has(target)) throw new AgentContainerMountCompatibilityError(target, 'configured tmpfs is not the effective mount');
      if (mount?.Type !== 'bind' || !mount.Source || !target) {
        throw new AgentContainerMountCompatibilityError(target, 'unsupported effective mount type');
      }
      if (this.isDockerRuntimeMetadataTarget(target)) {
        const source = this.dockerRuntimeMetadataSource(inventory, target, containerId);
        const mode = this.dockerRuntimeMetadataMode(mount, target, source);
        effective.push({
          source,
          target,
          descriptor: {
            sourceClass: 'docker-runtime-metadata',
            target,
            mode,
            access:      mount.RW === true ? 'read-write' : 'read-only',
            lifecycle:   'Docker-generated per-container metadata',
          },
        });
        continue;
      }

      const mode = this.inspectedBindMode(mount);
      const descriptor = this.describeBind({ source: mount.Source, target, mode });
      if (descriptor.access === 'read-write' ? mount.RW !== true : mount.RW !== false) {
        throw new AgentContainerMountCompatibilityError(target, 'effective access mode does not match the mount policy');
      }
      if (descriptor.sourceClass === 'files-anchor' && mount.Propagation !== 'rslave') {
        throw new AgentContainerMountCompatibilityError(target, 'Files propagation is not constrained to rslave');
      }
      const key = `${ mount.Source }\0${ target }`;
      if (seen.has(key)) throw new AgentContainerMountCompatibilityError(target, 'duplicate effective bind');
      seen.add(key);
      effective.push({ source: mount.Source, target, descriptor });
    }

    this.assertProviderHomeTmpfsTargets(tmpfsTargets);

    const configuredExplicit = configured.filter(mount => mount.sourceClass !== 'docker-runtime-metadata');
    const effectiveExplicit = effective.filter(mount => mount.descriptor.sourceClass !== 'docker-runtime-metadata' &&
      mount.descriptor.sourceClass !== 'container-tmpfs');
    if (profile === 'subconscious-writer') {
      this.assertSubconsciousWriterDescriptors(configuredExplicit);
      this.assertSubconsciousWriterDescriptors(effectiveExplicit.map(mount => mount.descriptor));
    }
    if (configuredExplicit.length !== effectiveExplicit.length || configuredExplicit.some(expected =>
      !effectiveExplicit.some(actual => actual.source === expected.source && actual.target === expected.target &&
        actual.descriptor.sourceClass === expected.sourceClass && actual.descriptor.mode === expected.mode &&
        actual.descriptor.access === expected.access))) {
      throw new AgentContainerMountCompatibilityError('', 'configured and effective mounts differ');
    }
  }

  /** Applies the worker-only storage policy without changing service containers. */
  apply(spec: ContainerSpec, options?: AgentContainerWorkspacePolicyOptions): ContainerSpec {
    const profile: AgentContainerProfile = options?.profile ?? 'standard';
    const binds = [...(spec.binds ?? [])];
    if (profile === 'standard') {
      const gitCacheBind = this.gitCacheBind();
      if (!binds.includes(gitCacheBind)) binds.push(gitCacheBind);
    }
    const descriptors = this.describeEffectiveBinds(binds);
    if (profile === 'subconscious-writer') {
      this.assertSubconsciousWriterDescriptors(descriptors);
    }
    this.assertProviderHomeTmpfsOptions(spec.tmpfs ?? {});

    return {
      ...spec,
      autoRemove: false,
      workingDir: spec.workingDir ?? AgentContainerWorkspacePolicy.WORKSPACE_ROOT,
      env:        { ...spec.env, ...this.runtimeEnvironment() },
      binds,
    };
  }

  private assertSubconsciousWriterDescriptors(descriptors: readonly AgentContainerMountDescriptor[]): void {
    for (const descriptor of descriptors) {
      if (!AgentContainerWorkspacePolicy.SUBCONSCIOUS_WRITER_ALLOWED_BIND_CLASSES.has(descriptor.sourceClass)) {
        throw new AgentContainerMountCompatibilityError(
          descriptor.target,
          `subconscious-writer profile forbids ${ descriptor.sourceClass } bind mounts`,
        );
      }
      if (descriptor.access !== 'read-only') {
        throw new AgentContainerMountCompatibilityError(
          descriptor.target,
          'subconscious-writer profile requires all explicit bind mounts to be read-only',
        );
      }
    }
  }

  private parseBind(bind: string): ParsedBind {
    const parts = bind.split(':');
    if (parts.length < 2 || parts.length > 3) {
      throw new AgentContainerMountCompatibilityError(parts[1] ?? '', 'malformed explicit bind');
    }
    const [source = '', target = '', mode = 'rw'] = parts;
    if (!source || !target || !mode || !path.posix.isAbsolute(source) || !path.posix.isAbsolute(target)) {
      throw new AgentContainerMountCompatibilityError(target, 'malformed explicit bind');
    }
    return { source, target, mode };
  }

  private describeBind(bind: ParsedBind): AgentContainerMountDescriptor {
    const { source, target, mode } = bind;
    const descriptor = (sourceClass: AgentContainerMountDescriptor['sourceClass'], access: AgentContainerMountDescriptor['access'], lifecycle: string) =>
      ({ sourceClass, target, mode, access, lifecycle });

    if (source === SULLA_FILES_GUEST_PARENT_PATH && target === SULLA_FILES_GUEST_PARENT_PATH &&
      mode === SULLA_FILES_GUEST_CONTAINER_BIND.split(':')[2]) {
      return descriptor('files-anchor', 'read-write', 'Files propagation anchor; agent-lifecycle binding');
    }
    if (mode === 'ro') {
      if (target === '/run/secrets/sulla-agent' && /^\/dev\/shm\/sulla-agent-secrets\/[A-Za-z0-9_.-]+$/.test(source)) {
        return descriptor('agent-secret', 'read-only', 'per-agent tmpfs secret lease; revoked at lifecycle end');
      }
      if (target === CONTAINER_PROVIDER_FILES_PATH &&
        new RegExp(`^${ GUEST_PROVIDER_FILES_ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }/container-[A-Za-z0-9]{8,}$`).test(source)) {
        return descriptor('provider-input', 'read-only', 'per-container provider files; disposed at lifecycle end');
      }
      if (target === '/opt/sulla-memory-seed' &&
        new RegExp(`^${ GUEST_RUNTIME_ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }/memory-seed/memory-seed-[a-f0-9]{64}$`).test(source)) {
        return descriptor('memory-seed', 'read-only', 'content-addressed app fixture; shared until storage retention');
      }
      if (source === VM_GIT_CACHE_ROOT && target === CONTAINER_GIT_CACHE_ROOT) {
        return descriptor('git-cache', 'read-only', 'shared app-managed Git cache');
      }
      if (source === THREAT_PROXY_PUBLIC_DIR && target === AGENT_CA_MOUNT) {
        return descriptor('threat-proxy-ca', 'read-only', 'public egress CA fixture; app-managed');
      }
      if (target === ANTIGRAVITY_CONTAINER_BIN_DIR && /^(?:\/root|\/home\/[A-Za-z0-9_.-]+)\/\.local\/share\/sulla\/antigravity\/bin$/.test(source)) {
        return descriptor('antigravity-cli', 'read-only', 'app-managed provider CLI binary');
      }
      const versionedAntigravity = target === ANTIGRAVITY_CONTAINER_BIN_DIR
        ? /^\/mnt\/data\/sulla\/provider-clis\/antigravity\/([^/]+)$/.exec(source)
        : null;
      if (versionedAntigravity) {
        try {
          if (providerCliPrefix('antigravity', versionedAntigravity[1]) === source) {
            return descriptor('provider-cli', 'read-only', 'pinned app-managed provider CLI version');
          }
        } catch { /* an unsupported version is not an app-managed fixture */ }
      }
      const provider = /^\/opt\/sulla-provider-clis\/(claude-code|codex)\/([^/]+)$/.exec(target);
      if (provider) {
        try {
          if (providerCliPrefix(provider[1], provider[2]) === source) {
            return descriptor('provider-cli', 'read-only', 'pinned app-managed provider CLI version');
          }
        } catch { /* an unsupported provider/version is not an app-managed fixture */ }
      }
    }
    const access = mode.split(',').includes('ro') ? 'read-only' : 'read-write';
    return descriptor('custom-bind', access, 'custom or caller-configured bind mount');
  }

  private inspectedBindMode(mount: InspectedMount): string {
    if (mount.Destination === SULLA_FILES_GUEST_PARENT_PATH && mount.Propagation === 'rslave' && mount.RW === true) {
      return !mount.Mode || mount.Mode === 'rw' || mount.Mode === 'rslave' || mount.Mode === 'rw,rslave' ? 'rslave' : mount.Mode;
    }
    if (mount.Mode) return mount.Mode;
    return mount.RW === false ? 'ro' : 'rw';
  }

  private isContainerLocalTmpfsTarget(target: string): boolean {
    return ['/tmp', '/dev/shm', '/home/sulla/.claude', '/home/sulla/.codex', ANTIGRAVITY_CONTAINER_GEMINI_DIR].includes(target);
  }

  private assertProviderHomeTmpfsOptions(tmpfs: Record<string, string>): void {
    for (const [target, options] of Object.entries(tmpfs)) {
      if (!this.isContainerLocalTmpfsTarget(target) || !options.split(',').includes('rw')) {
        throw new AgentContainerMountCompatibilityError(target, 'unapproved tmpfs target or mode');
      }
    }
    this.assertProviderHomeTmpfsTargets(new Set(Object.keys(tmpfs)));
  }

  private assertProviderHomeTmpfsTargets(targets: ReadonlySet<string>): void {
    for (const target of AgentContainerWorkspacePolicy.PROVIDER_HOME_TMPFS_TARGETS) {
      if (!targets.has(target)) throw new AgentContainerMountCompatibilityError(target, 'provider home is not container-local tmpfs');
    }
  }

  private isDockerRuntimeMetadataTarget(target: string): boolean {
    return target === '/etc/hosts' || target === '/etc/hostname' || target === '/etc/resolv.conf';
  }

  /** The path fields and effective mounts must come from the same Docker inspect object. */
  private dockerRuntimeMetadataSource(
    inventory: { Id?: unknown; HostsPath?: unknown; HostnamePath?: unknown; ResolvConfPath?: unknown },
    target: string,
    containerId: unknown,
  ): string {
    const field = target === '/etc/hosts' ? 'HostsPath' : target === '/etc/hostname' ? 'HostnamePath' : 'ResolvConfPath';
    const source = inventory[field];
    if (typeof containerId !== 'string' || !/^[a-f0-9]{64}$/i.test(containerId) ||
      typeof source !== 'string' || !path.posix.isAbsolute(source) || source.includes('\0')) {
      throw new AgentContainerMountCompatibilityError(target, 'Docker inspect did not provide a trusted per-container metadata source');
    }
    return source;
  }

  /** Docker may expose these generated binds as rw; trust RW only when Mode agrees. */
  private dockerRuntimeMetadataMode(mount: InspectedMount, target: string, expectedSource: string): string {
    if (mount.Type !== 'bind' || mount.Destination !== target || mount.Source !== expectedSource || typeof mount.RW !== 'boolean' ||
      typeof mount.Mode !== 'string') {
      throw new AgentContainerMountCompatibilityError(target, 'Docker metadata mount does not match inspect source, target, or access evidence');
    }
    const mode = mount.Mode;
    const accessMode = mount.RW ? 'rw' : 'ro';
    if (mode !== '' && mode !== accessMode) {
      throw new AgentContainerMountCompatibilityError(target, 'Docker metadata mount mode disagrees with inspect access evidence');
    }
    return mode || accessMode;
  }
}
