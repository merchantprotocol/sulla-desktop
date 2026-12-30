// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { FilesFuseConfigHashLabel } from './FilesFuseConfigHashLabel';
import { decideFilesFuseRecovery, hashFilesFuseServiceDefinition } from './sullaFilesFuseRecovery';

const definition = {
  image:       'sulla/files-fuse:1',
  volumes:     ['/mnt/files:/mnt/files:rshared', '/dev/fuse:/dev/fuse'],
  environment: { MODE: 'adapter' },
  cap_add:     ['SYS_ADMIN'],
};

// Story: Files stays mounted after a user upgrades Sulla from 1.8.2 to 1.9.0; the old-label container is not torn down
// Asked: 2026-12-29 · Source: Epic B (rebrand leftovers) brief, release 1.9.0 (B5)
// Catches: the rebrand changing the config-hash label so every upgraded install recreates the files-fuse adapter
describe('files-fuse config-hash label across the 1.8.2 upgrade', () => {
  it('hashes the same definition identically whether it carries the legacy label, the new label or none', () => {
    const none = hashFilesFuseServiceDefinition(definition);
    const legacy = hashFilesFuseServiceDefinition({ ...definition, labels: { [FilesFuseConfigHashLabel.LEGACY_KEY]: 'old' } });
    const current = hashFilesFuseServiceDefinition({ ...definition, labels: { [FilesFuseConfigHashLabel.KEY]: 'new' } });

    expect(legacy).toBe(none);
    expect(current).toBe(none);
  });

  it('reads the hash from a container that only has the legacy label, so no recreate is decided', () => {
    const wanted = hashFilesFuseServiceDefinition(definition);
    const running = FilesFuseConfigHashLabel.parse(`running ${ wanted }\n`);

    expect(running).toEqual({ status: 'running', hash: wanted });
    expect(decideFilesFuseRecovery({
      containerState: 'running', imageChanged: false, configChanged: running.hash !== wanted, mountDead: false, nowMs: 1, restartCooldownMs: 1,
    })).toBe('none');
  });

  // A real 1.8.2 -> 1.9.0 upgrade moves the image (ghcr.io/merchantprotocol -> ghcr.io/praxeic), so exactly one recreate is expected;
  // the new label is then written and the next reconcile must leave it alone. Volumes are kept (recreate never means down -v).
  it('recreates once on upgrade (image moved), then the new label makes the next reconcile a no-op', () => {
    const wanted = hashFilesFuseServiceDefinition(definition);
    const base = { containerState: 'running' as const, mountDead: false, nowMs: 1, restartCooldownMs: 1 };
    const upgrade = decideFilesFuseRecovery({ ...base, imageChanged: true, configChanged: false });
    const written = FilesFuseConfigHashLabel.labelsFor(wanted);
    const after = FilesFuseConfigHashLabel.parse(`running ${ written[FilesFuseConfigHashLabel.KEY] }`);

    expect(upgrade).toBe('recreate');
    expect(Object.keys(written)).toEqual([FilesFuseConfigHashLabel.KEY]);
    expect(decideFilesFuseRecovery({ ...base, imageChanged: false, configChanged: after.hash !== wanted })).toBe('none');
  });

  it('treats a container with neither label (docker prints <no value>) as hash-less, not as the literal text', () => {
    expect(FilesFuseConfigHashLabel.parse('running <no value>')).toEqual({ status: 'running', hash: '' });
  });

  it('parses status-only and empty output without inventing a hash', () => {
    expect(FilesFuseConfigHashLabel.parse('running').hash).toBe('');
    expect(FilesFuseConfigHashLabel.parse('').hash).toBe('');
  });

  it('writes only the new key on new containers, and asks docker for the new key first then the legacy one', () => {
    const hash = hashFilesFuseServiceDefinition(definition);

    expect(FilesFuseConfigHashLabel.labelsFor(hash)).toEqual({ [FilesFuseConfigHashLabel.KEY]: hash });
    expect(FilesFuseConfigHashLabel.KEY).toBe('com.praxeic.sulla.files-fuse-config-hash');
    expect(FilesFuseConfigHashLabel.LEGACY_KEY).toBe('com.merchantprotocol.sulla.files-fuse-config-hash');
    for (const withStatus of [true, false]) {
      const format = FilesFuseConfigHashLabel.inspectFormat(withStatus);

      expect(format).toContain(FilesFuseConfigHashLabel.KEY);
      expect(format).toContain(FilesFuseConfigHashLabel.LEGACY_KEY);
      expect(format.indexOf(FilesFuseConfigHashLabel.KEY)).toBeLessThan(format.indexOf(FilesFuseConfigHashLabel.LEGACY_KEY));
      expect(format.includes('.State.Status')).toBe(withStatus);
    }
  });
});
