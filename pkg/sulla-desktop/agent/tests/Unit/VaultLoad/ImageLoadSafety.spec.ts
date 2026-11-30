// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ImageLoadCommandParser, VaultImageManifest } from '../../../../../../services/sulla-vault/scripts/load/ImageLoadCommand.js';
import { ImageBackedTestVaultInstance } from '../../../../../../services/sulla-vault/scripts/load/ImageBackedTestVaultInstance.js';
import { MetricsSampler } from '../../../../../../services/sulla-vault/scripts/load/MetricsSampler.js';
import { CertificateFactory } from '../../../../../../services/sulla-vault/scripts/load/TestAssets.js';
import { TestOnlyEgressBoundary } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressBoundary.mjs';
import { TestOnlyUpstreamPolicy } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyUpstreamPolicy.mjs';
import { VaultImagePreflight, REQUIRED_VAULT_MEMORY_BYTES, REQUIRED_VAULT_NODE_OPTIONS } from '../../../../../../services/sulla-vault/scripts/load/VaultImagePreflight.mjs';
import { VaultTelemetryCollector } from '../../../../../../services/sulla-vault/scripts/load/VaultTelemetryCollector.mjs';

const COMMIT = '532aea0f4db5541e0581c739ea1719072f7e065d';
const DIGEST = `sha256:${ 'a'.repeat(64) }`;
const IMAGE_REF = `ghcr.io/merchantprotocol/sulla-vault@${ DIGEST }`;
const JOB_ID = 'agent-job-1796060140414-50';

class SyntheticLocalVaultError extends Error {
  constructor(code: string, status: number, message: string) {
    super(message);
    Object.assign(this, { code, status });
  }
}

class SocketStub {
  readonly connections: unknown[][] = [];

  connect(...args: unknown[]): this {
    this.connections.push(args);
    return this;
  }
}

class DatagramSocketStub {
  readonly calls: string[] = [];

  bind(): void { this.calls.push('bind'); }
  connect(): void { this.calls.push('connect'); }
  send(): void { this.calls.push('send'); }
}

function validMetadata(commit = COMMIT, digest = DIGEST) {
  return {
    schemaVersion: 1,
    source: { repository: 'merchantprotocol/sulla-desktop', commit },
    image: 'ghcr.io/merchantprotocol/sulla-vault',
    digest,
    platforms: ['linux/amd64', 'linux/arm64'],
  };
}

describe('vault exact-image T1 preflight', () => {
  it('risk: private-key custody; generated synthetic TLS keys stay owner-only', async() => {
    const scratch = await mkdtemp(join(tmpdir(), 'vault-image-certificate-'));
    try {
      const certificates = await new CertificateFactory().create(scratch);
      const vaultKey = await stat(certificates.vaultPrivateKeyPath);
      const upstreamKey = await stat(certificates.upstreamPrivateKeyPath);
      expect(vaultKey.mode & 0o777).toBe(0o600);
      expect(upstreamKey.mode & 0o777).toBe(0o600);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('binds the runnable image reference to the requested full CI commit and registry digest', async() => {
    const scratch = await mkdtemp(join(tmpdir(), 'vault-image-manifest-'));
    const path = join(scratch, 'sulla-vault-base-image.json');
    try {
      await writeFile(path, JSON.stringify(validMetadata()));
      const manifest = await VaultImageManifest.read(path, COMMIT, 'linux/amd64');
      expect(manifest.imageRef).toBe(IMAGE_REF);
      await writeFile(path, JSON.stringify(validMetadata('0000000000000000000000000000000000000000')));
      await expect(VaultImageManifest.read(path, COMMIT, 'linux/amd64')).rejects.toThrow(/CI image artifact/);
      await writeFile(path, JSON.stringify(validMetadata(COMMIT, 'latest')));
      await expect(VaultImageManifest.read(path, COMMIT, 'linux/amd64')).rejects.toThrow(/CI image artifact/);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('refuses before resource creation unless the request is exactly C13', () => {
    const parser = new ImageLoadCommandParser();
    const args = ['--metadata', '/tmp/image.json', '--expected-commit', COMMIT, '--job-id', JOB_ID,
      '--concurrency', '300', '--hold-seconds', '60', '--body-kb', '350', '--cancel', '100'];
    expect(parser.parse(args).loadOptions).toMatchObject({ concurrency: 300, holdSeconds: 60, bodyKb: 350, cancelCount: 100 });
    expect(() => parser.parse(args.map(value => value === '60' ? '30' : value))).toThrow(/requires 300 concurrent/);
  });

  it('risk: load bounds; accepts only the explicitly requested sequential ramp profiles', () => {
    const parser = new ImageLoadCommandParser();
    const profile = (concurrency: number, cancelCount: number, holdSeconds = concurrency === 300 ? 60 : 20) => [
      '--metadata', '/tmp/image.json', '--expected-commit', COMMIT, '--job-id', JOB_ID,
      '--ramp-level', '--concurrency', String(concurrency), '--hold-seconds', String(holdSeconds),
      '--body-kb', '350', '--cancel', String(cancelCount),
    ];
    expect(parser.parse(profile(25, 0)).loadOptions).toMatchObject({ concurrency: 25, holdSeconds: 20, bodyKb: 350, cancelCount: 0 });
    expect(parser.parse(profile(100, 0)).loadOptions).toMatchObject({ concurrency: 100, holdSeconds: 20, bodyKb: 350, cancelCount: 0 });
    expect(parser.parse(profile(300, 100)).loadOptions).toMatchObject({ concurrency: 300, holdSeconds: 60, bodyKb: 350, cancelCount: 100 });
    expect(() => parser.parse(profile(50, 0))).toThrow(/ramp/);
    expect(() => parser.parse(profile(25, 25))).toThrow(/ramp/);
    expect(() => parser.parse(profile(300, 0))).toThrow(/ramp/);
    expect(() => parser.parse([...profile(25, 0), '--ramp-level'])).toThrow(/only be specified once/);
    const shortHold = profile(25, 0);
    shortHold[shortHold.indexOf('--hold-seconds') + 1] = '19';
    expect(() => parser.parse(shortHold)).toThrow(/ramp/);
    const smallerBody = profile(25, 0);
    smallerBody[smallerBody.indexOf('--body-kb') + 1] = '349';
    expect(() => parser.parse(smallerBody)).toThrow(/ramp/);
    expect(() => parser.parse([...profile(25, 0), '--duration', '1'])).toThrow(/ramp/);
    expect(() => parser.parse(['--metadata', '/tmp/image.json', '--expected-commit', COMMIT, '--job-id', JOB_ID,
      '--concurrency', '25', '--hold-seconds', '60', '--body-kb', '350', '--cancel', '0'])).toThrow(/requires 300 concurrent/);
  });

  it('risk: network namespace isolation; probes procfs with readlink and rejects a mismatched namespace before PostgreSQL starts', async() => {
    let probeArguments: { options: string[]; image: string; command: string[] } | undefined;
    const runtime = {
      name: 'sulla',
      ensureImage: vi.fn(),
      options: (args: string[]) => args.join(' '),
      runOnce: vi.fn((options: string[], image: string, command: string[]) => {
        probeArguments = { options, image, command };
        if (options.includes('cat')) throw new Error('cat: read error: Invalid argument');
        return 'net:[0]';
      }),
      tool: vi.fn(() => ''),
    } as unknown as ConstructorParameters<typeof ImageBackedTestVaultInstance>[1]['runtime'];
    const database = { name: `${ JOB_ID }-postgres`, url: 'postgresql://smoke:synthetic@127.0.0.1:55432/vault_smoke', start: vi.fn() };
    const options = {
      upstreamOrigin: 'https://api.openai.com:43127',
      identities: { broker: 'b'.repeat(32), control: 'c'.repeat(32), approval: 'a'.repeat(32), files: 'f'.repeat(32), bootstrap: 't'.repeat(32) },
    } as ConstructorParameters<typeof ImageBackedTestVaultInstance>[0];
    const vault = Object.create(ImageBackedTestVaultInstance.prototype) as ImageBackedTestVaultInstance;
    Object.defineProperties(vault, {
      image: { value: { imageRef: IMAGE_REF, runtime, database } },
      options: { value: options },
      assertScratchAndCertificateFiles: { value: async() => undefined },
      assertNoContainerCollision: { value: async() => undefined },
      assertPortsAvailable: { value: async() => undefined },
      testProcessIdentity: { value: () => ({ uid: 1000, gid: 1000 }) },
    });

    await expect(vault.start()).rejects.toThrow(/network namespace/);
    expect(probeArguments).toEqual({ options: ['--entrypoint', 'readlink'], image: IMAGE_REF, command: ['/proc/self/ns/net'] });
    expect(database.start).not.toHaveBeenCalled();
  });

  it('requires a matching baked SHA, supported Node flags, exact threadpool and enforced cgroup', () => {
    expect(VaultImagePreflight.validateArtifact({ imageRef: IMAGE_REF, expectedCommitSha: COMMIT, bakedCommitSha: COMMIT }).expectedCommitSha).toBe(COMMIT);
    expect(() => VaultImagePreflight.validateArtifact({ imageRef: IMAGE_REF, expectedCommitSha: COMMIT, bakedCommitSha: '0'.repeat(40) })).toThrow(/baked vault commit/);
    expect(VaultImagePreflight.validateRuntime({
      nodeVersion: 'v24.1.0', nodeOptions: REQUIRED_VAULT_NODE_OPTIONS, uvThreadpoolSize: '16', cgroupMemoryLimitBytes: REQUIRED_VAULT_MEMORY_BYTES,
    }).cgroupMemoryLimitBytes).toBe(805_306_368);
    expect(() => VaultImagePreflight.validateRuntime({
      nodeVersion: 'v24.1.0', nodeOptions: REQUIRED_VAULT_NODE_OPTIONS, uvThreadpoolSize: '16', cgroupMemoryLimitBytes: 0,
    })).toThrow(/768 MiB cgroup/);
  });

  it('fails closed unless the launcher container shares the expected task namespace', () => {
    expect(VaultImagePreflight.validateNamespace('net:[4026532001]', 'net:[4026532001]')).toBe('net:[4026532001]');
    expect(() => VaultImagePreflight.validateNamespace('net:[4026532001]', 'net:[4026532002]')).toThrow(/network namespace/);
  });

  it('allows only a generated exact-origin HTTPS upstream and the fixed synthetic PostgreSQL endpoint', () => {
    expect(VaultImagePreflight.validateSyntheticOrigin('https://api.openai.com:43127')).toBe('https://api.openai.com:43127');
    expect(VaultImagePreflight.validateSyntheticDatabaseUrl('postgresql://smoke:synthetic@127.0.0.1:55432/vault_smoke')).toBe(true);
    expect(() => VaultImagePreflight.validateSyntheticOrigin('https://api.openai.com')).toThrow(/synthetic HTTPS/);
    expect(() => VaultImagePreflight.validateSyntheticOrigin('https://evil.example:43127')).toThrow(/synthetic HTTPS/);
    expect(() => VaultImagePreflight.validateSyntheticDatabaseUrl('postgresql://smoke:synthetic@127.0.0.1:30135/vault_smoke')).toThrow(/fresh loopback-only/);
    expect(() => VaultImagePreflight.validateFreshPostgresTableCount(1)).toThrow(/was not empty/);
  });

  it('refuses off-origin upstream destinations before any resolver can make a network request', async() => {
    let resolverCalls = 0;
    const policy = new TestOnlyUpstreamPolicy('https://api.openai.com:43127', SyntheticLocalVaultError, async() => {
      resolverCalls++;
      return [{ address: '127.0.0.1', family: 4 }];
    });
    await expect(policy.validateTarget('https://evil.example/v1/chat')).rejects.toMatchObject({ code: 'destination_denied', status: 403 });
    expect(resolverCalls).toBe(0);
    await expect(policy.validateTarget('https://api.openai.com:43127/v1/chat')).resolves.toMatchObject({ pinnedAddress: '127.0.0.1', pinnedFamily: 4 });
    expect(resolverCalls).toBe(1);
  });

  it('risk: provider egress; permits only synthetic loopback TCP and disables UDP', () => {
    const boundary = new TestOnlyEgressBoundary(
      'https://api.openai.com:43127',
      'postgresql://smoke:synthetic@127.0.0.1:55432/vault_smoke',
      SocketStub.prototype,
      DatagramSocketStub.prototype,
    ).install();
    try {
      const postgres = new SocketStub();
      postgres.connect({ host: '127.0.0.1', port: 55_432 });
      expect(postgres.connections).toHaveLength(1);

      const upstream = new SocketStub();
      upstream.connect({ host: 'api.openai.com', port: 43_127, lookup: () => { throw new Error('external lookup must not run'); } });
      const upstreamOptions = upstream.connections[0][0] as {
        lookup: (hostname: string, options: { all: true }, callback: (error: Error | null, addresses: Array<{ address: string; family: number }>) => void) => void;
      };
      let resolved: Array<{ address: string; family: number }> = [];
      upstreamOptions.lookup('api.openai.com', { all: true }, (error, addresses) => {
        if (error) throw error;
        resolved = addresses;
      });
      expect(resolved).toEqual([{ address: '127.0.0.1', family: 4 }]);

      const external = new SocketStub();
      expect(() => external.connect({ host: '203.0.113.10', port: 443 })).toThrow(/T1 egress denied/);
      expect(() => external.connect({ host: '127.0.0.1', port: 8_787 })).toThrow(/T1 egress denied/);
      expect(() => external.connect({ host: '203.0.113.10', hostname: '127.0.0.1', port: 55_432 })).toThrow(/T1 egress denied/);
      expect(() => external.connect({ hostname: '127.0.0.1', port: 55_432 })).toThrow(/T1 egress denied/);
      expect(external.connections).toHaveLength(0);

      const datagram = new DatagramSocketStub();
      expect(() => datagram.bind()).toThrow(/UDP sockets are disabled/);
      expect(() => datagram.connect()).toThrow(/UDP sockets are disabled/);
      expect(() => datagram.send()).toThrow(/UDP sockets are disabled/);
      expect(datagram.calls).toHaveLength(0);
    } finally {
      boundary.close();
    }
  });

  it('risk: cancellation socket count; samples handles exposed by a container-backed vault without a host PID', async() => {
    let metricsReads = 0;
    const vault = {
      origin: 'https://127.0.0.1:40135',
      pid: undefined,
      start: async() => undefined,
      provisionSyntheticCredential: async() => ({ principalId: 'synthetic-principal' }),
      readMetrics: async() => {
        metricsReads++;
        return {
          memory: { rss: 1024, heapUsed: 512, heapTotal: 768 },
          processHandles: metricsReads <= 2 ? { fdCount: 8, socketCount: 4 } : { fdCount: 8, socketCount: 2 },
        };
      },
      readProcessHandles: async() => ({ fdCount: null, socketCount: null }),
      readRequestTimings: async() => ({}),
      readTelemetryRecords: async() => ({}),
      status: async() => ({ pid: null, exitCode: null, signal: null, heapOom: null }),
      stop: async() => undefined,
    };
    const sampler = new MetricsSampler(vault, 60_000);
    await sampler.start();
    const summary = await sampler.stop();
    expect(summary.vaultHandlesBefore).toEqual({ fdCount: 8, socketCount: 4 });
    expect(summary.vaultHandlesAfter).toEqual({ fdCount: 8, socketCount: 2 });
    expect(metricsReads).toBeGreaterThanOrEqual(3);
  });

  it('risk: cancellation socket count; reads container /proc counts and fails closed when the metric is unavailable', async() => {
    const vault = Object.create(ImageBackedTestVaultInstance.prototype) as ImageBackedTestVaultInstance;
    Object.defineProperty(vault, 'readMetrics', { configurable: true, value: async() => ({ processHandles: { fdCount: 21, socketCount: 6 } }) });
    await expect(vault.readProcessHandles()).resolves.toEqual({ fdCount: 21, socketCount: 6 });

    Object.defineProperty(vault, 'readMetrics', { configurable: true, value: async() => ({ processHandles: { fdCount: 21, socketCount: null } }) });
    await expect(vault.readProcessHandles()).resolves.toEqual({ fdCount: null, socketCount: null });
  });

  it('retains only the documented timing and vitals fields, never arbitrary log payloads', () => {
    const collector = new VaultTelemetryCollector();
    const timing = {
      callId: 'synthetic-call-1', acceptedMs: 1, callerIdentityMs: 2, credentialLookupMs: 3, credentialLookupPoolWaitMs: 4,
      credentialLookupQueryMs: 5, decryptMs: 6, policyMs: 7, dnsMs: 8, connectTlsMs: 9, upstreamHeadersMs: 10,
      firstByteMs: 11, lastByteMs: 12, totalMs: 13, bytesIn: 14, bytesOut: 15, status: 200, endReason: 'ok',
      syntheticSecret: 'NEVER-RETAIN-THIS',
    };
    collector.record(`[VaultCallTiming] ${ JSON.stringify(timing) }`);
    collector.record('[VaultVitals] {"eventLoopLagP50Ms":1,"eventLoopLagP99Ms":2,"eventLoopLagMaxMs":3,"inFlightCalls":0,"inFlightStreams":0,"pgPoolTotal":10,"pgPoolIdle":10,"pgPoolWaiting":0,"cpuUserMs":1,"cpuSystemMs":1,"rssBytes":1024,"heapUsedBytes":512,"openSockets":1,"activeHandles":2,"token":"NEVER-RETAIN-THIS"}');
    collector.record('[untrusted log] token=NEVER-RETAIN-THIS');
    const snapshot = collector.snapshot();
    expect(snapshot.callTimings).toHaveLength(1);
    expect(snapshot.callTimings[0]).not.toHaveProperty('syntheticSecret');
    expect(JSON.stringify(snapshot)).not.toContain('NEVER-RETAIN-THIS');
    expect(snapshot.vitals).toHaveLength(1);
  });
});
