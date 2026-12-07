// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { ExtensionThemeRegistry, type ExtensionThemeContributionBatch } from '../../extensions/themes/ExtensionThemeRegistry';
import { ThemePaletteValidator, type ThemePaletteColors } from '../../extensions/themes/ThemePaletteValidator';

const lightColors: ThemePaletteColors = {
  bg: '#FFFFFF',
  'surface-1': '#F4F4F4',
  'surface-2': '#EEEEEE',
  'surface-3': '#E5E5E5',
  text: '#000000',
  'text-secondary': '#666666',
  accent: '#3366CC',
};

function palette(key: string, label: string) {
  return { key, label, variants: [{ mode: 'light', colors: { ...lightColors } }] };
}

function registry(): ExtensionThemeRegistry {
  return new ExtensionThemeRegistry(new ThemePaletteValidator());
}

describe('extension theme registry', () => {
  it('rejects stale and duplicate rebuild publication while retaining the accepted snapshot', () => {
    // risk: availability — an older concurrent rebuild must never replace a newer catalog or publish twice.
    const catalog = registry();
    const stale = catalog.beginRebuild();
    const current = catalog.beginRebuild();

    expect(catalog.publish(stale, [{ owner: 'function:old', contributions: [palette('old', 'Old')] }])).toBeUndefined();
    expect(catalog.getSnapshot()).toEqual([]);

    const changes = catalog.publish(current, [{ owner: 'function:new', contributions: [palette('new', 'New')] }]);
    const acceptedSnapshot = catalog.getSnapshot();
    expect(changes).toHaveLength(1);
    expect(acceptedSnapshot.map(theme => theme.key)).toEqual(['new']);
    expect(catalog.publish(current, [])).toBeUndefined();
    expect(catalog.getSnapshot()).toBe(acceptedSnapshot);
  });

  it('orders by priority, trusted owner, and input index; keeps the first valid key per owner', () => {
    // risk: correctness — nondeterministic conflicts can make another extension's palette win after rebuild.
    const catalog = registry();
    const generation = catalog.beginRebuild();
    const invalid = palette('shared', 'Invalid first');
    invalid.variants[0].colors.text = '#777777';
    const batches: ExtensionThemeContributionBatch[] = [
      { owner: 'zeta', priority: 1, contributions: [palette('shared', 'Zeta')] },
      {
        owner: 'alpha', priority: 1, contributions: [
          invalid,
          palette('shared', 'Alpha first valid'),
          palette('shared', 'Alpha duplicate'),
        ],
      },
      { owner: 'early', priority: 0, contributions: [palette('priority-first', 'Priority First')] },
      { owner: 'alpha', priority: 2, contributions: [palette('shared', 'Alpha later priority')] },
      { owner: 'beta', priority: 1, contributions: [palette('shared', 'Beta')] },
    ];

    catalog.publish(generation, batches);

    const snapshot = catalog.getSnapshot();
    expect(snapshot.map(theme => theme.owner)).toEqual(['early', 'alpha', 'beta', 'zeta']);
    expect(snapshot.find(theme => theme.owner === 'alpha')?.label).toBe('Alpha first valid');
    expect(snapshot.filter(theme => theme.key === 'shared')).toHaveLength(3);
    expect(new Set(snapshot.map(theme => theme.id)).size).toBe(4);
    expect(new Set(snapshot.flatMap(theme => theme.variants.map(variant => variant.id))).size).toBe(4);
  });

  it('keeps availability changes owner-scoped when owners contribute the same key', () => {
    // risk: isolation — removing one owner's theme must not revoke another owner's same-key variant.
    const catalog = registry();
    const first = catalog.beginRebuild();
    const initial = catalog.publish(first, [
      { owner: 'function:one', contributions: [palette('shared', 'One')] },
      { owner: 'function:two', contributions: [palette('shared', 'Two')] },
    ]);
    expect(initial?.map(change => change.owner)).toEqual(['function:one', 'function:two']);
    expect(initial?.[0].addedIds).not.toEqual(initial?.[1].addedIds);

    const second = catalog.beginRebuild();
    const next = catalog.publish(second, [
      { owner: 'function:two', contributions: [palette('shared', 'Two')] },
    ]);

    expect(next).toHaveLength(1);
    expect(next?.[0]).toMatchObject({ owner: 'function:one', addedIds: [], removedIds: initial?.[0].addedIds });
    expect(catalog.getSnapshot().map(theme => theme.owner)).toEqual(['function:two']);
    expect(catalog.getSnapshot()[0].variants[0].id).toBe(initial?.[1].addedIds[0]);
  });

  it('reserves built-in identifiers instead of admitting an extension collision', () => {
    // risk: integrity — extension IDs must not shadow first-party schemes or variants.
    const catalog = registry();
    const generation = catalog.beginRebuild();

    catalog.publish(generation, [{
      owner: 'function:palette-pack',
      contributions: [palette('ocean', 'Shadow Ocean'), palette('noir-dark', 'Shadow Noir'), palette('custom', 'Custom')],
    }]);

    expect(catalog.getSnapshot().map(theme => theme.key)).toEqual(['custom']);
  });

  it('returns deeply frozen extension-only snapshots detached from mutable input', () => {
    // risk: integrity — a caller or extension must not mutate published theme data after validation.
    const catalog = registry();
    const source = palette('mutable', 'Mutable Source');
    const generation = catalog.beginRebuild();
    catalog.publish(generation, [{ owner: 'function:mutable', contributions: [source] }]);

    const snapshot = catalog.getSnapshot();
    const theme = snapshot[0];
    const colors = theme.variants[0].colors;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(theme)).toBe(true);
    expect(Object.isFrozen(theme.variants)).toBe(true);
    expect(Object.isFrozen(theme.variants[0])).toBe(true);
    expect(Object.isFrozen(colors)).toBe(true);
    expect(Reflect.set(colors, 'bg', '#000000')).toBe(false);

    source.variants[0].colors.bg = '#000000';
    expect(theme.variants[0].colors.bg).toBe('#FFFFFF');
    expect(snapshot.every(item => item.owner === 'function:mutable')).toBe(true);
  });

  it('emits no availability change for an empty catalog or unchanged owner IDs', () => {
    // risk: availability — false theme-added/removed signals can trigger needless consumer rebuilds.
    const catalog = registry();
    const emptyGeneration = catalog.beginRebuild();
    expect(catalog.publish(emptyGeneration, [])).toEqual([]);

    const first = catalog.beginRebuild();
    const added = catalog.publish(first, [{ owner: 'function:stable', contributions: [palette('stable', 'Stable')] }]);
    expect(added?.[0].addedIds).toHaveLength(1);

    const second = catalog.beginRebuild();
    const unchanged = catalog.publish(second, [{ owner: 'function:stable', contributions: [palette('stable', 'Updated label')] }]);
    expect(unchanged).toEqual([]);
    expect(catalog.getSnapshot()[0].label).toBe('Updated label');
  });

  it('rejects oversized batches without replacing the last complete catalog', () => {
    // risk: availability — an unbounded host batch must not partially publish or exhaust catalog memory.
    const catalog = registry();
    const first = catalog.beginRebuild();
    catalog.publish(first, [{ owner: 'function:stable', contributions: [palette('stable', 'Stable')] }]);
    const previous = catalog.getSnapshot();
    const oversized = catalog.beginRebuild();
    const batches = Array.from({ length: ExtensionThemeRegistry.MAX_BATCHES + 1 }, (_, index) => ({
      owner: `function:${ index }`,
      contributions: [],
    }));

    expect(catalog.publish(oversized, batches)).toBeUndefined();
    expect(catalog.getSnapshot()).toBe(previous);
  });
});
