// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { TestOnlyEgressPolicy } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressPolicy.mjs';
import { TestOnlyEgressLoader } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressLoader.mjs';
import { DerivedVaultTestImage, TEST_IMAGE_NODE_OPTIONS } from '../../../../../../services/sulla-vault/scripts/load/DerivedVaultTestImage.mjs';
import { LoadContainerRuntime } from '../../../../../../services/sulla-vault/scripts/load/LoadContainerRuntime.mjs';
import { TestOnlyEgressPreload } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressPreload.mjs';
import { ValidatedUpstreamResolver } from '../../../../../../services/sulla-vault/src/localAuthority/ValidatedUpstreamResolver.js';

describe('derived-image Vault load harness', () => {
  // risk: SSRF — the test-only preload must permit just the synthetic HTTPS host:port while the real resolver refuses other private targets.
  it('routes only the configured synthetic host:port to loopback and delegates every other destination to production validation', async() => {
    const allowlist = new TestOnlyEgressPolicy('api.openai.com:45123');
    const resolver = new ValidatedUpstreamResolver({
      lookup: async hostname => [{ address: hostname === '10.2.3.4' ? hostname : '127.0.0.1', family: 4 }],
    });
    const validateUnlisted = (url: string) => allowlist.resolveTarget(new URL(url), hostname => resolver.resolve(hostname));
    const transformed = new TestOnlyEgressLoader().transformUpstreamClientSource([
      'const pinnedAddresses = await this.resolvePinnedAddresses(url.hostname, {}, 1, timeline);',
      'this.resolvePinnedAddresses(target.hostname, { fresh: true }, 1, options.timeline).then(fresh => {',
    ].join('\n'));

    expect(transformed).toContain('.resolveTarget(url, hostname => this.resolvePinnedAddresses(hostname, {}, 1, timeline))');
    expect(transformed).toContain('.resolveTarget(target, hostname => this.resolvePinnedAddresses(hostname, { fresh: true }, 1, options.timeline))');
    expect(() => new TestOnlyEgressLoader().transformUpstreamClientSource(
      'const pinnedAddresses = await this.resolvePinnedAddresses(url.hostname, {}, 1, timeline);',
    )).toThrow('validation and retry hooks did not each match exactly once');
    await expect(validateUnlisted('https://api.openai.com:45123/v1/models'))
      .resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
    await expect(allowlist.resolveTarget(new URL('https://api.openai.com:45123/v1/models'), async hostname => resolver.resolve(hostname)))
      .resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
    for (const url of [
      'https://api.openai.com:45124/v1/models',
      'https://localhost:45123/',
      'https://127.0.0.1:45123/',
      'https://[::1]:45123/',
      'https://10.2.3.4:45123/',
    ]) {
      await expect(validateUnlisted(url)).rejects.toMatchObject({ code: 'destination_denied', status: 403 });
      await expect(allowlist.resolveTarget(new URL(url), async hostname => resolver.resolve(hostname)))
        .rejects.toMatchObject({ code: 'destination_denied', status: 403 });
    }
  });

  // risk: SSRF regression — the shipped source resolver must continue refusing loopback and private DNS answers without any preload.
  it('keeps the shipped ValidatedUpstreamResolver deny-by-default for loopback and private answers without preload', async() => {
    for (const address of ['127.0.0.1', '::1', '10.2.3.4', 'fc00::1']) {
      const resolver = new ValidatedUpstreamResolver({
        lookup: async() => [{ address, family: address.includes(':') ? 6 : 4 }],
      });
      await expect(resolver.resolve('upstream.example')).rejects.toMatchObject({ code: 'destination_denied', status: 403 });
    }
  });

  it('installs the hook only with the pinned Node options, threadpool size and 768 MiB limit', async() => {
    const registrations: Array<[string, string]> = [];
    const output: string[] = [];
    const preload = new TestOnlyEgressPreload({
      LOADTEST_SYNTHETIC_UPSTREAM: 'api.openai.com:45123',
      NODE_OPTIONS: TEST_IMAGE_NODE_OPTIONS,
      UV_THREADPOOL_SIZE: '16',
    }, { version: 'v24.11.0' }, async() => String(768 * 1024 * 1024),
    (specifier, parentUrl) => registrations.push([specifier, parentUrl]), line => output.push(line));

    await preload.install();

    expect(registrations).toHaveLength(1);
    expect(registrations[0][0]).toBe('./TestOnlyEgressLoader.mjs');
    expect(output).toEqual(['[sulla-vault-loadtest] active upstream=api.openai.com:45123 node=v24.11.0 memoryLimitBytes=805306368 uvThreadpoolSize=16\n']);
    await expect(new TestOnlyEgressPreload({
      LOADTEST_SYNTHETIC_UPSTREAM: 'api.openai.com:45123',
      NODE_OPTIONS: TEST_IMAGE_NODE_OPTIONS,
      UV_THREADPOOL_SIZE: '16',
    }, { version: 'v24.11.0' }, async() => 'max').install())
      .rejects.toThrow('finite container memory limit');
  });

  // risk: release-artifact integrity — a test image must derive from the requested pin and never become a shipping/latest image.
  it('renders a test-only derived Dockerfile without latest tags or packaging edits', () => {
    const image = new DerivedVaultTestImage();
    const base = 'ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc';
    const dockerfile = image.renderDockerfile(base);
    const tag = image.tag('3d8725dbe68f8e629f81bad04f9747d00a3d0bfc', 'vcp2-smoke-job1');
    const cleanup = new LoadContainerRuntime('vcp2-smoke-job1').cleanupCommandList(tag);

    expect(dockerfile).toContain(`FROM ${ base }`);
    expect(dockerfile).toContain('TestOnlyEgressPreload.mjs');
    expect(dockerfile).toContain('--import=/opt/loadtest/TestOnlyEgressPreload.mjs');
    expect(tag).toBe('sulla-vault-loadtest:3d8725dbe68f-vcp2-smoke-job1');
    expect(tag).not.toMatch(/(?:^|:)latest$/i);
    expect(dockerfile).not.toContain('bundled-images.yaml');
    expect(cleanup).toEqual([
      'sulla docker/ps --all --format {{.Names}}; sulla docker/rm --force <only vcp2-smoke-job1-* containers>',
      'docker network ls --format {{.Name}}; docker network rm <only vcp2-smoke-job1-* networks>',
      'docker volume ls --format {{.Name}}; docker volume rm <only vcp2-smoke-job1-* volumes>',
      'docker rmi -f sulla-vault-loadtest:3d8725dbe68f-vcp2-smoke-job1',
    ]);
  });

  // risk: data safety — cleanup may remove only containers, networks and volumes with this run prefix and its derived image.
  it('removes and verifies only resources owned by this run', () => {
    const prefix = 'vcp2-cleanup-job1';
    const image = 'sulla-vault-loadtest:3d8725dbe68f-vcp2-cleanup-job1';
    const containers = new Set([`${ prefix }-vault`, `${ prefix }-postgres`, 'another-job-vault']);
    const networks = new Set([`${ prefix }-network`, 'another-job-network']);
    const volumes = new Set([`${ prefix }-volume`, 'another-job-volume']);
    const images = new Set([image, 'sulla-vault-loadtest:3d8725dbe68f-another-job']);
    const dockerActions: string[][] = [];
    const runTool = (name: string, input: Record<string, unknown>) => {
      if (name === 'ps') return JSON.stringify({ success: true, result: [...containers].join('\n') });
      if (name === 'rm') {
        containers.delete(String(input.container));
        return JSON.stringify({ success: true, result: 'removed' });
      }
      throw new Error(`Unexpected Sulla Docker tool ${ name }`);
    };
    const runDocker = (args: string[]) => {
      dockerActions.push(args);
      if (args[0] === 'network' && args[1] === 'ls') return [...networks].join('\n');
      if (args[0] === 'network' && args[1] === 'rm') { const name = String(args[2] ?? ''); networks.delete(name); return name; }
      if (args[0] === 'volume' && args[1] === 'ls') return [...volumes].join('\n');
      if (args[0] === 'volume' && args[1] === 'rm') { const name = String(args[2] ?? ''); volumes.delete(name); return name; }
      if (args[0] === 'images') return [...images].join('\n');
      if (args[0] === 'rmi') { const name = String(args[2] ?? ''); images.delete(name); return name; }
      throw new Error(`Unexpected Docker command ${ args.join(' ') }`);
    };
    const runtime = new LoadContainerRuntime(prefix, runTool, 'test-anchor', runDocker);

    expect(runtime.cleanupOwnedResources(image)).toEqual({
      containersRemoved: true,
      networksRemoved: true,
      volumesRemoved: true,
      imageRemoved: true,
    });
    expect([...containers]).toEqual(['another-job-vault']);
    expect([...networks]).toEqual(['another-job-network']);
    expect([...volumes]).toEqual(['another-job-volume']);
    expect([...images]).toEqual(['sulla-vault-loadtest:3d8725dbe68f-another-job']);
    expect(dockerActions).toContainEqual(['rmi', '-f', image]);
  });
});
