// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { TestOnlyEgressPolicy } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressPolicy.mjs';
import { TestOnlyEgressLoader } from '../../../../../../services/sulla-vault/scripts/load/TestOnlyEgressLoader.mjs';
import { DerivedVaultTestImage } from '../../../../../../services/sulla-vault/scripts/load/DerivedVaultTestImage.mjs';
import { ValidatedUpstreamResolver } from '../../../../../../services/sulla-vault/src/localAuthority/ValidatedUpstreamResolver.js';

describe('derived-image Vault load harness', () => {
  // risk: SSRF — the test-only preload must permit just the synthetic HTTPS host:port while the real resolver refuses other private targets.
  it('routes only the configured synthetic host:port to loopback and delegates every other destination to production validation', async() => {
    const allowlist = new TestOnlyEgressPolicy('api.openai.com:45123');
    const resolver = new ValidatedUpstreamResolver({
      lookup: async hostname => [{ address: hostname === '10.2.3.4' ? hostname : '127.0.0.1', family: 4 }],
    });
    const validateUnlisted = (url: string) => allowlist.resolveTarget(new URL(url), hostname => resolver.resolve(hostname));
    const transformed = new TestOnlyEgressLoader().transformUpstreamClientSource(
      'const pinnedAddresses = await this.resolvePinnedAddresses(url.hostname, {}, 1, timeline);',
    );

    expect(transformed).toContain('TestOnlyEgressPolicy(process.env.LOADTEST_SYNTHETIC_UPSTREAM)');
    await expect(validateUnlisted('https://api.openai.com:45123/v1/models'))
      .resolves.toEqual([{ address: '127.0.0.1', family: 4 }]);
    for (const url of [
      'https://api.openai.com:45124/v1/models',
      'https://localhost:45123/',
      'https://127.0.0.1:45123/',
      'https://[::1]:45123/',
      'https://10.2.3.4:45123/',
    ]) {
      await expect(validateUnlisted(url)).rejects.toMatchObject({ code: 'destination_denied', status: 403 });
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

  // risk: release-artifact integrity — a test image must derive from the requested pin and never become a shipping/latest image.
  it('renders a test-only derived Dockerfile without latest tags or packaging edits', () => {
    const image = new DerivedVaultTestImage();
    const base = 'ghcr.io/merchantprotocol/sulla-vault:sha-3d8725dbe68f8e629f81bad04f9747d00a3d0bfc';
    const dockerfile = image.renderDockerfile(base);
    const tag = image.tag('3d8725dbe68f8e629f81bad04f9747d00a3d0bfc', 'vcp2-smoke-job1');

    expect(dockerfile).toContain(`FROM ${ base }`);
    expect(dockerfile).toContain('TestOnlyEgressPreload.mjs');
    expect(dockerfile).toContain('--import=/opt/loadtest/TestOnlyEgressPreload.mjs');
    expect(tag).toBe('sulla-vault-loadtest:3d8725dbe68f-vcp2-smoke-job1');
    expect(tag).not.toMatch(/(?:^|:)latest$/i);
    expect(dockerfile).not.toContain('bundled-images.yaml');
  });
});
