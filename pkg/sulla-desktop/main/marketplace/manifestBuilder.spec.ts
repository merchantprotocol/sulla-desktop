// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, describe, expect, it } from 'vitest';
import yaml from 'yaml';

import { buildManifest } from './manifestBuilder';

describe('buildManifest recipe ports', () => {
  let bundleRoot: string | undefined;

  afterEach(() => {
    if (bundleRoot) fs.rmSync(bundleRoot, { recursive: true, force: true });
    bundleRoot = undefined;
  });

  function buildRecipeWithPorts(composePorts: unknown[]): Record<string, unknown> {
    bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-recipe-ports-'));
    fs.writeFileSync(path.join(bundleRoot, 'installation.yaml'), 'id: port-test\nname: Port test\n');
    fs.writeFileSync(path.join(bundleRoot, 'docker-compose.yml'), yaml.stringify({
      services: { app: { image: 'example.test/app:latest', ports: composePorts } },
    }));

    return buildManifest('recipe', { slug: 'port-test', bundleRoot });
  }

  it('uses the published port for a host-IP-bound mapping', () => {
    // risk: data accuracy — do not report the IP octet as a published port.
    const manifest = buildRecipeWithPorts(['127.0.0.1:30180:80']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30180] });
  });

  it('continues to use the published port in ordinary host:container mappings', () => {
    // risk: data accuracy — keep existing published-port reporting intact.
    const manifest = buildRecipeWithPorts(['30180:80', '30180:80/udp']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30180, 30180] });
  });

  it('uses the published port for an IPv6-bound mapping', () => {
    // risk: data accuracy — IPv6 address colons must not shift the published-port segment.
    const manifest = buildRecipeWithPorts(['[::1]:30180:80']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [30180] });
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
    // risk: data accuracy — bare `8080` and `8080/tcp` must remain published ports.
    const manifest = buildRecipeWithPorts(['8080', '8080/tcp']);

    expect(manifest.recipeSummary).toMatchObject({ ports: [8080, 8080] });
  });

  it('reports nothing for a container-only mapping with no host port', () => {
    // risk: data accuracy — `:80` and `127.0.0.1::80` have no host port to publish.
    const manifest = buildRecipeWithPorts([':80', '127.0.0.1::80']);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });

  it('expands published values from long-syntax port entries', () => {
    // risk: data accuracy — long-syntax published ports must be included and ranges expanded.
    const manifest = buildRecipeWithPorts([{ published: 8080 }, { published: '8080-8081' }]);

    expect(manifest.recipeSummary).toMatchObject({ ports: [8080, 8080, 8081] });
  });

  it('reports nothing for a long-syntax port entry without a published value', () => {
    // risk: data accuracy — a container-only long-syntax entry must not invent a host port.
    const manifest = buildRecipeWithPorts([{ target: 80 }]);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });

  it('rejects published ports outside the valid TCP/UDP port range', () => {
    // risk: data accuracy — values outside ports 1–65535 must not pollute the recipe manifest.
    const manifest = buildRecipeWithPorts(['0:80', '65536:80', '65535-65536:80']);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });

  it('rejects reversed published-port ranges', () => {
    // risk: data accuracy — reversed host ranges must not report an invalid published port.
    const manifest = buildRecipeWithPorts(['30002-30000:80']);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });

  it('rejects published-port ranges larger than 1000 ports', () => {
    // risk: data accuracy — oversized or malformed ranges must not balloon manifest ports.
    const manifest = buildRecipeWithPorts(['1-1001:80', '1-65535:80']);

    expect(manifest.recipeSummary).not.toHaveProperty('ports');
  });
});
