// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildManifest } from './manifestBuilder';

describe('buildManifest recipe ports', () => {
  let bundleRoot: string | undefined;

  afterEach(() => {
    if (bundleRoot) fs.rmSync(bundleRoot, { recursive: true, force: true });
    bundleRoot = undefined;
  });

  function buildRecipeWithPorts(composePorts: string[]): Record<string, unknown> {
    bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-recipe-ports-'));
    fs.writeFileSync(path.join(bundleRoot, 'installation.yaml'), 'id: port-test\nname: Port test\n');
    fs.writeFileSync(path.join(bundleRoot, 'docker-compose.yml'), [
      'services:',
      '  app:',
      '    image: example.test/app:latest',
      '    ports:',
      ...composePorts.map((port) => `      - "${ port }"`),
      '',
    ].join('\n'));

    return buildManifest('recipe', { slug: 'port-test', bundleRoot });
  }

  it('uses the published port for a host-IP-bound mapping', () => {
    // risk: data accuracy — do not report the IP octet as a published port.
    const manifest = buildRecipeWithPorts(['127.0.0.1:30180:80']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30180] });
  });

  it('continues to use the published port in ordinary host:container mappings', () => {
    // risk: data accuracy — keep existing published-port reporting intact.
    const manifest = buildRecipeWithPorts(['30180:80', '8081:8080']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30180, 8081] });
  });

  it('reports every host port in a host-port range, as the previous parser did from its start', () => {
    // risk: data accuracy — a range must not collapse to the container port (80).
    const manifest = buildRecipeWithPorts(['30000-30002:80']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30000, 30001, 30002] });
  });

  it('reports every host port in a host-IP-bound host-port range', () => {
    // risk: data accuracy — the IP octet and container port must not leak into ports.
    const manifest = buildRecipeWithPorts(['127.0.0.1:30000-30002:80']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30000, 30001, 30002] });
  });

  it('reports the published port for a protocol-suffixed host mapping', () => {
    // risk: data accuracy — `/udp` must not stop the port from being reported.
    const manifest = buildRecipeWithPorts(['5353:53/udp', '127.0.0.1:8443:443/tcp']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [5353, 8443] });
  });

  it('reports a protocol-suffixed bare port as the previous parser did', () => {
    // risk: data accuracy — `8080/tcp` and `5353/udp` were reported before this fix; keep them.
    const manifest = buildRecipeWithPorts(['8080/tcp', '5353/udp']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [8080, 5353] });
  });

  it('reports nothing for a container-only mapping with no host port', () => {
    // risk: data accuracy — `127.0.0.1::80` has no published port; do not invent one.
    const manifest = buildRecipeWithPorts(['127.0.0.1::80']);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });
});
