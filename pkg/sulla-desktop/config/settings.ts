// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Merchant Protocol LLC, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

// This file contains exportable types and constants used for managing preferences
// All the actual data and functions are in settingsImpl.ts

import os from 'os';

import { heartbeatPrompt } from '../agent/prompts/heartbeat';

import { PathManagementStrategy } from '@pkg/integrations/pathManager';
import { RecursivePartial } from '@pkg/utils/typeUtils';

// Import heartbeat prompt from TypeScript file

export const CURRENT_SETTINGS_VERSION = 20 as const;

export enum VMType {
  QEMU = 'qemu',
  VZ = 'vz',
}
export enum ContainerEngine {
  NONE = '',
  CONTAINERD = 'containerd',
  MOBY = 'moby',
}

export const ContainerEngineNames: Record<ContainerEngine, string> = {
  [ContainerEngine.NONE]:       '',
  [ContainerEngine.CONTAINERD]: 'containerd',
  [ContainerEngine.MOBY]:       'dockerd',
};

export enum MountType {
  NINEP = '9p',
  REVERSE_SSHFS = 'reverse-sshfs',
  VIRTIOFS = 'virtiofs',
}

export enum ProtocolVersion {
  NINEP2000 = '9p2000',
  NINEP2000_U = '9p2000.u',
  NINEP2000_L = '9p2000.L',
}

export enum SecurityModel {
  PASSTHROUGH = 'passthrough',
  MAPPED_XATTR = 'mapped-xattr',
  MAPPED_FILE = 'mapped-file',
  NONE = 'none',
}

export enum CacheMode {
  NONE = 'none',
  LOOSE = 'loose',
  FSCACHE = 'fscache',
  MMAP = 'mmap',
}

export class SettingsError extends Error {
  toString() {
    // This is needed on linux. Without it, we get a randomish replacement
    // for 'SettingsError' (like 'ys Error')
    return `SettingsError: ${ this.message }`;
  }
}

export const defaultSettings = {
  version:     CURRENT_SETTINGS_VERSION,
  application: {
    // Whether Sulla Desktop may ask for administrator access when it needs it.
    // Users can turn it off in settings if they don't want sudo prompts.
    adminAccess: true,
    // Gates the agent's access to the host machine's shell (the
    // AppleScript→Terminal bridge and any host-exec path). Default OFF —
    // running arbitrary host commands is powerful, so it's opt-in. When
    // false, applescript_execute refuses Terminal and host-exec is blocked.
    hostAccess:  false,
    debug:       false,
    extensions:  {
      allowed: {
        enabled: false,
        list:    [] as string[],
      },
      /** Installed extensions, mapping to the installed version (tag). */
      installed: { } as Record<string, string>,
    },
    pathManagementStrategy: PathManagementStrategy.RcFiles,
    telemetry:              { enabled: true },
    /** Whether we should check for and download updates. */
    updater:                { enabled: true, autoInstall: false },
    autoStart:              false,
    startInBackground:      false,
    hideNotificationIcon:   false,
    window:                 { quitOnClose: false },
    /**
     * Training logs: a write-only copy of every agent conversation
     * (conv_<id>.jsonl). Off by default; installs with no saved choice
     * inherit this default. An empty directory means the default
     * ~/sulla/logs. Conversation history always lives in Postgres.
     */
    trainingLogs:           { enabled: false, directory: '' },
  },
  containerEngine: {
    allowedImages: {
      enabled:  false,
      patterns: [] as string[],
    },
    mobyStorageDriver: 'auto' as 'classic' | 'snapshotter' | 'auto',
    name:              ContainerEngine.MOBY,
  },
  virtualMachine: {
    memoryInGB: 2,
    numberCPUs: 2,
    /**
     * Prefer Apple's Virtualization.framework (`vz`) whenever the host
     * supports it — no external QEMU binary required, faster startup, and
     * Intel hosts running macOS 13+ can run x86_64 guests natively via
     * HVF. macOS 13 Ventura is Darwin 22, so the threshold is `>= 22`.
     * Older macOS falls back to QEMU (which requires the user to have
     * qemu-system-* installed via brew/macports on Intel).
     */
    type:       process.platform === 'darwin' && parseInt(os.release(), 10) >= 22 ? VMType.VZ : VMType.QEMU,
    /** can only be used when type is VMType.VZ, and only on aarch64 */
    useRosetta: process.platform === 'darwin' && process.arch === 'arm64' && parseInt(os.release(), 10) >= 22,
    mount:      {
      // Mount type defaults to virtiofs when using VZ.
      type: process.platform === 'darwin' && parseInt(os.release(), 10) >= 22 ? MountType.VIRTIOFS : MountType.REVERSE_SSHFS,
    },
  },
  images: {
    showAll:   true,
    namespace: 'default',
  },
  containers: {
    showAll:   true,
    namespace: 'default',
  },
  /**
   * Experimental settings
   */
  experimental: {
    containerEngine:           { webAssembly: { enabled: false } },
    /** Override for agent/prompts/soul.md (empty string uses default soul.md). */
    soulPrompt:                '',
    /** Bot name (default: Sulla) */
    botName:                   'Sulla',
    /** Human name (optional) */
    primaryUserName:           '',
    /** Model mode: remote (API) */
    modelMode:                 'remote' as 'local' | 'remote',
    /** Remote API provider (grok, openai, anthropic, google) */
    remoteProvider:            'grok',
    /** Remote model ID */
    remoteModel:               'grok-4-1-fast-reasoning',
    /** Remote API key */
    remoteApiKey:              '',
    /** Number of retries for remote provider requests */
    remoteRetryCount:          3,
    remoteTimeoutSeconds:      60,
    /** Heartbeat settings */
    heartbeatEnabled:          false,
    heartbeatDelayMinutes:     15,
    heartbeatPrompt,
    /** Durable external waits run in shadow mode until comment suppression is enabled. */
    externalWaitMonitorEnabled:          true,
    externalWaitCommentSuppressionEnabled: false,
    externalWaitMonitorConcurrency:      4,
    /** Heartbeat provider: 'default' uses primary provider, or a specific provider id like 'grok', 'anthropic', 'ollama' */
    heartbeatProvider:         'default',
    /** Sulla username for authentication */
    sullaUsername:             '',
    /** Sulla password for authentication */
    sullaPassword:             '',
    /** Sulla email for authentication */
    sullaEmail:                '',
    /** Generated service password for PostgreSQL */
    sullaServicePassword:      '',
    /** Shared install secret. Historical name; marketplace recipes template it as {{sullaN8nEncryptionKey}}. */
    sullaN8nEncryptionKey:     '',
    /** Keep the next-generation vault sidecar opt-in until migration is verified. */
    sullaVaultV2Enabled:       true,
    /** Bearer token for chat completions API authentication */
    sullaApiToken:             '',
    /** Service account user ID created during seeding */
    sullaServiceAccountUserId: '',
    /** Subscribe to updates and newsletters */
    sullaSubscribeToUpdates:   true,
    virtualMachine:            {
      diskSize: '100GiB',
      mount:    {
        '9p': {
          securityModel:   SecurityModel.NONE,
          protocolVersion: ProtocolVersion.NINEP2000_L,
          msizeInKib:      128,
          cacheMode:       CacheMode.MMAP,
        },
      },
      proxy: {
        enabled:  false,
        address:  '',
        password: '',
        port:     3128,
        username: '',
        noproxy:  ['0.0.0.0/8', '10.0.0.0/8', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16',
          '224.0.0.0/4', '240.0.0.0/4'],
      },
      /** Unused by the Sulla runtime; kept so existing settings files still validate. */
      sshPortForwarder: true,
    },
  },
};

export type Settings = typeof defaultSettings;

// A settings-like type with a subset of all the fields of defaultSettings,
// but all leaves are set to `true`.
export type LockedSettingsType = Record<string, any>;

export interface DeploymentProfileType {
  defaults: RecursivePartial<Settings>;
  locked:   RecursivePartial<Settings>;
}

