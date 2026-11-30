// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ImageLoadCommandParser, VaultImageManifest } from '../../../../../../services/sulla-vault/scripts/load/ImageLoadCommand.js';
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

  it('fails closed unless the launcher container shares the isolated task namespace', () => {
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
